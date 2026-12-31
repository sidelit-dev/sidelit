// Zero-token live quota probes and fast-path doctor checks for Codex, Antigravity, and Claude Code.
import { tmpdir } from 'node:os'
import { openFrames, ProtocolError } from '../frames.ts'
import { type Fields, fields, list, num, object, str } from '../json.ts'
import { connect } from '../rpc.ts'
import { type Cli, type Command, startCli } from '../spawn.ts'
import {
  type FastAuthResult,
  type QuotaCredits,
  type QuotaReport,
  type QuotaSpendLimit,
  type QuotaWindow,
  type SandboxReadiness,
  VERSION,
} from '../types.ts'
import { claudeEnv, ENTERPRISE_MCP, isClaudeSignedOut } from './claude-auth.ts'
import { PROBE_ARGS } from './codex.ts'

const PROBE_MS = 15_000
const AGY_PROBE_MS = 20_000
const AGY_OPTIONAL_MS = 8_000
const AGY_VERSION_MS = 5_000
const FAST_AUTH_MS = 10_000
const DRAIN_MS = 500
const MAX_AGY_BYTES = 512 * 1024
const MAX_AUTH_BYTES = 64 * 1024
const EPOCH_FLOOR_MS = 86_400_000
const LOGIN_EXPIRY_WARN_MS = 7 * 24 * 60 * 60 * 1000
const AGY_ENV: Record<string, string | null> = { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }
const AGY_TOO_OLD = 'Update agy to 1.5.22 or later for zero-cost usage checks.'
const AGY_USAGE_MIN = [1, 5, 22] as const
const AGY_LOGIN_STATUS_MIN = [1, 5, 28] as const
// 1.5.31 is the earliest version documenting hardened headless `-p "/credits"` output; older CLIs skip it.
const AGY_CREDITS_MIN = [1, 5, 31] as const
const CLAUDE_MIN = [2, 1, 220] as const

async function drainStderr(proc: Cli, error?: Error): Promise<string> {
  if (!(error instanceof ProtocolError)) {
    proc.stdin.end()
    await Promise.race([proc.drained, new Promise((resolve) => setTimeout(resolve, DRAIN_MS).unref())])
  }
  return proc.stderrTail().trim()
}

const round2 = (n: number) => Math.round(n * 100) / 100
const clamp = (n: number) => Math.min(100, Math.max(0, Math.round(n)))
const clampPrecise = (n: number) => Math.min(100, Math.max(0, Math.round(n * 10) / 10))
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e))

function isoSeconds(v: unknown): string | undefined {
  const ms = typeof v === 'number' ? v * 1000 : Number.NaN
  return Number.isFinite(ms) && ms >= EPOCH_FLOOR_MS && ms <= 8.64e15 ? new Date(ms).toISOString() : undefined
}

function isoText(v: unknown): string | undefined {
  const ms = Date.parse(str(v))
  return Number.isFinite(ms) && ms >= EPOCH_FLOOR_MS ? new Date(ms).toISOString() : undefined
}

function stringList(v: unknown): string[] {
  return list(v)
    .filter((each): each is string => typeof each === 'string')
    .map((each) => each.trim())
    .filter(Boolean)
}

function makeWindow(
  label: string,
  used: number,
  resetsAt?: string,
  extra?: { precise?: boolean; scope?: string; severity?: string; active?: true; remaining?: number },
): QuotaWindow {
  const usedPercent = extra?.precise ? clampPrecise(used) : clamp(used)
  const leftPercent = extra?.precise ? Math.round((100 - usedPercent) * 10) / 10 : 100 - usedPercent
  return {
    label,
    usedPercent,
    leftPercent,
    ...(resetsAt && { resetsAt }),
    ...(extra?.scope && { scope: extra.scope }),
    ...(extra?.severity && { severity: extra.severity }),
    ...(extra?.active && { active: true }),
    ...(extra?.remaining !== undefined && { remaining: extra.remaining }),
  }
}

async function runOneShot(
  command: Command,
  args: string[],
  timeoutMs: number,
  maxBytes: number,
  env?: Record<string, string | null>,
): Promise<
  { timedOut: true; stdout: string } | { timedOut: false; code: number | null; stdout: string; stderr: string }
> {
  let cli: Cli | undefined
  let settledViaTimeout = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let onData: ((chunk: string) => void) | undefined
  try {
    const proc = await startCli({ command, args, cwd: tmpdir(), env })
    cli = proc
    proc.stdin.end()
    let stdout = ''
    onData = (chunk: string) => {
      if (stdout.length < maxBytes) stdout += chunk.slice(0, maxBytes - stdout.length)
    }
    proc.stdout.setEncoding('utf8').on('data', onData)
    let timedOut = false
    const normal = proc.exited.then(async ({ code }) => {
      await proc.drained
      return { timedOut: false as const, code }
    })
    void normal.catch(() => {})
    const timed = new Promise<{ timedOut: true }>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true
        void proc
          .close()
          .catch(() => {})
          .finally(() => resolve({ timedOut: true }))
      }, timeoutMs)
    })
    const result = await Promise.race([normal, timed])
    clearTimeout(timer)
    if (result.timedOut || timedOut) {
      settledViaTimeout = result.timedOut
      proc.stdout.destroy()
      proc.stdin.destroy()
      return { timedOut: true, stdout }
    }
    return { timedOut: false, code: result.code, stdout, stderr: proc.stderrTail() }
  } finally {
    clearTimeout(timer)
    if (cli && onData) cli.stdout.off('data', onData)
    if (!settledViaTimeout) await cli?.close()
  }
}

function parseJsonLines(stdout: string): Fields[] {
  const out: Fields[] = []
  for (const line of [stdout, ...stdout.split('\n')]) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (object(parsed)) out.push(parsed)
    } catch {}
  }
  return out
}

// ── Codex Quota ──────────────────────────────────────────────────────────────

function codexWindowLabel(mins: unknown, fallback: string): string {
  if (mins === 300) return '5h'
  if (mins === 10_080) return '7d'
  return typeof mins === 'number' && mins > 0 ? `${mins}m` : fallback
}

function codexCredits(raw: unknown): QuotaCredits | undefined {
  const c = fields(raw)
  if (c.hasCredits !== true && c.unlimited !== true) return undefined
  const balance = num(c.balance)
  return {
    ...(balance !== undefined && { balance: round2(Math.max(0, balance)) }),
    ...(c.unlimited === true && { unlimited: true }),
    unit: 'credits',
  }
}

function codexSpendLimit(individualRaw: unknown, spendControlReached: boolean): QuotaSpendLimit | undefined {
  const il = fields(individualRaw)
  const rawLimit = str(il.limit).trim()
  const unlimitedCap = rawLimit.toLowerCase() === 'unlimited'
  const limit = unlimitedCap ? undefined : num(il.limit)
  const used = num(il.used)
  const remainingPercent = unlimitedCap ? undefined : num(il.remainingPercent)
  const resetsAt = isoSeconds(il.resetsAt)
  const hasIndividual = unlimitedCap || limit !== undefined || used !== undefined || resetsAt !== undefined
  if (!hasIndividual && !spendControlReached) return undefined

  const unitRaw = str(il.unit).toLowerCase()
  const unit = unitRaw === 'usd' ? 'USD' : 'credits'
  const usedPercent =
    remainingPercent !== undefined
      ? clamp(100 - remainingPercent)
      : limit !== undefined && limit > 0 && used !== undefined
        ? clamp((used / limit) * 100)
        : undefined
  return {
    unit,
    ...(unlimitedCap && { unlimited: true }),
    ...(used !== undefined && { used: round2(Math.max(0, used)) }),
    ...(limit !== undefined && { limit: round2(Math.max(0, limit)) }),
    ...(usedPercent !== undefined && { usedPercent }),
    ...(spendControlReached && { limitReached: true }),
    ...(resetsAt && { resetsAt }),
  }
}

function codexSnapshotWindows(snap: Fields, prefix: string, scope?: string): QuotaWindow[] {
  const windows: QuotaWindow[] = []
  const reached = str(snap.rateLimitReachedType)
  for (const [key, fallback] of [
    ['primary', '5h'],
    ['secondary', '7d'],
  ] as const) {
    const w = fields(snap[key])
    const used = num(w.usedPercent)
    if (used === undefined) continue
    const dur = codexWindowLabel(w.windowDurationMins, fallback)
    const label = prefix ? `${prefix} ${dur}` : dur
    const severity = reached && used >= 100 ? 'limit_reached' : undefined
    windows.push(makeWindow(label, used, isoSeconds(w.resetsAt), { scope, severity }))
  }
  return windows
}

function parseCodexRateLimits(raw: unknown, accountPlan?: string, workspace?: string): QuotaReport {
  const root = fields(raw)
  const rl = fields(root.rateLimits)
  const byIdRaw = object(root.rateLimitsByLimitId) ? root.rateLimitsByLimitId : undefined
  const entries = byIdRaw
    ? Object.entries(byIdRaw)
        .filter((pair): pair is [string, Fields] => object(pair[1]))
        .sort(([a], [b]) => (a === 'codex' ? -1 : b === 'codex' ? 1 : 0))
    : []

  const rootId = str(rl.limitId) || 'codex'
  const hasRootBucket = entries.some(
    ([key, snap]) => key === 'codex' || str(snap.limitId) === 'codex' || (str(snap.limitId) || key) === rootId,
  )

  const windows: QuotaWindow[] = []
  let bucketPlan: string | undefined
  let bucketCredits: QuotaCredits | undefined
  let individualRaw: unknown = rl.individualLimit
  let spendControlReached = rl.spendControlReached === true
  let reachedType = str(rl.rateLimitReachedType)

  // Preserve root primary/secondary quota when rateLimitsByLimitId lists only supplemental buckets.
  if (!hasRootBucket) windows.push(...codexSnapshotWindows(rl, ''))

  if (entries.length > 0) {
    for (const [key, snap] of entries) {
      const bucketId = str(snap.limitId) || key
      const isDefault =
        bucketId === 'codex' ||
        (hasRootBucket && entries.length === 1 && !str(snap.limitName) && !str(snap.normalModelSlug))
      const prefix = isDefault ? '' : str(snap.limitName) || str(snap.normalModelSlug) || bucketId
      // When a partial default bucket omits primary or secondary, preserve the missing window from root rateLimits.
      const effectiveSnap = isDefault
        ? {
            ...rl,
            ...snap,
            primary: object(snap.primary) ? snap.primary : rl.primary,
            secondary: object(snap.secondary) ? snap.secondary : rl.secondary,
          }
        : snap
      windows.push(...codexSnapshotWindows(effectiveSnap, prefix, isDefault ? undefined : bucketId))
      bucketPlan ??= str(snap.planType) || undefined
      bucketCredits ??= codexCredits(snap.credits)
      if (!object(individualRaw) && object(snap.individualLimit)) individualRaw = snap.individualLimit
      if (snap.spendControlReached === true) spendControlReached = true
      if (!reachedType) reachedType = str(snap.rateLimitReachedType)
    }
  }
  if (!windows.length) windows.push(...codexSnapshotWindows(rl, ''))

  const plan = str(rl.planType) || bucketPlan || accountPlan || undefined
  const credits = codexCredits(rl.credits) ?? bucketCredits
  const spendLimit = codexSpendLimit(individualRaw, spendControlReached)

  const notes: string[] = []
  if (root.ordinaryUsageAllowed === false) {
    if (reachedType.includes('credits_depleted')) notes.push('Workspace credits depleted (ordinary usage paused).')
    else if (reachedType.includes('usage_limit_reached'))
      notes.push('Workspace usage limit reached (ordinary usage paused).')
    else notes.push('Ordinary included usage is paused.')
  }
  if (spendControlReached) notes.push('Spend control limit reached.')
  if (!windows.length && !credits && !spendLimit && !notes.length) notes.push('No quota windows reported.')

  return {
    ok: true,
    ...(plan && { plan }),
    ...(workspace && { workspace }),
    windows,
    ...(credits && { credits }),
    ...(spendLimit && { spendLimit }),
    ...(notes.length && { note: notes.join(' ') }),
  }
}

const LEGACY_CODEX_API_KEY_ERR =
  /\bapi[- ]key\b.*(?:\brequires\b.*chatgpt|\bnot (?:available|supported)\b|\bno (?:subscription|rate[- ]?limit))|rate[- ]?limits?.*not available.*api[- ]key/i
const AUTH_FAILURE_ERR =
  /invalid|incorrect|expired|revoked|missing|unauthorized|unauthenticated|sign[- ]?in|log[- ]?in|401|403/i

export async function codexQuota(command: Command): Promise<QuotaReport> {
  let cli: Cli | undefined
  try {
    const proc = await startCli({ command, args: PROBE_ARGS, cwd: tmpdir() })
    cli = proc
    return await new Promise<QuotaReport>((resolve) => {
      let done = false
      const finish = (report: QuotaReport) => {
        if (done) return
        done = true
        clearTimeout(timer)
        peer.close()
        resolve(report)
      }
      const timer = setTimeout(() => finish({ ok: false, error: 'Timed out reading Codex quota.' }), PROBE_MS)
      const peer = connect({
        input: proc.stdout,
        output: proc.stdin,
        jsonrpc: false,
        maxFrameBytes: 16 * 1024 * 1024,
        onNotification: () => {},
        onRequest: (id) => peer.fail(id, { code: -32000, message: 'Unsupported during quota probe.' }),
        onClose: (error) => {
          if (done) return
          void drainStderr(proc, error).then((stderr) => {
            if (done) return
            const detail = [error?.message ?? 'Codex connection closed.', stderr.slice(-400)].filter(Boolean).join('\n')
            finish({ ok: false, error: detail })
          })
        },
      })
      const call = (
        method: string,
        params: unknown,
        onOk: (value: unknown) => void,
        onErr?: (code: number, detail: string) => void,
      ) =>
        peer.request(method, params, {
          onReply(reply) {
            if ('error' in reply) {
              const detail = reply.error.message || 'Codex RPC error.'
              if (onErr) return onErr(reply.error.code, detail)
              return finish({ ok: false, error: detail })
            }
            onOk(reply.result)
          },
        })
      const readRateLimits = (legacyFallback: boolean, accountPlan?: string, workspace?: string) => {
        call(
          'account/rateLimits/read',
          {},
          (raw) => finish(parseCodexRateLimits(raw, accountPlan, workspace)),
          (_code, detail) => {
            if (legacyFallback && LEGACY_CODEX_API_KEY_ERR.test(detail) && !AUTH_FAILURE_ERR.test(detail))
              return finish({ ok: true, plan: 'api_key', note: 'API key billing (no subscription windows).' })
            return finish({ ok: false, error: detail })
          },
        )
      }
      call(
        'initialize',
        { clientInfo: { name: 'sidelit_quota', version: VERSION }, capabilities: { experimentalApi: true } },
        () => {
          peer.notify('initialized')
          call(
            'account/read',
            { refreshToken: false },
            (rawAccount) => {
              const res = fields(rawAccount)
              const acct = object(res.account) ? res.account : null
              if (!acct) {
                if (res.requiresOpenaiAuth === true)
                  return finish({
                    ok: false,
                    error: 'Codex is not signed in. Run codex login in a terminal and sign in.',
                  })
                return readRateLimits(false)
              }
              const kind = str(acct.type)
              if (kind === 'apiKey')
                return finish({ ok: true, plan: 'api_key', note: 'API key billing (no subscription windows).' })
              if (kind === 'amazonBedrock')
                return finish({
                  ok: true,
                  plan: 'amazon_bedrock',
                  note: 'Amazon Bedrock billing (no subscription windows).',
                })
              if (kind === 'gcp')
                return finish({ ok: true, plan: 'gcp', note: 'GCP billing (no subscription windows).' })
              const accountPlan = kind === 'chatgpt' ? str(acct.planType) || undefined : undefined
              const workspace = kind === 'chatgpt' ? str(acct.workspaceName) || undefined : undefined
              readRateLimits(false, accountPlan, workspace)
            },
            (code, detail) => {
              // Older Codex CLIs lack account/read; fall back to account/rateLimits/read directly.
              if (code === -32601) return readRateLimits(true)
              return finish({ ok: false, error: detail })
            },
          )
        },
      )
    })
  } catch (error) {
    return { ok: false, error: msg(error) }
  } finally {
    await cli?.close()
  }
}

// ── Claude Quota ─────────────────────────────────────────────────────────────

function parseMoney(raw: unknown): { amount: number; currency?: string } | undefined {
  const m = fields(raw)
  const minor = num(m.amount_minor)
  if (minor === undefined) return undefined
  const exp = num(m.exponent) ?? 2
  return { amount: round2(minor / 10 ** exp), currency: str(m.currency) || undefined }
}

function claudeCredits(rl: Fields): QuotaCredits | undefined {
  const spend = fields(rl.spend)
  const extra = fields(rl.extra_usage)
  if (spend.enabled !== true && extra.is_enabled !== true) return undefined

  const spendBal = parseMoney(spend.balance)
  const spendLimit = parseMoney(spend.limit) ?? parseMoney(spend.cap)
  const spendUsed = parseMoney(spend.used)

  const extraExp = num(extra.decimal_places) ?? 2
  const scaleExtra = (v: unknown) => {
    const n = num(v)
    return n !== undefined ? round2(n / 10 ** extraExp) : undefined
  }
  const extraLimit = scaleExtra(extra.monthly_limit)
  const extraUsed = scaleExtra(extra.used_credits)
  const extraUtil = num(extra.utilization)

  const limit = spendLimit?.amount ?? extraLimit
  const used = extraUsed ?? (spendUsed && (limit !== undefined || spendUsed.amount > 0) ? spendUsed.amount : undefined)
  const usedPercent =
    extraUtil !== undefined
      ? clamp(extraUtil)
      : limit !== undefined && limit > 0 && used !== undefined
        ? clamp((used / limit) * 100)
        : spend.enabled === true && num(spend.percent) !== undefined && (limit !== undefined || (used ?? 0) > 0)
          ? clamp(num(spend.percent) as number)
          : undefined
  const limitReached = extra.spend_limit_reached === true || str(spend.severity) === 'limit_reached'
  const unit = spendBal?.currency || spendLimit?.currency || spendUsed?.currency || str(extra.currency) || 'credits'

  return {
    ...(spendBal !== undefined && { balance: spendBal.amount }),
    ...(used !== undefined && { used }),
    ...(limit !== undefined && { limit }),
    ...(usedPercent !== undefined && { usedPercent }),
    ...(limitReached && { limitReached: true }),
    unit,
  }
}

interface ParsedScope {
  id?: string
  display?: string
}

const KNOWN_SCOPED_LEGACY = [
  ['seven_day_fable', 'Fable'],
  ['seven_day_opus', 'Opus'],
  ['seven_day_sonnet', 'Sonnet'],
  ['seven_day_cowork', 'Cowork'],
  ['seven_day_oauth_apps', 'OAuth Apps'],
] as const

function scopeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
}

/** Extracts machine slug and human label from string, flat object, or nested `{ model }` scopes. */
function parseScope(raw: unknown): ParsedScope {
  if (typeof raw === 'string') {
    const text = raw.trim()
    return text ? { id: text, display: text } : {}
  }
  const obj = fields(raw)
  const nested = fields(obj.model)
  const display =
    str(obj.display_name) ||
    str(nested.display_name) ||
    str(obj.label) ||
    str(nested.label) ||
    str(obj.name) ||
    str(nested.name) ||
    str(obj.title) ||
    str(obj.slug) ||
    str(nested.slug) ||
    str(obj.key) ||
    str(obj.model) ||
    undefined
  const id =
    str(obj.slug) || str(nested.slug) || str(obj.key) || str(obj.id) || str(nested.id) || str(obj.model) || display
  return { ...(id && { id }), ...(display && { display }) }
}

function claudePercent(entry: Fields): { used?: number; precise: boolean } {
  const precise = num(entry.percent_precise) ?? num(entry.utilization_precise)
  if (precise !== undefined) return { used: precise, precise: true }
  return { used: num(entry.percent) ?? num(entry.utilization), precise: false }
}

function claudeLimitLabel(entry: Fields, scope: ParsedScope): string {
  const kind = str(entry.kind)
  const group = str(entry.group)
  if (kind === 'session' && !scope.id) return '5h'
  if (kind === 'weekly_all' && !scope.id) return '7d'
  const slug = scope.id ? scopeSlug(scope.id) : ''
  if (slug) {
    if (group === 'weekly' || kind.startsWith('weekly')) return `7d_${slug}`
    if (group === 'session' || kind.startsWith('session')) return `5h_${slug}`
    return slug
  }
  if (kind.startsWith('weekly_')) return `7d_${kind.slice('weekly_'.length)}`
  if (kind.startsWith('session_')) return `5h_${kind.slice('session_'.length)}`
  return str(entry.display_name) || str(entry.label) || str(entry.name) || kind || group
}

function claudeWindows(rl: Fields): QuotaWindow[] {
  const limits = list(rl.limits).map(fields)
  const modelScoped = list(rl.model_scoped).map(fields)
  const consumedScoped = new Set<number>()
  const unscopedWeeklyCount = limits.filter((e) => {
    const kind = str(e.kind)
    return (kind === 'weekly_scoped' || kind === 'session_scoped') && !parseScope(e.scope).id
  }).length

  const matchModelScoped = (resetsAt?: string): ParsedScope => {
    const pick = (i: number): ParsedScope => {
      consumedScoped.add(i)
      return parseScope(modelScoped[i])
    }
    if (resetsAt) {
      const idx = modelScoped.findIndex((m, i) => !consumedScoped.has(i) && isoText(m.resets_at) === resetsAt)
      if (idx >= 0) return pick(idx)
    }
    if (unscopedWeeklyCount === 1 && modelScoped.length === 1 && !consumedScoped.has(0)) return pick(0)
    const legacyHits = KNOWN_SCOPED_LEGACY.filter(([key]) => object(rl[key]))
    if (resetsAt) {
      const matched = legacyHits.find(([key]) => isoText(fields(rl[key]).resets_at) === resetsAt)
      if (matched) return { id: scopeSlug(matched[1]), display: matched[1] }
    }
    const sole = legacyHits[0]
    if (unscopedWeeklyCount === 1 && legacyHits.length === 1 && sole) {
      return { id: scopeSlug(sole[1]), display: sole[1] }
    }
    return {}
  }

  const canonical: QuotaWindow[] = []
  const seenLabels = new Set<string>()
  for (const entry of limits) {
    const { used, precise } = claudePercent(entry)
    if (used === undefined) continue
    const kind = str(entry.kind)
    const resetsAt = isoText(entry.resets_at)
    let scope = parseScope(entry.scope)
    if (!scope.id && (kind === 'weekly_scoped' || kind === 'session_scoped')) {
      const entryNamed = parseScope({
        display_name: entry.display_name,
        label: entry.label,
        name: entry.name,
        slug: entry.slug,
        model: entry.model,
      })
      scope = entryNamed.id ? entryNamed : matchModelScoped(resetsAt)
    }
    const label = claudeLimitLabel(entry, scope)
    if (!label) continue
    seenLabels.add(label)
    canonical.push(
      makeWindow(label, used, resetsAt, {
        precise,
        scope: scope.display,
        severity: str(entry.severity) || undefined,
        active: entry.is_active === true ? true : undefined,
      }),
    )
  }

  // Append any model_scoped weekly entries not already represented in limits[].
  for (const [i, item] of modelScoped.entries()) {
    if (consumedScoped.has(i)) continue
    const { used, precise } = claudePercent(item)
    const scope = parseScope(item)
    const slug = scope.id ? scopeSlug(scope.id) : ''
    if (used === undefined || !slug) continue
    const label = `7d_${slug}`
    if (seenLabels.has(label)) continue
    seenLabels.add(label)
    canonical.push(
      makeWindow(label, used, isoText(item.resets_at), {
        precise,
        scope: scope.display,
        severity: str(item.severity) || undefined,
        active: item.is_active === true ? true : undefined,
      }),
    )
  }
  if (canonical.length) return canonical

  const legacy: QuotaWindow[] = []
  for (const [key, label] of [
    ['five_hour', '5h'],
    ['seven_day', '7d'],
  ] as const) {
    const w = fields(rl[key])
    const { used, precise } = claudePercent(w)
    if (used !== undefined) legacy.push(makeWindow(label, used, isoText(w.resets_at), { precise }))
  }
  for (const [key, display] of KNOWN_SCOPED_LEGACY) {
    const w = fields(rl[key])
    const { used, precise } = claudePercent(w)
    if (used !== undefined)
      legacy.push(makeWindow(`7d_${scopeSlug(display)}`, used, isoText(w.resets_at), { precise, scope: display }))
  }
  return legacy
}

async function runClaudeQuota(command: Command, enterprise: boolean): Promise<QuotaReport | 'relaunch'> {
  let cli: Cli | undefined
  try {
    const args = [
      ...['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
      ...['--setting-sources', 'user'],
      ...(enterprise ? ['--disallowedTools', 'mcp__*'] : ['--strict-mcp-config']),
    ]
    const proc = await startCli({ command, args, cwd: tmpdir(), env: claudeEnv() })
    cli = proc
    return await new Promise<QuotaReport | 'relaunch'>((resolve) => {
      let done = false
      let expectedId = '1'
      const finish = (report: QuotaReport | 'relaunch') => {
        if (done) return
        done = true
        clearTimeout(timer)
        frames.close()
        resolve(report)
      }
      const stop = (report: QuotaReport | 'relaunch') => {
        finish(report)
        return true
      }
      const timer = setTimeout(() => finish({ ok: false, error: 'Timed out reading Claude quota.' }), PROBE_MS)
      const frames = openFrames({
        input: proc.stdout,
        output: proc.stdin,
        maxFrameBytes: 16 * 1024 * 1024,
        onFrame(frame) {
          if (frame.type !== 'control_response') return true
          const res = fields(frame.response)
          const id = str(res.request_id)
          if (id !== expectedId) return true
          if (id === '1') {
            if (res.subtype !== 'success')
              return stop({ ok: false, error: str(res.error) || 'Claude initialize failed.' })
            const account = fields(fields(res.response).account)
            if (isClaudeSignedOut(account))
              return stop({ ok: false, error: 'Claude Code is not signed in. Run claude in a terminal and sign in.' })
            const { tokenSource, apiKeySource = 'none' } = account
            if (tokenSource === 'none' && apiKeySource !== 'none')
              return stop({ ok: true, plan: 'api_key', note: 'API key billing (no subscription windows).' })
            expectedId = '2'
            frames.write({ type: 'control_request', request_id: '2', request: { subtype: 'get_usage' } })
          } else if (id === '2') {
            if (res.subtype !== 'success')
              return stop({ ok: false, error: str(res.error) || 'Claude did not return usage.' })
            const reply = fields(res.response)
            const plan = str(reply.subscription_type) || undefined
            if (reply.rate_limits_available === false)
              return stop({ ok: true, ...(plan && { plan }), note: 'No subscription rate limits reported.' })
            const rl = fields(reply.rate_limits)
            const windows = claudeWindows(rl)
            const credits = claudeCredits(rl)
            const note = credits?.limitReached
              ? 'Extra usage spend limit reached.'
              : !windows.length && !credits
                ? 'No quota windows reported.'
                : undefined
            return stop({
              ok: true,
              ...(plan && { plan }),
              windows,
              ...(credits && { credits }),
              ...(note && { note }),
            })
          }
          return true
        },
        onClose(error) {
          if (done) return
          void drainStderr(proc, error).then((stderr) => {
            if (done) return
            if (!enterprise && stderr.includes(ENTERPRISE_MCP)) return finish('relaunch')
            const detail = [error?.message ?? 'Claude connection closed.', stderr.slice(-400)]
              .filter(Boolean)
              .join('\n')
            finish({ ok: false, error: detail })
          })
        },
      })
      frames.write({ type: 'control_request', request_id: '1', request: { subtype: 'initialize' } })
    })
  } catch (error) {
    return { ok: false, error: msg(error) }
  } finally {
    await cli?.close()
  }
}

export async function claudeQuota(command: Command): Promise<QuotaReport> {
  const first = await runClaudeQuota(command, false)
  if (first !== 'relaunch') return first
  const retry = await runClaudeQuota(command, true)
  return retry === 'relaunch' ? { ok: false, error: ENTERPRISE_MCP } : retry
}

// ── Antigravity Quota & Credits ──────────────────────────────────────────────

function emptyQuotaNote(groups: Fields[], data: Fields): string | undefined {
  const seen = new Set<string>()
  const descriptions: string[] = []
  for (const group of groups) {
    const desc = str(group.description).trim()
    if (desc && !seen.has(desc)) {
      seen.add(desc)
      descriptions.push(desc)
    }
  }
  const combined = descriptions.join(' · ') || str(data.description).trim()
  if (!combined) return undefined
  return combined.length > 240 ? `${combined.slice(0, 237)}...` : combined
}

function parseAgyUsage(stdout: string): { report: QuotaReport; explicitNote?: boolean } | null {
  for (const env of parseJsonLines(stdout)) {
    if (str(env.status) === 'ERROR')
      return {
        report: { ok: false, error: str(env.error) || str(fields(env.error).message) || 'agy usage failed.' },
      }
    if (num(env.num_turns) || str(env.conversation_id)) return { report: { ok: false, error: AGY_TOO_OLD } }
    const command = fields(env.command)
    if (str(env.status) !== 'SUCCESS' || str(command.name) !== 'usage') continue

    const data = fields(command.data)
    const groups = list(data.groups).map(fields)
    const windows: QuotaWindow[] = []
    const topDenied = new Set<string>(stringList(data.denied_actions))

    for (const group of groups) {
      for (const action of stringList(group.denied_actions)) topDenied.add(action)
      for (const bucket of list(group.buckets).map(fields)) {
        if (bucket.disabled === true) continue
        const label = str(bucket.id) || str(bucket.name) || str(group.name)
        if (!label) continue
        const leftFrac = num(bucket.remaining_fraction)
        const remAmount = num(bucket.remaining_amount)
        const totalAmount = num(bucket.total_amount) ?? num(bucket.limit_amount) ?? num(bucket.max_amount)
        const bucketDenied = stringList(bucket.denied_actions)
        const severity = bucketDenied.length > 0 ? 'limit_reached' : undefined
        const resetsAt = isoText(bucket.reset_time)

        if (leftFrac !== undefined) {
          windows.push(
            makeWindow(label, (1 - leftFrac) * 100, resetsAt, {
              severity,
              ...(remAmount !== undefined && remAmount >= 0 && { remaining: remAmount }),
            }),
          )
        } else if (remAmount !== undefined && remAmount >= 0) {
          if (totalAmount !== undefined && totalAmount > 0) {
            windows.push(
              makeWindow(label, (1 - remAmount / totalAmount) * 100, resetsAt, { severity, remaining: remAmount }),
            )
          } else {
            // Without a total denominator, report the raw remaining count instead of fabricating 100% left.
            windows.push({
              label,
              remaining: remAmount,
              ...(resetsAt && { resetsAt }),
              ...(severity && { severity }),
            })
          }
        } else if (bucketDenied.length > 0) {
          windows.push(makeWindow(label, 100, resetsAt, { severity }))
        }
      }
    }

    const notes: string[] = []
    if (!windows.length) {
      const emptyNote = emptyQuotaNote(groups, data)
      if (emptyNote) notes.push(emptyNote)
    }
    if (topDenied.size > 0) notes.push(`Denied actions: ${[...topDenied].join(', ')}.`)

    const note = notes.length ? notes.join(' ') : undefined
    return {
      report: { ok: true, windows, ...(note && { note }) },
      explicitNote: note !== undefined,
    }
  }
  return null
}

type AgyCreditsResult = { ok: true; credits?: QuotaCredits } | { ok: false; error: string }

function parseAgyCredits(stdout: string): AgyCreditsResult {
  for (const env of parseJsonLines(stdout)) {
    if (num(env.num_turns) || str(env.conversation_id))
      return { ok: false, error: 'agy /credits ran a model turn instead of a zero-token command.' }
    if (str(env.status) !== 'SUCCESS') continue
    const command = fields(env.command)
    if (str(command.name) !== 'credits') continue
    const remaining = num(fields(command.data).remaining_credits)
    if (remaining === undefined || remaining < 0) continue
    return { ok: true, credits: { balance: round2(remaining), unit: 'credits' } }
  }
  return { ok: true }
}

async function agyCredits(command: Command): Promise<AgyCreditsResult> {
  try {
    const res = await runOneShot(
      command,
      ['-p', '/credits', '--output-format', 'json'],
      AGY_OPTIONAL_MS,
      MAX_AGY_BYTES,
      AGY_ENV,
    )
    // Always inspect stdout first so an errored or timed-out model turn is still caught as a contract violation.
    const parsed = parseAgyCredits(res.stdout)
    if (!parsed.ok) return parsed
    if (res.timedOut || res.code !== 0) return { ok: true }
    return parsed
  } catch {
    return { ok: true }
  }
}

type ParsedVersion = { version: [number, number, number]; prerelease: boolean }

function parseAgySemver(stdout: string): ParsedVersion | null {
  const match = /^(?:agy(?:\s+cli)?\s+)?v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/i.exec(
    stdout.trim(),
  )
  if (!match) return null
  return { version: [Number(match[1]), Number(match[2]), Number(match[3])], prerelease: Boolean(match[4]) }
}

function versionAtLeast(parsed: ParsedVersion | null, min: readonly [number, number, number]): boolean {
  if (!parsed) return false
  const [major, minor, patch] = parsed.version
  const [reqMajor, reqMinor, reqPatch] = min
  if (major !== reqMajor) return major > reqMajor
  if (minor !== reqMinor) return minor > reqMinor
  if (patch !== reqPatch) return patch > reqPatch
  return !parsed.prerelease
}

async function checkAgyVersion(command: Command): Promise<{ error: QuotaReport } | { parsed: ParsedVersion }> {
  try {
    const res = await runOneShot(command, ['--version'], AGY_VERSION_MS, 4096, AGY_ENV)
    if (res.timedOut) return { error: { ok: false, error: 'Timed out checking agy --version.' } }
    if (res.code !== 0) {
      return {
        error: {
          ok: false,
          error: res.stderr.trim() || res.stdout.trim() || `agy --version exited with code ${res.code ?? 'null'}.`,
        },
      }
    }
    const parsed = parseAgySemver(res.stdout)
    if (!parsed || !versionAtLeast(parsed, AGY_USAGE_MIN)) return { error: { ok: false, error: AGY_TOO_OLD } }
    return { parsed }
  } catch (error) {
    return { error: { ok: false, error: msg(error) } }
  }
}

async function agyPlan(command: Command): Promise<string | undefined> {
  let cli: Cli | undefined
  try {
    const env: Record<string, string | null> = { ...AGY_ENV }
    for (const key of Object.keys(process.env)) if (/^AGY_ACP_/i.test(key)) env[key] = null
    const proc = await startCli({ command, args: ['acp'], cwd: tmpdir(), env })
    cli = proc
    return await new Promise<string | undefined>((resolve) => {
      let done = false
      const finish = (plan?: string) => {
        if (done) return
        done = true
        clearTimeout(timer)
        peer.close()
        resolve(plan)
      }
      const timer = setTimeout(() => finish(), AGY_OPTIONAL_MS)
      const peer = connect({
        input: proc.stdout,
        output: proc.stdin,
        jsonrpc: true,
        maxFrameBytes: 16 * 1024 * 1024,
        onNotification: () => {},
        onRequest: (id) => peer.fail(id, { code: -32000, message: 'Unsupported during quota probe.' }),
        onClose: () => finish(),
      })
      void (async () => {
        try {
          await peer.call('initialize', {
            protocolVersion: 1,
            clientInfo: { name: 'sidelit_quota', version: VERSION },
            clientCapabilities: {},
          })
          const session = fields(await peer.call('session/new', { cwd: tmpdir(), mcpServers: [] }))
          const sessionId = str(session.sessionId)
          const tier = fields(fields(fields(session._meta).antigravity).tier)
          const plan = str(tier.name) || str(tier.id) || undefined
          if (sessionId) await peer.call('session/close', { sessionId }).catch(() => {})
          finish(plan)
        } catch {
          finish()
        }
      })()
    })
  } catch {
    return undefined
  } finally {
    await cli?.close()
  }
}

export async function agyQuota(command: Command): Promise<QuotaReport> {
  const checked = await checkAgyVersion(command)
  if ('error' in checked) return checked.error
  try {
    const [res, plan, creditsRes] = await Promise.all([
      runOneShot(command, ['usage', '--output-format', 'json'], AGY_PROBE_MS, MAX_AGY_BYTES, AGY_ENV),
      agyPlan(command),
      versionAtLeast(checked.parsed, AGY_CREDITS_MIN)
        ? agyCredits(command)
        : Promise.resolve<AgyCreditsResult>({ ok: true }),
    ])
    if (res.timedOut) return { ok: false, error: 'Timed out reading agy quota.' }
    const parsed = parseAgyUsage(res.stdout)
    const detail = res.stderr.trim().split('\n').at(-1)
    if (res.code !== 0)
      return parsed && !parsed.report.ok
        ? parsed.report
        : { ok: false, error: detail || `agy usage exited with code ${res.code ?? 'unknown'}.` }
    if (!parsed) return { ok: false, error: detail || `agy usage exited with code ${res.code ?? 'unknown'}.` }
    if (!parsed.report.ok) return parsed.report
    if (!creditsRes.ok) return { ok: false, error: creditsRes.error }
    const report: QuotaReport = {
      ...parsed.report,
      ...(plan && { plan }),
      ...(creditsRes.credits && { credits: creditsRes.credits }),
    }
    if (!report.windows?.length && !report.credits && !parsed.explicitNote) report.note = 'No quota windows reported.'
    return report
  } catch (error) {
    return { ok: false, error: msg(error) }
  }
}

// ── Fast-Path Doctor Probes (Q4) ─────────────────────────────────────────────

function parseSemver(text: string): [number, number, number] | undefined {
  const m = /(?:^|\s|\/)v?(\d+)\.(\d+)\.(\d+)/.exec(text.trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined
}

async function codexWindowsSandbox(command: Command): Promise<SandboxReadiness | null> {
  if (process.platform !== 'win32') return null
  let cli: Cli | undefined
  try {
    const proc = await startCli({ command, args: PROBE_ARGS, cwd: tmpdir() })
    cli = proc
    return await new Promise<SandboxReadiness | null>((resolve) => {
      let done = false
      const finish = (res: SandboxReadiness | null) => {
        if (done) return
        done = true
        clearTimeout(timer)
        peer.close()
        resolve(res)
      }
      const timer = setTimeout(() => finish(null), FAST_AUTH_MS)
      const peer = connect({
        input: proc.stdout,
        output: proc.stdin,
        jsonrpc: false,
        maxFrameBytes: 16 * 1024 * 1024,
        onNotification: () => {},
        onRequest: (id) => peer.fail(id, { code: -32000, message: 'Unsupported during doctor probe.' }),
        onClose: () => finish(null),
      })
      void (async () => {
        try {
          await peer.call('initialize', {
            clientInfo: { name: 'sidelit_doctor', version: VERSION },
            capabilities: { experimentalApi: true },
          })
          peer.notify('initialized')
          const raw = fields(await peer.call('windowsSandbox/readiness', undefined))
          const status = str(raw.status)
          if (status === 'ready') return finish({ status: 'ready' })
          if (status === 'notConfigured') {
            return finish({
              status: 'notConfigured',
              problem: 'Codex Windows sandbox is not configured; write-mode turns require it.',
              fix: 'Set [windows] sandbox = "unelevated" (or "elevated") in ~/.codex/config.toml, then run doctor again.',
            })
          }
          if (status === 'updateRequired') {
            return finish({
              status: 'updateRequired',
              problem: 'Codex Windows sandbox requires an update before write-mode turns can run.',
              fix: 'Update Codex CLI and refresh the Windows sandbox configuration, then run doctor again.',
            })
          }
          finish(null)
        } catch {
          finish(null)
        }
      })()
    })
  } catch {
    return null
  } finally {
    await cli?.close()
  }
}

export const codexDoctor = {
  writeBoundary: 'workspace-sandbox' as const,
  async auth(command: Command, _ver?: string): Promise<FastAuthResult> {
    try {
      const res = await runOneShot(command, ['login', 'status'], FAST_AUTH_MS, MAX_AUTH_BYTES)
      if (res.timedOut) return { status: 'fallback' }
      const text = [res.stdout, res.stderr].join('\n').trim()
      if (!text) return { status: 'fallback' }
      if (/\bnot logged in\b/i.test(text)) {
        return {
          status: 'unauthenticated',
          problem: 'Codex is not signed in.',
          fix: 'Run codex login in a terminal and sign in, then run doctor again.',
        }
      }
      if (res.code === 0 && /\blogged in\b/i.test(text)) {
        const authMethod = /chatgpt/i.test(text)
          ? 'chatgpt'
          : /api[- ]?key/i.test(text)
            ? 'api_key'
            : /bedrock/i.test(text)
              ? 'amazon_bedrock'
              : /\bgcp\b|google/i.test(text)
                ? 'gcp'
                : 'authenticated'
        return { status: 'ok', authMethod }
      }
      return { status: 'fallback' }
    } catch {
      return { status: 'fallback' }
    }
  },
  checkVersion(ver: string): string | undefined {
    const parsed = parseSemver(ver)
    if (!parsed) return undefined
    const [major, minor] = parsed
    return major === 0 && minor < 148 ? 'Update Codex CLI to version 0.148 or later.' : undefined
  },
  windowsSandbox: codexWindowsSandbox,
}

export const agyDoctor = {
  writeBoundary: 'unrestricted' as const,
  async auth(command: Command, ver?: string): Promise<FastAuthResult> {
    if (!versionAtLeast(parseAgySemver(ver ?? ''), AGY_LOGIN_STATUS_MIN)) return { status: 'fallback' }
    try {
      const res = await runOneShot(command, ['login', '--status'], FAST_AUTH_MS, MAX_AUTH_BYTES, AGY_ENV)
      if (res.timedOut) return { status: 'fallback' }
      const text = [res.stdout, res.stderr].join('\n').trim()
      if (!text) return { status: 'fallback' }
      if (/\bnot (?:signed|logged) in\b/i.test(text)) {
        return {
          status: 'unauthenticated',
          problem: 'Antigravity is not signed in.',
          fix: 'Run agy login in a terminal and sign in, then run doctor again.',
        }
      }
      if (res.code === 0 && /\b(?:signed|logged) in\b/i.test(text)) {
        const authMethod = /google\s+oauth/i.test(text)
          ? 'google_oauth'
          : /api[-_ ]?key/i.test(text)
            ? 'api_key'
            : /oauth/i.test(text)
              ? 'oauth'
              : 'authenticated'
        return { status: 'ok', authMethod }
      }
      return { status: 'fallback' }
    } catch {
      return { status: 'fallback' }
    }
  },
  checkVersion(ver: string): string | undefined {
    const parsed = parseSemver(ver)
    if (!parsed) return undefined
    const [major, minor, patch] = parsed
    if (major < 1 || (major === 1 && (minor < 5 || (minor === 5 && patch < 15))))
      return `agy ${major}.${minor}.${patch} predates 1.5.15. Update agy for reliable ACP session support.`
    return undefined
  },
}

export const claudeDoctor = {
  writeBoundary: 'auto-mode' as const,
  async auth(command: Command, _ver?: string): Promise<FastAuthResult> {
    try {
      const res = await runOneShot(command, ['auth', 'status', '--json'], FAST_AUTH_MS, MAX_AUTH_BYTES, claudeEnv())
      if (res.timedOut) return { status: 'fallback' }
      const data = parseJsonLines(res.stdout).find((entry) => typeof entry.loggedIn === 'boolean')
      if (!data) return { status: 'fallback' }
      const authMethod = str(data.authMethod) || undefined
      const planTier = str(data.planTier) || str(data.subscriptionType) || undefined
      const loginExpiresAt = isoText(data.loginExpiresAt)
      if (data.loggedIn === true) {
        if (res.code !== 0) return { status: 'fallback' }
        if (loginExpiresAt) {
          const remainingMs = Date.parse(loginExpiresAt) - Date.now()
          if (remainingMs <= 0) {
            return {
              status: 'unauthenticated',
              ...(authMethod && { authMethod }),
              ...(planTier && { planTier }),
              loginExpiresAt,
              problem: 'Claude Code login has expired.',
              fix: 'Run claude in a terminal and sign in again, then run doctor again.',
            }
          }
          if (remainingMs <= LOGIN_EXPIRY_WARN_MS) {
            const hours = Math.max(1, Math.ceil(remainingMs / 3_600_000))
            const remain = hours < 48 ? `${hours}h` : `${Math.ceil(hours / 24)}d`
            return {
              status: 'ok',
              ...(authMethod && { authMethod }),
              ...(planTier && { planTier }),
              loginExpiresAt,
              warning: `Login expires in ${remain} (${loginExpiresAt.slice(0, 10)}). Run claude to refresh your login.`,
            }
          }
        }
        return {
          status: 'ok',
          ...(authMethod && { authMethod }),
          ...(planTier && { planTier }),
          ...(loginExpiresAt && { loginExpiresAt }),
        }
      }
      const base = process.env.ANTHROPIC_BASE_URL
      const official = !base || (URL.canParse(base) && new URL(base).hostname === 'api.anthropic.com')
      const provider = str(data.apiProvider)
      if (!official || (provider && provider !== 'firstParty')) return { status: 'fallback' }
      return {
        status: 'unauthenticated',
        ...(authMethod && { authMethod }),
        ...(planTier && { planTier }),
        ...(loginExpiresAt && { loginExpiresAt }),
        problem: 'Claude Code is not signed in.',
        fix: 'Run claude in a terminal and sign in, then run doctor again.',
      }
    } catch {
      return { status: 'fallback' }
    }
  },
  checkVersion(ver: string): string | undefined {
    const parsed = parseSemver(ver)
    if (!parsed) return undefined
    const [major, minor, patch] = parsed
    const [reqMajor, reqMinor, reqPatch] = CLAUDE_MIN
    const ok =
      major > reqMajor || (major === reqMajor && (minor > reqMinor || (minor === reqMinor && patch >= reqPatch)))
    return ok ? undefined : 'This Claude Code is too old for this client. Update Claude Code to 2.1.220 or later.'
  },
}

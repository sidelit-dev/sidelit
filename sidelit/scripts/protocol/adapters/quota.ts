// Zero-token live quota probes for Codex, Antigravity, and Claude Code through their native CLI protocols.
import { tmpdir } from 'node:os'
import { openFrames, ProtocolError } from '../frames.ts'
import { type Fields, fields, list, num, str } from '../json.ts'
import { connect } from '../rpc.ts'
import { type Cli, type Command, startCli } from '../spawn.ts'
import { type QuotaCredits, type QuotaReport, type QuotaWindow, VERSION } from '../types.ts'
import { claudeEnv, ENTERPRISE_MCP, isClaudeSignedOut } from './claude-auth.ts'
import { PROBE_ARGS } from './codex.ts'

const PROBE_MS = 15_000
const AGY_PROBE_MS = 20_000
const AGY_VERSION_MS = 5_000
const DRAIN_MS = 500
const MAX_AGY_BYTES = 512 * 1024
const AGY_TOO_OLD = 'Update agy to 1.5.22 or later for zero-cost usage checks.'

async function drainStderr(proc: Cli, error?: Error): Promise<string> {
  if (!(error instanceof ProtocolError)) {
    proc.stdin.end()
    await Promise.race([proc.drained, new Promise((resolve) => setTimeout(resolve, DRAIN_MS).unref())])
  }
  return proc.stderrTail().trim()
}

const clamp = (n: number) => Math.min(100, Math.max(0, Math.round(n)))
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e))

function isoSeconds(v: unknown): string | undefined {
  const ms = typeof v === 'number' ? v * 1000 : Number.NaN
  return Number.isFinite(ms) && ms > 0 && ms <= 8.64e15 ? new Date(ms).toISOString() : undefined
}

function isoText(v: unknown): string | undefined {
  const ms = Date.parse(str(v))
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined
}

function makeWindow(label: string, used: number, resetsAt?: string): QuotaWindow {
  const usedPercent = clamp(used)
  return { label, usedPercent, leftPercent: 100 - usedPercent, ...(resetsAt && { resetsAt }) }
}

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
    ...(balance !== undefined && { balance: Math.round(Math.max(0, balance) * 100) / 100 }),
    ...(c.unlimited === true && { unlimited: true }),
    unit: 'credits',
  }
}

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
      const call = (method: string, params: unknown, onOk: (value: unknown) => void) =>
        peer.request(method, params, {
          onReply(reply) {
            if ('error' in reply) {
              const detail = reply.error.message || 'Codex RPC error.'
              if (
                method === 'account/rateLimits/read' &&
                /\bapi[- ]key\b.*(?:\brequires\b.*chatgpt|\bnot (?:available|supported)\b|\bno (?:subscription|rate[- ]?limit))|rate[- ]?limits?.*not available.*api[- ]key/i.test(
                  detail,
                ) &&
                !/invalid|incorrect|expired|revoked|missing|unauthorized|unauthenticated|sign[- ]?in|log[- ]?in|401|403/i.test(
                  detail,
                )
              )
                return finish({ ok: true, plan: 'api_key', note: 'API key billing (no subscription windows).' })
              return finish({ ok: false, error: detail })
            }
            onOk(reply.result)
          },
        })
      call(
        'initialize',
        { clientInfo: { name: 'sidelit_quota', version: VERSION }, capabilities: { experimentalApi: true } },
        () => {
          peer.notify('initialized')
          call('account/rateLimits/read', {}, (raw) => {
            const rl = fields(fields(raw).rateLimits)
            const windows: QuotaWindow[] = []
            for (const [key, fallback] of [
              ['primary', '5h'],
              ['secondary', '7d'],
            ] as const) {
              const w = fields(rl[key])
              const used = num(w.usedPercent)
              if (used !== undefined)
                windows.push(makeWindow(codexWindowLabel(w.windowDurationMins, fallback), used, isoSeconds(w.resetsAt)))
            }
            const plan = str(rl.planType) || undefined
            const credits = codexCredits(rl.credits)
            finish({
              ok: true,
              ...(plan && { plan }),
              windows,
              ...(credits && { credits }),
              ...(!windows.length && !credits && { note: 'No quota windows reported.' }),
            })
          })
        },
      )
    })
  } catch (error) {
    return { ok: false, error: msg(error) }
  } finally {
    await cli?.close()
  }
}

function claudeCredits(rl: Fields): QuotaCredits | undefined {
  const spend = fields(rl.spend)
  const extra = fields(rl.extra_usage)
  if (spend.enabled !== true && extra.is_enabled !== true) return undefined
  const bal = fields(spend.balance)
  const minor = num(bal.amount_minor)
  const exp = num(bal.exponent) ?? 2
  const balance = minor !== undefined ? Math.round((minor / 10 ** exp) * 100) / 100 : undefined
  return { ...(balance !== undefined && { balance }), unit: str(bal.currency) || str(extra.currency) || 'credits' }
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
            const windows: QuotaWindow[] = []
            for (const [key, label] of [
              ['five_hour', '5h'],
              ['seven_day', '7d'],
            ] as const) {
              const w = fields(rl[key])
              const used = num(w.utilization)
              if (used !== undefined) windows.push(makeWindow(label, used, isoText(w.resets_at)))
            }
            const credits = claudeCredits(rl)
            return stop({
              ok: true,
              ...(plan && { plan }),
              windows,
              ...(credits && { credits }),
              ...(!windows.length && !credits && { note: 'No quota windows reported.' }),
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

function parseAgyUsage(stdout: string): QuotaReport | null {
  for (const line of [stdout, ...stdout.split('\n')]) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    let raw: unknown
    try {
      raw = JSON.parse(trimmed)
    } catch {
      continue
    }
    const env = fields(raw)
    if (str(env.status) === 'ERROR')
      return { ok: false, error: str(env.error) || str(fields(env.error).message) || 'agy usage failed.' }
    if (num(env.num_turns) || str(env.conversation_id)) return { ok: false, error: AGY_TOO_OLD }
    const command = fields(env.command)
    if (str(env.status) !== 'SUCCESS' || str(command.name) !== 'usage') continue
    const windows: QuotaWindow[] = []
    for (const group of list(fields(command.data).groups).map(fields)) {
      for (const bucket of list(group.buckets).map(fields)) {
        if (bucket.disabled === true) continue
        const left = num(bucket.remaining_fraction)
        const label = str(bucket.id) || str(bucket.name) || str(group.name)
        if (!label || left === undefined) continue
        windows.push(makeWindow(label, (1 - left) * 100, isoText(bucket.reset_time)))
      }
    }
    return { ok: true, windows, ...(!windows.length && { note: 'No quota windows reported.' }) }
  }
  return null
}

function supportsAgyUsage(stdout: string): boolean {
  const match = /^(?:agy(?:\s+cli)?\s+)?v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/i.exec(
    stdout.trim(),
  )
  if (!match) return false
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])]
  return major > 1 || (major === 1 && (minor > 5 || (minor === 5 && (patch > 22 || (patch === 22 && !match[4])))))
}

async function runAgyCommand(
  command: Command,
  args: string[],
  timeoutMs: number,
  maxBytes: number,
): Promise<{ timedOut: true } | { timedOut: false; code: number | null; stdout: string; stderr: string }> {
  let cli: Cli | undefined
  let settledViaTimeout = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let onData: ((chunk: string) => void) | undefined
  try {
    const proc = await startCli({
      command,
      args,
      cwd: tmpdir(),
      env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    })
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
      return { timedOut: true }
    }
    return { timedOut: false, code: result.code, stdout, stderr: proc.stderrTail() }
  } finally {
    clearTimeout(timer)
    if (cli && onData) cli.stdout.off('data', onData)
    if (!settledViaTimeout) await cli?.close()
  }
}

async function checkAgyVersion(command: Command): Promise<QuotaReport | undefined> {
  try {
    const res = await runAgyCommand(command, ['--version'], AGY_VERSION_MS, 4096)
    if (res.timedOut) return { ok: false, error: 'Timed out checking agy --version.' }
    if (res.code !== 0) {
      return {
        ok: false,
        error: res.stderr.trim() || res.stdout.trim() || `agy --version exited with code ${res.code ?? 'null'}.`,
      }
    }
    if (!supportsAgyUsage(res.stdout)) return { ok: false, error: AGY_TOO_OLD }
    return undefined
  } catch (error) {
    return { ok: false, error: msg(error) }
  }
}

async function agyPlan(command: Command): Promise<string | undefined> {
  let cli: Cli | undefined
  try {
    const env: Record<string, string | null> = { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }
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
      const timer = setTimeout(() => finish(), AGY_PROBE_MS)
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
  const versionError = await checkAgyVersion(command)
  if (versionError) return versionError
  try {
    const [res, plan] = await Promise.all([
      runAgyCommand(command, ['usage', '--output-format', 'json'], AGY_PROBE_MS, MAX_AGY_BYTES),
      agyPlan(command),
    ])
    if (res.timedOut) return { ok: false, error: 'Timed out reading agy quota.' }
    const parsed = parseAgyUsage(res.stdout)
    const detail = res.stderr.trim().split('\n').at(-1)
    if (res.code !== 0)
      return parsed && !parsed.ok
        ? parsed
        : { ok: false, error: detail || `agy usage exited with code ${res.code ?? 'unknown'}.` }
    if (parsed) return parsed.ok && plan ? { ...parsed, plan } : parsed
    return { ok: false, error: detail || `agy usage exited with code ${res.code ?? 'unknown'}.` }
  } catch (error) {
    return { ok: false, error: msg(error) }
  }
}

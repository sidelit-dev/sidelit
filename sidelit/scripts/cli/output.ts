// Output formatting: name=value field lines, indented text blocks, JSON mode, next hints, and errors.
import { fileURLToPath } from 'node:url'
import type { Meta } from '../host/store.ts'
import type { SessionView } from '../host/view.ts'

export type Value = string | number | boolean | string[] | null | undefined
export type Pairs = [string, Value][]
export type Block = { name: string; id: string; pairs: Pairs; lines: string[] }
export type Output = { lines: (Pairs | string)[]; blocks?: Block[]; json: object; next: string; keep?: number | null }

const SIDELIT = fileURLToPath(new URL('../sidelit.mjs', import.meta.url)).replaceAll('\\', '/')
// Single quotes prevent $var expansion in POSIX shells and PowerShell when the install path contains $.
const QUOTED_SIDELIT = SIDELIT.includes('$') && !SIDELIT.includes("'") ? `'${SIDELIT}'` : `"${SIDELIT}"`
const BASE = process.env.SIDELIT_COMMAND || `node ${QUOTED_SIDELIT}`
const CODE = /^(usage|busy|auth|not_found|no_network|nested|config|error)$/

export const SESSION =
  'id agent title permission status lastTurn.n lastTurn.outcome lastTurn.kind stalled noProgressSec runningTools cleanup leftoverPid'
export const READ = `${SESSION} model effort nativeId lastTurn.detail lastTurn.hint lastTurn.tools lastTurn.usage.inputTokens lastTurn.usage.outputTokens quietSec`
const TURN_JSON =
  'lastTurn.startedAt lastTurn.endedAt lastTurn.model lastTurn.usage.cachedInputTokens lastTurn.usage.cacheWriteInputTokens lastTurn.usage.cacheWrite1hInputTokens lastTurn.usage.costUsd lastTurn.context.used lastTurn.context.size'
export const SESSION_JSON = `${SESSION} ownerKey selfKey coordinator cwd addDirs model effort requestedModel requestedEffort nativeId ${TURN_JSON} lastTurn.tools lastTurn.usage.inputTokens lastTurn.usage.outputTokens createdAt updatedAt`
export const READ_JSON = `${READ} ownerKey selfKey coordinator cwd addDirs requestedModel requestedEffort ${TURN_JSON} createdAt updatedAt`

export const cmd = (args: string) => `${BASE} ${args}`
const present = (v: Value) => v !== null && v !== undefined && v !== false
const dig = (at: unknown, key: string) => (at as Record<string, unknown> | undefined)?.[key]

export function fail(code: string, message: string, next?: string): never {
  throw Object.assign(new Error(message), { code, next })
}

export function pick(source: object, names: string): Pairs {
  return names.split(' ').map((name) => [name, name.split('.').reduce<unknown>(dig, source) as Value])
}

export function nest(pairs: Pairs): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [name, value] of pairs) {
    if (!present(value)) continue
    const keys = name.split('.')
    let at = out
    for (const key of keys.slice(0, -1)) {
      at[key] ??= {}
      at = at[key] as Record<string, unknown>
    }
    at[keys.at(-1) as string] = value
  }
  return out
}

export const single = (pairs: Pairs, next: string, keep?: number | null): Output => ({
  lines: [pairs],
  json: nest(pairs),
  next,
  keep,
})

export const sessionLines = (lines: Pairs[], next: string, extra?: object, jsonRows = lines): Output => ({
  lines,
  json: { sessions: jsonRows.map(nest), ...extra },
  next,
})

const escapeControls = (text: string) =>
  text.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, (c) =>
    c === '\t' ? c : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
const scalar = (s: string) => (/^[^\s"',=\p{Cc}]+$/u.test(s) ? s : escapeControls(JSON.stringify(s)))
const format = (v: Value) => (Array.isArray(v) ? (v.length ? v.map(scalar).join(',') : 'none') : scalar(String(v)))
const fieldLine = (pairs: Pairs) =>
  pairs
    .filter(([, v]) => present(v))
    .map(([k, v]) => `${k}=${format(v)}`)
    .join(' ')

function blockLines(b: Block): string[] {
  const head = [b.name, b.id, fieldLine(b.pairs)].filter(Boolean).join(' ')
  return [`${head}:`, ...b.lines.flatMap((l) => l.split(/\r?\n/)).map((l) => `  ${escapeControls(l)}`)]
}

const quotaKey = (label: string) =>
  label
    .trim()
    .replace(/[\s"',=\p{Cc}\p{Zl}\p{Zp}]+/gu, '_')
    .replace(/^_+|_+$/g, '') || 'window'

export function quotaLines(
  rows: {
    agent: string
    ok: boolean
    plan?: string
    workspace?: string
    windows?: { label: string; leftPercent?: number; resetsAt?: string; remaining?: number; severity?: string }[]
    credits?: {
      balance?: number
      unlimited?: boolean
      unit?: string
      used?: number
      limit?: number
      usedPercent?: number
      limitReached?: true
    }
    spendLimit?: {
      used?: number
      limit?: number
      unlimited?: boolean
      unit: string
      usedPercent?: number
      limitReached?: true
    }
    note?: string
    error?: string
  }[],
): Pairs[] {
  const at = (iso?: string) => (iso ? `@${iso.slice(0, 16)}Z` : '')
  const formatBudget = (b: {
    balance?: number
    unlimited?: boolean
    unit?: string
    used?: number
    limit?: number
    usedPercent?: number
    limitReached?: true
  }) => {
    const unit = b.unit && b.unit !== 'credits' ? b.unit : ''
    const parts: string[] = []
    if (b.balance !== undefined) parts.push(`${b.balance}${unit}`)
    if (b.used !== undefined && b.limit !== undefined) parts.push(`${b.used}/${b.limit}${unit}`)
    else if (b.limit !== undefined) parts.push(`limit:${b.limit}${unit}`)
    else if (b.used !== undefined) parts.push(`${b.used}${unit}`)
    else if (b.usedPercent !== undefined) parts.push(`${b.usedPercent}%used`)
    if (b.unlimited) parts.push('unlimited')
    if (b.limitReached) parts.push('reached')
    return parts.length ? parts.join(',') : 'enabled'
  }
  return rows.map((r): Pairs => {
    const pairs: Pairs = [
      ['agent', r.agent],
      ['ok', String(r.ok)],
      ['plan', r.plan],
      ['workspace', r.workspace],
    ]
    for (const w of r.windows ?? []) {
      const value =
        w.leftPercent !== undefined
          ? `${w.leftPercent}%left${w.remaining !== undefined ? `(${w.remaining})` : ''}`
          : w.remaining !== undefined
            ? `${w.remaining}left`
            : w.severity || 'unknown'
      pairs.push([quotaKey(w.label), `${value}${at(w.resetsAt)}`])
    }
    if (r.credits) pairs.push(['credits', formatBudget(r.credits)])
    if (r.spendLimit) pairs.push(['spendLimit', formatBudget(r.spendLimit)])
    pairs.push(['note', r.note], ['error', r.error])
    return pairs
  })
}

export function modelLines(
  rows: Array<{
    agent: string
    ok: boolean
    models?: Array<{ id: string; default?: true }>
    error?: string
  }>,
): Pairs[] {
  return rows.map((r) => {
    const def = r.models?.find((m) => m.default)?.id
    return [
      ['agent', r.agent],
      ['ok', String(r.ok)],
      ['count', r.models ? r.models.length : undefined],
      ['default', def],
      ['error', r.error],
    ]
  })
}

export function print(out: Output, json: boolean): void {
  const blocks = (out.blocks ?? []).flatMap(blockLines)
  const lines = [
    ...out.lines.map((l) => (typeof l === 'string' ? l : fieldLine(l))),
    ...blocks,
    `next: ${escapeControls(out.next)}`,
  ]
  const text = json ? JSON.stringify({ ok: true, result: { ...out.json, next: out.next } }) : lines.join('\n')
  process.stdout.write(`${text}\n`)
}

export function nextWait(views: SessionView[], any: boolean, timeout?: number): string {
  const idle = views.filter((v) => v.status === 'idle')
  const busy = views.filter((v) => v.status === 'starting' || v.status === 'running')
  const stalled = busy.filter((v) => v.stalled)
  const holdReads = !any && busy.length > 0
  const waitTargets = holdReads ? views : busy
  const suffix = `${any && busy.length > 1 ? ' --any' : ''}${timeout === undefined ? '' : ` --timeout ${timeout}`}`
  const waitBusy = busy.length ? cmd(`wait ${waitTargets.map((v) => v.id).join(' ')}${suffix}`) : ''
  const reads = holdReads ? [] : idle.map((v) => cmd(`read ${v.id}`))
  if (stalled.length) {
    const inspect = stalled.map((v) => cmd(`read ${v.id} --events`)).join(', ')
    const stop = cmd(`stop ${stalled.map((v) => v.id).join(' ')}`)
    return [...reads, `Inspect ${inspect}, continue with ${waitBusy}, or stop with ${stop}`].join(', then ')
  }
  const steps = [...reads, ...(waitBusy ? [waitBusy] : [])]
  return steps.length ? steps.join(', then ') : 'none'
}

export function nextFor(views: SessionView[], command: 'list' | 'read'): string {
  const stalled = views.find((v) => v.stalled)?.id
  if (stalled) return `Inspect with ${cmd(`read ${stalled} --events`)}, or stop it with ${cmd(`stop ${stalled}`)}`
  const busy = views.filter((v) => v.status === 'starting' || v.status === 'running').map((v) => v.id)
  if (busy.length) return cmd(`wait ${busy.join(' ')}`)
  const idle = views.find((v) => v.status === 'idle')
  if (!idle) return 'none'
  if (command !== 'read') return cmd(`read ${idle.id}`)
  const send = cmd(`send ${idle.id} --prompt-file <file>`)
  const stop = cmd(`stop ${idle.id}`)
  const fresh = cmd(`start --agent ${idle.agent} --prompt-file <file>`)
  const turn = idle.lastTurn
  if (!idle.canSend) {
    if (turn?.outcome === 'done') return `Verify the reply before acting. Start a fresh session with ${fresh}`
    if (turn?.outcome === 'error') {
      if (turn.kind === 'auth')
        return `Authentication failed (see lastTurn.detail). Run ${cmd('doctor')}, then start a fresh session with ${fresh}`
      if (turn.kind === 'quota')
        return `Quota reached (see lastTurn.detail). Wait for reset, or start a fresh session with ${fresh}`
      return `Turn failed (see lastTurn.detail). Start a fresh session with ${fresh}`
    }
    return `Turn did not complete. Inspect ${cmd(`read ${idle.id} --events`)}, or start a fresh session with ${fresh}`
  }
  if (turn?.outcome === 'done') return `Verify the reply before acting. Continue with ${send}, or end it with ${stop}`
  if (turn?.outcome === 'error') {
    if (turn.kind === 'quota')
      return `Quota reached (see lastTurn.detail). Switch model with ${cmd(`send ${idle.id} --model <m> --prompt-file <file>`)}, wait for reset, or stop with ${stop}`
    if (turn.kind === 'auth')
      return `Authentication failed (see lastTurn.detail). Run ${cmd('doctor')}, or stop with ${stop}`
    if (turn.kind === 'session_lost')
      return `Saved session was not found (see lastTurn.detail). End this session with ${stop}, then start a fresh one with ${fresh}`
    if (/usage policy|policy_violation|cybersecurity/i.test(turn.detail ?? ''))
      return `Prompt was blocked by provider policy (see lastTurn.detail). End this session with ${stop} and rephrase in a fresh session with ${fresh}`
    return `Turn failed (see lastTurn.detail). Retry with ${send}, or end it with ${stop}`
  }
  return `Turn did not complete. Inspect ${cmd(`read ${idle.id} --events`)}, continue with ${send}, or end it with ${stop}`
}

function recovery(code: string, meta: Meta | null): string {
  if (code === 'usage') return cmd('help')
  if (code === 'not_found') return cmd('list --all')
  if (code === 'no_network') return 'Run the same command again outside the sandbox'
  if (code === 'auth' || code === 'config') return cmd('doctor')
  if (!meta) return 'none'
  if (code === 'busy') return `Wait with ${cmd(`wait ${meta.id}`)}, or stop it with ${cmd(`stop ${meta.id}`)}`
  return `See details with ${cmd(`read ${meta.id}`)}`
}

export function printError(
  err: unknown,
  json: boolean,
  id: string | undefined,
  meta: Meta | null,
  status?: string,
): void {
  const e = err as { code?: unknown; message?: unknown; next?: string }
  const code = typeof e.code === 'string' && CODE.test(e.code) ? e.code : 'error'
  const message = String(e.message ?? err).replace(/\s+/g, ' ')
  const next = e.next ?? recovery(code, meta)
  const error = { code, message, next, ...(id && { id }) }
  if (json) process.stdout.write(`${JSON.stringify({ ok: false, error })}\n`)
  else {
    process.stdout.write(`${status && id ? `id=${id} status=${status}\n` : ''}next: ${escapeControls(next)}\n`)
    process.stderr.write(`error: ${code}: ${escapeControls(message)}\n`)
  }
}

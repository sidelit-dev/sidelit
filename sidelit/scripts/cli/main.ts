// Command dispatch and handlers for sidelit.mjs (start, send, wait, read, stop, list, quota, doctor, clean, version, help).
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  AGENTS,
  configPath,
  loadConfig,
  normalizeAgent,
  resolvePermission,
  resolveSelection,
  VERSION,
} from '../host/config.ts'
import * as control from '../host/control.ts'
import * as coordinator from '../host/coordinator.ts'
import * as store from '../host/store.ts'
import { type SessionView, viewOf } from '../host/view.ts'
import { type Args, int, PROMPT, parse, readPrompt, USAGE } from './args.ts'
import { launchWorker, requireNetwork, sandboxed, withLaunchLock } from './launch.ts'
import * as output from './output.ts'
import { load, look, mine, POLL_MS, read, readTurns, wait } from './watch.ts'

let json = false
let subjectId: string | undefined

const codeOf = (err: unknown) => (err as { code?: unknown } | null)?.code

export async function main(argv: string[]): Promise<void> {
  json = argv.includes('--json')
  subjectId = undefined
  let out: output.Output
  try {
    out = await run(argv)
  } catch (err) {
    process.exitCode = 1
    return report(err)
  }
  output.print(out, json)
  if (!out.keep) return
  // Keep alive while the worker runs when the host coordinator reaps background child processes.
  while (store.isPidAlive(out.keep)) await sleep(POLL_MS)
  process.exit()
}

async function run(argv: string[]): Promise<output.Output> {
  const a = parse(argv)
  json = a.flags.has('json')
  if (['start', 'send', 'stop', 'clean'].includes(a.name) && coordinator.isSubSession(process.env)) {
    const self = `You are a sidelit sub-session (${process.env[coordinator.SUB_SESSION_ENV]})`
    output.fail('nested', `${self}; sub-sessions cannot start or control other sub-sessions. Do the work yourself.`)
  }
  const reaps = coordinator.reapsLeftoverProcesses(process.env)
  const owner = coordinator.ownerOf(process.env)
  const hostCoordinator = coordinator.coordinatorOf(process.env)
  coordinator.dropCoordinatorMarkers(process.env)

  const { values, flags, args } = a
  if (a.name === 'start') return start(a, reaps, owner, hostCoordinator)
  if (a.name === 'send') return send(a, reaps)
  if (a.name === 'wait') return wait(args, flags.has('any'), int(values.timeout, 'timeout', 1, 3600), owner)
  if (a.name === 'read') {
    if (flags.has('turns')) {
      if (flags.has('full') || flags.has('events') || values.since !== undefined) {
        output.fail('usage', '--turns cannot be combined with --full, --events, or --since.')
      }
      return readTurns(args)
    }
    if (args.length > 1) output.fail('usage', `Unexpected arguments. Usage: sidelit.mjs ${USAGE.read}`)
    const since = int(values.since, 'since', 0)
    if (since !== undefined && !flags.has('events')) output.fail('usage', '--since works only with --events.')
    return read(args[0] as string, flags.has('full'), flags.has('events'), since)
  }
  if (a.name === 'stop') return stop(args)
  if (a.name === 'list') return list(a, owner)
  if (a.name === 'quota') return quota(args)
  if (a.name === 'models') return models(args)
  if (a.name === 'doctor') return doctor()
  if (a.name === 'clean') return clean(a)
  if (a.name === 'version') return output.single([['version', VERSION]], 'none')
  return help(a.topic)
}

function afterSend(
  keepRunning: boolean,
  f: Pick<SessionView, 'id' | 'agent' | 'model' | 'effort' | 'permission' | 'title'>,
): string {
  const label = f.title ? JSON.stringify(f.title) : 'the task'
  const info = `${f.agent} / ${f.model ?? 'default'}${f.effort ? `, effort=${f.effort}` : ''}, ${f.permission}, ${f.id}`
  const lead = keepRunning ? 'Leave this command running in the background, tell' : 'Tell'
  return `${lead} the user ${label} is dispatched (${info}), then run ${output.cmd(`wait ${f.id}`)}`
}

function dropIfClean(id: string, maxTurn: number): void {
  let release: (() => void) | null = null
  try {
    release = store.claimLock(id, 'launch')
    if (!release) return
    const m = store.readMeta(id)
    const alive = m && (m.turn > maxTurn || m.workerPid !== null || store.aliveLeftovers(m).length > 0)
    if (alive || (m && store.isLocked(id, 'worker'))) return
    fs.rmSync(store.sessionDir(id), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    subjectId = undefined
  } catch {
  } finally {
    release?.()
  }
}

async function ensureSent(reply: control.SendReply, stopTarget?: store.Meta, dropId?: string): Promise<void> {
  if (!reply.unsent) return
  if (stopTarget) await control.call(stopTarget, 'stop', { ifIdleTurn: reply.turn }).catch(() => {})
  if (dropId && reply.turn === 1) dropIfClean(dropId, 1)
  output.fail(reply.unsent.kind === 'auth' ? 'auth' : 'error', reply.unsent.detail ?? 'Prompt was not sent.')
}

async function start(
  a: Args,
  reaps: boolean,
  owner: string | null,
  hostCoordinator: string | null,
): Promise<output.Output> {
  const text = readPrompt(a)
  const v = a.values
  if (!v.agent) output.fail('usage', `--agent is required, one of: ${AGENTS.join(', ')}.`)
  const agent = normalizeAgent(v.agent)
  if (v.permission !== undefined) resolvePermission(v.permission)
  const cwd = path.resolve(v.cwd ?? '.')
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory())
    output.fail('usage', `--cwd ${cwd} is not an existing directory.`)
  const addDirs: string[] = []
  const seenDirs = new Set<string>()
  for (const rawDir of a.multi?.['add-dir'] ?? []) {
    if (!rawDir.trim()) output.fail('usage', '--add-dir needs a directory path.')
    const dir = path.resolve(rawDir)
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory())
      output.fail('usage', `--add-dir ${dir} is not an existing directory.`)
    if (!seenDirs.has(dir)) {
      seenDirs.add(dir)
      addDirs.push(dir)
    }
  }
  const cfg = loadConfig()
  const { model, effort } = resolveSelection(agent, v.model, v.effort, cfg)
  const permission = resolvePermission(v.permission, cfg)
  await requireNetwork()
  const at = new Date().toISOString()
  const { id } = store.createSession(agent, (id) => ({
    v: 4,
    id,
    agent,
    cwd,
    ...(addDirs.length && { addDirs }),
    title: v.title ?? null,
    owner,
    ...(hostCoordinator && { coordinator: hostCoordinator }),
    nativeId: v.resume ?? null,
    model: model ?? null,
    effort: effort ?? null,
    observed: null,
    permission,
    status: 'starting',
    turn: 0,
    lastTurn: null,
    stallAfterSec: null,
    cleanup: null,
    leftoverPid: null,
    createdAt: at,
    updatedAt: at,
    workerPid: null,
    port: null,
    token: null,
  }))
  subjectId = id
  let launched: { ready: store.Meta; reply: control.SendReply }
  try {
    launched = await withLaunchLock(id, async () => {
      const ready = await launchWorker(id)
      const reply = await control.call<control.SendReply>(ready, 'send', { text })
      return { ready, reply }
    })
  } catch (err) {
    if (codeOf(err) === 'config') dropIfClean(id, 0)
    throw err
  }
  const { ready, reply } = launched
  await ensureSent(reply, ready, id)
  const fields = { ...viewOf(load(id), null, true, Date.now()), keepRunning: reaps }
  const picked = output.pick(fields, 'id agent model effort permission cwd addDirs title nativeId status keepRunning')
  return output.single(picked, afterSend(reaps, fields), reaps ? ready.workerPid : null)
}

async function send(a: Args, reaps: boolean): Promise<output.Output> {
  const text = readPrompt(a)
  const id = a.args[0] as string
  const meta = load(id)
  subjectId = id
  const { model, effort } = a.values
  const body: control.SendBody = { text }
  if (model !== undefined || effort !== undefined) {
    const sel = resolveSelection(meta.agent, model, effort, { aliases: loadConfig().aliases })
    if (sel.model !== undefined) body.model = sel.model
    if (sel.effort !== undefined) body.effort = sel.effort
  }
  let deliveredTo: store.Meta | undefined
  const tryDeliver = async (target: store.Meta, holdsLock = false) => {
    if (!holdsLock && store.isLocked(target.id, 'launch')) return undefined
    if (!(await control.workerAlive(target))) return undefined
    if (target.status === 'starting') output.fail('busy', 'The session is starting; try again in a moment.')
    try {
      const res = await control.call<control.SendReply>(target, 'send', body)
      deliveredTo = target
      return res
    } catch (err) {
      if (codeOf(err) === 'unreachable') return undefined
      throw err
    }
  }
  let launched: store.Meta | undefined
  const reply =
    (await tryDeliver(meta, false)) ??
    (await withLaunchLock(meta.id, async () => {
      const fresh = load(id)
      const existing = await tryDeliver(fresh, true)
      if (existing) return existing
      if (fresh.turn > 0 && fresh.nativeId === null)
        output.fail(
          'error',
          `Session ${fresh.id} cannot be resumed after its worker exited.`,
          `Start a new session with ${output.cmd(`start --agent ${fresh.agent} --prompt-file <file>`)}`,
        )
      await requireNetwork()
      launched = await launchWorker(fresh.id)
      deliveredTo = launched
      return control.call<control.SendReply>(launched, 'send', body)
    }))
  await ensureSent(reply, reply.unsent?.dirty ? deliveredTo : launched)
  const after = load(id)
  const keep = reaps && launched ? launched.workerPid : null
  const fields = { ...viewOf(after, null, true, Date.now()), lastTurn: { n: reply.turn }, keepRunning: keep !== null }
  const picked = output.pick(fields, 'id agent model effort permission title status lastTurn.n keepRunning')
  return output.single(picked, afterSend(keep !== null, fields), keep)
}

async function stop(ids: string[]): Promise<output.Output> {
  const metas = ids.map(load)
  const results = await Promise.allSettled(
    metas.map(async (initial) => {
      let meta = initial
      if (store.isLocked(meta.id, 'launch')) output.fail('busy', 'The session is starting; try again in a moment.')
      if (!(await control.workerAlive(meta))) {
        if (store.isLocked(meta.id, 'launch')) output.fail('busy', 'The session is starting; try again in a moment.')
        return
      }
      if (meta.status === 'starting' && meta.port === null) {
        for (const end = Date.now() + 1_500; meta.status === 'starting' && meta.port === null && Date.now() < end; ) {
          await sleep(100)
          meta = load(meta.id)
        }
        if (meta.status === 'starting' && meta.port === null)
          output.fail('busy', 'The session is starting; try again in a moment.')
        if (!(await control.workerAlive(meta))) {
          if (store.isLocked(meta.id, 'launch')) output.fail('busy', 'The session is starting; try again in a moment.')
          return
        }
      }
      try {
        await control.call(meta, 'stop', {})
      } catch (err) {
        if (codeOf(err) === 'unreachable') {
          const after = load(meta.id)
          if (store.isLocked(meta.id, 'launch')) output.fail('busy', 'The session is starting; try again in a moment.')
          if (!(await control.workerAlive(after, true))) return
        }
        throw err
      }
    }),
  )
  const failedIndex = results.findIndex((r) => r.status === 'rejected')
  if (failedIndex !== -1) {
    subjectId = metas[failedIndex]?.id
    throw (results[failedIndex] as PromiseRejectedResult).reason
  }
  const views = await Promise.all(ids.map((id) => look(load(id))))
  const rows = views.map((v) => output.pick(v, output.SESSION))
  return output.sessionLines(rows, 'none')
}

async function list(a: Args, owner: string | null): Promise<output.Output> {
  const limit = int(a.values.limit, 'limit', 1) ?? 20
  const metas = a.flags.has('all') ? store.listMetas() : mine(owner)
  metas.sort((x, y) => y.updatedAt.localeCompare(x.updatedAt))
  const views = await Promise.all(metas.slice(0, limit).map(look))
  const rows = views.map((v) => output.pick(v, `${output.SESSION} updatedAt`))
  const jsonRows = views.map((v) => output.pick(v, output.SESSION_JSON))
  return output.sessionLines(rows, output.nextFor(views, 'list'), { total: metas.length }, jsonRows)
}

async function quota(requested: string[]): Promise<output.Output> {
  const names = [...new Set(requested.map(normalizeAgent))]
  await requireNetwork()
  const { checkQuota } = await import('../host/probes.ts')
  const rows = await checkQuota(names)
  return { lines: output.quotaLines(rows), json: { quotas: rows }, next: 'none' }
}

async function models(requested: string[]): Promise<output.Output> {
  const names = [...new Set(requested.map(normalizeAgent))]
  await requireNetwork()
  const { listModels } = await import('../host/probes.ts')
  const rows = await listModels(names)
  return { lines: output.modelLines(rows), json: { agents: rows }, next: 'none' }
}

async function doctor(): Promise<output.Output> {
  const { checkup } = await import('../host/doctor.ts')
  const checks = await checkup(await sandboxed())
  const lines = checks.map((check) => Object.entries({ ...check, ok: String(check.ok) }) as output.Pairs)
  const hasCli = checks.some((c) => c.check === 'cli' && c.ok)
  const next = (hasCli ? checks.find((c) => !c.ok && c.check !== 'cli') : undefined) ?? checks.find((c) => !c.ok)
  return { lines, json: { checks }, next: next?.fix ?? 'none' }
}

async function clean(a: Args): Promise<output.Output> {
  const { cleanSessions } = await import('../host/clean.ts')
  const res = await cleanSessions({ days: int(a.values.days, 'days', 1, 36500) ?? 30, dryRun: a.flags.has('dry-run') })
  const { days, dryRun, removed, skipped } = res
  const action = dryRun ? 'would_remove' : 'removed'
  const head = { days: String(days), dryRun: String(dryRun), removed: removed.length, skipped: skipped.length }
  const lines: output.Pairs[] = [
    output.pick(head, 'days dryRun removed skipped'),
    ...removed.map((id) => output.pick({ id, action }, 'id action')),
    ...skipped
      .filter((s) => s.reason !== 'recent')
      .map((s) => output.pick({ ...s, action: 'skipped' }, 'id action reason pid')),
  ]
  const next = skipped.some((s) => s.reason === 'unconfirmed') ? output.cmd('doctor') : 'none'
  return { lines, json: res, next }
}

function help(topic?: string): output.Output {
  if (topic && Object.hasOwn(USAGE, topic)) {
    const line = USAGE[topic] as string
    return { lines: [output.cmd(line)], json: { usage: [line] }, next: 'none' }
  }
  const usage = Object.values(USAGE)
  const lines = [
    ...usage.map(output.cmd),
    `<prompt> is ${PROMPT}. Every command accepts --json.`,
    'Permissions: write (default) or readonly. Any model name is passed through to the CLI.',
    'Defaults: vendor CLI native settings (override in ~/.sidelit/config.json).',
  ]
  try {
    const cfg = loadConfig()
    if (cfg.permission) lines.push(`Configured permission: ${cfg.permission}`)
    for (const [agent, d] of Object.entries(cfg.defaults ?? {})) {
      const parts = [d.model && `model=${d.model}`, d.effort && `effort=${d.effort}`].filter(Boolean)
      if (parts.length) lines.push(`${agent}: ${parts.join(' ')}`)
    }
    const aliases = Object.entries(cfg.aliases ?? {}).map(([short, full]) => `${short}=${full}`)
    if (aliases.length) lines.push(`Aliases: ${aliases.join(', ')}`)
    return {
      lines,
      json: {
        usage,
        configPath: configPath(),
        ...(cfg.permission && { permission: cfg.permission }),
        defaults: cfg.defaults ?? {},
        aliases: cfg.aliases ?? {},
      },
      next: 'none',
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    lines.push(`Config error: ${message}`)
    return { lines, json: { usage, configPath: configPath(), configError: message }, next: 'none' }
  }
}

async function report(err: unknown): Promise<void> {
  let meta: store.Meta | null = null
  let status: string | undefined
  try {
    meta = subjectId ? store.readMeta(subjectId) : null
    if (meta && !json) status = (await look(meta)).status
  } catch {}
  output.printError(err, json, subjectId, meta, status)
}

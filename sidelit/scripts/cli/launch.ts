// Launching a session's background worker and probing whether the caller runs inside a network-isolated sandbox.
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { claimLock, homeDir, isPidAlive, type Meta, readEvents, readMeta } from '../host/store.ts'

const WORKER = fileURLToPath(
  new URL(`../host/worker${import.meta.url.endsWith('.js') ? '.js' : '.ts'}`, import.meta.url),
)
const TASKKILL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
const READY_WAIT_MS = 75_000

const fail = (code: string, message: string) => Object.assign(new Error(message), { code })

export function sandboxed(): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.connect({ host: '192.0.2.1', port: 443 })
    const done = (answer: boolean) => {
      clearTimeout(timer)
      socket.destroy()
      resolve(answer)
    }
    const timer = setTimeout(() => done(false), 300)
    socket.once('connect', () => done(false))
    socket.once('error', (err: NodeJS.ErrnoException) => done(err.code === 'EACCES' || err.code === 'EPERM'))
  })
}

export async function requireNetwork(): Promise<void> {
  if (await sandboxed()) {
    throw fail(
      'no_network',
      'This command runs in a sandbox without network access. Run sidelit.mjs outside the sandbox and repeat the command.',
    )
  }
}

function treeOf(root: number): { pids: number[]; pgids: number[] } {
  const ps = fs.existsSync('/bin/ps') ? '/bin/ps' : '/usr/bin/ps'
  const out = spawnSync(ps, ['-A', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8' }).stdout ?? ''
  const children = new Map<number, number[]>()
  const pgidOf = new Map<number, number>()
  for (const row of out.split('\n')) {
    const [pid = 0, ppid = 0, pgid = 0] = row.trim().split(/\s+/).map(Number)
    if (!pid) continue
    if (ppid) children.set(ppid, [...(children.get(ppid) ?? []), pid])
    if (pgid) pgidOf.set(pid, pgid)
  }
  const ownPgid = pgidOf.get(process.pid)
  const pids: number[] = []
  const pgids = new Set<number>()
  for (let next = [root]; next.length; next = next.flatMap((p) => children.get(p) ?? [])) {
    for (const p of next) {
      if (p !== root) pids.push(p)
      const g = pgidOf.get(p)
      if (g && g !== ownPgid) pgids.add(g)
    }
  }
  return { pids, pgids: [...pgids] }
}

async function killWorker(pid: number): Promise<void> {
  if (process.platform === 'win32') {
    spawnSync(TASKKILL, ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    return
  }
  const initial = treeOf(pid)
  try {
    process.kill(pid, 'SIGTERM')
  } catch {}
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline && (isPidAlive(pid) || initial.pids.some((p) => isPidAlive(p)))) {
    await sleep(50)
  }
  if (!isPidAlive(pid) && initial.pids.every((p) => !isPidAlive(p))) return
  const rest = treeOf(pid)
  for (const g of new Set([pid, ...initial.pgids, ...rest.pgids])) {
    try {
      process.kill(-g, 'SIGKILL')
    } catch {}
  }
  for (const p of new Set([pid, ...initial.pids, ...rest.pids])) {
    try {
      process.kill(p, 'SIGKILL')
    } catch {}
  }
}

export async function withLaunchLock<T>(id: string, run: () => Promise<T>): Promise<T> {
  const release = claimLock(id, 'launch')
  if (!release) throw fail('busy', 'The session is starting; try again in a moment.')
  try {
    return await run()
  } finally {
    release()
  }
}

export async function launchWorker(id: string): Promise<Meta> {
  const before = readEvents(id).at(-1)?.seq ?? 0
  const child = spawn(process.execPath, [WORKER, id], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: os.tmpdir(),
    env: process.env.SIDELIT_HOME ? { ...process.env, SIDELIT_HOME: homeDir() } : process.env,
  })
  child.unref()
  let exited = false
  child.once('exit', () => {
    exited = true
  })
  child.once('error', () => {
    exited = true
  })
  const deadline = Date.now() + READY_WAIT_MS
  while (!exited && Date.now() < deadline) {
    const meta = readMeta(id)
    if (meta && meta.workerPid === child.pid && meta.status !== 'starting') return meta
    await sleep(120)
  }
  if (!exited && child.pid) await killWorker(child.pid)
  const failed = readEvents(id, before).findLast((e) => e.type === 'handshake_failed')
  if (failed) {
    const kind = String(failed.kind)
    const hint = kind === 'session_lost' ? ' Start a new session.' : ''
    const code = kind === 'auth' ? 'auth' : kind === 'config' ? 'config' : 'error'
    throw fail(code, `${String(failed.detail)}${hint}`)
  }
  if (exited) throw fail('error', `The worker of ${id} exited before it was ready. Read the session, then try again.`)
  throw fail('error', `Timed out waiting for ${id} to start (75 s).`)
}

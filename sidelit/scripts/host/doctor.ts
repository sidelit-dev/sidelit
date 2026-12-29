// Self-check: Node version, each agent CLI and sign-in, Windows sandbox readiness, network sandbox, sessions folder, and leftover processes.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { type AgentError, agents, diagnostics, resolveCommand, type Sink, VERSION } from '../protocol/index.ts'
import { AGENTS, configPath, loadConfig } from './config.ts'
import { aliveLeftovers, homeDir, listMetas } from './store.ts'

export type Check = { check: string; ok: boolean; problem?: string; fix?: string } & Record<string, unknown>

const VERSION_MS = 10_000
const VERSION_WARNING = /\b(?:predates|too old|outdated)\b/i

function version(file: string, args: string[]): Promise<string> {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.CHROME_CRASHPAD_PIPE_NAME
  return new Promise((resolve) => {
    execFile(
      file,
      [...args, '--version'],
      { cwd: os.tmpdir(), timeout: VERSION_MS, windowsHide: true, env },
      (error, stdout) => {
        resolve(error ? `unknown (${error.message.split('\n')[0]})` : stdout.trim().split('\n')[0]?.trim() || 'unknown')
      },
    )
  })
}

async function signIn(
  name: keyof typeof agents,
  command: ReturnType<typeof resolveCommand>,
): Promise<{ check: Check; versionWarning?: string }> {
  const cwd = fs.mkdtempSync(join(os.tmpdir(), 'sidelit-doctor-'))
  let session: ReturnType<ReturnType<(typeof agents)[typeof name]['create']>['open']> | undefined
  try {
    const outcome = Promise.withResolvers<AgentError | null>()
    const quiet = () => {}
    let versionWarning: string | undefined
    const sink: Sink = {
      ready: () => outcome.resolve(null),
      closed: (error) => outcome.resolve(error),
      delivered: quiet,
      event: (ev) => {
        if (ev.type === 'notice' && ev.kind === 'warning' && VERSION_WARNING.test(ev.text)) {
          versionWarning ??= ev.text.split('\n')[0]
        }
      },
      progress: quiet,
      settings: quiet,
      usage: quiet,
      context: quiet,
      turnEnd: quiet,
    }
    const client = { name: 'sidelit_doctor', version: VERSION }
    session = agents[name]
      .create(command)
      .open({ cwd, permission: 'readonly', client, scratchDir: cwd, checkSignIn: true }, sink)
    const error = await outcome.promise
    await session.close()
    session = undefined
    if (!error) return { check: { check: 'signin', agent: name, ok: true, probe: 'handshake' }, versionWarning }
    const fix =
      error.kind === 'auth'
        ? `Run ${agents[name].command} in a terminal and sign in, then run doctor again.`
        : 'Fix the reported problem, then run doctor again.'
    return {
      check: {
        check: 'signin',
        agent: name,
        ok: false,
        probe: 'handshake',
        kind: error.kind,
        problem: error.message.split('\n')[0],
        fix,
      },
      versionWarning,
    }
  } finally {
    await session?.close().catch(() => {})
    try {
      fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    } catch {}
  }
}

async function cli(name: keyof typeof agents): Promise<{ cli: Check; signIn?: Check; sandbox?: Check }> {
  try {
    const command = resolveCommand(agents[name].command)
    const probe = diagnostics[name]
    const ver = await version(command.file, command.args)
    const fast = await probe.auth(command, ver)
    let signInCheck: Check
    let versionWarning: string | undefined
    if (fast.status === 'ok') {
      signInCheck = {
        check: 'signin',
        agent: name,
        ok: true,
        probe: 'auth',
        ...(fast.authMethod && { authMethod: fast.authMethod }),
        ...(fast.planTier && { planTier: fast.planTier }),
        ...(fast.loginExpiresAt && { loginExpiresAt: fast.loginExpiresAt }),
        ...(fast.warning && { warning: fast.warning }),
      }
      versionWarning = probe.checkVersion(ver)
    } else if (fast.status === 'unauthenticated') {
      signInCheck = {
        check: 'signin',
        agent: name,
        ok: false,
        probe: 'auth',
        kind: 'auth',
        ...(fast.authMethod && { authMethod: fast.authMethod }),
        ...(fast.planTier && { planTier: fast.planTier }),
        ...(fast.loginExpiresAt && { loginExpiresAt: fast.loginExpiresAt }),
        problem: fast.problem ?? `${name} is not signed in.`,
        fix: fast.fix ?? `Run ${agents[name].command} in a terminal and sign in, then run doctor again.`,
      }
      versionWarning = probe.checkVersion(ver)
    } else {
      const full = await signIn(name, command)
      signInCheck = full.check
      versionWarning = full.versionWarning ?? probe.checkVersion(ver)
    }

    let sandboxCheck: Check | undefined
    if (process.platform === 'win32' && 'windowsSandbox' in probe) {
      const readiness = await probe.windowsSandbox(command)
      if (readiness) {
        sandboxCheck = {
          check: 'sandbox',
          agent: name,
          ok: readiness.status === 'ready',
          status: readiness.status,
          ...(readiness.problem && { problem: readiness.problem }),
          ...(readiness.fix && { fix: readiness.fix }),
        }
      }
    }

    const cliPath = command.args.at(-1) ?? command.file
    return {
      cli: versionWarning
        ? {
            check: 'cli',
            agent: name,
            ok: false,
            path: cliPath,
            version: ver,
            writeBoundary: probe.writeBoundary,
            problem: versionWarning,
            fix: `Update ${agents[name].command} to a supported version, then run doctor again.`,
          }
        : {
            check: 'cli',
            agent: name,
            ok: true,
            path: cliPath,
            version: ver,
            writeBoundary: probe.writeBoundary,
          },
      signIn: signInCheck,
      sandbox: sandboxCheck,
    }
  } catch (error) {
    return {
      cli: {
        check: 'cli',
        agent: name,
        ok: false,
        problem: (error as Error).message,
        fix: `Install the ${name} CLI and sign in to it, or leave ${name} out.`,
      },
    }
  }
}

function tryStat(p: string, follow: boolean): fs.Stats | undefined {
  try {
    return (follow ? fs.statSync : fs.lstatSync)(p, { throwIfNoEntry: false })
  } catch {
    return undefined
  }
}

function sessionsFolder(): Check {
  const dir = join(homeDir(), 'sessions')
  let probe = dir
  while (!tryStat(probe, false) && dirname(probe) !== probe) probe = dirname(probe)
  const fix = `Make ${probe} a writable folder, or set SIDELIT_HOME.`
  if (!tryStat(probe, false)) return { check: 'sessions', ok: false, dir, problem: `${probe} does not exist.`, fix }
  const stat = tryStat(probe, true)
  if (!stat) return { check: 'sessions', ok: false, dir, problem: `${probe} is a broken link.`, fix }
  if (!stat.isDirectory()) return { check: 'sessions', ok: false, dir, problem: `${probe} is a file.`, fix }
  try {
    fs.accessSync(probe, fs.constants.W_OK)
    return { check: 'sessions', ok: true, dir }
  } catch {
    return { check: 'sessions', ok: false, dir, problem: `${probe} is not writable.`, fix }
  }
}

function leftovers(): Check[] {
  const kill = (pid: number) => (process.platform === 'win32' ? `taskkill /PID ${pid} /T /F` : `kill ${pid}`)
  let metas: ReturnType<typeof listMetas>
  try {
    metas = listMetas()
  } catch (error) {
    return [
      {
        check: 'leftover',
        ok: false,
        problem: `Could not read sessions: ${(error as Error).message}`,
        fix: 'Check the sessions folder.',
      },
    ]
  }
  const left = metas.flatMap((m) => aliveLeftovers(m).map((pid) => ({ id: m.id, pid })))
  if (!left.length) return [{ check: 'leftover', ok: true }]
  return left.map(({ id, pid }) => ({
    check: 'leftover',
    id,
    pid,
    ok: false,
    problem: `Process ${pid} of ${id} was still running after close.`,
    fix: `Verify process ${pid}, then end it with ${kill(pid)}.`,
  }))
}

function checkConfig(): Check {
  const file = configPath()
  try {
    loadConfig()
    return { check: 'config', file, ok: true }
  } catch (error) {
    return {
      check: 'config',
      file,
      ok: false,
      problem: (error as Error).message,
      fix: `Fix or remove ${file}, then run doctor again.`,
    }
  }
}

export async function checkup(sandboxed: boolean): Promise<Check[]> {
  const node: Check = { check: 'node', ok: true, version: process.version, platform: process.platform }
  const config = checkConfig()
  const results = await Promise.all((AGENTS as (keyof typeof agents)[]).map(cli))
  const clis = results.map((r) => r.cli)
  const signIns = results.flatMap((r) => (r.signIn ? [r.signIn] : []))
  const sandboxes = results.flatMap((r) => (r.sandbox ? [r.sandbox] : []))
  const network: Check = sandboxed
    ? {
        check: 'network',
        ok: false,
        problem: 'This command runs in a sandbox without network access.',
        fix: 'Run sidelit.mjs outside the sandbox.',
      }
    : { check: 'network', ok: true }
  return [node, config, ...clis, ...signIns, ...sandboxes, network, sessionsFolder(), ...leftovers()]
}

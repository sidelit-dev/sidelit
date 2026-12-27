// Drives the real Codex, agy and Claude Code CLIs through sidelit.mjs as a coordinator would, and records what it prints.
// It spends the user's quota: it runs only through npm run smoke, once the user agreed.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, type TestContext, test } from 'node:test'
import { dropCoordinatorMarkers } from '../../sidelit/scripts/host/coordinator.ts'

const BOUND_MS = 10 * 60_000
const COMMAND_MS = 3 * 60_000
const PEER = join(import.meta.dirname, '..', '..', 'sidelit', 'scripts', 'sidelit.mjs')
const MARKERS = [
  'SIDELIT_SESSION',
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_THREAD_ID',
  'ANTIGRAVITY_AGENT',
  'ANTIGRAVITY_CONVERSATION_ID',
  'AI_AGENT',
]

const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sidelit-cli-smoke-')))
const home = join(root, 'home')
const project = join(root, 'project')
for (const dir of [home, project]) mkdirSync(dir)
const token = randomBytes(8).toString('hex')
const note = join(project, 'note.txt')
writeFileSync(note, `The token is on the next line.\n${token}\n`)

const env: NodeJS.ProcessEnv = { ...process.env }
dropCoordinatorMarkers(env)
for (const name of Object.keys(env)) if (MARKERS.includes(name.toUpperCase())) delete env[name]
env.SIDELIT_HOME = home

interface Printed {
  ok: boolean
  result?: Result
  error?: { code: string; message: string; next: string }
}
interface LastTurn {
  n: number
  outcome?: string
  kind?: string
  usage?: { inputTokens: number; outputTokens: number }
}
interface View {
  id: string
  status: string
  model?: string
  effort?: string
  nativeId?: string
  stalled?: true
  noProgressSec?: number
  cleanup?: string
  lastTurn?: LastTurn
}
interface Result {
  next: string
  id?: string
  status?: string
  model?: string
  effort?: string
  permission?: string
  nativeId?: string
  lastTurn?: { n: number }
  sessions?: View[]
  timedOut?: true
  notices?: { kind: string; text: string }[]
  reply?: { turn: number; chars: number; text: string }
}

const cut = (text: string, max = 120) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}...` : flat
}
const only = (result: Result, id: string) =>
  result.sessions?.find((view) => view.id === id) ?? assert.fail(`The output has no line for ${id}.`)

type Row = { agent: string; scenario: string; result: 'pass' | 'fail'; turns: string[]; usage: string[] }
const rows: Row[] = []

after(() => {
  const header = ['agent', 'scenario', 'result', 'turns (s)', 'usage in/out per turn']
  const cells = rows.map((row) => [row.agent, row.scenario, row.result, row.turns.join(' '), row.usage.join(' ')])
  const lines = [header, ...cells]
  const widths = header.map((_, i) => Math.max(...lines.map((line) => line[i]?.length ?? 0)))
  const table = lines.map((line) => line.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join(' | '))
  console.log(`\n${table.join('\n')}`)
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

class Scenario {
  readonly label: string
  readonly row: Row
  readonly started: string[] = []
  readonly #start = Date.now()

  constructor(label: string, row: Row) {
    this.label = label
    this.row = row
  }

  late(): boolean {
    return Date.now() > this.#start + BOUND_MS
  }

  log(text: string): void {
    console.log(`${`+${((Date.now() - this.#start) / 1000).toFixed(1)}s`.padStart(8)} ${this.label} ${text}`)
  }

  async peer(args: string[]): Promise<Result> {
    this.log(`> ${cut(args.join(' '), 160)}`)
    const { code, stdout, stderr } = await run(args)
    const printed = lastJson(stdout)
    if (printed?.ok && printed.result) {
      this.log(`< ${sketch(printed.result)}`)
      return printed.result
    }
    if (printed?.error) {
      const { code: error, message, next } = printed.error
      this.log(`! ${error}: ${message} | next: ${next}`)
      assert.fail(`${args[0]} failed with ${error}: ${message}`)
    }
    assert.fail(
      `${args[0]} exited ${code} without a result.\nstdout: ${cut(stdout, 2000)}\nstderr: ${cut(stderr, 2000)}`,
    )
  }

  async start(agent: string, options: string[], prompt: string): Promise<Result & { id: string }> {
    const started = await this.peer(['start', '--agent', agent, '--cwd', project, ...options, '--prompt', prompt])
    const id = started.id ?? assert.fail('start printed no id.')
    this.started.push(id)
    return { ...started, id }
  }
}

function run(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done, failed) => {
    const child = spawn(process.execPath, [PEER, ...args, '--json'], {
      cwd: project,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk
    })
    const timer = setTimeout(() => child.kill(), COMMAND_MS)
    child.on('error', failed)
    child.on('close', (code) => {
      clearTimeout(timer)
      done({ code, stdout, stderr })
    })
  })
}

function lastJson(stdout: string): Printed | undefined {
  try {
    return JSON.parse(stdout.trim().split(/\r?\n/).at(-1) ?? '')
  } catch {
    return undefined
  }
}

function sketch(r: Result): string {
  const views = (r.sessions ?? []).flatMap((view) => {
    const turn = view.lastTurn
    return [
      `${view.id} ${view.status}${turn ? ` turn ${turn.n} ${turn.outcome ?? 'open'}${turn.kind ? ` ${turn.kind}` : ''}` : ''}`,
      view.stalled && 'stalled',
      turn?.usage && `usage in/out ${turn.usage.inputTokens}/${turn.usage.outputTokens}`,
      view.cleanup && `cleanup ${view.cleanup}`,
    ]
  })
  return [
    ...views,
    r.id && `${r.id} ${r.status}`,
    r.nativeId && `nativeId ${r.nativeId}`,
    r.lastTurn && `turn ${r.lastTurn.n}`,
    r.timedOut && 'timedOut',
    ...(r.notices ?? []).map((notice) => `notice ${notice.kind}: ${cut(notice.text)}`),
    r.reply && `reply turn ${r.reply.turn}, ${r.reply.chars} chars: ${cut(r.reply.text)}`,
  ]
    .filter(Boolean)
    .join('; ')
}

async function untilIdle(s: Scenario, id: string): Promise<void> {
  const args = ['wait', id, '--timeout', '50']
  for (;;) {
    if (s.late()) assert.fail(`${id} was not idle within ${BOUND_MS / 60_000} minutes.`)
    const waited = await s.peer(args)
    if (waited.timedOut) continue
    const view = only(waited, id)
    if (view.status === 'idle') return
    assert.ok(!view.stalled, `${id} stalled: no progress for ${view.noProgressSec} s.`)
  }
}

async function finish(s: Scenario, id: string, since: number): Promise<Result> {
  await untilIdle(s, id)
  s.row.turns.push(((Date.now() - since) / 1000).toFixed(1))
  const read = await s.peer(['read', id])
  const usage = only(read, id).lastTurn?.usage
  s.row.usage.push(usage ? `${usage.inputTokens}/${usage.outputTokens}` : '-')
  return read
}

function scenario(t: TestContext, agent: string, name: string, body: (s: Scenario) => Promise<void>) {
  return t.test(name, { timeout: BOUND_MS + COMMAND_MS }, async () => {
    const row: Row = { agent, scenario: name, result: 'fail', turns: [], usage: [] }
    rows.push(row)
    const s = new Scenario(`${agent}/${name}`, row)
    try {
      await body(s)
    } finally {
      if (s.started.length) await s.peer(['stop', ...s.started])
    }
    row.result = 'pass'
  })
}

/** start, wait, read, send, wait, stop, send again on the same native session, list. */
async function readonlyPath(s: Scenario, agent: string, options: string[]): Promise<void> {
  let since = Date.now()
  const asked = `Read ${note} and reply with the token on its second line.`
  const started = await s.start(agent, ['--permission', 'readonly', ...options], asked)
  const { id } = started
  assert.equal(started.permission, 'readonly')
  const first = await finish(s, id, since)
  const turn = only(first, id).lastTurn
  assert.equal(turn?.outcome, 'done')
  assert.ok(first.reply?.text.includes(token), 'The reply does not contain the token.')
  const nativeId = only(first, id).nativeId ?? assert.fail(`${id} has no nativeId.`)
  const observedModel = only(first, id).model
  const observedEffort = only(first, id).effort
  const targetEffort = observedEffort ?? (agent === 'claude' ? 'high' : undefined)

  since = Date.now()
  const followUp = 'Which file did you read the token from? Reply with its file name only.'
  const sendArgs = [
    'send',
    id,
    ...(observedModel ? ['--model', observedModel] : []),
    ...(targetEffort ? ['--effort', targetEffort] : []),
    '--prompt',
    followUp,
  ]
  assert.equal((await s.peer(sendArgs)).lastTurn?.n, 2)
  const second = await finish(s, id, since)
  assert.equal(only(second, id).lastTurn?.outcome, 'done')
  if (observedModel) assert.equal(only(second, id).model, observedModel)
  if (targetEffort) assert.equal(only(second, id).effort, targetEffort)
  assert.equal(second.reply?.turn, 2)
  assert.match(second.reply?.text ?? '', /note\.txt/i)

  const stopped = only(await s.peer(['stop', id]), id)
  assert.equal(stopped.status, 'idle')
  assert.equal(stopped.cleanup, 'confirmed')

  since = Date.now()
  const again = 'What token did you report before? Reply with the token only.'
  assert.equal((await s.peer(['send', id, '--prompt', again])).lastTurn?.n, 3)
  const third = await finish(s, id, since)
  assert.equal(only(third, id).lastTurn?.outcome, 'done')
  assert.equal(only(third, id).nativeId, nativeId, 'The session went on under another nativeId.')
  assert.equal(third.reply?.turn, 3)
  assert.ok(third.reply?.text.includes(token), 'The resumed session did not remember the token.')

  const listed = await s.peer(['list'])
  assert.ok(
    listed.sessions?.some((view) => view.id === id && view.status === 'idle'),
    `list does not show ${id}.`,
  )
}

test('codex', async (t) => {
  await scenario(t, 'codex', 'readonly', (s) => readonlyPath(s, 'codex', []))
})

test('agy', async (t) => {
  await scenario(t, 'agy', 'readonly', (s) => readonlyPath(s, 'agy', []))
})

test('claude', async (t) => {
  await scenario(t, 'claude', 'readonly', (s) => readonlyPath(s, 'claude', []))
})

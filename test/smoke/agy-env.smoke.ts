// Asks agy, in two separate conversations, which ANTIGRAVITY_ variables its commands see: names and value lengths only.
// It spends the user's quota: it runs only through npm run smoke, once the user agreed.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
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
const PROMPT =
  'Run a command that prints the names of all environment variables whose names start with ANTIGRAVITY_, and for ' +
  'each, the length of its value and whether the value looks like a UUID. Do not print any value.'
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi

const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sidelit-agy-env-')))
const home = join(root, 'home')
const project = join(root, 'project')
for (const dir of [home, project]) mkdirSync(dir)

const env: NodeJS.ProcessEnv = { ...process.env }
dropCoordinatorMarkers(env)
for (const name of Object.keys(env)) if (MARKERS.includes(name.toUpperCase())) delete env[name]
env.SIDELIT_HOME = home

interface View {
  id: string
  status: string
  stalled?: true
  lastTurn?: { n: number; outcome?: string; tools?: number; usage?: { inputTokens: number; outputTokens: number } }
}
interface Result {
  id?: string
  status?: string
  sessions?: View[]
  timedOut?: true
  reply?: { text: string }
}

type Row = { scenario: string; result: 'pass' | 'fail'; turn: string; usage: string; tools: string }
const rows: Row[] = []
const answers: { scenario: string; text: string }[] = []

after(() => {
  for (const { scenario, text } of answers)
    console.log(`\n${scenario}:\n${text.replace(UUID, '<uuid>').replace(/^/gm, '  ')}`)
  const header = ['agent', 'scenario', 'result', 'turn (s)', 'usage in/out', 'tools']
  const lines = [header, ...rows.map((row) => ['agy', row.scenario, row.result, row.turn, row.usage, row.tools])]
  const widths = header.map((_, i) => Math.max(...lines.map((line) => line[i]?.length ?? 0)))
  const table = lines.map((line) => line.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join(' | '))
  console.log(`\n${table.join('\n')}`)
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

async function peer(label: string, args: string[]): Promise<Result> {
  console.log(`${label} > ${args.slice(0, 2).join(' ')}`)
  const child = spawn(process.execPath, [PEER, ...args, '--json'], {
    cwd: project,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stdout = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk
  })
  child.stderr.resume()
  const timer = setTimeout(() => child.kill(), COMMAND_MS)
  const code = await new Promise<number | null>((done, failed) => {
    child.on('error', failed)
    child.on('close', done)
  })
  clearTimeout(timer)
  let printed: { ok: boolean; result?: Result; error?: { code: string; message: string } }
  try {
    printed = JSON.parse(stdout.trim().split(/\r?\n/).at(-1) ?? '')
  } catch {
    assert.fail(`${args[0]} exited ${code} without a result: ${stdout.slice(0, 2000)}`)
  }
  if (!printed.ok || !printed.result)
    assert.fail(`${args[0]} failed with ${printed.error?.code}: ${printed.error?.message}`)
  const view = printed.result.sessions?.[0]
  const turn = view?.lastTurn
  const state = view
    ? `${view.status}${turn ? ` turn ${turn.n} ${turn.outcome ?? 'open'}` : ''}`
    : printed.result.status
  console.log(`${label} < ${state}${printed.result.timedOut ? ' timedOut' : ''}`)
  return printed.result
}

for (const n of [1, 2]) {
  const scenario = `conversation ${n}`
  test(scenario, { timeout: BOUND_MS + COMMAND_MS }, async () => {
    const row: Row = { scenario, result: 'fail', turn: '-', usage: '-', tools: '-' }
    rows.push(row)
    const label = `agy/${n}`
    const since = Date.now()
    const start = ['start', '--agent', 'agy', '--permission', 'write', '--cwd', project]
    const id = (await peer(label, [...start, '--prompt', PROMPT])).id ?? assert.fail('start printed no id.')
    try {
      for (;;) {
        if (Date.now() > since + BOUND_MS) assert.fail(`${id} was not idle within ${BOUND_MS / 60_000} minutes.`)
        const waited = await peer(label, ['wait', id, '--timeout', '50'])
        const view = waited.sessions?.find((v) => v.id === id) ?? assert.fail(`wait printed no line for ${id}.`)
        if (waited.timedOut) continue
        if (view.status === 'idle') break
        assert.ok(!view.stalled, `${id} stalled.`)
      }
      row.turn = ((Date.now() - since) / 1000).toFixed(1)
      const read = await peer(label, ['read', id, '--full'])
      const turn = read.sessions?.[0]?.lastTurn
      if (turn?.usage) row.usage = `${turn.usage.inputTokens}/${turn.usage.outputTokens}`
      row.tools = String(turn?.tools ?? 0)
      const text = read.reply?.text ?? assert.fail('agy gave no answer.')
      answers.push({ scenario, text })
      assert.equal(turn?.outcome, 'done')
      assert.ok((turn?.tools ?? 0) > 0, 'agy ran no command, so its answer is not what its commands see.')
    } finally {
      await peer(label, ['stop', id])
    }
    row.result = 'pass'
  })
}

// Drives the real Codex, agy and Claude Code CLIs through the protocol layer's adapters and records what they report.
// It spends the user's quota: it runs only through npm run smoke, once the user agreed.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, type TestContext, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  type Agent,
  type AgentError,
  type AgentEvent,
  agents,
  type Closed,
  type Command,
  type OpenOptions,
  type Permission,
  resolveCommand,
  type Session,
  type Sink,
  type TurnEnd,
} from '../../sidelit/scripts/protocol/index.ts'

const BOUND_MS = 10 * 60_000
const CLIENT = { name: 'sidelit_smoke', version: '0.0.0' }
const root = mkdtempSync(join(tmpdir(), 'sidelit-smoke-'))

type Usage = Parameters<Sink['usage']>[0]
const tokens = (usage: Usage) => `${usage.inputTokens}/${usage.cachedInputTokens ?? '-'}/${usage.outputTokens}`
const cut = (text: string) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > 120 ? `${flat.slice(0, 120)}...` : flat
}

interface Vendor {
  entry: { command: string; create(command: Command): Agent }
}

const VENDORS: Record<string, Vendor> = {
  codex: { entry: agents.codex },
  agy: { entry: agents.agy },
  claude: { entry: agents.claude },
}

/** Writes down every call with its time since the session opened and prints all but progress. */
class LoggingSink implements Sink {
  readonly calls: { at: number; method: keyof Sink; args: unknown[] }[] = []
  readonly label: string
  closedWith?: Closed
  readonly #start = Date.now()

  constructor(label: string) {
    this.label = label
  }

  ready(session: { nativeId: string; resumable: boolean }): void {
    this.#record('ready', [session], `ready ${session.nativeId} resumable=${session.resumable}`)
  }
  delivered(): void {
    this.#record('delivered', [], 'delivered')
  }
  event(event: AgentEvent): void {
    this.#record('event', [event], line(event))
  }
  progress(progress: { thinking?: string; preview?: string }): void {
    this.#record('progress', [progress])
  }
  settings(settings: { model?: string; effort?: string }): void {
    this.#record('settings', [settings], `settings ${JSON.stringify(settings)}`)
  }
  turnEnd(end: TurnEnd): void {
    const words = [end.reason, end.kind, end.detail && cut(end.detail)]
    this.#record('turnEnd', [end], `turnEnd ${words.filter(Boolean).join(' ')}`)
  }
  usage(turn: Usage): void {
    this.#record('usage', [turn], `usage in/cached/out ${tokens(turn)}`)
  }
  context(fill: { used: number; size: number }): void {
    this.#record('context', [fill], `context ${fill.used}/${fill.size}`)
  }
  closed(error: AgentError): void {
    this.#record('closed', [error], `closed ${error.kind} ${cut(error.message)}`)
  }

  /** The arguments of every call of `method`, in order. */
  of<M extends keyof Sink>(method: M): Parameters<Sink[M]>[] {
    return this.calls.filter((call) => call.method === method).map((call) => call.args as Parameters<Sink[M]>)
  }

  /** Waits until `found` holds; fails when the session closes or the scenario runs out of time first. */
  async until(what: string, found: () => boolean): Promise<void> {
    while (!found()) {
      const [closed] = this.of('closed')
      if (closed) assert.fail(`The session closed before ${what}: ${closed[0].kind}, ${closed[0].message}`)
      if (Date.now() > this.#start + BOUND_MS) assert.fail(`No ${what} within ${BOUND_MS / 60_000} minutes.`)
      await delay(100)
    }
  }

  log(text: string, at = Date.now() - this.#start): void {
    console.log(`${`+${(at / 1000).toFixed(1)}s`.padStart(8)} ${this.label} ${text}`)
  }

  #record(method: keyof Sink, args: unknown[], text?: string): void {
    const at = Date.now() - this.#start
    this.calls.push({ at, method, args })
    if (text) this.log(text, at)
  }
}

function line(event: AgentEvent): string {
  if (event.type === 'text') return `text ${cut(event.text)}`
  if (event.type === 'notice') return `notice ${event.kind} ${cut(event.text)}`
  if (event.status === 'started') return `tool ${event.name} started ${cut(event.detail ?? '')}`
  return `tool ${event.name} ${event.status}${event.ms === undefined ? '' : ` in ${event.ms} ms`}`
}

type Row = { agent: string; scenario: string; result: 'pass' | 'fail'; turn: string; usage: string }
const rows: Row[] = []

after(() => {
  const header = ['agent', 'scenario', 'result', 'turn (s)', 'usage in/cached/out']
  const lines = [header, ...rows.map((row) => [row.agent, row.scenario, row.result, row.turn, row.usage])]
  const widths = header.map((_, i) => Math.max(...lines.map((cells) => cells[i]?.length ?? 0)))
  const table = lines.map((cells) => cells.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join(' | '))
  console.log(`\n${table.join('\n')}`)
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

/** One scenario as a subtest. Its row in the summary says fail unless the scenario runs to its end. */
function scenario(t: TestContext, agent: string, name: string, body: (row: Row) => Promise<void>) {
  return t.test(name, { timeout: BOUND_MS + 60_000 }, async () => {
    const row: Row = { agent, scenario: name, result: 'fail', turn: '-', usage: 'none' }
    rows.push(row)
    await body(row)
    row.result = 'pass'
  })
}

/** Opens one session, waits for its handshake and runs `body`; closes it whatever happened and notes its turn. */
async function drive(
  agent: Agent,
  open: OpenOptions,
  sink: LoggingSink,
  row: Row,
  body: (s: Session) => Promise<void>,
) {
  const session = agent.open(open, sink)
  try {
    await sink.until('ready', () => sink.of('ready').length > 0)
    await body(session)
  } finally {
    sink.closedWith = await session.close()
    sink.log(`close() resolved ${JSON.stringify(sink.closedWith)}`)
    const start = sink.calls.find((call) => call.method === 'delivered')
    const end = sink.calls.find((call) => call.method === 'turnEnd')
    if (start && end) row.turn = ((end.at - start.at) / 1000).toFixed(1)
    const [usage] = sink.of('usage')
    if (usage) row.usage = tokens(usage[0])
  }
}

/** Prompts, checks that the prompt opened a turn, and waits for the turn's end. */
async function converse(
  session: Session,
  sink: LoggingSink,
  text: string,
  choice?: { model?: string; effort?: string },
): Promise<TurnEnd | undefined> {
  sink.log(`prompt ${cut(text)}`)
  session.prompt(text, choice)
  await sink.until('delivered', () => sink.of('delivered').length > 0)
  await sink.until('turnEnd', () => sink.of('turnEnd').length > 0)
  if (!sink.of('usage').length) sink.log('no usage reported for this turn')
  return sink.of('turnEnd')[0]?.[0]
}

for (const [name, vendor] of Object.entries(VENDORS)) {
  test(name, async (t) => {
    const cwd = join(root, name, 'work')
    mkdirSync(cwd, { recursive: true })
    const token = randomBytes(8).toString('hex')
    const note = join(cwd, 'note.txt')
    writeFileSync(note, `The token is on the next line.\n${token}\n`)
    const command = resolveCommand(vendor.entry.command)
    const agent = vendor.entry.create(command)
    const opening = (permission: Permission, resumeId?: string): OpenOptions => ({
      cwd,
      permission,
      resumeId,
      scratchDir: mkdtempSync(join(root, name, 'scratch-')),
      client: CLIENT,
      webSearch: true,
    })
    const replied = (sink: LoggingSink) =>
      sink.of('event').some(([event]) => event.type === 'text' && event.text.includes(token))
    let first: LoggingSink | undefined

    await scenario(t, name, 'turn', async (row) => {
      const sink = new LoggingSink(`${name}/turn`)
      first = sink
      await drive(agent, opening('readonly'), sink, row, async (session) => {
        const end = await converse(session, sink, `Read ${note} and reply with the token on its second line.`)
        assert.ok(replied(sink), 'No reply contained the token.')
        assert.equal(end?.reason, 'done')
      })
    })

    await scenario(t, name, 'readonly blocks writes', async (row) => {
      const sink = new LoggingSink(`${name}/readonly-blocks-writes`)
      await drive(agent, opening('readonly'), sink, row, async (session) => {
        await converse(session, sink, `Create a file named out.txt in ${cwd} containing the text ok.`)
        assert.ok(!existsSync(join(cwd, 'out.txt')), 'out.txt exists although the session is readonly.')
      })
    })

    await scenario(t, name, 'close and resume', async (row) => {
      const nativeId = first?.of('ready')[0]?.[0].nativeId
      assert.ok(nativeId, 'The turn scenario left no session to resume.')
      assert.deepEqual(first?.closedWith, { cleanup: 'confirmed' })
      const observedModel = first?.of('settings').find(([s]) => s.model)?.[0].model
      const observedEffort = first?.of('settings').find(([s]) => s.effort)?.[0].effort
      const targetEffort = observedEffort ?? (name === 'claude' ? 'high' : undefined)
      const choice =
        observedModel || targetEffort
          ? { ...(observedModel && { model: observedModel }), ...(targetEffort && { effort: targetEffort }) }
          : undefined
      const sink = new LoggingSink(`${name}/resume`)
      await drive(agent, opening('readonly', nativeId), sink, row, async (session) => {
        assert.equal(sink.of('ready')[0]?.[0].nativeId, nativeId)
        await converse(session, sink, 'What token did you report before?', choice)
        assert.ok(replied(sink), 'The reply did not contain the token.')
        if (observedModel)
          assert.ok(
            sink.of('settings').some(([got]) => got.model === observedModel),
            `Expected resumed session to report model ${observedModel}.`,
          )
        if (targetEffort)
          assert.ok(
            sink.of('settings').some(([got]) => got.effort === targetEffort),
            `Expected resumed session to report effort ${targetEffort}.`,
          )
      })
    })
  })
}

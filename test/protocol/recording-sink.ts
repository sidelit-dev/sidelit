// A Sink that writes down what an adapter reports, and one session of that adapter on fixtures/scripted-cli.mjs.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Command } from '../../sidelit/scripts/protocol/spawn.ts'
import type { Agent, Closed, OpenOptions, Sink } from '../../sidelit/scripts/protocol/types.ts'

type Call = { [M in keyof Sink]: [M, ...Parameters<Sink[M]>] }[keyof Sink]

function line(call: Call): string | undefined {
  if (call[0] === 'ready') return 'ready'
  if (call[0] === 'delivered') return 'delivered'
  if (call[0] === 'closed') return `closed ${call[1].kind}`
  if (call[0] === 'turnEnd') return `end ${[call[1].reason, call[1].kind].filter(Boolean).join('/')}`
  if (call[0] === 'event') {
    const [, event] = call
    if (event.type === 'text') return `text ${event.text.trim()}`
    return event.type === 'tool' ? `tool ${event.key} ${event.status}` : `notice ${event.kind}`
  }
}

export class RecordingSink implements Sink {
  readonly calls: Call[] = []

  ready = this.#recorder('ready')
  delivered = this.#recorder('delivered')
  event = this.#recorder('event')
  progress = this.#recorder('progress')
  settings = this.#recorder('settings')
  usage = this.#recorder('usage')
  context = this.#recorder('context')
  turnEnd = this.#recorder('turnEnd')
  closed = this.#recorder('closed')

  #recorder<M extends keyof Sink>(method: M): (...args: Parameters<Sink[M]>) => void {
    return (...args) => void this.calls.push([method, ...args] as unknown as Call)
  }

  /** One line per call, in order, without `progress`, `settings`, and `usage`: those may come at any time. */
  get trace(): string[] {
    return this.calls.flatMap((call) => line(call) ?? [])
  }

  /** The first argument of every call of `method`. */
  of<M extends keyof Sink>(method: M): Parameters<Sink[M]>[0][] {
    return this.calls.filter((call) => call[0] === method).map((call) => call[1]) as Parameters<Sink[M]>[0][]
  }

  /** Waits for a condition, or for the `count`th line of the trace that starts with this text. */
  async until(wanted: string | (() => boolean), count = 1, name = String(wanted)): Promise<void> {
    const told = () => this.trace.filter((each) => each.startsWith(String(wanted))).length >= count
    const found = typeof wanted === 'string' ? told : wanted
    for (let rounds = 800; !found(); rounds--) {
      if (rounds < 0) assert.fail(`Never saw ${name}. The sink got:\n${this.trace.join('\n')}`)
      // Nothing comes after closed(), but the CLI's log may be a moment behind.
      if (this.of('closed').length > 0) rounds = Math.min(rounds, 20)
      await delay(10)
    }
  }

  /** What types.ts asks of every adapter, whatever the script. */
  verify(): void {
    const seen = new Set<string>()
    let open = false
    for (const [index, call] of this.calls.entries()) {
      const at = `at "${line(call)}", line ${this.trace.indexOf(line(call) ?? '') + 1} of:\n${this.trace.join('\n')}`
      const once = (what: string) => assert.ok(!seen.has(what) && seen.add(what), `${what} came twice, ${at}`)
      if (call[0] === 'delivered') {
        assert.ok(!open, `a turn is already open: ${at}`)
        open = true
      } else if (call[0] === 'event' && call[1].type === 'tool') {
        once(`${call[1].status === 'started' ? 'start' : 'end'} of ${call[1].key}`)
      } else if (call[0] === 'turnEnd') {
        assert.ok(open, `no turn was open ${at}`)
        assert.equal(
          call[1].kind !== undefined,
          call[1].reason === 'error',
          `errors, and only they, have a kind: ${at}`,
        )
        open = false
      }
      if (call[0] === 'closed') assert.equal(index, this.calls.length - 1, `more calls came after closed() ${at}`)
    }
  }
}

// ── The CLI. Its fixture explains what a script is. ─────────────────────────

export interface Frame {
  id?: string | number
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: unknown
}
type Step = number | (Frame | string | { fill: number })[]
export interface Rule {
  on: Frame
  as?: string
  write?: Step[]
  exit?: number
}

/** What the CLI writes when it gets a frame like `what`, or one with that method. */
export const on = (what: string | Frame, ...write: Step[]): Rule => ({
  on: typeof what === 'string' ? { method: what } : what,
  write,
})
export const reply = (result: unknown, id = '$id'): Frame => ({ id, result })
export const refuse = (message: string, code = -32600, data?: unknown): Frame => {
  return { id: '$id', error: { code, message, data } }
}

export type Rig = ReturnType<typeof open>
export function open(
  t: TestContext,
  create: (command: Command) => Agent,
  script: { rules: Rule[]; jsonrpc?: boolean; version?: string; env?: string[] },
  options: Partial<OpenOptions> = {},
) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'sidelit-adapter-')))
  const cwd = join(dir, 'project')
  const scratchDir = join(dir, 'scratch')
  const log = join(dir, 'log.jsonl')
  for (const path of [cwd, scratchDir]) mkdirSync(path)
  writeFileSync(join(dir, 'script.json'), JSON.stringify({ log, env: [], ...script }))

  const sink = new RecordingSink()
  const cli = join(import.meta.dirname, 'fixtures', 'scripted-cli.mjs')
  const agent = create({ file: process.execPath, args: [cli, join(dir, 'script.json')] })
  const session = agent.open(
    { cwd, scratchDir, permission: 'readonly', client: { name: 'test', version: '0.0.0' }, ...options },
    sink,
  )
  assert.equal(sink.calls.length, 0, 'open() returns before any call on the sink')

  // The last line may still be in the middle of being written.
  const entries = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').slice(0, -1) : [])
  /** How the CLI was started; undefined when it was not. */
  const launch = (): { args: string[]; cwd: string; env: Record<string, string> } | undefined =>
    entries().map((entry) => JSON.parse(entry))[0]
  /** What the CLI received: everything, or the frames with this method, or the replies to the request with this id. */
  const frames = (key?: string | number): Frame[] => {
    const all: Frame[] = entries().map((entry) => JSON.parse(entry))
    return all.slice(1).filter((frame) => key === undefined || (frame.method ?? frame.id) === key)
  }
  const sent = async (key: string | number): Promise<Frame> => {
    await sink.until(() => frames(key).length > 0, 1, `the CLI receive ${key}`)
    return frames(key)[0] ?? assert.fail()
  }
  const close = (): Promise<Closed> => session.close()
  t.after(async () => {
    await close()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    sink.verify()
  })
  return { sink, session, cwd, scratchDir, launch, frames, sent, close }
}

// Session state machine: handshake, one-turn-at-a-time send, turn outcomes, stop/close, live progress, storage errors.
import assert from 'node:assert/strict'
import fs, { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { after, type TestContext, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { SessionHandle } from '../../sidelit/scripts/host/session.ts'
import type { Live, Meta } from '../../sidelit/scripts/host/store.ts'
import type { SessionView } from '../../sidelit/scripts/host/view.ts'
import { acp } from '../../sidelit/scripts/protocol/adapters/acp.ts'
import { AgentError, agents, MAX_TEXT_CHARS, type Sink, VERSION } from '../../sidelit/scripts/protocol/index.ts'
import { isolatedHome } from '../helpers/cli.ts'
import { FakeAgent } from './fake-agent.ts'

const userHome = mkdtempSync(join(tmpdir(), 'sidelit-user-'))
process.env.USERPROFILE = userHome
process.env.HOME = userHome
after(() => rmSync(userHome, { recursive: true, force: true }))
const store = await import('../../sidelit/scripts/host/store.ts')
const { SessionError, startSession } = await import('../../sidelit/scripts/host/session.ts')
const { viewOf } = await import('../../sidelit/scripts/host/view.ts')

type SendBody = Parameters<SessionHandle['send']>[0]
interface Run {
  fake: FakeAgent
  handle: SessionHandle
  readonly sink: Sink
}

const ID = 'fake-0000aaaa'
const options = { timeout: 10_000 }

const meta = (): Meta => store.readMeta(ID) ?? assert.fail('meta.json is missing')
const events = (type?: string) => store.readEvents(ID).filter((event) => type === undefined || event.type === type)

function makeMeta(cwd: string, overrides: Partial<Meta> = {}): Meta {
  const now = new Date().toISOString()
  const turn = overrides.turn ?? 0
  return {
    v: 4,
    id: ID,
    agent: 'fake',
    cwd,
    title: null,
    owner: null,
    nativeId: null,
    model: 'model-a',
    effort: 'high',
    observed: null,
    permission: 'readonly',
    status: 'starting',
    turn,
    lastTurn: turn > 0 ? { n: turn, outcome: 'done', startedAt: now, endedAt: now, tools: 0 } : null,
    stallAfterSec: null,
    cleanup: null,
    leftoverPid: null,
    createdAt: now,
    updatedAt: now,
    workerPid: null,
    port: null,
    token: null,
    ...overrides,
  }
}

function folder(t: TestContext, overrides: Partial<Meta> = {}) {
  const { home, onCleanup } = isolatedHome(t, 'sidelit-session-')
  mkdirSync(store.sessionDir(ID), { recursive: true })
  store.writeMeta(makeMeta(home, overrides))
  const runs: { run: Run; ended: boolean }[] = []
  onCleanup(async () => {
    for (const each of runs.reverse()) {
      each.run.fake.release({ cleanup: 'confirmed' })
      if (!each.ended) await each.run.handle.stop().catch(() => {})
    }
  })

  async function launch(fake = new FakeAgent()): Promise<Run> {
    const marked: Meta = { ...meta(), status: 'starting', workerPid: process.pid, port: 1, token: 'token' }
    store.writeMeta(marked)
    const handle = startSession({ agent: fake, meta: marked, scratchDir: store.sessionDir(ID) })
    handle.ready.catch(() => {})
    const each = {
      run: {
        fake,
        handle,
        get sink() {
          return fake.sink
        },
      },
      ended: false,
    }
    runs.push(each)
    handle.ended.then(
      () => (each.ended = true),
      () => (each.ended = true),
    )
    await until(() => fake.options !== undefined, 'startSession open the agent')
    return each.run
  }

  async function ready(fake?: FakeAgent): Promise<Run> {
    const run = await launch(fake)
    run.sink.ready({ nativeId: 'native-1', resumable: true })
    await run.handle.ready
    return run
  }

  return { home, launch, ready }
}

async function until(done: () => boolean, what: string, ms = 2000): Promise<void> {
  for (const end = Date.now() + ms; !done(); await delay(2)) if (Date.now() > end) assert.fail(`Never saw ${what}.`)
}

async function openTurn(run: Run, body: Partial<SendBody> = {}) {
  const count = run.fake.prompts.length
  const sending = run.handle.send({ text: 'Do the task.', ...body })
  sending.catch(() => {})
  await until(() => run.fake.prompts.length > count, 'prompt()')
  const prompt = run.fake.prompts[count] ?? assert.fail()
  run.sink.delivered()
  return { prompt, reply: await sending }
}

function fails(code: string, message?: string | RegExp) {
  return (error: unknown) => {
    assert.ok(error instanceof SessionError, `Expected a SessionError, got ${error}`)
    assert.equal(error.code, code)
    if (typeof message === 'string') assert.equal(error.message, message)
    else if (message) assert.match(error.message, message)
    return true
  }
}

function journal(t: TestContext, trace: string[]): void {
  const rename = fs.renameSync
  const append = fs.appendFileSync
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to)
    const file = basename(String(to))
    if (file !== 'meta.json') return void trace.push(file)
    const written = JSON.parse(fs.readFileSync(to, 'utf8')) as Meta
    trace.push(`meta ${written.status} ${written.turn}`)
  })
  t.mock.method(
    fs,
    'appendFileSync',
    (file: fs.PathOrFileDescriptor, data: string | Uint8Array, choice?: fs.WriteFileOptions) => {
      append(file, data, choice)
      if (!String(file).endsWith('events.jsonl')) return
      const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8')
      for (const line of text.split('\n').filter(Boolean)) trace.push(`event ${JSON.parse(line).type}`)
    },
  )
}

function assertOrder(trace: string[], ...wanted: string[]): void {
  const at = wanted.map((entry) => trace.indexOf(entry))
  const ordered = at.every((index, i) => index >= 0 && (i === 0 || index > (at[i - 1] ?? Number.POSITIVE_INFINITY)))
  assert.ok(ordered, `Wanted, in this order: ${wanted.join(', ')}. Got:\n${trace.join('\n')}`)
}

// ── Handshake & Turns ───────────────────────────────────────────────────────

test('ready records the native id and makes the session idle', options, async (t) => {
  const { launch } = folder(t, { nativeId: 'native-0', title: '[ShortVideo] Review' })
  const run = await launch()
  const opened = run.fake.options ?? assert.fail()
  assert.deepEqual(
    [opened.cwd, opened.permission, opened.resumeId, opened.title, opened.client, opened.webSearch, opened.scratchDir],
    [
      meta().cwd,
      'readonly',
      'native-0',
      '[ShortVideo] Review',
      { name: 'sidelit_skill', version: VERSION },
      true,
      store.sessionDir(ID),
    ],
  )

  run.sink.ready({ nativeId: 'native-1', resumable: true })
  assert.partialDeepStrictEqual(meta(), { nativeId: 'native-1', status: 'idle' })
  await run.handle.ready
})

test('send on idle writes meta, input, then prompts verbatim with model and effort', options, async (t) => {
  const run = await folder(t).ready()
  journal(t, run.fake.trace)
  const from = run.fake.trace.length
  const first = await openTurn(run, { text: 'Review a.ts.' })
  assertOrder(run.fake.trace.slice(from), 'meta running 1', 'event input', 'prompt')
  assert.equal(first.prompt.text, 'Review a.ts.')
  assert.deepEqual(first.prompt.options, { model: 'model-a', effort: 'high' })
  assert.deepEqual(first.reply, { turn: 1 })
  assert.partialDeepStrictEqual(meta(), { status: 'running', turn: 1, lastTurn: { n: 1, tools: 0 } })
  assert.equal(meta().lastTurn?.outcome, undefined)
  assert.partialDeepStrictEqual(events('input')[0], { turn: 1, text: 'Review a.ts.' })

  run.sink.event({ type: 'text', text: 'Reviewed.' })
  run.sink.turnEnd({ reason: 'done' })
  const second = await openTurn(run, { text: 'Now b.ts.', model: 'model-b', effort: 'low' })
  assert.equal(second.prompt.text, 'Now b.ts.')
  assert.deepEqual(second.prompt.options, { model: 'model-b', effort: 'low' })
  assert.deepEqual(second.reply, { turn: 2 })
  assert.partialDeepStrictEqual(meta(), { turn: 2, model: 'model-b', effort: 'low' })
})

test(
  'a done turn writes its last non-blank reply, then meta, then turn_end, truncating over MAX_TEXT_CHARS',
  options,
  async (t) => {
    const run = await folder(t).ready()
    journal(t, run.fake.trace)
    await openTurn(run)
    run.sink.event({ type: 'text', text: 'Looking at the module.' })
    run.sink.event({ type: 'text', text: 'Final answer: 42.' })
    run.sink.event({ type: 'text', text: ' \n ' })
    const from = run.fake.trace.length
    run.sink.turnEnd({ reason: 'done' })
    assertOrder(run.fake.trace.slice(from), 'reply-1.md', 'meta idle 1', 'event turn_end')
    assert.equal(store.readReply(ID, 'reply-1.md'), 'Final answer: 42.')
    assert.partialDeepStrictEqual(meta(), { status: 'idle', lastTurn: { n: 1, outcome: 'done' } })
    assert.equal('replyFile' in (meta().lastTurn ?? {}), false)
    assert.equal('replyChars' in (meta().lastTurn ?? {}), false)
    assert.partialDeepStrictEqual(events('turn_end')[0], { turn: 1, outcome: 'done' })

    await openTurn(run)
    run.sink.event({ type: 'text', text: 'x'.repeat(MAX_TEXT_CHARS + 10) })
    run.sink.turnEnd({ reason: 'done' })
    const truncated = store.readReply(ID, 'reply-2.md')
    assert.equal(truncated, `${'x'.repeat(MAX_TEXT_CHARS - 19)}\n[Reply truncated.]`)
    assert.equal(truncated?.length, MAX_TEXT_CHARS)
    assert.equal('replyFile' in (meta().lastTurn ?? {}), false)
    assert.equal('replyChars' in (meta().lastTurn ?? {}), false)
  },
)

test(
  'a done turn without a reply ends as an error; an error turnEnd keeps kind, detail and hint',
  options,
  async (t) => {
    const run = await folder(t).ready()
    await openTurn(run)
    run.sink.event({ type: 'text', text: '  \n ' })
    run.sink.turnEnd({ reason: 'done', hint: 'Ask again with a narrower task.' })
    assert.partialDeepStrictEqual(meta().lastTurn, {
      n: 1,
      outcome: 'error',
      kind: 'other',
      detail: 'The turn ended without a reply.',
      hint: 'Ask again with a narrower task.',
    })
    assert.equal(store.readReply(ID, 'reply-1.md'), null)

    await openTurn(run)
    run.sink.turnEnd({ reason: 'done', detail: 'The model returned nothing.' })
    assert.partialDeepStrictEqual(meta().lastTurn, {
      n: 2,
      outcome: 'error',
      kind: 'other',
      detail: 'The model returned nothing.',
    })

    await openTurn(run)
    run.sink.turnEnd({ reason: 'error', kind: 'quota', detail: 'Out of credits.', hint: 'Wait for reset.' })
    assert.partialDeepStrictEqual(meta().lastTurn, {
      n: 3,
      outcome: 'error',
      kind: 'quota',
      detail: 'Out of credits.',
      hint: 'Wait for reset.',
    })
    assert.deepEqual(
      events('turn_end').map((e) => [e.turn, e.outcome, e.kind]),
      [
        [1, 'error', 'other'],
        [2, 'error', 'other'],
        [3, 'error', 'quota'],
      ],
    )
  },
)

test(
  'send enforces one turn at a time and fails with busy while starting, undelivered, running, or stopping',
  options,
  async (t) => {
    const { launch } = folder(t)
    const run = await launch(new FakeAgent({ closed: 'held' }))
    await assert.rejects(run.handle.send({ text: 'early' }), fails('busy'))

    run.sink.ready({ nativeId: 'native-1', resumable: true })
    await run.handle.ready
    const sending = run.handle.send({ text: 'first' })
    await until(() => run.fake.prompts.length === 1, 'prompt()')
    await assert.rejects(run.handle.send({ text: 'undelivered' }), fails('busy'))
    run.sink.delivered()
    await sending

    await assert.rejects(run.handle.send({ text: 'mid-turn' }), fails('busy'))
    const stopping = run.handle.stop()
    await assert.rejects(run.handle.send({ text: 'while stopping' }), fails('busy'))
    run.fake.release({ cleanup: 'confirmed' })
    await stopping
    await assert.rejects(run.handle.send({ text: 'after end' }), fails('busy'))
    assert.equal(events('input').length, 1, 'rejected sends write no input events')
  },
)

// ── Stop and Closed ─────────────────────────────────────────────────────────

test(
  'stop closes the agent once, ends an open turn as stopped, and records cleanup and leftoverPid',
  options,
  async (t) => {
    const { ready } = folder(t)
    const run = await ready(new FakeAgent({ closed: 'held' }))
    await openTurn(run)
    const stopping = run.handle.stop()
    await until(() => run.fake.closes > 0, 'close()')
    run.sink.turnEnd({ reason: 'error', detail: 'The turn was interrupted.' })
    const twice = run.handle.stop()
    const gonePid = (() => {
      for (let pid = 4_000_000; pid > 100_000; pid -= 137) if (!store.isPidAlive(pid)) return pid
      return 999_999
    })()
    run.fake.release({ cleanup: 'unconfirmed', root: 'alive', rootPid: gonePid })
    await Promise.all([stopping, twice])
    await run.handle.ended
    assert.equal(run.fake.closes, 1)
    assert.equal(events('turn_end').length, 1)
    assert.partialDeepStrictEqual(events('turn_end')[0], {
      turn: 1,
      outcome: 'stopped',
      detail: 'The turn was interrupted.',
    })
    assert.partialDeepStrictEqual(meta(), {
      status: 'idle',
      cleanup: 'unconfirmed',
      leftoverPid: gonePid,
      workerPid: null,
      port: null,
      token: null,
      lastTurn: { n: 1, outcome: 'stopped' },
    })

    // Without a turnEnd from the agent, stop writes the one turn_end itself.
    const quiet = await ready(new FakeAgent({ closed: { cleanup: 'unconfirmed', root: 'exited' } }))
    await openTurn(quiet)
    await quiet.handle.stop()
    assert.partialDeepStrictEqual(meta(), {
      cleanup: 'unconfirmed',
      leftoverPid: null,
      lastTurn: { n: 2, outcome: 'stopped' },
    })

    // Without an open turn, stop writes no turn_end.
    const idle = await ready()
    await idle.handle.stop()
    assert.equal(events('turn_end').length, 2)
    assert.partialDeepStrictEqual(meta(), { status: 'idle', cleanup: 'confirmed', leftoverPid: null })

    // close() interrupts an open turn.
    const signalled = await ready()
    await openTurn(signalled)
    await signalled.handle.close()
    assert.partialDeepStrictEqual(meta().lastTurn, { n: 3, outcome: 'interrupted' })
  },
)

test('close() resolving to unconfirmed/exited preserves a still-alive previous leftoverPid', options, async (t) => {
  const { ready } = folder(t)
  store.writeMeta({ ...meta(), cleanup: 'unconfirmed', leftoverPid: process.pid })

  const run = await ready(new FakeAgent({ closed: { cleanup: 'unconfirmed', root: 'exited' } }))
  await run.handle.stop()
  await run.handle.ended
  assert.partialDeepStrictEqual(meta(), {
    status: 'idle',
    cleanup: 'unconfirmed',
    leftoverPid: process.pid,
    workerPid: null,
    port: null,
    token: null,
  })
})

test(
  'a synchronous throw from session.prompt rejects send, marks the turn error, and keeps the session usable',
  options,
  async (t) => {
    let throwNext: Error | null = new Error('prompt write failed')
    class ThrowingFakeAgent extends FakeAgent {
      override open(openOptions: Parameters<FakeAgent['open']>[0], sink: Sink) {
        const inner = super.open(openOptions, sink)
        return {
          ...inner,
          prompt: (text: string, choice?: { model?: string; effort?: string }) => {
            if (throwNext) {
              const error = throwNext
              throwNext = null
              throw error
            }
            inner.prompt(text, choice)
          },
        }
      }
    }

    const run = await folder(t).ready(new ThrowingFakeAgent())
    await assert.rejects(run.handle.send({ text: 'First try.' }), fails('error', 'prompt write failed'))
    assert.partialDeepStrictEqual(meta(), {
      status: 'idle',
      turn: 1,
      lastTurn: { n: 1, outcome: 'error', kind: 'other', detail: 'prompt write failed' },
    })
    assert.doesNotMatch(meta().lastTurn?.detail ?? '', /^Could not write the session files: /)
    assert.partialDeepStrictEqual(events('turn_end')[0], {
      turn: 1,
      outcome: 'error',
      kind: 'other',
      detail: 'prompt write failed',
    })

    const second = await openTurn(run, { text: 'Second try.' })
    assert.deepEqual(second.reply, { turn: 2 })
    run.sink.event({ type: 'text', text: 'Recovered.' })
    run.sink.turnEnd({ reason: 'done' })
    assert.partialDeepStrictEqual(meta(), {
      status: 'idle',
      turn: 2,
      lastTurn: { n: 2, outcome: 'done' },
    })
    assert.equal(store.readReply(ID, 'reply-2.md'), 'Recovered.')
  },
)

test('closed fails handshake, errors an open turn and pending send, and is quiet while idle', options, async (t) => {
  const { launch, ready } = folder(t)
  const failing = await launch()
  failing.sink.closed(new AgentError('auth', 'Not signed in.'))
  await assert.rejects(failing.handle.ready, (error) => error instanceof AgentError && error.kind === 'auth')
  await failing.handle.ended
  assert.equal(failing.fake.closes, 1)
  assert.partialDeepStrictEqual(meta().lastTurn, {
    n: 0,
    outcome: 'error',
    kind: 'auth',
    detail: 'Not signed in.',
    tools: 0,
  })

  const crashing = await ready()
  const sending = crashing.handle.send({ text: 'Go.' })
  sending.catch(() => {})
  await until(() => crashing.fake.prompts.length === 1, 'prompt()')
  crashing.sink.closed(new AgentError('crashed', 'The CLI exited.'))
  await assert.rejects(sending, fails('error', 'The CLI exited.'))
  await crashing.handle.ended
  assert.equal(crashing.fake.closes, 1)
  const crashed = { outcome: 'error', kind: 'crashed', detail: 'The CLI exited.' }
  assert.partialDeepStrictEqual(meta(), { status: 'idle', lastTurn: { n: 1, ...crashed } })
  assert.partialDeepStrictEqual(events('turn_end')[0], { turn: 1, ...crashed })

  const before = { lastTurn: meta().lastTurn, events: events().length }
  const idle = await ready()
  idle.sink.closed(new AgentError('crashed', 'The CLI exited.'))
  await idle.handle.ended
  assert.equal(idle.fake.closes, 1)
  assert.deepEqual(meta().lastTurn, before.lastTurn)
  assert.equal(events().length, before.events)
})

// ── Metadata, After-turn Text, and Live Progress ────────────────────────────

test(
  'settings, usage, and afterTurn text attach only to the open turn without changing chosen model',
  options,
  async (t) => {
    const run = await folder(t).ready()
    run.sink.settings({ model: 'vendor-idle', effort: 'max' })
    assert.equal(meta().lastTurn, null)

    await openTurn(run)
    run.sink.settings({ model: 'vendor-model', effort: 'xhigh' })
    const usage = { inputTokens: 1200, cachedInputTokens: 1000, outputTokens: 300 }
    run.sink.usage(usage)
    run.sink.event({ type: 'text', text: 'The reply.' })
    run.sink.turnEnd({ reason: 'done' })
    run.sink.settings({ model: 'vendor-after' })
    run.sink.event({ type: 'text', text: 'One more thing.' })

    assert.partialDeepStrictEqual(meta(), {
      model: 'model-a',
      effort: 'high',
      lastTurn: { n: 1, model: 'vendor-model', effort: 'xhigh', usage },
    })
    assert.deepEqual(events('turn_end')[0]?.usage, usage)
    const [during, afterwards] = events('text')
    assert.ok(during && !during.afterTurn)
    assert.partialDeepStrictEqual(afterwards, { text: 'One more thing.', afterTurn: true })
    assert.equal(store.readReply(ID, 'reply-1.md'), 'The reply.')

    await openTurn(run)
    run.sink.event({ type: 'text', text: 'Second reply.' })
    run.sink.turnEnd({ reason: 'done' })
    assert.equal(meta().lastTurn?.usage, undefined)
  },
)

test(
  'settings.stallAfterSec updates and persists meta.stallAfterSec while idle or during a turn',
  options,
  async (t) => {
    const run = await folder(t).ready()
    assert.equal(meta().stallAfterSec, null)

    run.sink.settings({ stallAfterSec: 1800 })
    assert.partialDeepStrictEqual(meta(), {
      stallAfterSec: 1800,
      model: 'model-a',
      effort: 'high',
      lastTurn: null,
    })

    run.sink.settings({ model: 'vendor-idle', effort: 'low', stallAfterSec: 1900 })
    assert.partialDeepStrictEqual(meta(), {
      stallAfterSec: 1900,
      model: 'model-a',
      effort: 'high',
      lastTurn: null,
    })

    await openTurn(run)
    run.sink.settings({ stallAfterSec: 2400 })
    assert.partialDeepStrictEqual(meta(), {
      stallAfterSec: 2400,
      model: 'model-a',
      effort: 'high',
    })
    assert.equal(meta().lastTurn?.model, undefined)
    assert.equal(meta().lastTurn?.effort, undefined)

    run.sink.settings({ model: 'vendor-model', effort: 'low', stallAfterSec: 1800 })
    run.sink.event({ type: 'text', text: 'Done.' })
    run.sink.turnEnd({ reason: 'done' })
    assert.partialDeepStrictEqual(meta(), {
      stallAfterSec: 1800,
      model: 'model-a',
      effort: 'high',
      lastTurn: { n: 1, model: 'vendor-model', effort: 'low' },
    })

    run.sink.settings({ model: 'vendor-after', effort: 'xhigh', stallAfterSec: 2100 })
    assert.partialDeepStrictEqual(meta(), {
      stallAfterSec: 2100,
      model: 'model-a',
      effort: 'high',
      lastTurn: { n: 1, model: 'vendor-model', effort: 'low' },
    })
  },
)

test('live.json tracks progress from preview, thinking, and running tools', { timeout: 15_000 }, async (t) => {
  const run = await folder(t).ready()
  await openTurn(run)
  const opened = store.readLive(ID) ?? assert.fail('live.json was not written when the turn opened.')
  assert.partialDeepStrictEqual(opened, { turn: 1, runningTools: 0 })

  const rewritten = async (): Promise<Live> => {
    await delay(1100)
    const at = Date.now()
    run.sink.progress({})
    await until(() => Date.parse(store.readLive(ID)?.lastFrameAt ?? '') >= at, 'live.json rewritten', 1500)
    return store.readLive(ID) ?? assert.fail()
  }

  await delay(20)
  await until(() => Date.now() > Date.parse(opened.lastProgressAt), 'clock to advance past opened.lastProgressAt')
  run.sink.progress({ preview: 'Draft' })
  const drafted = await rewritten()
  assert.ok(Date.parse(drafted.lastProgressAt) > Date.parse(opened.lastProgressAt), 'a new preview is progress')
  assert.equal(drafted.preview, 'Draft')

  run.sink.progress({ thinking: 'Weighing options' })
  const thought = await rewritten()
  assert.ok(Date.parse(thought.lastProgressAt) > Date.parse(drafted.lastProgressAt), 'new thinking is progress')
  assert.equal(thought.thinking, 'Weighing options')

  run.sink.progress({ preview: 'Draft' })
  run.sink.progress({ thinking: 'Weighing options' })
  run.sink.progress({})
  const repeated = await rewritten()
  assert.equal(repeated.lastProgressAt, thought.lastProgressAt, 'unchanged progress does not advance lastProgressAt')

  await delay(20)
  await until(() => Date.now() > Date.parse(repeated.lastProgressAt), 'clock to advance past repeated.lastProgressAt')
  run.sink.progress({ active: true })
  const activeTick = await rewritten()
  assert.ok(
    Date.parse(activeTick.lastProgressAt) > Date.parse(repeated.lastProgressAt),
    'explicit active: true progress advances lastProgressAt to prevent false stalls',
  )

  run.sink.progress({ preview: 'Draft, and more' })
  const redrafted = await rewritten()
  assert.ok(Date.parse(redrafted.lastProgressAt) > Date.parse(repeated.lastProgressAt))
  assert.equal(redrafted.thinking, undefined, 'a changed preview clears thinking')

  run.sink.event({ type: 'tool', key: 'k1', name: 'Bash', status: 'started', detail: 'npm test' })
  run.sink.event({ type: 'tool', key: 'k2', name: 'Read', status: 'started', detail: 'a.ts' })
  run.sink.event({ type: 'tool', key: 'k1', name: 'Bash', status: 'completed', ms: 40 })
  run.sink.event({ type: 'tool', key: 'k0', name: 'Read', status: 'failed' })
  assert.equal((await rewritten()).runningTools, 1)
  assert.equal(meta().lastTurn?.tools, 2)
})

test(
  'live.json flushes immediately when runningTools crosses between 0 and >0 within the throttle window',
  options,
  async (t) => {
    const run = await folder(t).ready()
    await openTurn(run)
    assert.equal(store.readLive(ID)?.runningTools, 0)

    run.sink.event({ type: 'tool', key: 'k1', name: 'Bash', status: 'started', detail: 'echo hi' })
    assert.equal(store.readLive(ID)?.runningTools, 1)

    await delay(20)
    run.sink.event({ type: 'tool', key: 'k1', name: 'Bash', status: 'completed', ms: 20 })
    assert.equal(store.readLive(ID)?.runningTools, 0)

    run.sink.event({ type: 'tool', key: 'k2', name: 'Read', status: 'started', detail: 'a.ts' })
    run.sink.event({ type: 'tool', key: 'k3', name: 'Read', status: 'started', detail: 'b.ts' })
    run.sink.event({ type: 'tool', key: 'k2', name: 'Read', status: 'failed' })
    run.sink.event({ type: 'tool', key: 'k3', name: 'Read', status: 'completed', ms: 10 })
    assert.equal(store.readLive(ID)?.runningTools, 0)
  },
)

test(
  'early progress inside the initial throttle window flushes thinking and preview to live.json after silence without another frame',
  options,
  async (t) => {
    const run = await folder(t).ready()
    await openTurn(run)
    run.sink.progress({ thinking: 'Early thought', preview: 'Early preview' })

    await delay(1_200)
    await until(
      () => {
        const current = store.readLive(ID)
        return current?.thinking === 'Early thought' && current?.preview === 'Early preview'
      },
      'trailing timer flush of live.json',
      500,
    )
    const flushed = store.readLive(ID) ?? assert.fail('live.json missing after silence')
    assert.equal(flushed.thinking, 'Early thought')
    assert.equal(flushed.preview, 'Early preview')
  },
)

// ── Storage Errors ──────────────────────────────────────────────────────────

test('storage write failures end the session cleanly without uncaught exceptions', options, async (t) => {
  const { ready } = folder(t)
  const escaped: unknown[] = []
  const note = (error: unknown) => void escaped.push(error)
  process.on('uncaughtException', note)
  process.on('unhandledRejection', note)
  t.after(() => {
    process.off('uncaughtException', note)
    process.off('unhandledRejection', note)
  })
  let failing: (file: string) => boolean = () => false
  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (!failing(basename(String(to)))) return rename(from, to)
    throw Object.assign(new Error(`EIO: i/o error, rename '${String(to)}'`), { code: 'EIO' })
  })

  const run = await ready()
  await openTurn(run)
  run.sink.event({ type: 'text', text: 'The answer.' })
  failing = (file) => file.startsWith('reply-')
  assert.doesNotThrow(() => run.sink.turnEnd({ reason: 'done' }))
  await run.handle.ended
  failing = () => false
  assert.equal(run.fake.closes, 1)
  assert.partialDeepStrictEqual(meta().lastTurn, { n: 1, outcome: 'error', kind: 'other' })
  assert.match(meta().lastTurn?.detail ?? '', /^Could not write the session files: /)

  const again = await ready()
  await openTurn(again)
  failing = () => true
  assert.doesNotThrow(() => {
    again.sink.event({ type: 'text', text: 'Another answer.' })
    again.sink.turnEnd({ reason: 'done' })
  })
  await again.handle.ended
  failing = () => false
  await delay(10)
  assert.deepEqual(escaped, [])
})

test('a rename failure on live.json alone does not abort an active turn or close the session', options, async (t) => {
  const run = await folder(t).ready()
  const rename = fs.renameSync
  let liveFailures = 0
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (basename(String(to)) === 'live.json') {
      liveFailures += 1
      throw Object.assign(new Error(`EIO: i/o error, rename '${String(to)}'`), { code: 'EIO' })
    }
    rename(from, to)
  })

  const sent = await openTurn(run, { text: 'Keep running.' })
  assert.deepEqual(sent.reply, { turn: 1 })
  assert.ok(liveFailures > 0, 'expected live.json rename to throw during openTurn')
  assert.equal(run.fake.closes, 0)
  assert.equal(meta().status, 'running')

  run.sink.progress({ preview: 'Working...' })
  run.sink.event({ type: 'tool', key: 'k1', name: 'Read', status: 'started', detail: 'a.ts' })
  run.sink.event({ type: 'tool', key: 'k1', name: 'Read', status: 'completed', ms: 10 })
  run.sink.event({ type: 'text', text: 'Finished despite live.json errors.' })
  run.sink.turnEnd({ reason: 'done' })

  assert.equal(run.fake.closes, 0)
  assert.partialDeepStrictEqual(meta(), { status: 'idle', turn: 1, lastTurn: { n: 1, outcome: 'done' } })
  assert.equal(store.readReply(ID, 'reply-1.md'), 'Finished despite live.json errors.')
})

test('resumed session passes priorUsage summed from prior turn_end events into agent.open', options, async (t) => {
  const fresh = await folder(t, { nativeId: null }).launch()
  assert.equal(fresh.fake.options?.priorUsage, undefined)

  const { launch } = folder(t, { nativeId: 'native-1', turn: 2 })
  const ts = new Date().toISOString()
  store.appendEvent(ID, {
    seq: 1,
    ts,
    turn: 1,
    type: 'turn_end',
    outcome: 'done',
    usage: { inputTokens: 1_000, cachedInputTokens: 600, outputTokens: 50 },
  })
  store.appendEvent(ID, {
    seq: 2,
    ts,
    turn: 2,
    type: 'turn_end',
    outcome: 'done',
    usage: { inputTokens: 500, cachedInputTokens: 200, outputTokens: 30 },
  })

  const resumed = await launch()
  assert.partialDeepStrictEqual(resumed.fake.options?.priorUsage, { inputTokens: 1_500, outputTokens: 80 })
})

test('resumed session ignores turn_end usage from a different prior nativeId after a fork', options, async (t) => {
  const { launch } = folder(t, { nativeId: 'thread-forked', turn: 1 })
  const ts = new Date().toISOString()
  store.appendEvent(ID, {
    seq: 1,
    ts,
    turn: 1,
    type: 'turn_end',
    outcome: 'done',
    nativeId: 'thread-old',
    usage: { inputTokens: 10_000, outputTokens: 500 },
    threadTotal: { inputTokens: 10_000, outputTokens: 500 },
  })

  const firstForkLaunch = await launch()
  assert.equal(firstForkLaunch.fake.options?.priorUsage, undefined)

  store.appendEvent(ID, {
    seq: 2,
    ts,
    turn: 2,
    type: 'turn_end',
    outcome: 'done',
    nativeId: 'thread-forked',
    usage: { inputTokens: 300, outputTokens: 20 },
    threadTotal: { inputTokens: 300, outputTokens: 20 },
  })
  const secondForkLaunch = await launch()
  assert.deepEqual(secondForkLaunch.fake.options?.priorUsage, { inputTokens: 300, outputTokens: 20 })
})

// ── Requested vs Observed Settings & Live Preview ───────────────────────────

test('Meta v4 persists nullable model/effort and observed, and viewOf applies lastTurn > observed > meta independently', (t) => {
  const { home } = isolatedHome(t, 'sidelit-session-obs-')
  const ts = '2026-12-20T10:00:00.000Z'
  const build = (overrides: Partial<Meta> = {}) =>
    makeMeta(home, { model: null, effort: null, createdAt: ts, updatedAt: ts, ...overrides })

  const stored = build({
    status: 'idle',
    model: null,
    effort: null,
    observed: { model: 'obs-model', effort: 'medium' },
  })
  store.writeMeta(stored)
  const roundTripped = store.readMeta(ID)
  assert.deepEqual(roundTripped, stored)

  const now = Date.parse(ts)
  const emptyView: SessionView = viewOf(build({ status: 'idle', observed: undefined }), null, true, now)
  assert.equal(emptyView.model, null)
  assert.equal(emptyView.effort, null)
  assert.equal(emptyView.requestedModel, null)
  assert.equal(emptyView.requestedEffort, null)

  const metaOnly: SessionView = viewOf(
    build({ status: 'idle', model: 'req-m', effort: 'low', observed: null }),
    null,
    true,
    now,
  )
  assert.equal(metaOnly.model, 'req-m')
  assert.equal(metaOnly.effort, 'low')
  assert.equal(metaOnly.requestedModel, 'req-m')
  assert.equal(metaOnly.requestedEffort, 'low')

  const observedView: SessionView = viewOf(
    build({ status: 'idle', model: null, effort: 'high', observed: { model: 'obs-m' } }),
    null,
    true,
    now,
  )
  assert.equal(observedView.model, 'obs-m')
  assert.equal(observedView.effort, 'high')
  assert.equal(observedView.requestedModel, null)
  assert.equal(observedView.requestedEffort, 'high')

  const mixedTierView: SessionView = viewOf(
    build({
      status: 'idle',
      model: 'req-m',
      effort: 'low',
      observed: { model: 'obs-m', effort: 'medium' },
      lastTurn: { n: 1, outcome: 'done', startedAt: ts, endedAt: ts, tools: 0, model: 'turn-m' },
    }),
    null,
    true,
    now,
  )
  assert.equal(mixedTierView.model, 'turn-m')
  assert.equal(mixedTierView.effort, 'medium')
  assert.equal(mixedTierView.requestedModel, 'req-m')
  assert.equal(mixedTierView.requestedEffort, 'low')

  const fullTurnView: SessionView = viewOf(
    build({
      status: 'idle',
      model: 'req-m',
      effort: 'low',
      observed: { model: 'obs-m', effort: 'medium' },
      lastTurn: { n: 1, outcome: 'done', startedAt: ts, endedAt: ts, tools: 0, model: 'turn-m', effort: 'xhigh' },
    }),
    null,
    true,
    now,
  )
  assert.equal(fullTurnView.model, 'turn-m')
  assert.equal(fullTurnView.effort, 'xhigh')
  assert.equal(fullTurnView.requestedModel, 'req-m')
  assert.equal(fullTurnView.requestedEffort, 'low')
})

test(
  'Rule 1 (handshake): observed settings during handshake surface in viewOf without locking in prompt options on turns 1 or 2',
  options,
  async (t) => {
    const { launch } = folder(t, { model: null, effort: null })
    const run = await launch()

    run.sink.settings({ model: 'cli-picked-v1', effort: 'medium' })
    run.sink.ready({ nativeId: 'native-1', resumable: true })
    await run.handle.ready

    assert.equal(meta().model, null)
    assert.equal(meta().effort, null)
    assert.deepEqual(meta().observed, { model: 'cli-picked-v1', effort: 'medium' })
    const afterHandshake = viewOf(meta(), null, true, Date.now())
    assert.equal(afterHandshake.model, 'cli-picked-v1')
    assert.equal(afterHandshake.effort, 'medium')
    assert.equal(afterHandshake.requestedModel, null)
    assert.equal(afterHandshake.requestedEffort, null)

    const turn1 = await openTurn(run, { text: 'First turn.' })
    assert.deepEqual(turn1.prompt.options, {})
    run.sink.event({ type: 'text', text: 'First reply.' })
    run.sink.turnEnd({ reason: 'done' })

    assert.equal(meta().model, null)
    assert.equal(meta().effort, null)
    const afterTurn1 = viewOf(meta(), null, true, Date.now())
    assert.equal(afterTurn1.model, 'cli-picked-v1')
    assert.equal(afterTurn1.effort, 'medium')
    assert.equal(afterTurn1.requestedModel, null)
    assert.equal(afterTurn1.requestedEffort, null)

    const turn2 = await openTurn(run, { text: 'follow up' })
    assert.deepEqual(turn2.prompt.options, {})
    run.sink.settings({ model: 'cli-picked-v2' })
    run.sink.event({ type: 'text', text: 'Second reply.' })
    run.sink.turnEnd({ reason: 'done' })

    assert.equal(meta().model, null)
    assert.equal(meta().effort, null)
    assert.equal(meta().lastTurn?.model, 'cli-picked-v2')
    const afterTurn2 = viewOf(meta(), null, true, Date.now())
    assert.equal(afterTurn2.model, 'cli-picked-v2')
    assert.equal(afterTurn2.effort, 'medium')
    assert.equal(afterTurn2.requestedModel, null)
    assert.equal(afterTurn2.requestedEffort, null)
  },
)

test(
  'Rule 1 (during turn 1): observed settings during turn 1 populate lastTurn and viewOf while keeping meta null and turn 2 unpinned',
  options,
  async (t) => {
    const run = await folder(t, { model: null, effort: null }).ready()

    const turn1 = await openTurn(run, { text: 'First turn.' })
    assert.deepEqual(turn1.prompt.options, {})
    run.sink.settings({ model: 'cli-picked-v1', effort: 'medium' })
    run.sink.event({ type: 'text', text: 'Reply 1.' })
    run.sink.turnEnd({ reason: 'done' })

    assert.equal(meta().model, null)
    assert.equal(meta().effort, null)
    assert.equal(meta().lastTurn?.model, 'cli-picked-v1')
    assert.equal(meta().lastTurn?.effort, 'medium')
    const view1 = viewOf(meta(), null, true, Date.now())
    assert.equal(view1.model, 'cli-picked-v1')
    assert.equal(view1.effort, 'medium')
    assert.equal(view1.requestedModel, null)
    assert.equal(view1.requestedEffort, null)

    const turn2 = await openTurn(run, { text: 'follow up' })
    assert.deepEqual(turn2.prompt.options, {})
    run.sink.settings({ model: 'cli-picked-v2', effort: 'high' })
    run.sink.event({ type: 'text', text: 'Reply 2.' })
    run.sink.turnEnd({ reason: 'done' })

    assert.equal(meta().model, null)
    assert.equal(meta().effort, null)
    assert.equal(meta().lastTurn?.model, 'cli-picked-v2')
    assert.equal(meta().lastTurn?.effort, 'high')
    const view2 = viewOf(meta(), null, true, Date.now())
    assert.equal(view2.model, 'cli-picked-v2')
    assert.equal(view2.effort, 'high')
    assert.equal(view2.requestedModel, null)
    assert.equal(view2.requestedEffort, null)
  },
)

test(
  'Rule 2: explicit model or effort switch clears stale observed fields immediately, clearing unpinned effort on model switch',
  options,
  async (t) => {
    const run = await folder(t, { model: null, effort: null }).ready()

    await openTurn(run, { text: 'Turn 1.' })
    run.sink.settings({ model: 'cli-picked-v1', effort: 'medium' })
    run.sink.event({ type: 'text', text: 'Done 1.' })
    run.sink.turnEnd({ reason: 'done' })

    // Switch model explicitly while effort is null: both observed.model and prior model's observed.effort clear.
    const turn2 = await openTurn(run, { text: 'next', model: 'explicit-m' })
    assert.deepEqual(turn2.prompt.options, { model: 'explicit-m' })
    assert.equal(meta().model, 'explicit-m')
    assert.equal(meta().effort, null)
    assert.equal(meta().observed?.model, undefined)
    assert.equal(meta().observed?.effort, undefined)
    const midTurn2 = viewOf(meta(), null, true, Date.now())
    assert.equal(midTurn2.model, 'explicit-m')
    assert.equal(midTurn2.requestedModel, 'explicit-m')
    assert.equal(midTurn2.effort, null)
    assert.equal(midTurn2.requestedEffort, null)

    // Turn 2 finishes without reporting sink.settings: stale prior observed fields must NOT reappear.
    run.sink.event({ type: 'text', text: 'Done 2.' })
    run.sink.turnEnd({ reason: 'done' })
    const afterTurn2 = viewOf(meta(), null, true, Date.now())
    assert.equal(afterTurn2.model, 'explicit-m')
    assert.equal(afterTurn2.effort, null)

    // Now switch effort explicitly while keeping model; stale observed.effort clears immediately.
    const turn3 = await openTurn(run, { text: 'change effort', effort: 'high' })
    assert.deepEqual(turn3.prompt.options, { model: 'explicit-m', effort: 'high' })
    assert.equal(meta().observed?.effort, undefined)
    const midTurn3 = viewOf(meta(), null, true, Date.now())
    assert.equal(midTurn3.model, 'explicit-m')
    assert.equal(midTurn3.effort, 'high')
    assert.equal(midTurn3.requestedEffort, 'high')

    run.sink.settings({ model: 'explicit-m-2026', effort: 'high' })
    run.sink.event({ type: 'text', text: 'Done 3.' })
    run.sink.turnEnd({ reason: 'done' })
    assert.equal(meta().observed?.model, 'explicit-m-2026')

    // An effort chosen for one model says nothing about the next: it goes with the model it was chosen for.
    const turn4 = await openTurn(run, { text: 'switch again', model: 'explicit-b' })
    assert.deepEqual(turn4.prompt.options, { model: 'explicit-b' })
    assert.equal(meta().effort, null)
    assert.equal(meta().observed?.model, undefined)
    assert.equal(meta().observed?.effort, undefined)
    const midTurn4 = viewOf(meta(), null, true, Date.now())
    assert.deepEqual([midTurn4.model, midTurn4.effort, midTurn4.requestedEffort], ['explicit-b', null, null])
    run.sink.event({ type: 'text', text: 'Done 4.' })
    run.sink.turnEnd({ reason: 'done' })
  },
)

test('a named model keeps the effort only when it is already running or comes with one', options, async (t) => {
  const run = await folder(t).ready()
  const finish = () => {
    run.sink.event({ type: 'text', text: 'Done.' })
    run.sink.turnEnd({ reason: 'done' })
  }
  await openTurn(run)
  run.sink.settings({ model: 'model-a-2026', effort: 'high' })
  finish()

  const same = await openTurn(run, { model: 'model-a-2026' })
  assert.deepEqual(same.prompt.options, { model: 'model-a-2026', effort: 'high' })
  assert.equal(meta().effort, 'high')
  finish()

  const both = await openTurn(run, { model: 'model-b', effort: 'low' })
  assert.deepEqual(both.prompt.options, { model: 'model-b', effort: 'low' })
  assert.equal(meta().effort, 'low')
  finish()
})

test('a model switch whose prompt was not sent leaves the previous model and effort chosen', options, async (t) => {
  const run = await folder(t).ready()
  const sending = run.handle.send({ text: 'Switch.', model: 'model-b' })
  await until(() => run.fake.prompts.length === 1, 'the prompt')
  run.sink.delivered()
  run.sink.turnEnd({ reason: 'error', kind: 'config', detail: 'Prompt was not sent. No such model.', unsent: true })
  assert.ok((await sending).unsent)
  assert.partialDeepStrictEqual(meta(), { model: 'model-a', effort: 'high' })

  const next = await openTurn(run)
  assert.deepEqual(next.prompt.options, { model: 'model-a', effort: 'high' })
})

test('each turn records the model that ran it, in lastTurn and in its turn_end event', options, async (t) => {
  const run = await folder(t).ready()
  const ran = async (body: Partial<SendBody>, ...observed: string[]) => {
    await openTurn(run, body)
    for (const model of observed) run.sink.settings({ model })
    run.sink.event({ type: 'text', text: 'Done.' })
    run.sink.turnEnd({ reason: 'done' })
    return meta().lastTurn?.model
  }
  const last = [
    await ran({}, 'model-a-2026', 'model-a-fallback'),
    await ran({ model: 'model-b' }, 'model-b-2026'),
    await ran({}),
    // Nobody saw what ran after this switch, but it was not the model before it.
    await ran({ model: 'model-c' }),
  ]
  assert.deepEqual(last, ['model-a-fallback', 'model-b-2026', 'model-b-2026', undefined])
  assert.deepEqual(
    events('turn_end').map(({ model }) => model),
    last,
  )
})

test('cache writes and cost are recorded with the turn; usage with an impossible figure is not', options, async (t) => {
  const run = await folder(t).ready()
  const usage = {
    inputTokens: 1200,
    cachedInputTokens: 800,
    cacheWriteInputTokens: 200,
    cacheWrite1hInputTokens: 150,
    outputTokens: 300,
    costUsd: 0.0425,
  }
  const impossible = [
    { costUsd: -0.01 },
    { costUsd: Number.NaN },
    { cacheWriteInputTokens: 1.5 },
    { cacheWriteInputTokens: -1 },
  ]
  for (const wrong of [undefined, ...impossible]) {
    await openTurn(run)
    run.sink.usage({ ...usage, ...wrong })
    run.sink.event({ type: 'text', text: 'Done.' })
    run.sink.turnEnd({ reason: 'done' })
    const expected = wrong ? undefined : usage
    assert.deepEqual(meta().lastTurn?.usage, expected, JSON.stringify(wrong))
    assert.deepEqual(events('turn_end').at(-1)?.usage, expected, JSON.stringify(wrong))
  }
})

test(
  'Rule 3: late post-turn sink.settings while idle does not mutate completed lastTurn or meta.observed',
  options,
  async (t) => {
    const run = await folder(t, { model: null, effort: null }).ready()

    // Turn 1 with NO observed settings: post-turn late settings must not fabricate observed or lastTurn values.
    await openTurn(run, { text: 'Turn 1.' })
    run.sink.event({ type: 'text', text: 'Reply 1.' })
    run.sink.turnEnd({ reason: 'done' })
    run.sink.settings({ model: 'late-ghost', effort: 'max' })
    assert.equal(meta().lastTurn?.model, undefined)
    assert.equal(meta().lastTurn?.effort, undefined)
    assert.equal(meta().observed?.model, undefined)
    assert.equal(meta().observed?.effort, undefined)

    // Turn 2 with observed settings: post-turn late settings must not overwrite them, even alongside stallAfterSec.
    await openTurn(run, { text: 'Turn 2.' })
    run.sink.settings({ model: 'cli-picked-v1', effort: 'medium' })
    run.sink.event({ type: 'text', text: 'Reply 2.' })
    run.sink.turnEnd({ reason: 'done' })

    run.sink.settings({ model: 'late-ghost', effort: 'xhigh' })
    run.sink.settings({ model: 'late-ghost-2', effort: 'low', stallAfterSec: 2100 })

    assert.equal(meta().stallAfterSec, 2100)
    assert.equal(meta().lastTurn?.model, 'cli-picked-v1')
    assert.equal(meta().lastTurn?.effort, 'medium')
    assert.equal(meta().observed?.model, 'cli-picked-v1')
    assert.equal(meta().observed?.effort, 'medium')
    const view = viewOf(meta(), null, true, Date.now())
    assert.equal(view.model, 'cli-picked-v1')
    assert.equal(view.effort, 'medium')
  },
)

test(
  'failed handshake does not leave handshake sink.settings persisted in meta.observed on disk',
  options,
  async (t) => {
    const { launch } = folder(t, { model: null, effort: null, observed: null })
    const run = await launch()

    run.sink.settings({ model: 'boot-m' })
    run.sink.closed(new AgentError('auth', 'Not signed in.'))
    await assert.rejects(run.handle.ready, (err) => err instanceof AgentError && err.kind === 'auth')
    await run.handle.ended

    const saved = meta()
    assert.equal(saved.observed, null)
  },
)

test('switching model when meta.effort is null clears prior observed.effort immediately', options, async (t) => {
  const run = await folder(t, { model: null, effort: null, observed: null }).ready()

  await openTurn(run, { text: 'First turn.' })
  run.sink.settings({ model: 'model-a', effort: 'high' })
  run.sink.event({ type: 'text', text: 'Reply 1.' })
  run.sink.turnEnd({ reason: 'done' })
  assert.deepEqual(meta().observed, { model: 'model-a', effort: 'high' })

  await openTurn(run, { text: 'Switch model.', model: 'model-b' })

  const midTurn2 = meta()
  assert.equal(midTurn2.model, 'model-b')
  assert.equal(midTurn2.effort, null)
  assert.equal(midTurn2.observed?.effort, undefined)
  assert.equal(midTurn2.observed, null)
  assert.equal(viewOf(midTurn2, null, true, Date.now()).effort, null)

  run.sink.event({ type: 'text', text: 'Reply 2.' })
  run.sink.turnEnd({ reason: 'done' })
  const afterTurn2 = meta()
  assert.equal(afterTurn2.observed, null)
  assert.equal(viewOf(afterTurn2, null, true, Date.now()).effort, null)
})

test('startSession resolves SendReply without unsent on a fast post-delivery provider error', options, async (t) => {
  const run = await folder(t, { model: null, effort: null }).ready()

  const pending = run.handle.send({ text: 'Run checks.' })
  await until(() => run.fake.prompts.length === 1, 'delivered prompt')
  run.sink.delivered()
  queueMicrotask(() => run.sink.turnEnd({ reason: 'error', kind: 'provider', detail: 'Backend 500.' }))
  const reply: { turn: number; unsent?: { kind?: string; detail?: string } } = await pending

  assert.equal(reply.turn, 1)
  assert.equal(reply.unsent, undefined)
  await until(() => meta().status === 'idle', 'post-delivery error turn end')
  assert.equal(meta().lastTurn?.outcome, 'error')
  assert.equal(meta().lastTurn?.kind, 'provider')
})

test(
  'startSession resolves SendReply.unsent on unsent turnEnd and conditional stop(ifTurn) never cancels a newer turn',
  options,
  async (t) => {
    const run = await folder(t, { model: null, effort: null }).ready()

    const pending1 = run.handle.send({ text: 'Run with bad effort.' })
    await until(() => run.fake.prompts.length === 1, 'unsent prompt')
    run.sink.delivered()
    run.sink.turnEnd({ reason: 'error', kind: 'config', detail: 'Prompt was not sent. Bad effort.', unsent: true })
    const reply1: { turn: number; unsent?: { kind?: string; detail?: string } } = await pending1

    assert.equal(reply1.turn, 1)
    assert.partialDeepStrictEqual(reply1, {
      turn: 1,
      unsent: { kind: 'config', detail: 'Prompt was not sent. Bad effort.' },
    })

    // Turn 2 starts concurrently; a stale stop(1) for the unsent Turn 1 must be a no-op while Turn 2 is open or done.
    const pending2 = run.handle.send({ text: 'Run turn 2.' })
    await until(() => run.fake.prompts.length === 2, 'turn 2 prompt')
    run.sink.delivered()
    const reply2 = await pending2
    assert.equal(reply2.turn, 2)
    assert.equal(reply2.unsent, undefined)

    await run.handle.stop(1)
    assert.equal(run.fake.closes, 0)
    assert.equal(meta().status, 'running')
    assert.equal(meta().turn, 2)

    run.sink.event({ type: 'text', text: 'Turn 2 reply.' })
    run.sink.turnEnd({ reason: 'done' })
    assert.equal(meta().status, 'idle')
    assert.equal(meta().lastTurn?.outcome, 'done')

    await run.handle.stop(1)
    assert.equal(run.fake.closes, 0)
    assert.equal(meta().workerPid, process.pid)

    await run.handle.stop(2)
    await run.handle.ended
    assert.equal(run.fake.closes, 1)
    assert.equal(meta().workerPid, null)
    assert.equal(meta().cleanup, 'confirmed')
    assert.equal(meta().lastTurn?.outcome, 'done')
  },
)

test(
  'startSession preserves mid-turn text preview in live.json across subsequent tool and thinking updates',
  options,
  async (t) => {
    const run = await folder(t).ready()
    await openTurn(run, { text: 'check' })

    run.sink.event({ type: 'text', text: 'First pass observation.' })
    assert.equal(store.readLive(ID)?.preview, 'First pass observation.')

    run.sink.event({ type: 'tool', key: 't1', name: 'bash', status: 'started', detail: 'sleep 180' })
    assert.equal(store.readLive(ID)?.runningTools, 1)
    assert.equal(store.readLive(ID)?.preview, 'First pass observation.')

    await delay(1100)
    run.sink.progress({ thinking: 'Inspecting locks...' })
    const live = store.readLive(ID)
    assert.equal(live?.runningTools, 1)
    assert.equal(live?.preview, 'First pass observation.')
    assert.equal(live?.thinking, 'Inspecting locks...')
  },
)

test(
  'ready stores nativeId only when resumable is true and stores null when resumable is false',
  options,
  async (t) => {
    const ephemeral = await folder(t).launch()
    ephemeral.sink.ready({ nativeId: 'ephemeral-1', resumable: false })
    await ephemeral.handle.ready
    assert.equal(meta().status, 'idle')
    assert.equal(meta().nativeId, null)

    const resumable = await folder(t).launch()
    resumable.sink.ready({ nativeId: 'ephemeral-1', resumable: true })
    await resumable.handle.ready
    assert.equal(meta().status, 'idle')
    assert.equal(meta().nativeId, 'ephemeral-1')
  },
)

test(
  'resumed worker preserves meta.observed across ready with matching or absent handshake settings so Turn 2 inherits them',
  options,
  async (t) => {
    // Case 1: resumed worker emits no handshake settings at all.
    const silent = await folder(t, {
      nativeId: 'native-1',
      turn: 1,
      model: 'model-a',
      effort: 'high',
      observed: { model: 'obs-1', effort: 'high' },
    }).launch()
    silent.sink.ready({ nativeId: 'native-1', resumable: true })
    await silent.handle.ready
    assert.deepEqual(meta().observed, { model: 'obs-1', effort: 'high' })

    await openTurn(silent, { text: 'Turn 2 without handshake settings.' })
    silent.sink.event({ type: 'text', text: 'Reply 2.' })
    silent.sink.turnEnd({ reason: 'done' })
    assert.equal(meta().lastTurn?.model, 'obs-1')
    assert.equal(meta().lastTurn?.effort, 'high')

    // Case 2: resumed worker emits matching handshake settings({ model: 'model-a', effort: 'high' }).
    const matching = await folder(t, {
      nativeId: 'native-1',
      turn: 1,
      model: 'model-a',
      effort: 'high',
      observed: { model: 'obs-1', effort: 'high' },
    }).launch()
    matching.sink.settings({ model: 'model-a', effort: 'high' })
    matching.sink.ready({ nativeId: 'native-1', resumable: true })
    await matching.handle.ready
    const preservedModel = meta().observed?.model
    assert.ok(
      preservedModel === 'obs-1' || preservedModel === 'model-a',
      `expected preserved observed.model, got ${String(preservedModel)}`,
    )
    assert.equal(meta().observed?.effort, 'high')

    await openTurn(matching, { text: 'Turn 2 with matching handshake settings.' })
    matching.sink.event({ type: 'text', text: 'Reply 2.' })
    matching.sink.turnEnd({ reason: 'done' })
    assert.equal(meta().lastTurn?.model, preservedModel)
    assert.equal(meta().lastTurn?.effort, 'high')

    // Case 3: resumed worker fails handshake via sink.closed -> Turn 1's persisted meta.observed stays intact.
    const failing = await folder(t, {
      nativeId: 'native-1',
      turn: 1,
      model: 'model-a',
      effort: 'high',
      observed: { model: 'obs-1', effort: 'high' },
    }).launch()
    failing.sink.closed(new AgentError('provider', 'Backend unavailable.'))
    await assert.rejects(failing.handle.ready, (err) => err instanceof AgentError && err.kind === 'provider')
    await failing.handle.ended
    assert.deepEqual(meta().observed, { model: 'obs-1', effort: 'high' })
  },
)

test(
  'commentary text events update live preview and event log without counting as or overwriting the final reply',
  options,
  async (t) => {
    const run = await folder(t).ready()

    // Commentary-only turn ends as an error with no reply file.
    await openTurn(run, { text: 'Investigate.' })
    run.sink.event({ type: 'text', text: 'Checking...', commentary: true })
    assert.equal(store.readLive(ID)?.preview, 'Checking...')
    assert.partialDeepStrictEqual(events('text')[0], { turn: 1, text: 'Checking...', commentary: true })
    run.sink.turnEnd({ reason: 'done' })
    assert.partialDeepStrictEqual(meta().lastTurn, {
      n: 1,
      outcome: 'error',
      kind: 'other',
      detail: 'The turn ended without a reply.',
    })
    assert.equal(store.readReply(ID, 'reply-1.md'), null)

    // Commentary + final text (+ trailing commentary) writes only the final text to reply-2.md.
    await openTurn(run, { text: 'Investigate again.' })
    run.sink.event({ type: 'text', text: 'Inspecting files...', commentary: true })
    assert.equal(store.readLive(ID)?.preview, 'Inspecting files...')
    run.sink.event({ type: 'text', text: 'Final verdict: safe.' })
    run.sink.event({ type: 'text', text: 'Wrapping up...', commentary: true })
    run.sink.turnEnd({ reason: 'done' })
    assert.partialDeepStrictEqual(meta().lastTurn, { n: 2, outcome: 'done' })
    assert.equal(store.readReply(ID, 'reply-2.md'), 'Final verdict: safe.')
    const turn2Texts = events('text').filter((e) => e.turn === 2)
    assert.deepEqual(
      turn2Texts.map((e) => [e.text, e.commentary]),
      [
        ['Inspecting files...', true],
        ['Final verdict: safe.', undefined],
        ['Wrapping up...', true],
      ],
    )
  },
)

test(
  'failed send with model/effort overrides rolls meta.model, meta.effort, and meta.observed back on unsent or thrown prompt',
  options,
  async (t) => {
    // Case 1: unsent turnEnd rolls back model, effort, and observed.
    const run = await folder(t, { model: 'model-a', effort: 'high' }).ready()
    await openTurn(run, { text: 'Turn 1.' })
    run.sink.settings({ model: 'obs-a', effort: 'high' })
    run.sink.event({ type: 'text', text: 'Reply 1.' })
    run.sink.turnEnd({ reason: 'done' })
    assert.deepEqual(meta().observed, { model: 'obs-a', effort: 'high' })

    const unsent = run.handle.send({ text: 'Bad override.', model: 'bad-m', effort: 'low' })
    await until(() => run.fake.prompts.length === 2, 'unsent prompt')
    run.sink.delivered()
    run.sink.turnEnd({ reason: 'error', kind: 'config', detail: 'Prompt was not sent. Bad model.', unsent: true })
    const unsentReply = await unsent
    assert.equal(unsentReply.unsent?.kind, 'config')
    assert.equal(meta().model, 'model-a')
    assert.equal(meta().effort, 'high')
    assert.deepEqual(meta().observed, { model: 'obs-a', effort: 'high' })

    // Case 2: synchronous prompt() throw rolls back model, effort, and observed.
    let failPrompt: Error | null = null
    class ThrowingPromptAgent extends FakeAgent {
      override open(openOptions: Parameters<FakeAgent['open']>[0], sink: Sink) {
        const inner = super.open(openOptions, sink)
        return {
          ...inner,
          prompt: (text: string, choice?: { model?: string; effort?: string }) => {
            if (failPrompt) {
              const err = failPrompt
              failPrompt = null
              throw err
            }
            inner.prompt(text, choice)
          },
        }
      }
    }

    const throwing = await folder(t, { model: 'model-a', effort: 'high' }).ready(new ThrowingPromptAgent())
    await openTurn(throwing, { text: 'Turn 1.' })
    throwing.sink.settings({ model: 'obs-a', effort: 'high' })
    throwing.sink.event({ type: 'text', text: 'Reply 1.' })
    throwing.sink.turnEnd({ reason: 'done' })

    failPrompt = new Error('prompt rejected')
    await assert.rejects(
      throwing.handle.send({ text: 'Throw override.', model: 'bad-m', effort: 'low' }),
      fails('error', 'prompt rejected'),
    )
    assert.equal(meta().model, 'model-a')
    assert.equal(meta().effort, 'high')
    assert.deepEqual(meta().observed, { model: 'obs-a', effort: 'high' })

    const recovered = await openTurn(throwing, { text: 'Follow-up after rollback.' })
    assert.deepEqual(recovered.prompt.options, { model: 'model-a', effort: 'high' })
  },
)

test(
  'save() failure inside finish() rejects handle.stop() with SessionError without causing unhandledRejection',
  options,
  async (t) => {
    const escaped: unknown[] = []
    const note = (error: unknown) => void escaped.push(error)
    process.on('unhandledRejection', note)
    process.on('uncaughtException', note)
    t.after(() => {
      process.off('unhandledRejection', note)
      process.off('uncaughtException', note)
    })

    const run = await folder(t).ready()
    let failMetaSave = true
    const rename = fs.renameSync
    t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (failMetaSave && basename(String(to)) === 'meta.json') {
        throw Object.assign(new Error(`EIO: i/o error, rename '${String(to)}'`), { code: 'EIO' })
      }
      rename(from, to)
    })

    try {
      await assert.rejects(run.handle.stop(), fails('error', /Could not write the session files/))
    } finally {
      failMetaSave = false
    }
    await run.handle.ended
    await delay(20)
    assert.deepEqual(escaped, [])
  },
)

test(
  'CLI close/crash during send with model override before delivered rolls meta.model and meta.observed back',
  options,
  async (t) => {
    const run = await folder(t, { model: 'model-a', effort: 'high' }).ready()
    await openTurn(run, { text: 'Turn 1.' })
    run.sink.settings({ model: 'obs-a', effort: 'high' })
    run.sink.event({ type: 'text', text: 'Reply 1.' })
    run.sink.turnEnd({ reason: 'done' })
    assert.deepEqual(meta().observed, { model: 'obs-a', effort: 'high' })

    const sending = run.handle.send({ text: 'Turn 2 with override.', model: 'model-b', effort: 'low' })
    sending.catch(() => {})
    await until(() => run.fake.prompts.length === 2, 'second prompt()')
    // CLI exits before sink.delivered() is called (prompt unwritten).
    run.sink.closed(new AgentError('crashed', 'The CLI exited before delivery.'))
    await assert.rejects(sending, fails('error', 'The CLI exited before delivery.'))
    await run.handle.ended

    assert.equal(meta().model, 'model-a')
    assert.equal(meta().effort, 'high')
    assert.deepEqual(meta().observed, { model: 'obs-a', effort: 'high' })
    assert.partialDeepStrictEqual(meta().lastTurn, { n: 2, outcome: 'error', kind: 'crashed' })
  },
)

test(
  'sink.usage called after turnEnd is ignored and does not mutate lastTurn or leak into the next turn',
  options,
  async (t) => {
    const run = await folder(t).ready()
    const turn1Usage = { inputTokens: 100, cachedInputTokens: 40, outputTokens: 20 }

    await openTurn(run, { text: 'Turn 1.' })
    run.sink.usage(turn1Usage)
    run.sink.event({ type: 'text', text: 'Reply 1.' })
    run.sink.turnEnd({ reason: 'done' })

    // Post-turn usage must be ignored even after a subsequent metadata save (e.g. idle settings or stop).
    run.sink.usage({ inputTokens: 999, outputTokens: 888 })
    run.sink.settings({ stallAfterSec: 1200 })
    assert.deepEqual(meta().lastTurn?.usage, turn1Usage)
    assert.deepEqual(events('turn_end')[0]?.usage, turn1Usage)

    // Must not leak into turn 2 either.
    await openTurn(run, { text: 'Turn 2.' })
    run.sink.event({ type: 'text', text: 'Reply 2.' })
    run.sink.turnEnd({ reason: 'done' })
    assert.equal(meta().lastTurn?.usage, undefined)
    assert.equal(events('turn_end')[1]?.usage, undefined)

    // Post-turn usage after a turn with no usage must also stay ignored across stop().
    run.sink.usage({ inputTokens: 777, outputTokens: 666 })
    await run.handle.stop()
    await run.handle.ended
    assert.equal(meta().lastTurn?.usage, undefined)
  },
)

test(
  'Sink.usage persists threadTotal in turn_end so a restarted resumed session deduplicates against threadTotal',
  options,
  async (t) => {
    const { launch, ready } = folder(t, { nativeId: null })
    const run = await ready()
    await openTurn(run, { text: 'Turn 1.' })

    const turnUsage = { inputTokens: 400, cachedInputTokens: 100, outputTokens: 30 }
    const threadTotal = { inputTokens: 5_400, outputTokens: 230 }
    const reportUsage = run.sink.usage as (
      u: { inputTokens: number; cachedInputTokens?: number; outputTokens: number },
      t?: { inputTokens: number; outputTokens: number },
    ) => void
    reportUsage(turnUsage, threadTotal)
    run.sink.event({ type: 'text', text: 'Reply 1.' })
    run.sink.turnEnd({ reason: 'done' })

    const endEvent = events('turn_end')[0]
    assert.deepEqual(endEvent?.usage, turnUsage)
    assert.deepEqual(endEvent?.threadTotal, threadTotal)

    await run.handle.stop()
    await run.handle.ended

    const resumed = await launch()
    assert.partialDeepStrictEqual(resumed.fake.options?.priorUsage, threadTotal)
  },
)

test(
  'resumed session adds turn_end usage lacking threadTotal onto the last recorded threadTotal',
  options,
  async (t) => {
    const { launch } = folder(t, { nativeId: 'native-1', turn: 2 })
    const ts = new Date().toISOString()
    store.appendEvent(ID, {
      seq: 1,
      ts,
      turn: 1,
      type: 'turn_end',
      outcome: 'done',
      usage: { inputTokens: 100, outputTokens: 10 },
      threadTotal: { inputTokens: 100, outputTokens: 10 },
    })
    store.appendEvent(ID, {
      seq: 2,
      ts,
      turn: 2,
      type: 'turn_end',
      outcome: 'done',
      usage: { inputTokens: 200, outputTokens: 20 },
    })

    const resumed = await launch()
    assert.deepEqual(resumed.fake.options?.priorUsage, { inputTokens: 300, outputTokens: 30 })
  },
)

test('scripted Claude multi-block final assistant message writes combined Part A.\\n\\nPart B. into reply-1.md', {
  timeout: 30_000,
}, async (t) => {
  const cli = join(import.meta.dirname, '..', 'protocol', 'fixtures', 'scripted-cli.mjs')
  const { home } = isolatedHome(t, 'sidelit-claude-multiblock-')
  const scriptFile = join(home, 'claude-multiblock.json')
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      log: join(home, 'claude-multiblock.log.jsonl'),
      env: [],
      rules: [
        {
          on: { type: 'control_request', request: { subtype: 'initialize' } },
          write: [
            [
              {
                type: 'control_response',
                response: {
                  subtype: 'success',
                  request_id: '$id',
                  response: {
                    account: { email: 'dev@example.com', subscriptionType: 'max', apiProvider: 'firstParty' },
                    current_permission_mode: 'default',
                  },
                },
              },
            ],
          ],
        },
        {
          on: { type: 'user' },
          write: [
            [
              { type: 'system', subtype: 'session_state_changed', state: 'running' },
              { type: 'command_lifecycle', command_uuid: '$id', state: 'queued' },
              { type: 'command_lifecycle', command_uuid: '$id', state: 'started' },
              {
                type: 'assistant',
                parent_tool_use_id: null,
                message: {
                  id: 'msg_1',
                  type: 'message',
                  role: 'assistant',
                  model: 'claude-opus-5-5',
                  content: [
                    { type: 'text', text: 'Part A.' },
                    { type: 'text', text: 'Part B.' },
                  ],
                },
              },
              {
                type: 'result',
                subtype: 'success',
                is_error: false,
                terminal_reason: 'completed',
                result: 'Part A.\n\nPart B.',
                usage: {
                  input_tokens: 10,
                  cache_read_input_tokens: 0,
                  cache_creation_input_tokens: 0,
                  output_tokens: 5,
                },
                permission_denials: [],
              },
              { type: 'command_lifecycle', command_uuid: '$id', state: 'completed' },
              { type: 'system', subtype: 'session_state_changed', state: 'idle' },
            ],
          ],
        },
      ],
    }),
  )

  const initial = makeMeta(home, {
    agent: 'claude',
    model: null,
    effort: null,
    status: 'starting',
    workerPid: process.pid,
    port: 1,
    token: 'token',
  })
  mkdirSync(store.sessionDir(ID), { recursive: true })
  store.writeMeta(initial)
  const handle = startSession({
    agent: agents.claude.create({ file: process.execPath, args: [cli, scriptFile] }),
    meta: initial,
    scratchDir: store.sessionDir(ID),
  })
  try {
    await handle.ready
    await handle.send({ text: 'Write both parts.' })
    await until(() => events('turn_end').length === 1, 'claude multi-block turn to finish', 5_000)
    assert.equal(meta().lastTurn?.outcome, 'done')
    assert.equal(store.readReply(ID, 'reply-1.md'), 'Part A.\n\nPart B.')
  } finally {
    await handle.stop().catch(() => {})
    await handle.ended.catch(() => {})
  }
})

test('scripted Codex turn/start RPC error rolls back meta.model, meta.effort, and meta.observed so subsequent send reuses prior model', {
  timeout: 30_000,
}, async (t) => {
  const cli = join(import.meta.dirname, '..', 'protocol', 'fixtures', 'scripted-cli.mjs')
  const { home } = isolatedHome(t, 'sidelit-codex-unsent-')
  const logFile = join(home, 'codex-unsent.log.jsonl')
  const scriptFile = join(home, 'codex-unsent.json')
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      log: logFile,
      env: [],
      rules: [
        { on: { method: 'initialize' }, write: [[{ id: '$id', result: { userAgent: 'sidelit/0.173.0' } }]] },
        { on: { method: 'config/read' }, write: [[{ id: '$id', result: { config: {}, origins: {} } }]] },
        {
          on: { method: 'thread/start' },
          write: [
            [
              {
                id: '$id',
                result: {
                  thread: { id: 'thread-1' },
                  model: 'gpt-6.2-sol',
                  reasoningEffort: 'high',
                  approvalPolicy: 'never',
                  approvalsReviewer: 'user',
                  sandbox: { type: 'readOnly' },
                },
              },
            ],
          ],
        },
        {
          on: { method: 'turn/start' },
          write: [
            [
              { id: '$id', result: { turn: { id: 'turn-1', status: 'inProgress', error: null } } },
              {
                method: 'turn/started',
                params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'inProgress', error: null } },
              },
              {
                method: 'item/completed',
                params: {
                  threadId: 'thread-1',
                  turnId: 'turn-1',
                  item: { type: 'agentMessage', id: 'm1', text: 'First reply.' },
                },
              },
              {
                method: 'turn/completed',
                params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', error: null } },
              },
            ],
          ],
        },
        {
          on: { method: 'turn/start' },
          write: [[{ id: '$id', error: { code: -32602, message: 'unknown model bad-model' } }]],
        },
        {
          on: { method: 'turn/start' },
          write: [
            [
              { id: '$id', result: { turn: { id: 'turn-3', status: 'inProgress', error: null } } },
              {
                method: 'turn/started',
                params: { threadId: 'thread-1', turn: { id: 'turn-3', status: 'inProgress', error: null } },
              },
              {
                method: 'item/completed',
                params: {
                  threadId: 'thread-1',
                  turnId: 'turn-3',
                  item: { type: 'agentMessage', id: 'm3', text: 'Third reply.' },
                },
              },
              {
                method: 'turn/completed',
                params: { threadId: 'thread-1', turn: { id: 'turn-3', status: 'completed', error: null } },
              },
            ],
          ],
        },
        { on: { method: 'thread/unsubscribe' }, write: [[{ id: '$id', result: {} }]] },
      ],
    }),
  )

  const initial = makeMeta(home, {
    agent: 'codex',
    model: 'gpt-6.2-sol',
    effort: 'high',
    status: 'starting',
    workerPid: process.pid,
    port: 1,
    token: 'token',
  })
  mkdirSync(store.sessionDir(ID), { recursive: true })
  store.writeMeta(initial)
  const handle = startSession({
    agent: agents.codex.create({ file: process.execPath, args: [cli, scriptFile] }),
    meta: initial,
    scratchDir: store.sessionDir(ID),
  })
  try {
    await handle.ready
    await handle.send({ text: 'Turn 1.' })
    await until(() => events('turn_end').length === 1, 'turn 1 to finish', 5_000)
    assert.equal(meta().model, 'gpt-6.2-sol')
    assert.equal(meta().effort, 'high')
    assert.deepEqual(meta().observed, { model: 'gpt-6.2-sol', effort: 'high' })

    await handle.send({ text: 'Turn 2 with bad model.', model: 'bad-model', effort: 'low' })
    await until(() => events('turn_end').length === 2, 'turn 2 error to finish', 5_000)
    assert.equal(meta().status, 'idle')
    assert.equal(meta().lastTurn?.outcome, 'error')
    assert.equal(meta().model, 'gpt-6.2-sol')
    assert.equal(meta().effort, 'high')
    assert.deepEqual(meta().observed, { model: 'gpt-6.2-sol', effort: 'high' })

    await handle.send({ text: 'Turn 3 without --model.' })
    await until(() => events('turn_end').length === 3, 'turn 3 to finish', 5_000)
    assert.equal(meta().lastTurn?.outcome, 'done')
    assert.equal(store.readReply(ID, 'reply-3.md'), 'Third reply.')

    const sentTurnStarts = fs
      .readFileSync(logFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { method?: string; params?: { model?: string; effort?: string } })
      .filter((frame) => frame.method === 'turn/start')
    assert.equal(sentTurnStarts.length, 3)
    assert.deepEqual(
      sentTurnStarts.map((frame) => ({ model: frame.params?.model, effort: frame.params?.effort })),
      [
        { model: 'gpt-6.2-sol', effort: 'high' },
        { model: 'bad-model', effort: 'low' },
        { model: 'gpt-6.2-sol', effort: 'high' },
      ],
    )
  } finally {
    await handle.stop().catch(() => {})
    await handle.ended.catch(() => {})
  }
})

test('negative or fractional token counts from vendor frames never poison persisted Meta across codex, acp, and claude', {
  timeout: 30_000,
}, async (t) => {
  const cli = join(import.meta.dirname, '..', 'protocol', 'fixtures', 'scripted-cli.mjs')
  const writeScript = (dir: string, name: string, script: object) => {
    const file = join(dir, `${name}.json`)
    fs.writeFileSync(file, JSON.stringify({ log: join(dir, `${name}.log.jsonl`), env: [], ...script }))
    return { file: process.execPath, args: [cli, file] }
  }

  const cases = [
    {
      name: 'codex',
      create: (dir: string) =>
        agents.codex.create(
          writeScript(dir, 'codex', {
            rules: [
              { on: { method: 'initialize' }, write: [[{ id: '$id', result: { userAgent: 'sidelit/0.173.0' } }]] },
              { on: { method: 'config/read' }, write: [[{ id: '$id', result: { config: {}, origins: {} } }]] },
              {
                on: { method: 'thread/start' },
                write: [
                  [
                    {
                      id: '$id',
                      result: {
                        thread: { id: 'thread-1' },
                        model: 'gpt-6.2-sol',
                        reasoningEffort: 'high',
                        approvalPolicy: 'never',
                        approvalsReviewer: 'user',
                        sandbox: { type: 'readOnly' },
                      },
                    },
                  ],
                ],
              },
              {
                on: { method: 'turn/start' },
                write: [
                  [
                    { id: '$id', result: { turn: { id: 'turn-1', status: 'inProgress', error: null } } },
                    {
                      method: 'turn/started',
                      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'inProgress', error: null } },
                    },
                    {
                      method: 'thread/tokenUsage/updated',
                      params: {
                        threadId: 'thread-1',
                        turnId: 'turn-1',
                        tokenUsage: {
                          total: { inputTokens: -1, cachedInputTokens: 0, outputTokens: 10 },
                          last: { inputTokens: -1, cachedInputTokens: 0, outputTokens: 10 },
                        },
                      },
                    },
                    {
                      method: 'item/completed',
                      params: {
                        threadId: 'thread-1',
                        turnId: 'turn-1',
                        item: { type: 'agentMessage', id: 'm1', text: 'Codex done.' },
                      },
                    },
                    {
                      method: 'turn/completed',
                      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', error: null } },
                    },
                  ],
                ],
              },
              { on: { method: 'thread/unsubscribe' }, write: [[{ id: '$id', result: {} }]] },
            ],
          }),
        ),
    },
    {
      name: 'acp',
      create: (dir: string) =>
        acp(
          writeScript(dir, 'acp', {
            jsonrpc: true,
            rules: [
              {
                on: { method: 'initialize' },
                write: [
                  [
                    {
                      id: '$id',
                      result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'a', version: '1.0.0' } },
                    },
                  ],
                ],
              },
              { on: { method: 'session/new' }, write: [[{ id: '$id', result: { sessionId: 'acp-1' } }]] },
              {
                on: { method: 'session/prompt' },
                write: [
                  [
                    {
                      method: 'session/update',
                      params: {
                        sessionId: 'acp-1',
                        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP done.' } },
                      },
                    },
                    { id: '$id', result: { stopReason: 'end_turn', usage: { inputTokens: 1.5, outputTokens: 20 } } },
                  ],
                ],
              },
            ],
          }),
          {},
        ),
    },
    {
      name: 'claude',
      create: (dir: string) =>
        agents.claude.create(
          writeScript(dir, 'claude', {
            rules: [
              {
                on: { type: 'control_request', request: { subtype: 'initialize' } },
                write: [
                  [
                    {
                      type: 'control_response',
                      response: {
                        subtype: 'success',
                        request_id: '$id',
                        response: {
                          account: { email: 'dev@example.com', subscriptionType: 'max', apiProvider: 'firstParty' },
                          current_permission_mode: 'default',
                        },
                      },
                    },
                  ],
                ],
              },
              {
                on: { type: 'user' },
                write: [
                  [
                    { type: 'system', subtype: 'session_state_changed', state: 'running' },
                    { type: 'command_lifecycle', command_uuid: '$id', state: 'queued' },
                    { type: 'command_lifecycle', command_uuid: '$id', state: 'started' },
                    {
                      type: 'assistant',
                      parent_tool_use_id: null,
                      message: {
                        id: 'msg_1',
                        type: 'message',
                        role: 'assistant',
                        model: 'claude-opus-5-5',
                        content: [{ type: 'text', text: 'Claude done.' }],
                      },
                    },
                    {
                      type: 'result',
                      subtype: 'success',
                      is_error: false,
                      terminal_reason: 'completed',
                      result: 'Claude done.',
                      usage: {
                        input_tokens: 10,
                        cache_read_input_tokens: 0,
                        cache_creation_input_tokens: 0,
                        output_tokens: -1,
                      },
                      permission_denials: [],
                    },
                    { type: 'command_lifecycle', command_uuid: '$id', state: 'completed' },
                    { type: 'system', subtype: 'session_state_changed', state: 'idle' },
                  ],
                ],
              },
            ],
          }),
        ),
    },
  ] as const

  for (const each of cases) {
    const { home } = isolatedHome(t, `sidelit-p101-${each.name}-`)
    const initial = makeMeta(home, {
      agent: each.name,
      model: null,
      effort: null,
      status: 'starting',
      workerPid: process.pid,
      port: 1,
      token: 'token',
    })
    mkdirSync(store.sessionDir(ID), { recursive: true })
    store.writeMeta(initial)
    const handle = startSession({ agent: each.create(home), meta: initial, scratchDir: store.sessionDir(ID) })
    try {
      await handle.ready
      await handle.send({ text: 'Run.' })
      await until(() => events('turn_end').length > 0, `${each.name} turn to finish`, 5_000)
      const persisted = store.readMeta(ID)
      assert.notEqual(persisted, null, `${each.name}: readMeta(id) must remain non-null after malformed token counts`)
      assert.equal(persisted?.lastTurn?.outcome, 'done', each.name)
    } finally {
      await handle.stop().catch(() => {})
      await handle.ended.catch(() => {})
    }
  }
})

test(
  'handle.stop() during send with model/effort overrides before delivered rolls meta.model, meta.effort, and meta.observed back',
  options,
  async (t) => {
    // Case 1: stop() resolves without an adapter turnEnd.
    const silent = await folder(t, { model: 'model-a', effort: 'low' }).ready()
    await openTurn(silent, { text: 'Turn 1.' })
    silent.sink.settings({ model: 'obs-a', effort: 'low' })
    silent.sink.event({ type: 'text', text: 'Reply 1.' })
    silent.sink.turnEnd({ reason: 'done' })
    assert.deepEqual(meta().observed, { model: 'obs-a', effort: 'low' })

    const sending1 = silent.handle.send({ text: 'Turn 2.', model: 'model-b', effort: 'high' })
    sending1.catch(() => {})
    await until(() => silent.fake.prompts.length === 2, 'second prompt()')
    await silent.handle.stop()
    await silent.handle.ended
    await assert.rejects(sending1, fails('error'))

    assert.equal(meta().model, 'model-a')
    assert.equal(meta().effort, 'low')
    assert.deepEqual(meta().observed, { model: 'obs-a', effort: 'low' })
    assert.partialDeepStrictEqual(meta().lastTurn, { n: 2, outcome: 'stopped' })

    // Case 2: adapter emits turnEnd while stop() is in progress before delivered.
    const withTurnEnd = await folder(t, { model: 'model-a', effort: 'low' }).ready(new FakeAgent({ closed: 'held' }))
    await openTurn(withTurnEnd, { text: 'Turn 1.' })
    withTurnEnd.sink.settings({ model: 'obs-a', effort: 'low' })
    withTurnEnd.sink.event({ type: 'text', text: 'Reply 1.' })
    withTurnEnd.sink.turnEnd({ reason: 'done' })

    const sending2 = withTurnEnd.handle.send({ text: 'Turn 2.', model: 'model-b', effort: 'high' })
    sending2.catch(() => {})
    await until(() => withTurnEnd.fake.prompts.length === 2, 'second prompt()')
    const stopping = withTurnEnd.handle.stop()
    await until(() => withTurnEnd.fake.closes > 0, 'close()')
    withTurnEnd.sink.turnEnd({ reason: 'error', detail: 'The turn was interrupted.' })
    withTurnEnd.fake.release({ cleanup: 'confirmed' })
    await stopping
    await withTurnEnd.handle.ended
    await assert.rejects(sending2, fails('error'))

    assert.equal(meta().model, 'model-a')
    assert.equal(meta().effort, 'low')
    assert.deepEqual(meta().observed, { model: 'obs-a', effort: 'low' })
    assert.partialDeepStrictEqual(meta().lastTurn, { n: 2, outcome: 'stopped' })
  },
)

test(
  'pre-tool text followed by a tool call and done with no post-tool reply ends as error with no reply file while keeping live preview during tool execution',
  options,
  async (t) => {
    const run = await folder(t).ready()
    await openTurn(run, { text: 'Inspect the repo.' })

    run.sink.event({ type: 'text', text: 'Checking.' })
    assert.equal(store.readLive(ID)?.preview, 'Checking.')

    run.sink.event({ type: 'tool', key: 't1', name: 'Read', status: 'started', detail: 'a.ts' })
    assert.equal(store.readLive(ID)?.runningTools, 1)
    assert.equal(store.readLive(ID)?.preview, 'Checking.')

    run.sink.event({ type: 'tool', key: 't1', name: 'Read', status: 'completed', ms: 15 })
    assert.equal(store.readLive(ID)?.runningTools, 0)

    run.sink.turnEnd({ reason: 'done' })
    assert.partialDeepStrictEqual(meta(), {
      status: 'idle',
      lastTurn: {
        n: 1,
        outcome: 'error',
        kind: 'other',
        detail: 'The turn ended without a reply.',
        tools: 1,
      },
    })
    assert.equal(store.readReply(ID, 'reply-1.md'), null)
    assert.partialDeepStrictEqual(events('turn_end')[0], {
      turn: 1,
      outcome: 'error',
      kind: 'other',
      detail: 'The turn ended without a reply.',
    })
  },
)

test('turnEnd with unsent: true and dirty: true propagates dirty: true on SendReply.unsent', options, async (t) => {
  const run = await folder(t, { model: 'model-a', effort: 'high' }).ready()
  const endTurn = run.sink.turnEnd as (end: Parameters<Sink['turnEnd']>[0] & { dirty?: true }) => void

  const pending = run.handle.send({ text: 'Run with bad effort.', model: 'model-b', effort: 'bogus' })
  await until(() => run.fake.prompts.length === 1, 'unsent dirty prompt')
  run.sink.delivered()
  endTurn({
    reason: 'error',
    kind: 'config',
    detail: 'Prompt was not sent. Rollback failed.',
    unsent: true,
    dirty: true,
  })
  const reply: { turn: number; unsent?: { kind?: string; detail?: string; dirty?: true } } = await pending

  assert.deepEqual(reply, {
    turn: 1,
    unsent: {
      kind: 'config',
      detail: 'Prompt was not sent. Rollback failed.',
      dirty: true,
    },
  })
})

test(
  'context fill persists on lastTurn and turn_end, rejects invalid fills, and addDirs flows to agent.open',
  options,
  async (t) => {
    const extraDirs = ['/workspace/extra-1', '/workspace/extra-2']
    const run = await folder(t, { addDirs: extraDirs }).ready()
    assert.deepEqual(run.fake.options?.addDirs, extraDirs)

    await openTurn(run)
    run.sink.context({ used: -1, size: 100_000 })
    run.sink.context({ used: 1000, size: 0 })
    assert.equal(meta().lastTurn?.context, undefined)

    const context = { used: 42_000, size: 200_000 }
    run.sink.context(context)
    run.sink.event({ type: 'text', text: 'Done.' })
    run.sink.turnEnd({ reason: 'done' })

    assert.deepEqual(meta().lastTurn?.context, context)
    assert.deepEqual(events('turn_end')[0]?.context, context)

    await openTurn(run)
    run.sink.event({ type: 'text', text: 'Next turn.' })
    run.sink.turnEnd({ reason: 'done' })
    assert.equal(meta().lastTurn?.context, undefined)
  },
)

test(
  'truncating a reply with a surrogate pair straddling the MAX_TEXT_CHARS boundary produces well-formed UTF-16',
  options,
  async (t) => {
    const run = await folder(t).ready()
    const prefixCut = `${'a'.repeat(MAX_TEXT_CHARS - 20)}🚀${'b'.repeat(50)}`
    const limitCut = `${'a'.repeat(MAX_TEXT_CHARS - 1)}🚀${'b'.repeat(50)}`
    assert.equal(prefixCut.slice(0, MAX_TEXT_CHARS - 19).isWellFormed(), false)
    assert.equal(limitCut.slice(0, MAX_TEXT_CHARS).isWellFormed(), false)

    const cases: [label: string, text: string][] = [
      ['reply truncation prefix cut', prefixCut],
      ['MAX_TEXT_CHARS boundary', limitCut],
    ]

    for (const [index, [label, text]] of cases.entries()) {
      const turn = index + 1
      await openTurn(run)
      run.sink.event({ type: 'text', text })
      run.sink.turnEnd({ reason: 'done' })

      const saved = store.readReply(ID, `reply-${turn}.md`)
      assert.ok(saved !== null, `${label}: missing reply-${turn}.md`)
      assert.equal(saved.isWellFormed(), true, `${label}: saved reply must be well-formed UTF-16`)
      assert.equal(saved.includes('\uFFFD'), false, `${label}: saved reply must not contain replacement char U+FFFD`)
      assert.ok(saved.length <= MAX_TEXT_CHARS, `${label}: saved reply exceeded MAX_TEXT_CHARS (${saved.length})`)
      assert.ok(saved.endsWith('\n[Reply truncated.]'), `${label}: expected truncation marker`)

      const textEvent = events('text').at(-1)
      const recordedText = String(textEvent?.text ?? '')
      assert.equal(recordedText.isWellFormed(), true, `${label}: recorded text event must be well-formed UTF-16`)
      assert.equal(
        recordedText.includes('\uFFFD'),
        false,
        `${label}: recorded text event must not contain replacement char U+FFFD`,
      )
    }
  },
)

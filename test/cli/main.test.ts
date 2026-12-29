// The command line as a coordinator runs it: sidelit.mjs in a child process, against a temporary home and a fake codex.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, delimiter, join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { look } from '../../sidelit/scripts/cli/watch.ts'
import { call, serve } from '../../sidelit/scripts/host/control.ts'
import {
  appendEvent,
  claimLock,
  isLocked,
  isPidAlive,
  type Live,
  listMetas,
  type Meta,
  newSessionId,
  readEvents,
  readMeta,
  sessionDir,
  writeMeta,
  writeReply,
} from '../../sidelit/scripts/host/store.ts'
import type { Permission } from '../../sidelit/scripts/protocol/index.ts'
import { deadPid, expectJsonErr, expectJsonOk, isolatedHome, nodeOnlyDir, runCli } from '../helpers/cli.ts'
import { installFakeCodex, THREAD } from '../host/fixtures/codex-bin.ts'

const opts = { timeout: 90_000 }
const PEER = join(import.meta.dirname, '..', '..', 'sidelit', 'scripts', 'sidelit.mjs')
const P = `node "${PEER.replaceAll('\\', '/')}"`
const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
const T = '2026-12-10T09:00:00.000Z'
const UNKNOWN = 'codex-ffffffff'

const SESSION = [
  'id',
  'agent',
  'title',
  'permission',
  'status',
  'lastTurn.n',
  'lastTurn.outcome',
  'lastTurn.kind',
  'stalled',
  'noProgressSec',
  'runningTools',
  'cleanup',
  'leftoverPid',
]
const READ = [
  ...SESSION,
  'model',
  'effort',
  'nativeId',
  'lastTurn.detail',
  'lastTurn.hint',
  'lastTurn.tools',
  'lastTurn.usage.inputTokens',
  'lastTurn.usage.outputTokens',
  'quietSec',
]

const NOT_INHERITED = new Set([
  'PATH',
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_THREAD_ID',
  'ANTIGRAVITY_AGENT',
  'ANTIGRAVITY_CONVERSATION_ID',
  'AI_AGENT',
])
const inherited = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !NOT_INHERITED.has(name.toUpperCase()) && !name.toUpperCase().startsWith('SIDELIT_'),
  ),
)

test(
  'help prints all commands, native default guidance, and permissions; --json gives the structured payload',
  opts,
  async (t) => {
    const { run } = rig(t)
    const help = await run(['help'])
    const helpLines = ok(help)
    for (const command of [
      'start',
      'send',
      'wait',
      'read',
      'stop',
      'list',
      'quota',
      'doctor',
      'clean',
      'version',
      'help',
    ])
      assert.match(help.stdout, new RegExp(`\\b${command}\\b`), `help does not mention ${command}`)
    assert.match(help.stdout, /\bwrite\b.*default.*\breadonly\b/)
    assert.ok(
      helpLines.includes('Defaults: vendor CLI native settings (override in ~/.sidelit/config.json).'),
      help.stdout,
    )
    assert.equal(helpLines.at(-1), 'next: none')
    assert.equal(help.stderr, '')

    const helpJson = oneJsonLine(await run(['help', '--json']), 0)
    assert.equal(helpJson.ok, true)
    assert.equal(helpJson.result.next, 'none')
    assert.deepEqual(helpJson.result.defaults, {})
    assert.deepEqual(helpJson.result.aliases, {})
  },
)

test(
  'unknown options, missing or empty prompts, bad permissions, removed commands, and prototype names fail with usage',
  opts,
  async (t) => {
    const { run, project, home, stage } = rig(t)
    const { id } = stage()
    const start = ['start', '--agent', 'codex', '--cwd', project]
    for (const args of [
      [...start, '--prompt', 'Review the diff.', '--colour', 'red'],
      [...start, '--tag', 'review', '--prompt', 'Review the diff.'],
      start,
      [...start, '--prompt', ''],
      [...start, '--permission', 'ask', '--prompt', 'Review the diff.'],
      ['read', id, '--since', '1'],
      ['read', id, '--events', '--since', '   '],
      ['answer', id, 'r1', 'accept'],
      ['toString'],
      ['constructor'],
      ['hasOwnProperty'],
      ['__proto__'],
    ])
      failed(await run(args), 'usage')

    const missingValue = failed(
      await run(['start', '--agent', 'codex', '--title', '--cwd', project, '--prompt', 'x']),
      'usage',
    )
    assert.match(missingValue, /--title\b/)
    assert.match(missingValue, /\bvalue\b/i)
    assert.deepEqual(sessionIds(home), [id])
  },
)

test(
  'inside a sub-session start, send, and stop fail with nested while read, list, and wait still work',
  opts,
  async (t) => {
    const { run, project, home, stage } = rig(t)
    const { id } = stage()
    const before = snapshot(id)
    const env = { SIDELIT_SESSION: 'codex-0badc0de' }
    for (const args of [
      ['start', '--agent', 'codex', '--cwd', project, '--prompt', 'Look for edge cases.'],
      ['send', id, '--prompt', 'Go on.'],
      ['stop', id],
    ])
      failed(await run(args, { env }), 'nested')
    for (const args of [
      ['read', id],
      ['list', '--all'],
      ['wait', id],
    ])
      ok(await run(args, { env }))
    assert.deepEqual(sessionIds(home), [id])
    assert.deepEqual(snapshot(id), before)
  },
)

test(
  'start defaults to write, passes arbitrary models and titles through, records owner, and supports --permission readonly',
  opts,
  async (t) => {
    const { run, project } = rig(t, [{ reply: 'No findings.', afterMs: 1500 }])
    const title = '[ShortVideo] Concurrency review'
    const args = ['start', '--agent', 'codex', '--model', 'gpt-9-custom', '--title', title, '--cwd', project]
    const started = await run([...args, '--prompt', 'Review the diff.'], { env: { CODEX_THREAD_ID: 'coordinator-4' } })
    const [first, next, ...rest] = ok(started)
    const id = fields(first).get('id') ?? ''
    assert.match(id, /^codex-[0-9a-f]{8}$/)
    assert.equal(
      first,
      line([
        ['id', id],
        ['agent', 'codex'],
        ['model', 'gpt-9-custom'],
        ['effort', 'high'],
        ['permission', 'write'],
        ['cwd', project],
        ['title', title],
        ['nativeId', THREAD],
        ['status', 'running'],
      ]),
    )
    assert.equal(
      next,
      `next: Tell the user "${title}" is dispatched (codex / gpt-9-custom, effort=high, write, ${id}), then run ${P} wait ${id}`,
    )
    assert.deepEqual(rest, [])
    assert.equal(readMeta(id)?.owner, 'coordinator-4')
    assert.equal(readMeta(id)?.title, title)
    const readView = inOrder(ok(await run(['read', id]))[0], READ)
    assert.equal(readView.get('title'), shown(title))
    const listView = inOrder(ok(await run(['list', '--all']))[0], [...SESSION, 'updatedAt'])
    assert.equal(listView.get('title'), shown(title))

    const readonly = rig(t, [{ reply: 'No findings.' }], 'readonly')
    const roStarted = await readonly.run([
      'start',
      '--agent',
      'codex',
      '--permission',
      'readonly',
      '--cwd',
      readonly.project,
      '--prompt',
      'Inspect only.',
    ])
    const [roFirst, roNext] = ok(roStarted)
    const roId = fields(roFirst).get('id') ?? ''
    assert.equal(fields(roFirst).get('permission'), 'readonly')
    assert.equal(
      roNext,
      `next: Tell the user the task is dispatched (codex / gpt-test, effort=high, readonly, ${roId}), then run ${P} wait ${roId}`,
    )
  },
)

test(
  'wait returns at turn end with ready=<id>; on --timeout it exits 0 with timedOut=true, keepalives, and rerun next',
  opts,
  async (t) => {
    const { run, begin } = rig(t, [{ reply: 'Done.', afterMs: 4000 }])
    const id = await begin()

    const timedOut = await run(['wait', id, '--timeout', '1'])
    const [running, summary, next, ...rest] = ok(timedOut)
    const view = inOrder(running, SESSION)
    assert.equal(view.get('id'), id)
    assert.equal(view.get('status'), 'running')
    assert.equal(fields(summary).get('timedOut'), 'true')
    assert.equal(fields(summary).get('ready'), 'none')
    assert.equal(next, `next: ${P} wait ${id} --timeout 1`)
    assert.deepEqual(rest, [])
    const keepalives = timedOut.err.filter((text) => text.includes('keepalive'))
    assert.ok(keepalives.length > 0, `no keepalive on stderr:\n${timedOut.stderr}`)
    for (const text of keepalives) assert.match(text, /^\{"keepalive":true,"elapsedSec":\d+\}$/)
    assert.doesNotMatch(timedOut.stdout, /keepalive/)

    const [session, ended, nextRead, ...more] = ok(await run(['wait', id]))
    assert.equal(session, idleLine(id, 1, 'done'))
    assert.equal(fields(ended).get('ready'), id)
    assert.equal(fields(ended).has('timedOut'), false)
    assert.equal(nextRead, `next: ${P} read ${id}`)
    assert.deepEqual(more, [])
  },
)

test(
  'wait holds until --timeout on an already-stalled session, and returns early when a session becomes stalled during wait',
  opts,
  async (t) => {
    const { run, launch, stage } = rig(t)
    const worker = await fakeWorker(t)

    const already = stage({
      status: 'running',
      turn: 1,
      lastTurn: { n: 1, startedAt: new Date(Date.now() - 60_000).toISOString(), tools: 0 },
      stallAfterSec: 10,
      ...worker.fields,
    })
    worker.track(already.id)
    writeFileSync(
      join(sessionDir(already.id), 'live.json'),
      JSON.stringify({
        turn: 1,
        lastFrameAt: new Date(Date.now() - 1_000).toISOString(),
        lastProgressAt: new Date(Date.now() - 60_000).toISOString(),
        runningTools: 0,
      }),
    )

    const startedAt = performance.now()
    const [stalledLine, stalledSummary, , ...stalledExtra] = ok(await run(['wait', already.id, '--timeout', '1']))
    assert.ok(performance.now() - startedAt >= 800, 'already-stalled wait returned before --timeout')
    assert.equal(inOrder(stalledLine, SESSION).get('stalled'), 'true')
    assert.equal(fields(stalledSummary).get('timedOut'), 'true')
    assert.equal(fields(stalledSummary).get('ready'), already.id)
    assert.deepEqual(stalledExtra, [])

    const transitioning = stage({
      status: 'running',
      turn: 1,
      lastTurn: { n: 1, startedAt: new Date().toISOString(), tools: 0 },
      stallAfterSec: 10,
      ...worker.fields,
    })
    worker.track(transitioning.id)
    const liveFile = join(sessionDir(transitioning.id), 'live.json')
    writeFileSync(
      liveFile,
      JSON.stringify({
        turn: 1,
        lastFrameAt: new Date().toISOString(),
        lastProgressAt: new Date().toISOString(),
        runningTools: 0,
      }),
    )

    const waiting = launch(['wait', transitioning.id, '--timeout', '15'])
    await until('wait to enter its poll loop', () => waiting.stderr().includes('keepalive'))
    const flippedAt = performance.now()
    writeFileSync(
      liveFile,
      JSON.stringify({
        turn: 1,
        lastFrameAt: new Date().toISOString(),
        lastProgressAt: new Date(Date.now() - 60_000).toISOString(),
        runningTools: 0,
      }),
    )
    const [becameLine, becameSummary, becameNext, ...becameExtra] = ok(await waiting.result)
    assert.ok(performance.now() - flippedAt < 5_000, 'newly stalled session did not wake wait early')
    assert.equal(inOrder(becameLine, SESSION).get('stalled'), 'true')
    assert.equal(fields(becameSummary).get('ready'), transitioning.id)
    assert.equal(fields(becameSummary).has('timedOut'), false)
    assert.ok(becameNext?.includes(`${P} read ${transitioning.id} --events`), becameNext)
    assert.ok(becameNext?.includes(`${P} wait ${transitioning.id}`), becameNext)
    assert.ok(becameNext?.includes(`${P} stop ${transitioning.id}`), becameNext)
    assert.deepEqual(becameExtra, [])
  },
)

test('multi-session wait next guidance names ready reads and remaining busy waits', opts, async (t) => {
  const { run, stage } = rig(t)
  const worker = await fakeWorker(t)

  const idle1 = stage()
  const idle2 = stage()
  const run1 = stage({ status: 'running', lastTurn: { n: 1, startedAt: T, tools: 0 }, ...worker.fields })
  const run2 = stage({ status: 'running', lastTurn: { n: 1, startedAt: T, tools: 0 }, ...worker.fields })
  worker.track(run1.id)
  worker.track(run2.id)

  const bothIdle = ok(await run(['wait', idle1.id, idle2.id]))
  const bothNext = bothIdle.at(-1) ?? ''
  assert.equal(fields(bothIdle.at(-2)).get('ready'), `${idle1.id},${idle2.id}`)
  assert.equal(fields(bothIdle.at(-2)).has('timedOut'), false)
  assert.ok(bothNext.includes(`${P} read ${idle1.id}`), bothNext)
  assert.ok(bothNext.includes(`${P} read ${idle2.id}`), bothNext)
  assert.ok(bothNext.indexOf(`read ${idle1.id}`) < bothNext.indexOf(`read ${idle2.id}`), bothNext)

  const anyOneLeft = ok(await run(['wait', idle1.id, run1.id, '--any']))
  const anyOneNext = anyOneLeft.at(-1) ?? ''
  assert.equal(fields(anyOneLeft.at(-2)).get('ready'), idle1.id)
  assert.equal(fields(anyOneLeft.at(-2)).has('timedOut'), false)
  assert.ok(anyOneNext.includes(`${P} read ${idle1.id}`), anyOneNext)
  assert.ok(anyOneNext.includes(`${P} wait ${run1.id}`), anyOneNext)
  assert.equal(anyOneNext.includes('--any'), false, anyOneNext)
  assert.ok(anyOneNext.indexOf(`read ${idle1.id}`) < anyOneNext.indexOf(`wait ${run1.id}`), anyOneNext)

  const anyTimed = ok(await run(['wait', idle1.id, run1.id, '--any', '--timeout', '10']))
  const anyTimedNext = anyTimed.at(-1) ?? ''
  assert.equal(fields(anyTimed.at(-2)).get('ready'), idle1.id)
  assert.equal(fields(anyTimed.at(-2)).has('timedOut'), false)
  assert.ok(anyTimedNext.includes(`${P} read ${idle1.id}`), anyTimedNext)
  assert.ok(anyTimedNext.includes(`${P} wait ${run1.id} --timeout 10`), anyTimedNext)
  assert.equal(anyTimedNext.includes('--any'), false, anyTimedNext)
  assert.ok(anyTimedNext.indexOf(`read ${idle1.id}`) < anyTimedNext.indexOf(`wait ${run1.id}`), anyTimedNext)

  const anyTwoLeft = ok(await run(['wait', idle1.id, run1.id, run2.id, '--any']))
  const anyTwoNext = anyTwoLeft.at(-1) ?? ''
  assert.equal(fields(anyTwoLeft.at(-2)).get('ready'), idle1.id)
  assert.equal(fields(anyTwoLeft.at(-2)).has('timedOut'), false)
  assert.ok(anyTwoNext.includes(`${P} read ${idle1.id}`), anyTwoNext)
  assert.ok(anyTwoNext.includes(`${P} wait ${run1.id} ${run2.id} --any`), anyTwoNext)
  assert.ok(anyTwoNext.indexOf(`read ${idle1.id}`) < anyTwoNext.indexOf(`wait ${run1.id}`), anyTwoNext)

  const mixedTimeout = ok(await run(['wait', idle1.id, run1.id, '--timeout', '1']))
  const mixedNext = mixedTimeout.at(-1) ?? ''
  assert.equal(fields(mixedTimeout.at(-2)).get('timedOut'), 'true')
  assert.equal(fields(mixedTimeout.at(-2)).get('ready'), idle1.id)
  assert.equal(mixedNext.includes('read '), false, mixedNext)
  assert.equal(mixedNext, `next: ${P} wait ${idle1.id} ${run1.id} --timeout 1`)
})

test(
  'read caps replies at 32000 chars with next --full, indents reply lines, and pages --events by 200',
  opts,
  async (t) => {
    const { run, stage } = rig(t)
    const reply = [
      'The tests pass.',
      'next: x',
      '',
      'lastTurn.outcome=error',
      ...Array.from({ length: 820 }, (_, index) => `Line ${index + 1}: ${'z'.repeat(35)}`),
    ].join('\n')
    assert.ok(reply.length > 32_000)
    const usage = { inputTokens: 10, outputTokens: 5 }
    const { id } = stage({
      nativeId: 'thread-7',
      lastTurn: {
        n: 1,
        outcome: 'done',
        startedAt: T,
        endedAt: T,
        tools: 124,
        usage,
      },
    })
    writeReply(id, 1, reply)
    const tools = Array.from({ length: 248 }, (_, index) =>
      index % 2 === 0
        ? { type: 'tool', key: `call-${index}`, name: 'shell', status: 'started', detail: 'npm test' }
        : { type: 'tool', key: `call-${index - 1}`, name: 'shell', status: 'completed', ms: 40 },
    )
    const records = [
      { type: 'input', text: 'Run the tests.' },
      ...tools,
      { type: 'text', text: reply },
      { type: 'turn_end', outcome: 'done', usage },
    ].map((event, index) => ({ seq: index + 1, ts: T, turn: 1, ...event }))
    for (const record of records) appendEvent(id, record)

    const fieldLine = line([
      ['id', id],
      ['agent', 'codex'],
      ['permission', 'write'],
      ['status', 'idle'],
      ['lastTurn.n', 1],
      ['lastTurn.outcome', 'done'],
      ['model', 'gpt-6.3-astra'],
      ['effort', 'high'],
      ['nativeId', 'thread-7'],
      ['lastTurn.tools', 124],
      ['lastTurn.usage.inputTokens', 10],
      ['lastTurn.usage.outputTokens', 5],
    ])
    const replyPath = join(sessionDir(id), 'reply-1.md')
    const block = (text: string) => [
      `reply ${id} turn=1 chars=${reply.length} shown=${text.length} file=${shown(replyPath)}:`,
      ...text.split('\n').map((part) => `  ${part}`),
    ]
    const truncatedNext = `next: ${P} read ${id} --full`
    const read = ok(await run(['read', id]))
    assert.deepEqual(read, [fieldLine, ...block(reply.slice(0, 32_000)), truncatedNext])
    assert.deepEqual(
      read.filter((text) => text.startsWith('next:')),
      [truncatedNext],
    )
    const fullNext = `next: Verify the reply before acting. Continue with ${P} send ${id} --prompt-file <file>, or end it with ${P} stop ${id}`
    assert.deepEqual(ok(await run(['read', id, '--full'])), [fieldLine, ...block(reply), fullNext])
    const readJson = oneJsonLine(await run(['read', id, '--json']), 0)
    const jsonReply = readJson.result.reply as { file?: string } | undefined
    assert.equal(jsonReply?.file, replyPath)
    assert.equal(existsSync(jsonReply?.file ?? ''), true)

    const page = await run(['read', id, '--events'])
    const first = ok(page)
    assert.equal(
      first[0],
      line([
        ['id', id],
        ['from', 1],
        ['to', 200],
        ['nextSeq', 200],
        ['more', true],
      ]),
    )
    assert.equal(first[1], `events ${id} from=1 to=200:`)
    assert.deepEqual(eventLines(first), records.slice(0, 200))
    assert.equal((await run(['read', id, '--events'])).stdout, page.stdout)

    const second = ok(await run(['read', id, '--events', '--since', '200']))
    assert.equal(
      second[0],
      line([
        ['id', id],
        ['from', 201],
        ['to', 251],
        ['nextSeq', 251],
      ]),
    )
    assert.deepEqual(eventLines(second), records.slice(200))
  },
)

test(
  'read --events defaults since to the prior turn_end when a worker dies mid-turn without writing turn_end',
  opts,
  async (t) => {
    const { run, stage } = rig(t)
    const dead = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid
    assert.ok(dead !== undefined && !isPidAlive(dead), 'expected an exited pid')
    const { id } = stage({
      status: 'running',
      turn: 3,
      lastTurn: { n: 3, startedAt: T, tools: 1 },
      workerPid: dead,
      port: 1,
      token: 'd'.repeat(32),
    })
    const records = [
      { seq: 1, ts: T, turn: 1, type: 'input', text: 'Turn 1 prompt.' },
      { seq: 2, ts: T, turn: 1, type: 'text', text: 'Turn 1 reply.' },
      { seq: 3, ts: T, turn: 1, type: 'turn_end', outcome: 'done' },
      { seq: 4, ts: T, turn: 2, type: 'input', text: 'Turn 2 prompt.' },
      { seq: 5, ts: T, turn: 2, type: 'text', text: 'Turn 2 reply.' },
      { seq: 6, ts: T, turn: 2, type: 'turn_end', outcome: 'done' },
      { seq: 7, ts: T, turn: 3, type: 'input', text: 'Turn 3 prompt.' },
      { seq: 8, ts: T, turn: 3, type: 'tool', key: 'call-3', name: 'shell', status: 'started', detail: 'npm test' },
    ]
    for (const record of records) appendEvent(id, record)

    const page = ok(await run(['read', id, '--events']))
    assert.equal(
      page[0],
      line([
        ['id', id],
        ['from', 7],
        ['to', 8],
        ['nextSeq', 8],
      ]),
    )
    assert.equal(page[1], `events ${id} from=7 to=8:`)
    assert.deepEqual(eventLines(page), records.slice(6))
  },
)

test(
  'read does not show an older turn reply after a failed turn, and shows partial output written by the failed turn',
  opts,
  async (t) => {
    const { run, stage } = rig(t)
    const noCurrentReply = stage({
      turn: 2,
      lastTurn: {
        n: 2,
        outcome: 'error',
        kind: 'quota',
        detail: "You've hit your 5-hour limit · resets 10:30pm",
        startedAt: T,
        endedAt: T,
        tools: 0,
      },
    })
    writeReply(noCurrentReply.id, 1, 'Turn one reply.')

    for (const args of [
      ['read', noCurrentReply.id],
      ['read', noCurrentReply.id, '--full'],
    ]) {
      const out = ok(await run(args))
      assert.deepEqual(
        out.filter((text) => text.startsWith('reply ')),
        [],
        out.join('\n'),
      )
      assert.equal(out.join('\n').includes('Turn one reply.'), false, out.join('\n'))
    }
    const json = oneJsonLine(await run(['read', noCurrentReply.id, '--json']), 0)
    assert.equal(json.ok, true)
    assert.equal(json.result.reply, undefined)
    assert.equal(JSON.stringify(json).includes('Turn one reply.'), false)

    const partialText = 'Partial output before failure.'
    const withPartial = stage({
      turn: 2,
      lastTurn: {
        n: 2,
        outcome: 'error',
        kind: 'provider',
        detail: 'Upstream disconnected.',
        startedAt: T,
        endedAt: T,
        tools: 0,
      },
    })
    writeReply(withPartial.id, 1, 'Turn one reply.')
    writeReply(withPartial.id, 2, partialText)

    const partialOut = ok(await run(['read', withPartial.id]))
    assert.equal(
      partialOut[1],
      `reply ${withPartial.id} turn=2 chars=${partialText.length} shown=${partialText.length} file=${shown(join(sessionDir(withPartial.id), 'reply-2.md'))}:`,
    )
    assert.equal(partialOut[2], `  ${partialText}`)
    assert.equal(partialOut.join('\n').includes('Turn one reply.'), false)
  },
)

test(
  'read tailors next guidance to non-done outcomes instead of telling the coordinator to verify a reply',
  opts,
  async (t) => {
    const { run, stage } = rig(t)
    const quota = stage({
      turn: 2,
      lastTurn: {
        n: 2,
        outcome: 'error',
        kind: 'quota',
        detail: "You've hit your 5-hour limit · resets 10:30pm",
        startedAt: T,
        endedAt: T,
        tools: 0,
      },
    })
    const auth = stage({
      lastTurn: {
        n: 1,
        outcome: 'error',
        kind: 'auth',
        detail: 'Not logged in · Please run /login',
        startedAt: T,
        endedAt: T,
        tools: 0,
      },
    })
    const provider = stage({
      lastTurn: {
        n: 1,
        outcome: 'error',
        kind: 'provider',
        detail: 'API Error: Overloaded',
        startedAt: T,
        endedAt: T,
        tools: 0,
      },
    })
    const stopped = stage({
      lastTurn: { n: 1, outcome: 'stopped', startedAt: T, endedAt: T, tools: 0 },
    })
    const interrupted = stage({
      lastTurn: { n: 1, outcome: 'interrupted', startedAt: T, endedAt: T, tools: 0 },
    })
    const sessionLost = stage({
      lastTurn: {
        n: 1,
        outcome: 'error',
        kind: 'session_lost',
        detail: 'no rollout found for thread id thread-9',
        startedAt: T,
        endedAt: T,
        tools: 0,
      },
    })
    const policy = stage({
      lastTurn: {
        n: 1,
        outcome: 'error',
        kind: 'other',
        detail: 'Blocked by cybersecurity usage policy',
        startedAt: T,
        endedAt: T,
        tools: 0,
      },
    })

    const cases: { name: string; id: string; matches: RegExp[]; includes: string[]; excludes?: string[] }[] = [
      {
        name: 'error/quota',
        id: quota.id,
        matches: [
          /quota/i,
          /lastTurn\.detail/,
          /reset/i,
          new RegExp(`send ${quota.id} --model <[^>]+> --prompt-file <file>`),
        ],
        includes: [`${P} stop ${quota.id}`],
      },
      {
        name: 'error/auth',
        id: auth.id,
        matches: [/auth/i, /lastTurn\.detail/, /\bdoctor\b/],
        includes: [`${P} stop ${auth.id}`],
      },
      {
        name: 'error/provider',
        id: provider.id,
        matches: [/fail/i, /lastTurn\.detail/],
        includes: [`${P} send ${provider.id} --prompt-file <file>`, `${P} stop ${provider.id}`],
      },
      {
        name: 'error/session_lost',
        id: sessionLost.id,
        matches: [/lastTurn\.detail/],
        includes: [`${P} stop ${sessionLost.id}`, `${P} start --agent`],
        excludes: [`send ${sessionLost.id}`],
      },
      {
        name: 'error/policy',
        id: policy.id,
        matches: [/lastTurn\.detail/],
        includes: [`${P} stop ${policy.id}`, `${P} start --agent`],
        excludes: [`send ${policy.id}`],
      },
      {
        name: 'stopped',
        id: stopped.id,
        matches: [/not complete|stopped/i],
        includes: [
          `${P} read ${stopped.id} --events`,
          `${P} send ${stopped.id} --prompt-file <file>`,
          `${P} stop ${stopped.id}`,
        ],
      },
      {
        name: 'interrupted',
        id: interrupted.id,
        matches: [/not complete|interrupted/i],
        includes: [
          `${P} read ${interrupted.id} --events`,
          `${P} send ${interrupted.id} --prompt-file <file>`,
          `${P} stop ${interrupted.id}`,
        ],
      },
    ]

    for (const { name, id, matches, includes, excludes } of cases) {
      const next = ok(await run(['read', id])).at(-1) ?? ''
      assert.doesNotMatch(next, /Verify the reply before acting/i, `${name}: ${next}`)
      for (const pattern of matches) assert.match(next, pattern, `${name}: ${next}`)
      for (const snippet of includes) assert.ok(next.includes(snippet), `${name}: missing "${snippet}" in ${next}`)
      for (const forbidden of excludes ?? [])
        assert.equal(next.includes(forbidden), false, `${name}: unexpected "${forbidden}" in ${next}`)
    }
  },
)

test(
  'send opens the next turn with optional --model/--effort, preserves prompt bytes, and rejects busy',
  opts,
  async (t) => {
    const { run, project, dir } = rig(t, [{ reply: 'First.' }, { reply: 'Second.', afterMs: 2500 }])
    const typed = '  Review the diff.\n'
    const started = await run([
      'start',
      '--agent',
      'codex',
      '--title',
      '[ShortVideo] Tests review',
      '--cwd',
      project,
      '--prompt',
      typed,
    ])
    const id = fields(ok(started)[0]).get('id') ?? assert.fail(`start printed no id:\n${started.stdout}`)
    ok(await run(['wait', id]))

    const file = join(dir, 'prompt.md')
    const written = '   Now check the tests.\n\n'
    writeFileSync(file, written)
    const sent = await run(['send', id, '--model', 'gpt-custom-2', '--effort', 'low', '--prompt-file', file])
    assert.deepEqual(ok(sent), [
      line([
        ['id', id],
        ['agent', 'codex'],
        ['model', 'gpt-custom-2'],
        ['effort', 'low'],
        ['permission', 'write'],
        ['title', '[ShortVideo] Tests review'],
        ['status', 'running'],
        ['lastTurn.n', 2],
      ]),
      `next: Tell the user "[ShortVideo] Tests review" is dispatched (codex / gpt-custom-2, effort=low, write, ${id}), then run ${P} wait ${id}`,
    ])

    failed(await run(['send', id, '--prompt', 'Too soon.']), 'busy')
    const [ended] = ok(await run(['wait', id]))
    assert.equal(ended, idleLine(id, 2, 'done', 'write', '[ShortVideo] Tests review'))
    assert.equal(readMeta(id)?.model, 'gpt-custom-2')
    assert.equal(readMeta(id)?.effort, 'low')
    assert.deepEqual(
      readEvents(id)
        .filter((event) => event.type === 'input')
        .map((event) => event.text),
      [typed, written],
    )
  },
)

test(
  'send fails with busy without spawning a worker when a starting session is alive or in its grace window',
  opts,
  async (t) => {
    const { run, stage, bin } = rig(t, [{ reply: 'Should not run.' }])
    const worker = await fakeWorker(t)
    const now = new Date().toISOString()

    const grace = stage({
      status: 'starting',
      turn: 0,
      lastTurn: null,
      updatedAt: now,
      workerPid: null,
      port: null,
      token: null,
    })
    const live = stage({
      status: 'starting',
      updatedAt: now,
      ...worker.fields,
    })
    worker.track(live.id)

    const graceBefore = snapshot(grace.id)
    const liveBefore = snapshot(live.id)

    failed(await run(['send', grace.id, '--prompt', 'Too soon.']), 'busy')
    failed(await run(['send', live.id, '--prompt', 'Too soon.']), 'busy')

    assert.deepEqual(snapshot(grace.id), graceBefore)
    assert.deepEqual(snapshot(live.id), liveBefore)
    assert.equal(existsSync(join(bin, 'log.jsonl')), false, 'send spawned a new worker')
  },
)

test('send fails fast with busy without spawning a worker when launch.lock is held by a live pid', opts, async (t) => {
  const { run, stage, bin } = rig(t, [{ reply: 'Should not run.' }])
  const idle = stage({ status: 'idle', workerPid: null, port: null, token: null })
  const release = claimLock(idle.id, 'launch') ?? assert.fail('failed to claim launch.lock')
  t.after(() => release())
  const before = snapshot(idle.id)

  failed(await run(['send', idle.id, '--prompt', 'Too soon.']), 'busy')

  assert.deepEqual(snapshot(idle.id), before)
  assert.equal(existsSync(join(bin, 'log.jsonl')), false, 'send spawned a new worker')
})

test(
  'while launch.lock is held on an idle session with a live worker, read/list/wait report starting and concurrent send fails busy without hitting the worker',
  opts,
  async (t) => {
    const { run, stage } = rig(t)
    let sendCalls = 0
    const server = await serve({
      send: async () => {
        sendCalls += 1
        return { turn: 2 }
      },
      stop: async () => {},
    })
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10_000)'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    const livePid = sleeper.pid ?? assert.fail('The sleeper process did not start.')
    const staged = stage({
      status: 'idle',
      workerPid: livePid,
      port: server.port,
      token: server.token,
    })
    const release = claimLock(staged.id, 'launch') ?? assert.fail('failed to claim launch.lock')
    t.after(async () => {
      release()
      const current = readMeta(staged.id)
      if (current) writeMeta({ ...current, workerPid: null, port: null, token: null })
      server.close()
      try {
        process.kill(livePid)
      } catch {}
    })

    assert.equal(inOrder(ok(await run(['read', staged.id]))[0], READ).get('status'), 'starting')
    assert.equal(inOrder(ok(await run(['list', '--all']))[0], [...SESSION, 'updatedAt']).get('status'), 'starting')

    const startedAt = performance.now()
    const [waitRow, waitSummary] = ok(await run(['wait', staged.id, '--timeout', '1']))
    assert.ok(performance.now() - startedAt >= 800, 'wait returned early as idle while launch.lock was held')
    assert.equal(inOrder(waitRow, SESSION).get('status'), 'starting')
    assert.equal(fields(waitSummary).get('timedOut'), 'true')
    assert.equal(fields(waitSummary).get('ready'), 'none')

    failed(await run(['send', staged.id, '--prompt', 'Concurrent.']), 'busy')
    assert.equal(sendCalls, 0, 'concurrent send must not steal a live worker while launch.lock is held')
  },
)

test('text-mode errors escape raw ANSI and OSC control characters on stderr', opts, async (t) => {
  const { run } = rig(t)
  const tainted = 'bad\x1b[31mred\x1b]0;title\x07'
  const res = await run(['read', tainted])
  assert.equal(res.code, 1)
  assert.equal(res.stderr.includes('\x1b'), false, `raw ESC leaked on stderr: ${JSON.stringify(res.stderr)}`)
  assert.equal(res.stderr.includes('\x07'), false, `raw BEL leaked on stderr: ${JSON.stringify(res.stderr)}`)
  assert.ok(res.stderr.includes('\\u001b[31mred\\u001b]0;title\\u0007'), `stderr was not escaped: ${res.stderr}`)
})

test(
  'send fails with code=error on post-connect socket drop without spawning a replacement worker',
  opts,
  async (t) => {
    const { run, stage, bin } = rig(t, [{ reply: 'Should not spawn.' }])
    let sendRequests = 0
    const server = createServer((req) => {
      if (req.url === '/send') {
        sendRequests += 1
        req.resume()
        req.on('end', () => req.socket.destroy())
        return
      }
      req.socket.destroy()
    })
    await once(server.listen(0, '127.0.0.1'), 'listening')
    const { port } = server.address() as AddressInfo
    t.after(async () => {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })

    const staged = stage({
      status: 'idle',
      workerPid: process.pid,
      port,
      token: 'live-control-token',
    })
    try {
      const err = oneJsonLine(await run(['send', staged.id, '--prompt', 'Follow up.', '--json']), 1)
      assert.equal(err.ok, false)
      assert.equal(err.error.code, 'error')
      assert.match(err.error.message, /delivery is unknown/i)
      assert.equal(sendRequests, 1, 'send must not retry or respawn after a post-connect drop')
      assert.equal(existsSync(join(bin, 'log.jsonl')), false, 'send must not spawn a replacement worker')
    } finally {
      const current = readMeta(staged.id)
      if (current) writeMeta({ ...current, workerPid: null, port: null, token: null })
    }
  },
)

test('send on an exited non-resumable session fails with code=error and suggests start --agent', opts, async (t) => {
  const { run, stage, bin } = rig(t, [{ reply: 'Should not spawn.' }])
  const nonResumable = stage({
    turn: 1,
    nativeId: null,
    status: 'idle',
    workerPid: null,
    port: null,
    token: null,
  })

  const err = oneJsonLine(await run(['send', nonResumable.id, '--prompt', 'Continue.', '--json']), 1)
  assert.equal(err.ok, false)
  assert.equal(err.error.code, 'error')
  assert.match(err.error.message, /cannot be resumed/i)
  assert.match(err.error.next, /\bstart --agent\b/)
  assert.equal(existsSync(join(bin, 'log.jsonl')), false, 'non-resumable send must not spawn a worker')
})

test('stop fails with code=busy when launch.lock is held by a live pid instead of reporting idle', opts, async (t) => {
  const { run, stage } = rig(t)
  const idle = stage({ status: 'idle', workerPid: null, port: null, token: null })
  const release = claimLock(idle.id, 'launch') ?? assert.fail('failed to claim launch.lock')
  try {
    failed(await run(['stop', idle.id]), 'busy')
    const err = oneJsonLine(await run(['stop', idle.id, '--json']), 1)
    assert.equal(err.ok, false)
    assert.equal(err.error.code, 'busy')
  } finally {
    release()
  }
})

test(
  'start --resume failing handshake with session_lost tells the caller to start a new session instead of --resume',
  opts,
  async (t) => {
    const { run, project, bin } = rig(t, [{ reply: 'Done.' }])
    const lostId = 'lost-thread-42'
    const scriptFile = join(bin, 'script.json')
    const script = JSON.parse(readFileSync(scriptFile, 'utf8')) as { rules: { on: { method?: string } }[] }
    const rules = script.rules.filter((rule) => rule.on.method !== 'thread/resume')
    rules.unshift({
      on: { method: 'thread/resume' },
      write: [[{ id: '$id', error: { code: -32600, message: `no rollout found for thread id ${lostId}` } }]],
    } as (typeof rules)[number])
    writeFileSync(scriptFile, JSON.stringify({ ...script, rules }))

    const result = await run(['start', '--agent', 'codex', '--resume', lostId, '--cwd', project, '--prompt', 'Go on.'])
    assert.equal(result.code, 1, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
    const combined = `${result.stderr}\n${result.stdout}`
    assert.match(combined, /new session/i, combined)
    assert.equal(combined.includes(`--resume ${lostId}`), false, combined)
    assert.doesNotMatch(combined, /start\b[^\n]*--resume/i, combined)
  },
)

test(
  'read surfaces turn-0 handshake notices on turn 1 and post-turn_end relaunch notices on later turns',
  opts,
  async (t) => {
    const { run, stage } = rig(t)

    const first = stage({
      turn: 1,
      lastTurn: { n: 1, outcome: 'done', startedAt: T, endedAt: T, tools: 0 },
    })
    writeReply(first.id, 1, 'Done.')
    for (const record of [
      { seq: 1, ts: T, turn: 0, type: 'notice', kind: 'warning', text: 'Initial handshake warning.' },
      { seq: 2, ts: T, turn: 1, type: 'input', text: 'First prompt.' },
      { seq: 3, ts: T, turn: 1, type: 'notice', kind: 'permission_denied', text: 'Turn 1 denial.' },
      { seq: 4, ts: T, turn: 1, type: 'turn_end', outcome: 'done' },
    ])
      appendEvent(first.id, record)

    const firstJson = oneJsonLine(await run(['read', first.id, '--json']), 0)
    assert.deepEqual(firstJson.result.notices, [
      { kind: 'warning', text: 'Initial handshake warning.' },
      { kind: 'permission_denied', text: 'Turn 1 denial.' },
    ])
    const firstText = ok(await run(['read', first.id])).join('\n')
    assert.ok(firstText.includes('Initial handshake warning.'), firstText)
    assert.ok(firstText.includes('Turn 1 denial.'), firstText)

    const later = stage({
      turn: 2,
      lastTurn: { n: 2, outcome: 'done', startedAt: T, endedAt: T, tools: 0 },
    })
    writeReply(later.id, 2, 'Done.')
    for (const record of [
      { seq: 1, ts: T, turn: 0, type: 'notice', kind: 'warning', text: 'Initial handshake warning.' },
      { seq: 2, ts: T, turn: 1, type: 'input', text: 'First prompt.' },
      { seq: 3, ts: T, turn: 1, type: 'notice', kind: 'permission_denied', text: 'Turn 1 denial.' },
      { seq: 4, ts: T, turn: 1, type: 'turn_end', outcome: 'done' },
      { seq: 5, ts: T, turn: 0, type: 'notice', kind: 'warning', text: 'Relaunch handshake warning.' },
      { seq: 6, ts: T, turn: 2, type: 'input', text: 'Second prompt.' },
      { seq: 7, ts: T, turn: 2, type: 'notice', kind: 'provider_retry', text: 'Turn 2 retry.' },
      { seq: 8, ts: T, turn: 2, type: 'turn_end', outcome: 'done' },
    ])
      appendEvent(later.id, record)

    const laterJson = oneJsonLine(await run(['read', later.id, '--json']), 0)
    assert.deepEqual(laterJson.result.notices, [
      { kind: 'warning', text: 'Relaunch handshake warning.' },
      { kind: 'provider_retry', text: 'Turn 2 retry.' },
    ])
    const laterText = ok(await run(['read', later.id])).join('\n')
    assert.ok(laterText.includes('Relaunch handshake warning.'), laterText)
    assert.ok(laterText.includes('Turn 2 retry.'), laterText)
    assert.equal(laterText.includes('Initial handshake warning.'), false, laterText)
    assert.equal(laterText.includes('Turn 1 denial.'), false, laterText)
  },
)

test(
  'a session whose worker died mid-turn reads as interrupted with no reply block and writes nothing',
  opts,
  async (t) => {
    const { run, begin, stage } = rig(t, [{ reply: 'Done.', afterMs: 20_000 }])
    const id = await begin()
    const { workerPid } = readMeta(id) ?? assert.fail(`No record for ${id}.`)
    assert.ok(isPidAlive(workerPid), 'the worker is not running')
    killTree(workerPid)
    await until('the killed worker to be gone', () => !isPidAlive(workerPid))
    const before = snapshot(id)

    const view = inOrder(ok(await run(['read', id]))[0], READ)
    assert.equal(view.get('status'), 'idle')
    assert.equal(view.get('lastTurn.n'), '1')
    assert.equal(view.get('lastTurn.outcome'), 'interrupted')
    assert.equal(view.get('lastTurn.hint'), shown('Check the session before continuing.'))
    for (const progress of ['stalled', 'noProgressSec', 'runningTools', 'quietSec'])
      assert.equal(view.has(progress), false)
    ok(await run(['wait', id]))
    ok(await run(['list', '--all']))
    assert.deepEqual(snapshot(id), before)

    // Staged turn 2 dead worker must not show turn 1's reply block.
    const dead = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid
    const staged = stage({
      status: 'running',
      turn: 2,
      lastTurn: { n: 2, startedAt: T, tools: 0 },
      workerPid: dead,
      port: 1,
      token: 'd'.repeat(32),
    })
    writeReply(staged.id, 1, 'First reply.')
    for (const args of [
      ['read', staged.id],
      ['read', staged.id, '--full'],
    ]) {
      const out = ok(await run(args))
      assert.equal(inOrder(out[0], READ).get('lastTurn.outcome'), 'interrupted')
      assert.deepEqual(
        out.filter((text) => text.startsWith('reply ')),
        [],
        out.join('\n'),
      )
    }
  },
)

test('list filters by owner or cwd, and --all shows all sessions newest first', opts, async (t) => {
  const { run, project, stage, dir } = rig(t)
  const elsewhere = join(dir, 'elsewhere')
  mkdirSync(elsewhere)
  const at = (minute: number) => `2026-12-10T09:0${minute}:00.000Z`
  const mine = stage({ owner: 'thread-a', cwd: project, updatedAt: at(2) })
  const theirs = stage({
    owner: 'thread-b',
    cwd: process.platform === 'win32' ? project.toUpperCase() : project,
    updatedAt: at(1),
  })
  const unowned = stage({ owner: null, cwd: elsewhere, updatedAt: at(4) })
  const mineElsewhere = stage({ owner: 'thread-a', cwd: elsewhere, updatedAt: at(3) })
  const ids = (out: string[]) => out.slice(0, -1).map((text) => fields(text).get('id'))

  const owned = await run(['list'], { env: { CODEX_THREAD_ID: 'thread-a' }, cwd: elsewhere })
  assert.deepEqual(ids(ok(owned)), [mineElsewhere.id, mine.id])
  assert.deepEqual(ids(ok(await run(['list'], { cwd: project }))), [mine.id, theirs.id])

  const all = ok(await run(['list', '--all']))
  assert.deepEqual(ids(all), [unowned.id, mineElsewhere.id, mine.id, theirs.id])
  assert.equal(all[0], `${idleLine(unowned.id, 1, 'done')} updatedAt=${at(4)}`)
  assert.ok(all.at(-1)?.startsWith(`next: ${P} read `), all.at(-1))
})

test('stop ends the worker with cleanup=confirmed and leaves workerless sessions untouched', opts, async (t) => {
  const { run, begin, stage } = rig(t, [{ reply: 'Done.' }])
  const id = await begin()
  ok(await run(['wait', id]))
  const { workerPid } = readMeta(id) ?? assert.fail(`No record for ${id}.`)
  assert.ok(isPidAlive(workerPid), 'the worker is not running before stop')
  const quiet = stage()
  const before = snapshot(quiet.id)

  const stopped = ok(await run(['stop', id, quiet.id]))
  assert.deepEqual(stopped, [
    `${idleLine(id, 1, 'done')} cleanup=confirmed`,
    idleLine(quiet.id, 1, 'done'),
    'next: none',
  ])
  await until('the stopped worker to exit', () => !isPidAlive(workerPid))
  assert.equal(readMeta(id)?.workerPid, null)
  assert.deepEqual(snapshot(quiet.id), before)
})

test('an unknown id fails with not_found and touches nothing else', opts, async (t) => {
  const { run, begin, home } = rig(t, [{ reply: 'Done.' }])
  const id = await begin()
  ok(await run(['wait', id]))
  const before = readMeta(id) ?? assert.fail(`No record for ${id}.`)

  for (const args of [
    ['stop', id, UNKNOWN],
    ['wait', id, UNKNOWN],
    ['read', UNKNOWN],
    ['send', UNKNOWN, '--prompt', 'Go on.'],
  ])
    assert.match(failed(await run(args), 'not_found'), new RegExp(UNKNOWN))
  assert.deepEqual(readMeta(id), before)
  assert.ok(isPidAlive(before.workerPid), 'stop with an unknown id stopped the known one')
  assert.deepEqual(sessionIds(home), [id])
})

test(
  'with --json a failure prints one stdout line {"ok":false,"error":{...}}, nothing on stderr, and exits 1',
  opts,
  async (t) => {
    const { run, stage } = rig(t)
    const { id } = stage()
    const cases: { args: string[]; code: string; env?: Record<string, string> }[] = [
      { args: ['read', UNKNOWN, '--json'], code: 'not_found' },
      { args: ['list', '--colour', 'red', '--json'], code: 'usage' },
      { args: ['stop', id, '--json'], code: 'nested', env: { SIDELIT_SESSION: 'codex-0badc0de' } },
    ]
    for (const { args, code, env } of cases) {
      const result = await run(args, { env })
      const parsed = oneJsonLine(result, 1)
      assert.equal(result.stderr, '', `stderr of ${args.join(' ')}`)
      assert.deepEqual(Object.keys(parsed), ['ok', 'error'])
      assert.equal(parsed.ok, false)
      assert.equal(parsed.error.code, code)
      assert.match(parsed.error.message, /^[^\n]+$/)
      assert.equal(typeof parsed.error.next, 'string')
    }
  },
)

test(
  'quota queries fake codex in text and --json, isolates missing CLIs, and rejects unsupported agents',
  opts,
  async (t) => {
    const { run, bin } = rig(t, [{ reply: 'Done.' }])
    const scriptFile = join(bin, 'script.json')
    const script = JSON.parse(readFileSync(scriptFile, 'utf8')) as { rules: object[] }
    script.rules.push({
      on: { method: 'account/rateLimits/read' },
      write: [
        [
          {
            id: '$id',
            result: {
              rateLimits: {
                planType: 'plus',
                primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_775_000_000 },
                secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: 1_775_600_000 },
                credits: { hasCredits: true, unlimited: false, balance: '2660.2176' },
              },
            },
          },
        ],
      ],
    })
    writeFileSync(scriptFile, JSON.stringify(script))

    const single = ok(await run(['quota', 'codex']))
    assert.equal(single.length, 2, single.join('\n'))
    assert.match(
      single[0] ?? '',
      /^agent=codex ok=true plan=plus 5h=75%left@\S+ 7d=40%left@\S+ credits=2660\.22$/,
      single[0],
    )
    assert.equal(single[1], 'next: none')

    const json = oneJsonLine(await run(['quota', 'codex', '--json']), 0)
    assert.equal(json.ok, true)
    assert.equal(json.result.next, 'none')
    assert.ok(Array.isArray(json.result.quotas))
    assert.equal(json.result.quotas.length, 1)

    const all = ok(await run(['quota']))
    assert.equal(all.at(-1), 'next: none')
    const linesByAgent = new Map(
      all.slice(0, -1).map((text) => {
        const match = /^agent=(\S+)\s/.exec(text) ?? assert.fail(`Not a quota line: ${text}`)
        return [match[1], text]
      }),
    )
    assert.match(linesByAgent.get('codex') ?? '', /\bok=true\b/, all.join('\n'))
    for (const missing of ['agy', 'claude']) {
      const row = linesByAgent.get(missing) ?? assert.fail(`Missing ${missing} in:\n${all.join('\n')}`)
      assert.match(row, /\bok=false\b/, row)
      assert.match(row, /\berror=/, row)
    }

    failed(await run(['quota', 'unknown']), 'usage')
  },
)

test('quota text output sanitizes unsafe bucket labels and falls back to window when empty', opts, async (t) => {
  const { run, bin } = rig(t)
  const agyScript = join(bin, 'fake-agy.mjs')
  const agyCmd = [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    '',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\fake-agy.mjs" %*',
    '',
  ].join('\r\n')
  writeFileSync(join(bin, 'agy.cmd'), agyCmd)
  writeFileSync(join(bin, 'agy'), `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(agyScript)} "$@"\n`)
  chmodSync(join(bin, 'agy'), 0o755)
  const payload = {
    conversation_id: '',
    status: 'SUCCESS',
    num_turns: 0,
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Models',
            buckets: [
              {
                name: 'Claude "Opus"=5\tbeta\x07v1',
                remaining_fraction: 0.75,
                reset_time: '2026-12-24T15:00:00Z',
              },
              {
                name: '  "=\t\x01  ',
                remaining_fraction: 0.5,
                reset_time: '1970-01-01T00:00:00Z',
              },
            ],
          },
        ],
      },
    },
  }
  writeFileSync(
    agyScript,
    `if (process.argv.includes('--version')) { process.stdout.write('1.5.22\\n'); process.exit(0) }\nprocess.stdout.write(${JSON.stringify(JSON.stringify(payload))})\n`,
  )

  const out = ok(await run(['quota', 'agy']))
  assert.equal(out.length, 2, out.join('\n'))
  const row = out[0] ?? ''
  assert.match(row, /^agent=agy ok=true Claude_Opus_5_beta_v1=75%left@\S+ window=50%left$/, row)
  assert.equal(out[1], 'next: none')
})

test(
  'SIDELIT_COMMAND overrides the command prefix in help, read, wait, list, and error next hints',
  opts,
  async (t) => {
    const { run, stage } = rig(t)
    const worker = await fakeWorker(t)
    const custom = 'node "C:/x/wsl.mjs" Ubuntu-24.04'
    const env = { SIDELIT_COMMAND: custom }

    const help = ok(await run(['help'], { env }))
    assert.ok(
      help.some((lineText) => lineText.includes(`${custom} start `)),
      help.join('\n'),
    )
    assert.equal(
      help.some((lineText) => lineText.includes('sidelit.mjs')),
      false,
      help.join('\n'),
    )

    const idle = stage()
    const readOut = ok(await run(['read', idle.id], { env }))
    assert.equal(
      readOut.at(-1),
      `next: Verify the reply before acting. Continue with ${custom} send ${idle.id} --prompt-file <file>, or end it with ${custom} stop ${idle.id}`,
    )

    const waitIdle = ok(await run(['wait', idle.id], { env }))
    assert.equal(waitIdle.at(-1), `next: ${custom} read ${idle.id}`)

    const busy = stage({ status: 'running', lastTurn: { n: 1, startedAt: T, tools: 0 }, ...worker.fields })
    worker.track(busy.id)
    const waitTimedOut = ok(await run(['wait', busy.id, '--timeout', '1'], { env }))
    assert.equal(waitTimedOut.at(-1), `next: ${custom} wait ${busy.id} --timeout 1`)

    const listOut = ok(await run(['list', '--all'], { env }))
    assert.equal(listOut.at(-1), `next: ${custom} wait ${busy.id}`)

    const badJson = oneJsonLine(await run(['unknown-cmd', '--json'], { env }), 1)
    assert.equal(badJson.error.next, `${custom} help`)
  },
)

test(
  'paths containing $ use single quotes in help and next hints, while plain paths use double quotes',
  opts,
  async (t) => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'sidelit-quote-')))
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }))
    const sourceSkill = join(import.meta.dirname, '..', '..', 'sidelit')
    const sessions = join(dir, 'sessions')
    const emptyBin = join(dir, 'empty-bin')
    mkdirSync(sessions)
    mkdirSync(emptyBin)

    const env = { ...inherited, PATH: emptyBin, SIDELIT_HOME: sessions }
    const cases = [
      { folder: 'work$dir', quote: "'", otherQuote: '"' },
      { folder: 'plain', quote: '"', otherQuote: "'" },
    ] as const

    for (const { folder, quote, otherQuote } of cases) {
      const skill = join(dir, folder, 'sidelit')
      cpSync(sourceSkill, skill, { recursive: true })
      const peerPath = join(skill, 'scripts', 'sidelit.mjs')
      const normalized = peerPath.replaceAll('\\', '/')
      const expected = `node ${quote}${normalized}${quote}`
      const unexpected = `node ${otherQuote}${normalized}${otherQuote}`

      const help = spawnSync(process.execPath, [peerPath, 'help'], {
        cwd: dir,
        env,
        encoding: 'utf8',
        windowsHide: true,
      })
      assert.equal(help.status, 0, `${folder} stdout:\n${help.stdout}\nstderr:\n${help.stderr}`)
      assert.equal(help.stderr, '')
      const helpLines = lines(help.stdout)
      assert.ok(
        helpLines.some((lineText) => lineText.includes(`${expected} start `)),
        `${folder} missing ${expected}:\n${help.stdout}`,
      )
      assert.equal(
        helpLines.some((lineText) => lineText.includes(unexpected)),
        false,
        `${folder} unexpectedly used ${unexpected}:\n${help.stdout}`,
      )

      const bad = spawnSync(process.execPath, [peerPath, 'unknown-cmd'], {
        cwd: dir,
        env,
        encoding: 'utf8',
        windowsHide: true,
      })
      assert.equal(bad.status, 1, `${folder} stdout:\n${bad.stdout}\nstderr:\n${bad.stderr}`)
      assert.equal(lines(bad.stdout).at(-1), `next: ${expected} help`)
    }
  },
)

test('read displays running thinking and preview blocks without chars= and omits live once idle', opts, async (t) => {
  const id = 'codex-0500read'
  const { home, sessions, onCleanup } = isolatedHome(t, 'sidelit-main-read-')
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, id }))
      return
    }
    res.writeHead(404).end()
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const { port } = server.address() as AddressInfo
  onCleanup(async () => {
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  const now = new Date().toISOString()
  stageRawSession(
    home,
    {
      v: 4,
      id,
      agent: 'codex',
      cwd: home,
      title: 'Live Read',
      owner: null,
      nativeId: 'native-read-1',
      model: 'gpt-5.4',
      effort: 'high',
      observed: null,
      permission: 'readonly',
      status: 'running',
      turn: 1,
      lastTurn: { n: 1, startedAt: now, tools: 1 },
      stallAfterSec: null,
      cleanup: null,
      leftoverPid: null,
      createdAt: now,
      updatedAt: now,
      workerPid: process.pid,
      port,
      token: 'live-token',
    },
    {
      live: {
        turn: 1,
        lastFrameAt: now,
        lastProgressAt: now,
        runningTools: 1,
        thinking: 'Checking invariants...',
        preview: 'Draft line 1\nDraft line 2',
      },
    },
  )

  const env = { SIDELIT_HOME: home }
  const textRes = await runCli(['read', id], { env })
  assert.equal(textRes.code, 0, textRes.stderr)
  assert.equal(textRes.stderr, '')
  const header = textRes.out[0] ?? ''
  assert.match(header, /\bstatus=running\b/)
  assert.match(header, /\brunningTools=1\b/)
  assert.ok(textRes.stdout.includes(`thinking ${id} turn=1:\n  Checking invariants...`), textRes.stdout)
  assert.ok(textRes.stdout.includes(`preview ${id} turn=1:\n  Draft line 1\n  Draft line 2`), textRes.stdout)
  const previewHeader = textRes.out.find((row) => row.startsWith(`preview ${id}`)) ?? ''
  assert.equal(previewHeader.includes('chars='), false, `unexpected chars= in preview header: ${previewHeader}`)

  const liveJson = expectJsonOk<{ live?: { turn: number; thinking?: string; preview?: string } }>(
    await runCli(['read', id, '--json'], { env }),
    ['read', id, '--json'],
  )
  assert.deepEqual(liveJson.result.live, {
    turn: 1,
    thinking: 'Checking invariants...',
    preview: 'Draft line 1\nDraft line 2',
  })

  const replyText = 'Final verified answer.'
  stageRawSession(
    home,
    {
      v: 4,
      id,
      agent: 'codex',
      cwd: home,
      title: 'Live Read',
      owner: null,
      nativeId: 'native-read-1',
      model: 'gpt-5.4',
      effort: 'high',
      observed: null,
      permission: 'readonly',
      status: 'idle',
      turn: 1,
      lastTurn: {
        n: 1,
        outcome: 'done',
        startedAt: now,
        endedAt: now,
        tools: 1,
      },
      stallAfterSec: null,
      cleanup: 'confirmed',
      leftoverPid: null,
      createdAt: now,
      updatedAt: now,
      workerPid: null,
      port: null,
      token: null,
    },
    { reply: { turn: 1, text: replyText } },
  )

  const idleJson = expectJsonOk<{ live?: unknown; reply?: { turn: number; file: string; text: string } }>(
    await runCli(['read', id, '--json'], { env }),
    ['read', id, '--json'],
  )
  assert.equal('live' in idleJson.result, false, `live must be omitted once idle: ${JSON.stringify(idleJson.result)}`)
  assert.equal(idleJson.result.reply?.turn, 1)
  assert.equal(idleJson.result.reply?.file, join(sessions, id, 'reply-1.md'))
  assert.equal(existsSync(idleJson.result.reply?.file ?? ''), true)
  assert.equal(idleJson.result.reply?.text, replyText)
})

test(
  'list and read expose enriched JSON fields without leaking port, token, or owner, while keeping text compact',
  opts,
  async (t) => {
    const { home, sessions } = isolatedHome(t, 'sidelit-main-json-')
    const fixtures = [
      {
        id: 'codex-0500aaa1',
        nativeId: 'native-1',
        createdAt: '2026-12-20T10:00:00.000Z',
        updatedAt: '2026-12-20T10:01:00.000Z',
      },
      {
        id: 'codex-0500aaa2',
        nativeId: 'native-2',
        createdAt: '2026-12-20T10:00:01.000Z',
        updatedAt: '2026-12-20T10:02:00.000Z',
      },
      {
        id: 'codex-0500aaa3',
        nativeId: 'native-3',
        createdAt: '2026-12-20T10:00:02.000Z',
        updatedAt: '2026-12-20T10:03:00.000Z',
      },
    ]

    const usage = {
      inputTokens: 100,
      cachedInputTokens: 40,
      cacheWriteInputTokens: 30,
      cacheWrite1hInputTokens: 10,
      outputTokens: 20,
      costUsd: 0.0425,
    }
    for (const f of fixtures) {
      stageRawSession(
        home,
        {
          v: 4,
          id: f.id,
          agent: 'codex',
          cwd: home,
          title: `Task ${f.id}`,
          owner: 'owner-1',
          nativeId: f.nativeId,
          model: 'gpt-5.4',
          effort: 'high',
          observed: { model: 'gpt-5.4-observed', effort: 'high' },
          permission: 'readonly',
          status: 'idle',
          turn: 1,
          lastTurn: {
            n: 1,
            outcome: 'done',
            startedAt: '2026-12-20T10:00:10.000Z',
            endedAt: '2026-12-20T10:00:45.000Z',
            model: 'gpt-5.4-observed',
            effort: 'high',
            tools: 2,
            usage,
          },
          stallAfterSec: null,
          cleanup: 'confirmed',
          leftoverPid: null,
          createdAt: f.createdAt,
          updatedAt: f.updatedAt,
          workerPid: null,
          port: 54321,
          token: 'secret-token',
        },
        { reply: { turn: 1, text: 'Done.' } },
      )
    }

    const env = { SIDELIT_HOME: home }

    const listJsonRes = await runCli(['list', '--all', '--limit', '2', '--json'], { env })
    const listJson = expectJsonOk<{ total?: number; sessions: EnrichedSessionJson[] }>(listJsonRes, [
      'list',
      '--all',
      '--limit',
      '2',
      '--json',
    ])
    assert.equal(listJson.result.total, 3)
    assert.equal(listJson.result.sessions.length, 2)
    assert.deepEqual(
      listJson.result.sessions.map((s) => s.id),
      ['codex-0500aaa3', 'codex-0500aaa2'],
    )
    for (const [idx, item] of listJson.result.sessions.entries()) {
      const expected = fixtures[fixtures.length - 1 - idx] ?? assert.fail()
      assert.equal(item.cwd, home)
      assert.equal(item.createdAt, expected.createdAt)
      assert.equal(item.updatedAt, expected.updatedAt)
      assert.equal(item.model, 'gpt-5.4-observed')
      assert.equal(item.effort, 'high')
      assert.equal(item.requestedModel, 'gpt-5.4')
      assert.equal(item.requestedEffort, 'high')
      assert.equal(item.nativeId, expected.nativeId)
      assert.equal(item.lastTurn?.startedAt, '2026-12-20T10:00:10.000Z')
      assert.equal(item.lastTurn?.endedAt, '2026-12-20T10:00:45.000Z')
      assert.equal(item.lastTurn?.tools, 2)
      assert.equal(item.lastTurn?.model, 'gpt-5.4-observed')
      assert.deepEqual(item.lastTurn?.usage, usage)
    }
    assertNoLeakedSecrets(listJson, listJsonRes.stdout)

    const listText = await runCli(['list', '--all', '--limit', '2'], { env })
    assert.equal(listText.code, 0, listText.stderr)
    assert.equal(listText.stderr, '')
    const jsonOnly = ['total=', 'createdAt=', 'requestedModel=', 'lastTurn.model', 'cacheWrite', 'costUsd']
    for (const forbidden of [...jsonOnly, 'port=', 'token=', 'owner=']) {
      assert.equal(listText.stdout.includes(forbidden), false, `list text leaked ${forbidden}:\n${listText.stdout}`)
    }

    const newest = fixtures[2] ?? assert.fail()
    const readJsonRes = await runCli(['read', newest.id, '--json'], { env })
    const readJson = expectJsonOk<{ sessions: EnrichedSessionJson[]; reply?: { file: string } }>(readJsonRes, [
      'read',
      newest.id,
      '--json',
    ])
    assert.equal(readJson.result.sessions.length, 1)
    assert.equal(readJson.result.reply?.file, join(sessions, newest.id, 'reply-1.md'))
    assert.equal(existsSync(readJson.result.reply?.file ?? ''), true)
    const entry = readJson.result.sessions[0] ?? assert.fail()
    assert.equal(entry.cwd, home)
    assert.equal(entry.createdAt, newest.createdAt)
    assert.equal(entry.updatedAt, newest.updatedAt)
    assert.equal(entry.model, 'gpt-5.4-observed')
    assert.equal(entry.effort, 'high')
    assert.equal(entry.requestedModel, 'gpt-5.4')
    assert.equal(entry.requestedEffort, 'high')
    assert.equal(entry.nativeId, newest.nativeId)
    assert.equal(entry.lastTurn?.startedAt, '2026-12-20T10:00:10.000Z')
    assert.equal(entry.lastTurn?.endedAt, '2026-12-20T10:00:45.000Z')
    assert.equal(entry.lastTurn?.model, 'gpt-5.4-observed')
    assert.deepEqual(entry.lastTurn?.usage, usage)
    assertNoLeakedSecrets(readJson, readJsonRes.stdout)
  },
)

test('sidelit.mjs start preserves sessionDir and leftoverPid on turn-0 config failure with unconfirmed cleanup so doctor finds it', {
  timeout: 30_000,
}, async (t) => {
  const { home } = isolatedHome(t, 'sidelit-main-leftover-')
  const hookPath = join(home, 'worker-config-leftover.mjs')
  writeFileSync(
    hookPath,
    [
      "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'",
      "import { basename, join } from 'node:path'",
      "if (basename(process.argv[1] ?? '') === 'worker.ts') {",
      '  const id = process.argv[2]',
      "  const dir = join(process.env.SIDELIT_HOME, 'sessions', id)",
      "  const metaPath = join(dir, 'meta.json')",
      "  const meta = JSON.parse(readFileSync(metaPath, 'utf8'))",
      '  const ts = new Date().toISOString()',
      '  const leftoverPid = Number(process.env.SIDELIT_TEST_LEFTOVER_PID)',
      "  const detail = 'Simulated config failure with live leftover.'",
      '  appendFileSync(',
      "    join(dir, 'events.jsonl'),",
      "    JSON.stringify({ seq: 1, ts, turn: 0, type: 'handshake_failed', kind: 'config', detail }) + '\\n',",
      '  )',
      '  writeFileSync(',
      '    metaPath,',
      '    JSON.stringify({',
      '      ...meta,',
      "      status: 'idle',",
      '      turn: 0,',
      "      lastTurn: { n: 0, outcome: 'error', kind: 'config', detail, startedAt: ts, tools: 0 },",
      "      cleanup: 'unconfirmed',",
      '      leftoverPid,',
      '      updatedAt: ts,',
      '      workerPid: null,',
      '      port: null,',
      '      token: null,',
      "    }, null, 2) + '\\n',",
      '  )',
      '  process.exit(1)',
      '}',
      '',
    ].join('\n'),
  )

  const emptyBin = join(home, 'empty-bin')
  mkdirSync(emptyBin)
  const startJson = expectJsonErr(
    await runCli(['start', '--agent', 'codex', '--cwd', home, '--prompt', 'Review the diff.', '--json'], {
      cwd: home,
      env: {
        PATH: emptyBin,
        SIDELIT_HOME: home,
        NODE_OPTIONS: `--import=${pathToFileURL(hookPath).href}`,
        SIDELIT_TEST_LEFTOVER_PID: String(process.pid),
      },
    }),
    ['start', '--json'],
  )
  assert.equal(startJson.error.code, 'config')

  const metas = listMetas()
  assert.equal(metas.length, 1, 'sessionDir must be preserved when a live leftoverPid was recorded')
  const preserved = metas[0] ?? assert.fail('preserved session meta missing')
  assert.equal(existsSync(sessionDir(preserved.id)), true)
  assert.equal(preserved.cleanup, 'unconfirmed')
  assert.equal(preserved.leftoverPid, process.pid)

  const doctorJson = expectJsonOk<{ checks: { check: string; ok: boolean; id?: string; pid?: number }[] }>(
    await runCli(['doctor', '--json'], { cwd: home, env: { PATH: emptyBin, SIDELIT_HOME: home } }),
    ['doctor', '--json'],
  )
  const leftover = doctorJson.result.checks.find((c) => c.check === 'leftover' && c.id === preserved.id)
  assert.ok(leftover, `doctor must report leftover for ${preserved.id}`)
  assert.equal(leftover.ok, false)
  assert.equal(leftover.pid, process.pid)
})

test('sidelit.mjs start exits 1 (code=error) and removes empty dead Turn-1 sessionDir on unsent failure with zero leftovers', {
  timeout: 30_000,
}, async (t) => {
  const { home, sessions } = isolatedHome(t, 'sidelit-main-unsent-')
  const bin = join(home, 'bin')
  const claudeConfig = join(home, 'claude-config')
  mkdirSync(bin, { recursive: true })
  mkdirSync(claudeConfig, { recursive: true })

  const script = join(bin, 'fake-claude.mjs')
  writeFileSync(
    script,
    [
      "import { createInterface } from 'node:readline'",
      "const account = { email: 'dev@example.com', subscriptionType: 'max', apiProvider: 'firstParty' }",
      "createInterface({ input: process.stdin }).on('line', (line) => {",
      '  if (!line.trim()) return',
      '  const msg = JSON.parse(line)',
      "  if (msg.type !== 'control_request') return",
      '  const sub = msg.request?.subtype',
      "  if (sub === 'initialize') {",
      '    process.stdout.write(',
      '      JSON.stringify({',
      "        type: 'control_response',",
      '        response: {',
      "          subtype: 'success',",
      '          request_id: msg.request_id,',
      "          response: { account, current_permission_mode: 'default' },",
      '        },',
      "      }) + '\\n',",
      '    )',
      "  } else if (sub === 'set_model') {",
      '    process.stdout.write(',
      '      JSON.stringify({',
      "        type: 'control_response',",
      '        response: {',
      "          subtype: 'error',",
      '          request_id: msg.request_id,',
      '          error: "Model \'claude-bad-model\' not found",',
      "          error_code: 'not_found',",
      '        },',
      "      }) + '\\n',",
      '    )',
      '  }',
      '})',
      "process.stdin.on('end', () => process.exit(0))",
      '',
    ].join('\n'),
  )
  writeFileSync(
    join(bin, 'claude.cmd'),
    [
      '@ECHO off',
      'GOTO start',
      ':find_dp0',
      'SET dp0=%~dp0',
      'EXIT /b',
      ':start',
      'SETLOCAL',
      'CALL :find_dp0',
      '',
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ') ELSE (',
      '  SET "_prog=node"',
      '  SET PATHEXT=%PATHEXT:;.JS;=;%',
      ')',
      '',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\fake-claude.mjs" %*',
      '',
    ].join('\r\n'),
  )
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(script)} "$@"\n`)
  chmodSync(join(bin, 'claude'), 0o755)

  const startJson = expectJsonErr(
    await runCli(
      [
        'start',
        '--agent',
        'claude',
        '--permission',
        'readonly',
        '--model',
        'claude-bad-model',
        '--cwd',
        home,
        '--prompt',
        'Review the diff.',
        '--json',
      ],
      {
        cwd: home,
        env: {
          PATH: process.platform === 'win32' ? `${bin}${delimiter}${nodeOnlyDir()}` : bin,
          SIDELIT_HOME: home,
          CLAUDE_CONFIG_DIR: claudeConfig,
          ANTHROPIC_API_KEY: undefined,
          ANTHROPIC_BASE_URL: undefined,
        },
      },
    ),
    ['start', '--agent', 'claude'],
  )
  assert.equal(startJson.error.code, 'error')
  assert.match(startJson.error.message, /Prompt was not sent/)

  assert.deepEqual(listMetas(), [])
  assert.deepEqual(existsSync(sessions) ? readdirSync(sessions) : [], [])

  const emptyBin = join(home, 'empty-bin')
  mkdirSync(emptyBin)
  const listJson = expectJsonOk<{ sessions: unknown[] }>(
    await runCli(['list', '--all', '--json'], {
      cwd: home,
      env: { PATH: emptyBin, SIDELIT_HOME: home },
    }),
    ['list', '--all', '--json'],
  )
  assert.deepEqual(listJson.result.sessions, [])
})

test('sidelit.mjs start does not delete sessionDir on unsent Turn-1 failure when a live worker, worker.lock, or Turn 2 is present', {
  timeout: 30_000,
}, async (t) => {
  type WorkerInfo = { id: string; pid: number; port: number; token: string; stops: { ifIdleTurn?: number }[] }
  const storeUrl = pathToFileURL(join(import.meta.dirname, '..', '..', 'sidelit', 'scripts', 'host', 'store.ts')).href

  for (const mode of ['turn2-live', 'turn2-exited', 'turn1-pid', 'turn1-lock'] as const) {
    await t.test(mode, async (st) => {
      const { home } = isolatedHome(st, `sidelit-main-${mode}-`)
      const hookPath = join(home, `worker-unsent-${mode}.mjs`)
      const infoPath = join(home, `worker-info-${mode}.json`)
      writeFileSync(
        hookPath,
        [
          "import { randomBytes } from 'node:crypto'",
          "import { once } from 'node:events'",
          "import { readFileSync, writeFileSync } from 'node:fs'",
          "import { createServer } from 'node:http'",
          "import { basename, join } from 'node:path'",
          "import { json } from 'node:stream/consumers'",
          `import { claimLock, sessionDir } from ${JSON.stringify(storeUrl)}`,
          "if (basename(process.argv[1] ?? '') === 'worker.ts') {",
          '  const id = process.argv[2]',
          '  const mode = process.env.SIDELIT_TEST_MODE',
          '  const infoPath = process.env.SIDELIT_TEST_INFO',
          '  const metaPath = join(sessionDir(id), "meta.json")',
          '  const token = randomBytes(16).toString("hex")',
          '  const stops = []',
          "  let release = mode === 'turn1-pid' ? () => {} : claimLock(id, 'worker')",
          '  if (!release) process.exit(2)',
          '  const unlock = () => {',
          '    const fn = release',
          '    release = undefined',
          '    fn?.()',
          '  }',
          '  const saveMeta = (patch) => {',
          '    const current = JSON.parse(readFileSync(metaPath, "utf8"))',
          '    writeFileSync(metaPath, JSON.stringify({ ...current, ...patch, updatedAt: new Date().toISOString() }, null, 2) + "\\n")',
          '  }',
          '  const server = createServer(async (req, res) => {',
          '    const body = await json(req).catch(() => ({}))',
          '    const ts = new Date().toISOString()',
          '    if (req.url === "/send") {',
          "      if (mode === 'turn2-live') {",
          '        saveMeta({ status: "running", turn: 2, lastTurn: { n: 2, startedAt: ts, tools: 0 } })',
          "      } else if (mode === 'turn2-exited') {",
          '        saveMeta({',
          '          status: "idle",',
          '          turn: 2,',
          '          lastTurn: { n: 2, outcome: "done", startedAt: ts, endedAt: ts, tools: 0 },',
          '          workerPid: null,',
          '          port: null,',
          '          token: null,',
          '        })',
          "      } else if (mode === 'turn1-pid') {",
          '        saveMeta({',
          '          status: "idle",',
          '          turn: 1,',
          '          lastTurn: { n: 1, outcome: "error", kind: "config", detail: "Prompt was not sent.", startedAt: ts, endedAt: ts, tools: 0 },',
          '        })',
          "      } else if (mode === 'turn1-lock') {",
          '        saveMeta({',
          '          status: "idle",',
          '          turn: 1,',
          '          lastTurn: { n: 1, outcome: "error", kind: "config", detail: "Prompt was not sent.", startedAt: ts, endedAt: ts, tools: 0 },',
          '          workerPid: null,',
          '          port: null,',
          '          token: null,',
          '        })',
          '      }',
          '      res.writeHead(200, { "content-type": "application/json" }).end(',
          '        JSON.stringify({ turn: 1, unsent: { kind: "config", detail: "Prompt was not sent." } }),',
          '      )',
          '      return',
          '    }',
          '    if (req.url === "/stop") {',
          '      stops.push(body)',
          '      writeFileSync(infoPath, JSON.stringify({ id, pid: process.pid, port, token, stops }))',
          "      if (body.ifIdleTurn === 1 && mode !== 'turn2-exited') {",
          '        res.writeHead(200, { "content-type": "application/json" }).end("{}")',
          '        return',
          '      }',
          '      unlock()',
          '      res.writeHead(200, { "content-type": "application/json" }).end("{}", () => {',
          '        server.close()',
          '        setTimeout(() => process.exit(0), 20).unref()',
          '      })',
          '      return',
          '    }',
          '    res.writeHead(404).end()',
          '  })',
          '  await once(server.listen(0, "127.0.0.1"), "listening")',
          '  const { port } = server.address()',
          '  writeFileSync(infoPath, JSON.stringify({ id, pid: process.pid, port, token, stops }))',
          '  saveMeta({ status: "idle", nativeId: "native-1", workerPid: process.pid, port, token })',
          '  setTimeout(() => {',
          '    unlock()',
          '    process.exit(0)',
          '  }, 15_000).unref()',
          '  await new Promise(() => {})',
          '}',
          '',
        ].join('\n'),
      )

      let info: WorkerInfo | undefined
      try {
        const emptyBin = join(home, 'empty-bin')
        mkdirSync(emptyBin)
        const startJson = expectJsonErr(
          await runCli(['start', '--agent', 'codex', '--cwd', home, '--prompt', 'Review the diff.', '--json'], {
            cwd: home,
            env: {
              PATH: emptyBin,
              SIDELIT_HOME: home,
              NODE_OPTIONS: `--import=${pathToFileURL(hookPath).href}`,
              SIDELIT_TEST_MODE: mode,
              SIDELIT_TEST_INFO: infoPath,
            },
          }),
          mode,
        )
        const parsed = JSON.parse(readFileSync(infoPath, 'utf8')) as WorkerInfo
        info = parsed
        assert.equal(startJson.error.code, 'error', mode)
        assert.deepEqual(parsed.stops, [{ ifIdleTurn: 1 }], `${mode}: expected guarded stop for Turn 1`)

        assert.equal(existsSync(sessionDir(parsed.id)), true, `${mode}: sessionDir must not be deleted`)
        const saved = readMeta(parsed.id)
        assert.ok(saved, `${mode}: meta.json must remain readable`)
        if (mode === 'turn2-live') {
          assert.equal(saved.turn, 2)
          assert.equal(saved.workerPid, parsed.pid)
          assert.equal(isLocked(parsed.id, 'worker'), true)
        } else if (mode === 'turn2-exited') {
          assert.equal(saved.turn, 2)
          assert.equal(saved.workerPid, null)
          assert.equal(isLocked(parsed.id, 'worker'), false)
        } else if (mode === 'turn1-pid') {
          assert.equal(saved.turn, 1)
          assert.equal(saved.workerPid, parsed.pid)
          assert.equal(isPidAlive(parsed.pid), true)
        } else {
          assert.equal(saved.turn, 1)
          assert.equal(saved.workerPid, null)
          assert.equal(isLocked(parsed.id, 'worker'), true)
        }
      } finally {
        if (info && isPidAlive(info.pid)) {
          const worker = info
          if (mode !== 'turn2-exited') {
            await call(
              {
                v: 4,
                id: worker.id,
                agent: 'codex',
                cwd: home,
                title: null,
                owner: null,
                nativeId: 'thread-1',
                model: null,
                effort: null,
                observed: null,
                permission: 'write',
                status: 'idle',
                turn: 1,
                lastTurn: { n: 1, outcome: 'done', startedAt: T, endedAt: T, tools: 0 },
                stallAfterSec: null,
                cleanup: null,
                leftoverPid: null,
                createdAt: T,
                updatedAt: T,
                workerPid: worker.pid,
                port: worker.port,
                token: worker.token,
              },
              'stop',
              {},
            ).catch(() => {})
          }
          await until(`${mode} fake worker exit`, () => !isPidAlive(worker.pid), 3_000).catch(() => {
            try {
              process.kill(worker.pid)
            } catch {}
          })
        }
      }
    })
  }
})

test(
  'send fails with config when cwd was deleted after turn 1, and start holds launch.lock across handshake and turn 1',
  opts,
  async (t) => {
    await t.test('deleted cwd fails send with config', async (st) => {
      const { run, project } = rig(st, [{ reply: 'Turn 1.' }, { reply: 'Should not run.' }])
      const workdir = join(project, 'disappearing')
      mkdirSync(workdir)
      const started = await run(['start', '--agent', 'codex', '--cwd', workdir, '--prompt', 'Turn 1.'])
      const id = fields(ok(started)[0]).get('id') ?? assert.fail(`start printed no id:\n${started.stdout}`)
      ok(await run(['wait', id]))
      ok(await run(['stop', id]))
      rmSync(workdir, { recursive: true, force: true })

      const err = expectJsonErr(await run(['send', id, '--prompt', 'Follow up.', '--json']), 'send deleted cwd')
      assert.equal(err.error.code, 'config')
      assert.match(err.error.message, /Working directory .* does not exist/)
    })

    await t.test(
      'start holds launch.lock across handshake and turn 1 delivery so concurrent send gets busy',
      async (st) => {
        const { run, launch, project, home, bin } = rig(st, [{ reply: 'Turn 1.', afterMs: 1500 }, { reply: 'Turn 2.' }])
        const scriptFile = join(bin, 'script.json')
        const script = JSON.parse(readFileSync(scriptFile, 'utf8')) as {
          rules: { on: { method?: string }; write?: unknown[] }[]
        }
        for (const rule of script.rules) {
          if (rule.on.method === 'initialize' && Array.isArray(rule.write)) {
            rule.write = [600, rule.write.at(-1)]
          }
        }
        writeFileSync(scriptFile, JSON.stringify(script))

        const starting = launch(['start', '--agent', 'codex', '--cwd', project, '--prompt', 'Turn 1 from start.'])
        let id = ''
        await until('start to create session and launch fake CLI', () => {
          const found = sessionIds(home).find((name) => /^codex-[0-9a-f]{8}$/.test(name))
          if (found) id = found
          return Boolean(found) && existsSync(join(bin, 'log.jsonl'))
        })

        assert.equal(
          isLocked(id, 'launch'),
          true,
          'start must hold <id>.launch.lock across handshake and Turn 1 delivery',
        )
        const concurrent = expectJsonErr(
          await run(['send', id, '--prompt', 'Stolen prompt.', '--json']),
          'concurrent send during start',
        )
        assert.equal(concurrent.error.code, 'busy')

        const started = ok(await starting.result)
        assert.equal(fields(started[0]).get('id'), id)
        assert.equal(isLocked(id, 'launch'), false, 'start must release <id>.launch.lock after Turn 1 delivery')

        ok(await run(['wait', id]))
        assert.deepEqual(
          readEvents(id)
            .filter((event) => event.type === 'input')
            .map((event) => event.text),
          ['Turn 1 from start.'],
        )
      },
    )
  },
)

test(
  'relative SIDELIT_HOME succeeds across start -> wait -> read -> stop from a cwd other than tmpdir',
  opts,
  async (t) => {
    const { run, dir, project } = rig(t, [{ reply: 'Relative home reply.' }])
    const callerCwd = join(dir, 'caller-cwd')
    mkdirSync(callerCwd)
    const relHome = `rel-sidelit-${basename(dir)}`
    const resolvedRelHome = join(callerCwd, relHome)
    const leakedTmpHome = join(tmpdir(), relHome)
    const relOpts: RunOptions = { cwd: callerCwd, env: { SIDELIT_HOME: relHome } }

    t.after(async () => {
      const saved = process.env.SIDELIT_HOME
      for (const candidate of [resolvedRelHome, leakedTmpHome]) {
        if (!existsSync(candidate)) continue
        process.env.SIDELIT_HOME = candidate
        for (const meta of listMetas()) {
          if (isPidAlive(meta.workerPid)) killTree(meta.workerPid)
        }
      }
      if (saved === undefined) delete process.env.SIDELIT_HOME
      else process.env.SIDELIT_HOME = saved
      if (existsSync(leakedTmpHome))
        await rm(leakedTmpHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const started = ok(
      await run(['start', '--agent', 'codex', '--cwd', project, '--prompt', 'Check relative home.'], relOpts),
    )
    const id = fields(started[0]).get('id') ?? assert.fail(`start printed no id:\n${started.join('\n')}`)

    const [waited] = ok(await run(['wait', id], relOpts))
    assert.equal(waited, idleLine(id, 1, 'done'))

    const readOut = ok(await run(['read', id], relOpts))
    assert.equal(inOrder(readOut[0], READ).get('lastTurn.outcome'), 'done')
    assert.ok(readOut.includes('  Relative home reply.'), readOut.join('\n'))

    const [stopped] = ok(await run(['stop', id], relOpts))
    assert.equal(stopped, `${idleLine(id, 1, 'done')} cleanup=confirmed`)
    assert.equal(existsSync(join(resolvedRelHome, 'sessions', id, 'meta.json')), true)
    assert.equal(existsSync(join(leakedTmpHome, 'sessions', id)), false)
  },
)

test('read on an exited non-resumable session recommends start --agent and not send', opts, async (t) => {
  const { run, stage } = rig(t)
  const nonResumable = stage({
    nativeId: null,
    turn: 1,
    status: 'idle',
    lastTurn: { n: 1, outcome: 'done', startedAt: T, endedAt: T, tools: 0 },
    workerPid: null,
    port: null,
    token: null,
  })
  writeReply(nonResumable.id, 1, 'One-shot reply.')

  const textNext = ok(await run(['read', nonResumable.id])).at(-1) ?? ''
  assert.ok(textNext.includes(`${P} start --agent`), textNext)
  assert.equal(textNext.includes(`send ${nonResumable.id}`), false, textNext)

  const json = oneJsonLine(await run(['read', nonResumable.id, '--json']), 0)
  assert.ok(json.result.next.includes(`${P} start --agent`), json.result.next)
  assert.equal(json.result.next.includes(`send ${nonResumable.id}`), false, json.result.next)
})

test('read on a live non-resumable idle session still offers send in next', opts, async (t) => {
  const { run, stage } = rig(t)
  const worker = await fakeWorker(t)
  const liveNonResumable = stage({
    nativeId: null,
    turn: 1,
    status: 'idle',
    lastTurn: { n: 1, outcome: 'done', startedAt: T, endedAt: T, tools: 0 },
    ...worker.fields,
  })
  worker.track(liveNonResumable.id)
  writeReply(liveNonResumable.id, 1, 'Live one-shot reply.')

  const textNext = ok(await run(['read', liveNonResumable.id])).at(-1) ?? ''
  assert.ok(textNext.includes(`${P} send ${liveNonResumable.id}`), textNext)
  assert.equal(textNext.includes('start --agent'), false, textNext)

  const json = oneJsonLine(await run(['read', liveNonResumable.id, '--json']), 0)
  assert.ok(json.result.next.includes(`${P} send ${liveNonResumable.id}`), json.result.next)
  assert.equal(json.result.next.includes('start --agent'), false, json.result.next)
})

test('multi-target stop stops a live session even when an earlier target holds launch.lock', opts, async (t) => {
  const { run, launch, begin, stage, bin } = rig(t, [{ reply: 'Live session reply.' }])
  const scriptFile = join(bin, 'script.json')
  const script = JSON.parse(readFileSync(scriptFile, 'utf8')) as {
    rules: { on: { method?: string }; write?: unknown[] }[]
  }
  for (const rule of script.rules) {
    if (rule.on.method === 'thread/unsubscribe' && Array.isArray(rule.write)) {
      rule.write = [350, ...rule.write]
    }
  }
  writeFileSync(scriptFile, JSON.stringify(script))

  const liveId = await begin()
  ok(await run(['wait', liveId]))
  const livePid = readMeta(liveId)?.workerPid ?? assert.fail(`No workerPid for ${liveId}.`)
  assert.ok(isPidAlive(livePid), 'expected live session worker to be running')

  const busy = stage({ status: 'idle', workerPid: null, port: null, token: null })
  const release = claimLock(busy.id, 'launch') ?? assert.fail('failed to claim launch.lock')
  t.after(() => release())

  let metaAtError: Meta | null | undefined
  const stopping = launch(['stop', busy.id, liveId])
  stopping.child.stderr?.on('data', () => {
    if (metaAtError === undefined && stopping.stderr().includes('error: busy:')) metaAtError = readMeta(liveId)
  })
  failed(await stopping.result, 'busy')
  // liveId must already be stopped cleanly before stop reports the busy error for busy.id.
  assert.equal(metaAtError?.workerPid, null, 'live session was not yet stopped when busy error was printed')
  assert.equal(metaAtError?.cleanup, 'confirmed')
  assert.equal(readMeta(liveId)?.workerPid, null)
  assert.equal(readMeta(liveId)?.cleanup, 'confirmed')
  await until('live worker process to exit after multi-target stop', () => !isPidAlive(livePid))
})

test('look re-reads meta.json when workerAlive returns false after the worker finished cleanly', opts, async (t) => {
  const { stage } = rig(t)
  const doneMeta = stage({
    status: 'idle',
    turn: 1,
    lastTurn: { n: 1, outcome: 'done', startedAt: T, endedAt: T, tools: 2 },
    workerPid: null,
    port: null,
    token: null,
  })
  const dead = deadPid()
  const staleRunningMeta: Meta = {
    ...doneMeta,
    status: 'running',
    lastTurn: { n: 1, startedAt: T, tools: 1 },
    workerPid: dead,
    port: 1,
    token: 'd'.repeat(32),
  }

  const view = await look(staleRunningMeta)
  assert.equal(view.status, 'idle')
  assert.equal(view.lastTurn?.outcome, 'done')
  assert.equal(view.lastTurn?.endedAt, T)
  assert.equal(view.lastTurn?.tools, 2)

  // Negative control: when meta.json on disk still shows running with a dead worker, look synthesizes interrupted.
  const stillRunning = stage({
    status: 'running',
    turn: 1,
    lastTurn: { n: 1, startedAt: T, tools: 1 },
    workerPid: dead,
    port: 1,
    token: 'e'.repeat(32),
  })
  const interrupted = await look(stillRunning)
  assert.equal(interrupted.status, 'idle')
  assert.equal(interrupted.lastTurn?.outcome, 'interrupted')
})

test(
  'look returns starting when meta.status is running with a dead workerPid while launch.lock is held',
  opts,
  async (t) => {
    const { stage } = rig(t)
    const dead = deadPid()
    const runningDead = stage({
      status: 'running',
      turn: 1,
      lastTurn: { n: 1, startedAt: T, tools: 0 },
      workerPid: dead,
      port: 1,
      token: 'f'.repeat(32),
    })
    const release = claimLock(runningDead.id, 'launch') ?? assert.fail('failed to claim launch.lock')
    t.after(() => release())

    const duringLaunch = await look(runningDead)
    assert.equal(duringLaunch.status, 'starting')
    assert.notEqual(duringLaunch.lastTurn?.outcome, 'interrupted')

    release()
    const afterRelease = await look(runningDead)
    assert.equal(afterRelease.status, 'idle')
    assert.equal(afterRelease.lastTurn?.outcome, 'interrupted')
  },
)

test(
  'read surfaces session_lost notice and recommends start --agent when a relaunch wrote handshake_failed on a multi-turn session',
  opts,
  async (t) => {
    const { run, stage } = rig(t)
    const lost = stage({
      nativeId: 'thread-9',
      turn: 1,
      status: 'idle',
      lastTurn: { n: 1, outcome: 'done', startedAt: T, endedAt: T, tools: 0 },
      workerPid: null,
      port: null,
      token: null,
    })
    writeReply(lost.id, 1, 'Turn 1 reply.')
    const detail = 'no rollout found for thread id thread-9'
    for (const record of [
      { seq: 1, ts: T, turn: 1, type: 'input', text: 'Turn 1 prompt.' },
      { seq: 2, ts: T, turn: 1, type: 'text', text: 'Turn 1 reply.' },
      { seq: 3, ts: T, turn: 1, type: 'turn_end', outcome: 'done' },
      { seq: 4, ts: T, turn: 1, type: 'handshake_failed', kind: 'session_lost', detail },
    ]) {
      appendEvent(lost.id, record)
    }

    const out = ok(await run(['read', lost.id]))
    assert.ok(
      out.some((text) => text.includes('session_lost') && text.includes(detail)),
      `expected session_lost notice in read output:\n${out.join('\n')}`,
    )
    const textNext = out.at(-1) ?? ''
    assert.ok(textNext.includes(`${P} start --agent`), textNext)
    assert.equal(textNext.includes(`send ${lost.id}`), false, textNext)

    const json = oneJsonLine(await run(['read', lost.id, '--json']), 0)
    const notices = (json.result.notices ?? []) as { kind?: string; text?: string }[]
    assert.ok(
      notices.some((notice) => notice.kind === 'session_lost' && notice.text?.includes(detail)),
      `expected session_lost notice in JSON output:\n${JSON.stringify(json.result)}`,
    )
    assert.ok(json.result.next.includes(`${P} start --agent`), json.result.next)
    assert.equal(json.result.next.includes(`send ${lost.id}`), false, json.result.next)
  },
)

test(
  'clean unsent rejection on a live non-resumable ACP session exits 1 without stopping the worker so a follow-up send succeeds',
  opts,
  async (t) => {
    const { run, stage } = rig(t)
    const received: { text: string; model?: string; effort?: string }[] = []
    const stops: (number | undefined)[] = []
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10_000)'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    const livePid = sleeper.pid ?? assert.fail('The sleeper process did not start.')

    let sessionId = ''
    const server = await serve({
      send: async (body) => {
        received.push(body)
        const current = readMeta(sessionId) ?? assert.fail(`Missing meta for ${sessionId}`)
        if (body.model === 'bad-model') {
          writeMeta({
            ...current,
            status: 'idle',
            turn: 2,
            lastTurn: {
              n: 2,
              outcome: 'error',
              kind: 'config',
              detail: 'Prompt was not sent. Unknown model.',
              startedAt: T,
              endedAt: T,
              tools: 0,
            },
          })
          return { turn: 2, unsent: { kind: 'config', detail: 'Prompt was not sent. Unknown model.' } }
        }
        writeMeta({
          ...current,
          status: 'running',
          turn: 3,
          lastTurn: { n: 3, startedAt: T, tools: 0 },
        })
        return { turn: 3 }
      },
      stop: async (ifIdleTurn) => {
        stops.push(ifIdleTurn)
        const current = readMeta(sessionId)
        if (current) writeMeta({ ...current, workerPid: null, port: null, token: null })
      },
    })
    t.after(async () => {
      const current = sessionId ? readMeta(sessionId) : null
      if (current) writeMeta({ ...current, workerPid: null, port: null, token: null })
      await server.close()
      try {
        process.kill(livePid)
      } catch {
        // Already exited.
      }
    })

    const session = stage({
      id: newSessionId('agy'),
      agent: 'agy',
      nativeId: null,
      model: null,
      effort: null,
      turn: 1,
      status: 'idle',
      lastTurn: { n: 1, outcome: 'done', startedAt: T, endedAt: T, tools: 0 },
      workerPid: livePid,
      port: server.port,
      token: server.token,
    })
    sessionId = session.id
    writeReply(sessionId, 1, 'Turn 1 reply.')

    const rejected = expectJsonErr(
      await run(['send', sessionId, '--model', 'bad-model', '--prompt', 'Try bad model.', '--json']),
      ['send', sessionId, '--model', 'bad-model'],
    )
    assert.match(rejected.error.message, /Prompt was not sent\. Unknown model\./)
    assert.deepEqual(stops, [], 'clean unsent failure without dirty must not stop the live worker')
    assert.equal(readMeta(sessionId)?.workerPid, livePid)
    assert.equal(isPidAlive(livePid), true)

    const followUp = ok(await run(['send', sessionId, '--prompt', 'Continue on same session.']))
    assert.equal(fields(followUp[0]).get('id'), sessionId)
    assert.equal(fields(followUp[0]).get('status'), 'running')
    assert.deepEqual(stops, [])
    assert.deepEqual(received, [{ text: 'Try bad model.', model: 'bad-model' }, { text: 'Continue on same session.' }])
    assert.equal(readMeta(sessionId)?.workerPid, livePid)
  },
)

test(
  'start --agent codex receiving an async turn/start RPC error exits 1, prints the error, and cleans up the empty session dir',
  opts,
  async (t) => {
    const { run, project, home, bin } = rig(t, [{ reply: 'Unused.' }])
    const scriptFile = join(bin, 'script.json')
    const script = JSON.parse(readFileSync(scriptFile, 'utf8')) as { rules: { on: { method?: string } }[] }
    const rules = script.rules.filter((rule) => rule.on.method !== 'turn/start')
    rules.push({
      on: { method: 'turn/start' },
      write: [50, [{ id: '$id', error: { code: -32600, message: 'unknown model gpt-0' } }]],
    } as (typeof rules)[number])
    writeFileSync(scriptFile, JSON.stringify({ ...script, rules }))

    const result = await run(['start', '--agent', 'codex', '--cwd', project, '--prompt', 'Review the diff.'])
    const shown = `exit ${result.code}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`
    assert.equal(result.code, 1, shown)
    assert.match(result.err.at(-1) ?? '', /^error: \S/, shown)
    assert.match(result.stderr, /unknown model gpt-0/, shown)
    assert.deepEqual(sessionIds(home), [], `empty Turn-1 session dir was not cleaned up:\n${shown}`)
  },
)

test(
  'stop fails with code=busy without stopping the worker when launch.lock is held and a live worker port is bound',
  opts,
  async (t) => {
    const { run, stage } = rig(t)
    let stopCalls = 0
    const server = await serve({
      send: async () => ({ turn: 2 }),
      stop: async () => {
        stopCalls += 1
      },
    })
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10_000)'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    const livePid = sleeper.pid ?? assert.fail('The sleeper process did not start.')
    const staged = stage({
      status: 'idle',
      workerPid: livePid,
      port: server.port,
      token: server.token,
    })
    const release = claimLock(staged.id, 'launch') ?? assert.fail('failed to claim launch.lock')
    t.after(async () => {
      release()
      const current = readMeta(staged.id)
      if (current) writeMeta({ ...current, workerPid: null, port: null, token: null })
      await server.close()
      try {
        process.kill(livePid)
      } catch {
        // Already exited.
      }
    })

    failed(await run(['stop', staged.id]), 'busy')
    const err = oneJsonLine(await run(['stop', staged.id, '--json']), 1)
    assert.equal(err.ok, false)
    assert.equal(err.error.code, 'busy')
    assert.equal(stopCalls, 0, 'stop must not call /stop on the worker while launch.lock is held')
    assert.equal(isPidAlive(livePid), true, 'worker process must remain alive')
    assert.equal(readMeta(staged.id)?.workerPid, livePid)
  },
)

test(
  'concurrent stop arriving before a delayed turn/start RPC error still fails send with exit 1 and rolls back meta.model',
  opts,
  async (t) => {
    const { run, launch, begin, bin } = rig(t, [{ reply: 'First.' }])
    const scriptFile = join(bin, 'script.json')
    const script = JSON.parse(readFileSync(scriptFile, 'utf8')) as { rules: object[] }
    script.rules.push({
      on: { method: 'turn/start' },
      write: [800, [{ id: '$id', error: { code: -32600, message: 'unknown model invalid-model' } }]],
    })
    writeFileSync(scriptFile, JSON.stringify(script))

    const id = await begin()
    ok(await run(['wait', id]))
    assert.equal(readMeta(id)?.model, null, 'sanity: turn 1 opened without an explicit model')

    const logFile = join(bin, 'log.jsonl')
    const turnStarts = () =>
      existsSync(logFile)
        ? readFileSync(logFile, 'utf8')
            .split('\n')
            .filter(Boolean)
            .filter((entry) => {
              try {
                return (JSON.parse(entry) as { method?: string }).method === 'turn/start'
              } catch {
                return false
              }
            }).length
        : 0

    const sending = launch(['send', id, '--model', 'invalid-model', '--prompt', 'Try invalid model.'])
    await until('turn 2 turn/start to reach fake codex', () => turnStarts() >= 2)

    const stopping = launch(['stop', id])
    const [sendResult, stopResult] = await Promise.all([sending.result, stopping.result])

    const sendShown = `send exit ${sendResult.code}\nstdout:\n${sendResult.stdout}\nstderr:\n${sendResult.stderr}`
    ok(stopResult)
    assert.equal(sendResult.code, 1, sendShown)
    assert.equal(readMeta(id)?.model, null, `meta.model was not rolled back:\n${sendShown}`)
  },
)

test(
  'start validates repeatable --add-dir, deduplicates and persists addDirs across relaunches, and projects them in JSON',
  opts,
  async (t) => {
    const { run, dir, project, bin } = rig(t, [{ reply: 'First.' }, { reply: 'Second.' }])
    const extraA = join(dir, 'extra-a')
    const extraB = join(dir, 'extra-b')
    const regularFile = join(dir, 'not-a-dir.txt')
    mkdirSync(extraA)
    mkdirSync(extraB)
    writeFileSync(regularFile, 'plain file\n')

    for (const bad of [join(dir, 'does-not-exist'), regularFile]) {
      failed(await run(['start', '--agent', 'codex', '--cwd', project, '--add-dir', bad, '--prompt', 'Hi.']), 'usage')
    }

    const started = oneJsonLine(
      await run([
        'start',
        '--agent',
        'codex',
        '--cwd',
        project,
        '--add-dir',
        extraA,
        '--add-dir',
        extraB,
        '--add-dir',
        extraA,
        '--prompt',
        'Inspect sibling repos.',
        '--json',
      ]),
      0,
    )
    const id = String(started.result.id)
    assert.deepEqual(started.result.addDirs, [extraA, extraB])
    assert.deepEqual(readMeta(id)?.addDirs, [extraA, extraB])

    ok(await run(['wait', id]))
    const readJson = oneJsonLine(await run(['read', id, '--json']), 0)
    const readSessions = readJson.result.sessions as Array<{ addDirs?: string[] }>
    assert.deepEqual(readSessions[0]?.addDirs, [extraA, extraB])

    // Stopping and sending relaunches the worker and must preserve persisted addDirs on thread/resume.
    ok(await run(['stop', id]))
    ok(await run(['send', id, '--prompt', 'Follow up.']))
    ok(await run(['wait', id]))

    const frames = readFileSync(join(bin, 'log.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { method?: string; params?: { config?: Record<string, unknown> } })
    const startFrame = frames.find((f) => f.method === 'thread/start')
    const resumeFrame = frames.find((f) => f.method === 'thread/resume')
    assert.deepEqual(startFrame?.params?.config?.['sandbox_workspace_write.writable_roots'], [extraA, extraB])
    assert.deepEqual(resumeFrame?.params?.config?.['sandbox_workspace_write.writable_roots'], [extraA, extraB])
  },
)

// ── Helpers ─────────────────────────────────────────────────────────────────

interface Run {
  code: number | null
  stdout: string
  stderr: string
  out: string[]
  err: string[]
}

interface RunOptions {
  env?: Record<string, string>
  cwd?: string
}

interface Turn {
  reply: string
  afterMs?: number
}

const shQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

function killTree(pid: number | null | undefined): void {
  if (pid === null || pid === undefined) return
  if (process.platform === 'win32') {
    spawnSync(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
  }
}

function rig(t: TestContext, turns?: Turn[], permission: Permission = 'write') {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'sidelit-cli-')))
  const home = join(dir, 'home')
  const project = join(dir, 'project')
  const bin = join(dir, 'bin')
  for (const folder of [home, project, bin]) mkdirSync(folder)
  if (turns) installCodex(bin, turns, permission)
  process.env.SIDELIT_HOME = home
  const env = {
    ...inherited,
    PATH: process.platform === 'win32' ? `${bin}${delimiter}${nodeOnlyDir()}` : bin,
    SIDELIT_HOME: home,
    SIDELIT_POLL_MS: '50',
    SIDELIT_KEEPALIVE_MS: '200',
  }
  const children = new Set<ReturnType<typeof spawn>>()

  function launch(args: string[], options: RunOptions = {}) {
    const child = spawn(process.execPath, [PEER, ...args], {
      cwd: options.cwd ?? dir,
      env: { ...env, ...options.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    children.add(child)
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk
    })
    const timer = setTimeout(() => child.kill(), 60_000)
    const result = new Promise<Run>((resolve, reject) => {
      child.on('error', reject)
      child.on('close', (code) => {
        clearTimeout(timer)
        resolve({ code, stdout, stderr, out: lines(stdout), err: lines(stderr) })
      })
    })
    return { child, result, stdout: () => stdout, stderr: () => stderr }
  }

  const run = (args: string[], options?: RunOptions) => launch(args, options).result

  t.after(async () => {
    process.env.SIDELIT_HOME = home
    for (const child of children) if (child.exitCode === null) child.kill()
    const started = listMetas().filter((meta) => meta.workerPid !== null)
    if (started.length > 0) await run(['stop', ...started.map((meta) => meta.id)])
    for (const { id } of started) {
      const pid = readMeta(id)?.workerPid ?? null
      if (isPidAlive(pid)) killTree(pid)
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  })

  return {
    dir,
    home,
    project,
    bin,
    launch,
    run,
    stage(more: Partial<Meta> = {}): Meta {
      const meta: Meta = {
        v: 4,
        id: newSessionId('codex'),
        agent: 'codex',
        cwd: project,
        title: null,
        owner: null,
        nativeId: 'thread-9',
        model: 'gpt-6.3-astra',
        effort: 'high',
        permission,
        status: 'idle',
        turn: 1,
        lastTurn: { n: 1, outcome: 'done', startedAt: T, endedAt: T, tools: 0 },
        stallAfterSec: null,
        cleanup: null,
        leftoverPid: null,
        createdAt: T,
        updatedAt: T,
        workerPid: null,
        port: null,
        token: null,
        ...more,
      }
      writeMeta(meta)
      return meta
    },
    async begin(): Promise<string> {
      const started = await run(['start', '--agent', 'codex', '--cwd', project, '--prompt', 'Review the diff.'])
      return fields(ok(started)[0]).get('id') ?? assert.fail(`start printed no id:\n${started.stdout}`)
    },
  }
}

function installCodex(bin: string, turns: Turn[], permission: Permission): void {
  installFakeCodex(bin, { permission })
  const file = join(bin, 'script.json')
  const script = JSON.parse(readFileSync(file, 'utf8')) as { rules: { on: { method?: string } }[] }
  const note = (method: string, params: object) => ({ method, params: { threadId: THREAD, ...params } })
  const rules: object[] = script.rules.filter((rule) => rule.on.method !== 'turn/start')
  for (const [index, { reply, afterMs = 0 }] of turns.entries()) {
    const id = `turn-${index + 1}`
    const turn = (status: string) => ({ turn: { id, status, error: null } })
    const message = { type: 'agentMessage', id: `msg-${index + 1}`, text: reply }
    rules.push({
      on: { method: 'turn/start' },
      write: [
        [{ id: '$id', result: turn('inProgress') }, note('turn/started', turn('inProgress'))],
        afterMs,
        [note('item/completed', { turnId: id, item: message }), note('turn/completed', turn('completed'))],
      ],
    })
  }
  writeFileSync(file, JSON.stringify({ ...script, rules }))
}

function ok(run: Run): string[] {
  assert.equal(run.code, 0, `exit ${run.code}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`)
  assert.match(run.out.at(-1) ?? '', /^next: /, `stdout does not end with next:\n${run.stdout}`)
  return run.out
}

function failed(run: Run, code: string): string {
  const last = run.err.at(-1) ?? ''
  assert.equal(run.code, 1, `exit ${run.code}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`)
  assert.match(last, new RegExp(`^error: ${code}: \\S`), `stderr:\n${run.stderr}`)
  assert.match(run.out.at(-1) ?? '', /^next: /, `stdout does not end with next:\n${run.stdout}`)
  return last
}

interface JsonOutput {
  ok: boolean
  result: { next: string; [field: string]: unknown }
  error: { code: string; message: string; next: string; id?: string }
}

function oneJsonLine(run: Run, code: number): JsonOutput {
  assert.equal(run.code, code, `exit ${run.code}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`)
  assert.equal(run.out.length, 1, `not one line:\n${run.stdout}`)
  return JSON.parse(run.stdout)
}

function lines(text: string): string[] {
  return text === '' ? [] : text.replace(/\r?\n$/, '').split(/\r?\n/)
}

function shown(value: unknown): string {
  if (Array.isArray(value)) return value.length === 0 ? 'none' : value.map(shown).join(',')
  const text = String(value)
  return /^[^\s"',=]+$/.test(text) ? text : JSON.stringify(text)
}

function line(pairs: [string, unknown][]): string {
  return pairs
    .filter(([, value]) => value !== null && value !== undefined && value !== false)
    .map(([name, value]) => `${name}=${shown(value)}`)
    .join(' ')
}

function fields(text: string | undefined): Map<string, string> {
  if (text === undefined) assert.fail('There is no such line.')
  const found = new Map<string, string>()
  const pair = /([A-Za-z][\w.]*)=("(?:[^"\\]|\\.)*"|[^\s"]+)(?: |$)/y
  while (pair.lastIndex < text.length) {
    const match = pair.exec(text) ?? assert.fail(`Not a field line: ${text}`)
    found.set(match[1] as string, match[2] as string)
  }
  return found
}

function inOrder(text: string | undefined, order: string[]): Map<string, string> {
  const found = fields(text)
  const names = [...found.keys()]
  assert.deepEqual(
    names,
    order.filter((name) => names.includes(name)),
    `fields out of order or unknown: ${text}`,
  )
  return found
}

function idleLine(id: string, n: number, outcome: string, permission: Permission = 'write', title?: string): string {
  return line([
    ['id', id],
    ['agent', 'codex'],
    ...(title ? ([['title', title]] as [string, unknown][]) : []),
    ['permission', permission],
    ['status', 'idle'],
    ['lastTurn.n', n],
    ['lastTurn.outcome', outcome],
  ])
}

function eventLines(output: string[]): unknown[] {
  return output.slice(2, -1).map((text) => {
    assert.ok(text.startsWith('  {'), `not an indented event: ${text}`)
    return JSON.parse(text.slice(2))
  })
}

function sessionIds(home: string): string[] {
  const root = join(home, 'sessions')
  return existsSync(root) ? readdirSync(root) : []
}

function snapshot(id: string): Record<string, string> {
  const dir = sessionDir(id)
  return Object.fromEntries(
    readdirSync(dir).map((name) => {
      const stat = statSync(join(dir, name))
      return [name, stat.isFile() ? `${stat.mtimeMs} ${readFileSync(join(dir, name), 'utf8')}` : 'directory']
    }),
  )
}

async function until(what: string, done: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!done()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}.`)
    await delay(25)
  }
}

interface EnrichedSessionJson {
  id: string
  cwd?: string
  createdAt?: string
  updatedAt?: string
  model?: string
  effort?: string
  requestedModel?: string
  requestedEffort?: string
  nativeId?: string
  lastTurn?: {
    n?: number
    outcome?: string
    startedAt?: string
    endedAt?: string
    model?: string
    tools?: number
    usage?: Record<string, number>
  }
}

function stageRawSession(
  home: string,
  meta: Meta,
  extra: { live?: Live; reply?: { turn: number; text: string } } = {},
): void {
  const dir = join(home, 'sessions', meta.id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8')
  if (extra.live) writeFileSync(join(dir, 'live.json'), JSON.stringify(extra.live), 'utf8')
  if (extra.reply) writeFileSync(join(dir, `reply-${extra.reply.turn}.md`), extra.reply.text, 'utf8')
}

function assertNoLeakedSecrets(payload: unknown, rawStdout: string): void {
  const forbiddenKeys = new Set(['port', 'token', 'owner'])
  const walk = (value: unknown, trail: string): void => {
    if (Array.isArray(value)) {
      for (const [i, item] of value.entries()) walk(item, `${trail}[${i}]`)
      return
    }
    if (typeof value !== 'object' || value === null) return
    for (const [key, nested] of Object.entries(value)) {
      assert.equal(forbiddenKeys.has(key), false, `leaked internal field ${trail}.${key}`)
      walk(nested, `${trail}.${key}`)
    }
  }
  walk(payload, '$')
  for (const secret of ['54321', 'secret-token', 'owner-1']) {
    assert.equal(rawStdout.includes(secret), false, `raw JSON leaked ${secret}: ${rawStdout}`)
  }
}

async function fakeWorker(t: TestContext) {
  const server = await serve({ send: async () => ({ turn: 1 }), stop: async () => {} })
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10_000)'], {
    stdio: 'ignore',
    windowsHide: true,
  })
  const livePid = sleeper.pid ?? assert.fail('The sleeper process did not start.')
  const ids: string[] = []
  t.after(async () => {
    for (const id of ids) {
      const meta = readMeta(id)
      if (meta) writeMeta({ ...meta, workerPid: null, port: null, token: null })
    }
    await server.close()
    try {
      process.kill(livePid)
    } catch {
      // Already exited.
    }
  })
  return {
    fields: { workerPid: livePid, port: server.port, token: server.token },
    track: (id: string) => void ids.push(id),
  }
}

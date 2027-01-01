// Black-box CLI contract tests for `sidelit read <id>... --turns [--json]`.
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { appendEvent, type Meta, sessionDir, writeMeta } from '../../sidelit/scripts/host/store.ts'
import { expectErr, expectJsonErr, expectJsonOk, expectOk, isolatedHome, runCli } from '../helpers/cli.ts'

const opts = { timeout: 30_000 }

const T0 = '2026-12-10T09:00:00.000Z'
const T1 = '2026-12-10T09:00:10.000Z'
const T2 = '2026-12-10T09:01:00.000Z'
const T3 = '2026-12-10T09:01:30.000Z'
const T4 = '2026-12-10T09:02:00.000Z'
const T5 = '2026-12-10T09:02:20.000Z'

interface TurnUsage {
  inputTokens?: number
  cachedInputTokens?: number
  cacheWriteInputTokens?: number
  cacheWrite1hInputTokens?: number
  outputTokens?: number
  costUsd?: number
}

interface TurnContext {
  used: number
  size: number
}

interface TurnEntry {
  n: number
  startedAt?: string
  endedAt?: string
  outcome?: string
  kind?: string
  model?: string
  tools?: number
  failedTools?: number
  brief?: string
  briefId?: string
  usage?: TurnUsage
  context?: TurnContext
}

interface SessionTurnsRow {
  id: string
  status: string
  updatedAt: string
  turns: TurnEntry[]
}

interface ReadTurnsResult {
  sessions: SessionTurnsRow[]
  next: string
}

function makeMeta(id: string, cwd: string, overrides: Partial<Meta> = {}): Meta {
  return {
    v: 4,
    id,
    agent: 'codex',
    cwd,
    title: null,
    owner: null,
    nativeId: 'thread-1',
    model: 'gpt-6.3-astra',
    effort: 'high',
    permission: 'readonly',
    status: 'idle',
    turn: 0,
    lastTurn: null,
    stallAfterSec: null,
    cleanup: null,
    leftoverPid: null,
    createdAt: T0,
    updatedAt: T0,
    workerPid: null,
    port: null,
    token: null,
    ...overrides,
  }
}

function stageSession(
  id: string,
  cwd: string,
  events: ({ turn: number; type: string; ts?: string } & Record<string, unknown>)[],
  metaOverrides: Partial<Meta> = {},
): Meta {
  const meta = makeMeta(id, cwd, metaOverrides)
  writeMeta(meta)
  for (const [i, event] of events.entries()) {
    appendEvent(id, { seq: i + 1, ts: T0, ...event })
  }
  return meta
}

test('read <id1> <id2> --turns --json preserves first-seen order and deduplicates repeated IDs', opts, async (t) => {
  const { home } = isolatedHome(t, 'sidelit-read-turns-order-')
  const idA = 'codex-1111aaaa'
  const idB = 'codex-2222bbbb'

  // Give B a newer updatedAt than A so output order proves CLI argument order rather than timestamp sorting.
  stageSession(
    idA,
    home,
    [
      { ts: T0, turn: 1, type: 'input', text: 'Audit module A.' },
      { ts: T1, turn: 1, type: 'turn_end', outcome: 'done', model: 'gpt-6.3-astra' },
    ],
    {
      turn: 1,
      updatedAt: T1,
      lastTurn: { n: 1, outcome: 'done', startedAt: T0, endedAt: T1, tools: 0 },
    },
  )
  stageSession(
    idB,
    home,
    [
      { ts: T2, turn: 1, type: 'input', text: 'Audit module B.' },
      { ts: T3, turn: 1, type: 'turn_end', outcome: 'done', model: 'gpt-6.4-fast' },
    ],
    {
      turn: 1,
      updatedAt: T3,
      lastTurn: { n: 1, outcome: 'done', startedAt: T2, endedAt: T3, tools: 0 },
    },
  )

  const env = { SIDELIT_HOME: home }

  const forward = expectJsonOk<ReadTurnsResult>(await runCli(['read', idA, idB, '--turns', '--json'], { env }), [
    'read',
    idA,
    idB,
    '--turns',
    '--json',
  ])
  assert.deepEqual(
    forward.result.sessions.map((s) => ({ id: s.id, status: s.status, updatedAt: s.updatedAt })),
    [
      { id: idA, status: 'idle', updatedAt: T1 },
      { id: idB, status: 'idle', updatedAt: T3 },
    ],
  )
  assert.equal(forward.result.sessions[0]?.turns.length, 1)
  assert.equal(forward.result.sessions[1]?.turns.length, 1)
  assert.equal(typeof forward.result.next, 'string')
  assert.ok(forward.result.next.length > 0)

  const reversed = expectJsonOk<ReadTurnsResult>(await runCli(['read', idB, idA, '--turns', '--json'], { env }), [
    'read',
    idB,
    idA,
    '--turns',
    '--json',
  ])
  assert.deepEqual(
    reversed.result.sessions.map((s) => s.id),
    [idB, idA],
  )

  const deduped = expectJsonOk<ReadTurnsResult>(await runCli(['read', idA, idB, idA, '--turns', '--json'], { env }), [
    'read',
    idA,
    idB,
    idA,
    '--turns',
    '--json',
  ])
  assert.deepEqual(
    deduped.result.sessions.map((s) => s.id),
    [idA, idB],
  )
})

test(
  'read --turns --json folds multiple turns with timestamps, outcome, kind, model, usage, and context',
  opts,
  async (t) => {
    const { home } = isolatedHome(t, 'sidelit-read-turns-fold-')
    const id = 'codex-3333cccc'
    const usage1 = { inputTokens: 1200, cachedInputTokens: 400, outputTokens: 250 }
    const context1 = { used: 42_000, size: 200_000 }
    const usage2 = { inputTokens: 500, outputTokens: 50, costUsd: 0.015 }
    const context2 = { used: 48_000, size: 200_000 }

    stageSession(
      id,
      home,
      [
        { ts: T0, turn: 1, type: 'input', text: 'Inspect the parser.' },
        { ts: '2026-12-10T09:00:05.000Z', turn: 1, type: 'text', text: 'Parser looks solid.' },
        {
          ts: T1,
          turn: 1,
          type: 'turn_end',
          outcome: 'done',
          model: 'gpt-6.3-astra',
          usage: usage1,
          context: context1,
        },
        { ts: T2, turn: 2, type: 'input', text: 'Run the benchmark.' },
        {
          ts: T3,
          turn: 2,
          type: 'turn_end',
          outcome: 'error',
          kind: 'provider',
          detail: 'Upstream disconnected',
          model: 'gpt-6.4-fast',
          usage: usage2,
          context: context2,
        },
      ],
      {
        turn: 2,
        updatedAt: T3,
        lastTurn: {
          n: 2,
          outcome: 'error',
          kind: 'provider',
          detail: 'Upstream disconnected',
          startedAt: T2,
          endedAt: T3,
          model: 'gpt-6.4-fast',
          tools: 0,
          usage: usage2,
          context: context2,
        },
      },
    )

    const env = { SIDELIT_HOME: home }
    const res = expectJsonOk<ReadTurnsResult>(await runCli(['read', id, '--turns', '--json'], { env }), [
      'read',
      id,
      '--turns',
      '--json',
    ])
    assert.equal(res.result.sessions.length, 1)
    const session = res.result.sessions[0]
    assert.ok(session)
    assert.equal(session.id, id)
    assert.equal(session.status, 'idle')
    assert.equal(session.updatedAt, T3)
    assert.equal(session.turns.length, 2)

    const [turn1, turn2] = session.turns
    assert.ok(turn1)
    assert.ok(turn2)

    assert.equal(turn1.n, 1)
    assert.equal(turn1.startedAt, T0)
    assert.equal(turn1.endedAt, T1)
    assert.equal(turn1.outcome, 'done')
    assert.equal(turn1.kind, undefined)
    assert.equal(turn1.model, 'gpt-6.3-astra')
    assert.deepEqual(turn1.usage, usage1)
    assert.deepEqual(turn1.context, context1)

    assert.equal(turn2.n, 2)
    assert.equal(turn2.startedAt, T2)
    assert.equal(turn2.endedAt, T3)
    assert.equal(turn2.outcome, 'error')
    assert.equal(turn2.kind, 'provider')
    assert.equal(turn2.model, 'gpt-6.4-fast')
    assert.deepEqual(turn2.usage, usage2)
    assert.deepEqual(turn2.context, context2)
  },
)

test(
  'read --turns --json deduplicates tool calls by key and avoids double-counting repeated failures',
  opts,
  async (t) => {
    const { home } = isolatedHome(t, 'sidelit-read-turns-tools-')
    const id = 'codex-4444dddd'

    stageSession(
      id,
      home,
      [
        // Turn 1: started -> completed on same key => tools: 1, no failedTools.
        { ts: T0, turn: 1, type: 'input', text: 'Run tests.' },
        { ts: T0, turn: 1, type: 'tool', key: 'call-1', name: 'shell', status: 'started', detail: 'npm test' },
        { ts: T1, turn: 1, type: 'tool', key: 'call-1', name: 'shell', status: 'completed', ms: 40 },
        { ts: T1, turn: 1, type: 'turn_end', outcome: 'done' },
        // Turn 2: started -> failed on same key => tools: 1, failedTools: 1.
        { ts: T2, turn: 2, type: 'input', text: 'Run lint.' },
        { ts: T2, turn: 2, type: 'tool', key: 'call-2', name: 'shell', status: 'started', detail: 'npm run lint' },
        { ts: T3, turn: 2, type: 'tool', key: 'call-2', name: 'shell', status: 'failed', ms: 15 },
        { ts: T3, turn: 2, type: 'turn_end', outcome: 'done' },
        // Turn 3: repeated failed on same key must not double-count failedTools; separate completed key increments tools.
        { ts: T4, turn: 3, type: 'input', text: 'Check git status.' },
        { ts: T4, turn: 3, type: 'tool', key: 'call-3', name: 'shell', status: 'started', detail: 'git status' },
        { ts: T4, turn: 3, type: 'tool', key: 'call-3', name: 'shell', status: 'failed', ms: 10 },
        { ts: T4, turn: 3, type: 'tool', key: 'call-3', name: 'shell', status: 'failed', ms: 12 },
        { ts: T5, turn: 3, type: 'tool', key: 'call-4', name: 'read_file', status: 'started', detail: 'README.md' },
        { ts: T5, turn: 3, type: 'tool', key: 'call-4', name: 'read_file', status: 'completed', ms: 5 },
        { ts: T5, turn: 3, type: 'turn_end', outcome: 'done' },
      ],
      {
        turn: 3,
        updatedAt: T5,
        lastTurn: { n: 3, outcome: 'done', startedAt: T4, endedAt: T5, tools: 2 },
      },
    )

    const env = { SIDELIT_HOME: home }
    const res = expectJsonOk<ReadTurnsResult>(await runCli(['read', id, '--turns', '--json'], { env }), [
      'read',
      id,
      '--turns',
      '--json',
    ])
    const turns = res.result.sessions[0]?.turns ?? []
    assert.equal(turns.length, 3)

    const [t1, t2, t3] = turns
    assert.ok(t1 && t2 && t3)

    assert.equal(t1.tools, 1)
    assert.equal(Object.hasOwn(t1, 'failedTools'), false, `unexpected failedTools: ${JSON.stringify(t1)}`)

    assert.equal(t2.tools, 1)
    assert.equal(t2.failedTools, 1)

    assert.equal(t3.tools, 2)
    assert.equal(t3.failedTools, 1)
  },
)

test(
  'read --turns --json truncates long prompts with balanced backticks, distinct briefId, and redacts conversation://<uuid>',
  opts,
  async (t) => {
    const { home } = isolatedHome(t, 'sidelit-read-turns-brief-')
    const id = 'codex-5555eeee'

    // Build a 279-char prefix with a backtick span crossing the ~240-char truncation point.
    const head = 'Inspect module behavior across edge cases: '.repeat(5) // 215 chars
    const codeSpan = '`identifier_that_spans_the_truncation_cutoff_point_0123456789`' // 62 chars (indices 215..276)
    const sharedPrefix = `${head}${codeSpan} x` // 279 chars
    assert.equal(sharedPrefix.length, 279)

    const promptA = `${sharedPrefix}A${'p'.repeat(40)}` // 320 chars; differs at char 280
    const promptB = `${sharedPrefix}B${'q'.repeat(40)}` // 320 chars; differs at char 280
    assert.ok(promptA.length > 300 && promptB.length > 300)
    assert.equal(promptA.slice(0, 250), promptB.slice(0, 250))
    assert.notEqual(promptA[279], promptB[279])

    const rawUuid = '123e4567-e89b-12d3-a456-426614174000'
    const promptWithConversation = `Follow up on conversation://${rawUuid} and verify the patch.`

    stageSession(
      id,
      home,
      [
        { ts: T0, turn: 1, type: 'input', text: promptA },
        { ts: T1, turn: 1, type: 'turn_end', outcome: 'done' },
        { ts: T2, turn: 2, type: 'input', text: promptB },
        { ts: T3, turn: 2, type: 'turn_end', outcome: 'done' },
        { ts: T4, turn: 3, type: 'input', text: promptWithConversation },
        { ts: T5, turn: 3, type: 'turn_end', outcome: 'done' },
      ],
      {
        turn: 3,
        updatedAt: T5,
        lastTurn: { n: 3, outcome: 'done', startedAt: T4, endedAt: T5, tools: 0 },
      },
    )

    const env = { SIDELIT_HOME: home }
    const raw = await runCli(['read', id, '--turns', '--json'], { env })
    assert.equal(raw.stdout.includes(rawUuid), false, `raw UUID leaked in JSON stdout:\n${raw.stdout}`)

    const res = expectJsonOk<ReadTurnsResult>(raw, ['read', id, '--turns', '--json'])
    const turns = res.result.sessions[0]?.turns ?? []
    assert.equal(turns.length, 3)

    const [t1, t2, t3] = turns
    assert.ok(t1 && t2 && t3)
    const brief1 = t1.brief
    const brief2 = t2.brief
    const brief3 = t3.brief
    assert.ok(typeof brief1 === 'string')
    assert.ok(typeof brief2 === 'string')
    assert.equal(brief1, brief2)
    assert.ok(brief1.length <= 241, `expected brief <= 241 chars, got ${brief1.length}: ${brief1}`)
    assert.ok(brief1.endsWith('…'), `expected brief to end with ellipsis: ${brief1}`)
    assert.equal((brief1.match(/`/g)?.length ?? 0) % 2, 0, `expected balanced backticks in brief: ${brief1}`)

    assert.match(t1.briefId ?? '', /^[0-9a-f]{16}$/)
    assert.match(t2.briefId ?? '', /^[0-9a-f]{16}$/)
    assert.notEqual(t1.briefId, t2.briefId)

    assert.ok(typeof brief3 === 'string')
    assert.equal(brief3.includes(rawUuid), false, `raw UUID leaked in brief: ${brief3}`)
    assert.match(brief3, /conversation:\/\/[0-9a-f]{16}(?![0-9a-f-])/)
    assert.match(t3.briefId ?? '', /^[0-9a-f]{16}$/)
  },
)

test('read <id> --turns text mode prints id, status, turns count, and next guidance', opts, async (t) => {
  const { home } = isolatedHome(t, 'sidelit-read-turns-text-')
  const id = 'codex-6666ffff'
  const rawUuid = 'abcdef01-2345-6789-abcd-ef0123456789'

  stageSession(
    id,
    home,
    [
      { ts: T0, turn: 1, type: 'input', text: `Check conversation://${rawUuid} first.` },
      { ts: T1, turn: 1, type: 'turn_end', outcome: 'done', model: 'gpt-6.3-astra' },
      { ts: T2, turn: 2, type: 'input', text: 'Summarize findings.' },
      { ts: T3, turn: 2, type: 'turn_end', outcome: 'done', model: 'gpt-6.3-astra' },
    ],
    {
      turn: 2,
      updatedAt: T3,
      lastTurn: { n: 2, outcome: 'done', startedAt: T2, endedAt: T3, tools: 0 },
    },
  )

  const env = { SIDELIT_HOME: home }
  const res = await runCli(['read', id, '--turns'], { env })
  const out = expectOk(res)
  assert.ok(
    out.some((line) => new RegExp(`(?:^|\\s)id=${id}\\s+status=idle\\s+turns=2(?:\\s|$)`).test(line)),
    `missing summary line in stdout:\n${res.stdout}`,
  )
  assert.equal(res.stdout.includes(rawUuid), false, `raw UUID leaked in text stdout:\n${res.stdout}`)
})

test('read --turns handles usage conflicts, multi-ID without --turns, and unknown session IDs', opts, async (t) => {
  const { home } = isolatedHome(t, 'sidelit-read-turns-err-')
  const id1 = 'codex-7777aaaa'
  const id2 = 'codex-8888bbbb'

  stageSession(id1, home, [], { updatedAt: T0 })
  stageSession(id2, home, [], { updatedAt: T1 })

  const env = { SIDELIT_HOME: home }

  // Multiple IDs without --turns still fails with usage ("Unexpected arguments").
  const multiNoTurnsJson = expectJsonErr(await runCli(['read', id1, id2, '--json'], { env }), [
    'read',
    id1,
    id2,
    '--json',
  ])
  assert.equal(multiNoTurnsJson.error.code, 'usage')
  assert.match(multiNoTurnsJson.error.message, /Unexpected arguments/i)

  const multiNoTurnsText = await runCli(['read', id1, id2], { env })
  const multiErrLine = expectErr(multiNoTurnsText, 'usage')
  assert.match(multiErrLine, /Unexpected arguments/i)

  // Combining --turns with --full, --events, or --since 0 fails with usage.
  for (const args of [
    ['read', id1, '--turns', '--full', '--json'],
    ['read', id1, '--turns', '--events', '--json'],
    ['read', id1, '--turns', '--since', '0', '--json'],
    ['read', id1, '--turns', '--events', '--since', '0', '--json'],
    ['read', '--turns', '--json'],
  ]) {
    const err = expectJsonErr(await runCli(args, { env }), args)
    assert.equal(err.error.code, 'usage', `expected usage for ${JSON.stringify(args)}`)
  }

  // Unknown session ID (0 requested sessions exist) and malformed IDs fail with not_found.
  for (const args of [
    ['read', 'codex-deadbeef', '--turns', '--json'],
    ['read', 'codex-deadbeef', 'codex-feedface', '--turns', '--json'],
    ['read', '../bad', '--turns', '--json'],
    ['read', id1, '../bad', '--turns', '--json'],
  ]) {
    const err = expectJsonErr(await runCli(args, { env }), args)
    assert.equal(err.error.code, 'not_found', `expected not_found for ${JSON.stringify(args)}`)
  }

  expectErr(await runCli(['read', 'codex-deadbeef', '--turns'], { env }), 'not_found')
  expectErr(await runCli(['read', '../bad', '--turns'], { env }), 'not_found')
})

test(
  'read <validId> <deletedId> --turns --json skips concurrently deleted sessions instead of failing the batch',
  opts,
  async (t) => {
    const { home } = isolatedHome(t, 'sidelit-read-turns-concurrent-del-')
    const validId = 'codex-9999aaaa'
    const deletedId = 'codex-9999bbbb'

    stageSession(
      validId,
      home,
      [
        { ts: T0, turn: 1, type: 'input', text: 'Surviving session prompt.' },
        { ts: T1, turn: 1, type: 'turn_end', outcome: 'done', model: 'gpt-6.3-astra' },
      ],
      {
        turn: 1,
        updatedAt: T1,
        lastTurn: { n: 1, outcome: 'done', startedAt: T0, endedAt: T1, tools: 0 },
      },
    )
    stageSession(
      deletedId,
      home,
      [
        { ts: T2, turn: 1, type: 'input', text: 'Soon-to-be-cleaned prompt.' },
        { ts: T3, turn: 1, type: 'turn_end', outcome: 'done', model: 'gpt-6.3-astra' },
      ],
      {
        turn: 1,
        updatedAt: T3,
        lastTurn: { n: 1, outcome: 'done', startedAt: T2, endedAt: T3, tools: 0 },
      },
    )
    // Simulate concurrent cleanup deleting one session directory after list().
    rmSync(sessionDir(deletedId), { recursive: true, force: true })

    const env = { SIDELIT_HOME: home }

    const res = expectJsonOk<ReadTurnsResult>(
      await runCli(['read', validId, deletedId, '--turns', '--json'], { env }),
      ['read', validId, deletedId, '--turns', '--json'],
    )
    assert.equal(res.result.sessions.length, 1)
    assert.equal(res.result.sessions[0]?.id, validId)
    assert.equal(res.result.sessions[0]?.status, 'idle')
    assert.equal(res.result.sessions[0]?.updatedAt, T1)
    assert.equal(res.result.sessions[0]?.turns.length, 1)
    assert.equal(res.result.sessions[0]?.turns[0]?.n, 1)
    assert.equal(res.result.sessions[0]?.turns[0]?.outcome, 'done')

    // Also verify when the deleted ID appears first in the batch.
    const reversed = expectJsonOk<ReadTurnsResult>(
      await runCli(['read', deletedId, validId, '--turns', '--json'], { env }),
      ['read', deletedId, validId, '--turns', '--json'],
    )
    assert.deepEqual(
      reversed.result.sessions.map((s) => s.id),
      [validId],
    )
  },
)

test(
  'read --turns --json skips corrupt meta.json and unreadable events.jsonl in multi-ID batches, and fails when zero rows are readable',
  opts,
  async (t) => {
    const { home } = isolatedHome(t, 'sidelit-read-turns-corrupt-')
    const validId = 'codex-aaaa1111'
    const corruptMetaId = 'codex-aaaa2222'
    const unreadableEventsId = 'codex-aaaa3333'

    stageSession(
      validId,
      home,
      [
        { ts: T0, turn: 1, type: 'input', text: 'Healthy session prompt.' },
        { ts: T1, turn: 1, type: 'turn_end', outcome: 'done', model: 'gpt-6.3-astra' },
      ],
      {
        turn: 1,
        updatedAt: T1,
        lastTurn: { n: 1, outcome: 'done', startedAt: T0, endedAt: T1, tools: 0 },
      },
    )

    mkdirSync(sessionDir(corruptMetaId), { recursive: true })
    writeFileSync(join(sessionDir(corruptMetaId), 'meta.json'), '{not-valid-json', 'utf8')

    stageSession(unreadableEventsId, home, [], { turn: 1, updatedAt: T2 })
    mkdirSync(join(sessionDir(unreadableEventsId), 'events.jsonl'), { recursive: true })

    const env = { SIDELIT_HOME: home }

    const validFirst = expectJsonOk<ReadTurnsResult>(
      await runCli(['read', validId, corruptMetaId, unreadableEventsId, '--turns', '--json'], { env }),
      ['read', validId, corruptMetaId, unreadableEventsId, '--turns', '--json'],
    )
    assert.equal(validFirst.result.sessions.length, 1)
    assert.equal(validFirst.result.sessions[0]?.id, validId)
    assert.equal(validFirst.result.sessions[0]?.status, 'idle')
    assert.equal(validFirst.result.sessions[0]?.updatedAt, T1)
    assert.equal(validFirst.result.sessions[0]?.turns.length, 1)
    assert.equal(validFirst.result.sessions[0]?.turns[0]?.n, 1)
    assert.equal(validFirst.result.sessions[0]?.turns[0]?.outcome, 'done')

    const unreadableFirst = expectJsonOk<ReadTurnsResult>(
      await runCli(['read', corruptMetaId, unreadableEventsId, validId, '--turns', '--json'], { env }),
      ['read', corruptMetaId, unreadableEventsId, validId, '--turns', '--json'],
    )
    assert.deepEqual(
      unreadableFirst.result.sessions.map((s) => s.id),
      [validId],
    )

    // When zero requested rows can be read, read --turns must fail.
    for (const args of [
      ['read', corruptMetaId, '--turns', '--json'],
      ['read', unreadableEventsId, '--turns', '--json'],
      ['read', corruptMetaId, unreadableEventsId, '--turns', '--json'],
    ]) {
      const err = expectJsonErr(await runCli(args, { env }), args)
      assert.ok(err.error.code.length > 0, `expected non-empty error code for ${JSON.stringify(args)}`)
    }
  },
)

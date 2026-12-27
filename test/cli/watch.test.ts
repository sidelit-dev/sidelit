// Read-only session queries: duplicate wait IDs, stale handshake_failed suppression, and UTF-16 safe reply truncation.
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { read, wait } from '../../sidelit/scripts/cli/watch.ts'
import { serve } from '../../sidelit/scripts/host/control.ts'
import {
  appendEvent,
  type Meta,
  newSessionId,
  sessionDir,
  writeMeta,
  writeReply,
} from '../../sidelit/scripts/host/store.ts'
import { isolatedHome } from '../helpers/cli.ts'

const T = '2026-12-10T09:00:00.000Z'

function makeMeta(cwd: string, overrides: Partial<Meta> = {}): Meta {
  return {
    v: 4,
    id: newSessionId('codex'),
    agent: 'codex',
    cwd,
    title: null,
    owner: null,
    nativeId: 'thread-9',
    model: 'gpt-6.3-astra',
    effort: 'high',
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
    workerPid: null,
    port: null,
    token: null,
    ...overrides,
  }
}

test('read does not surface a prior handshake_failed notice once a newer input event is running', async (t: TestContext) => {
  const { home, onCleanup } = isolatedHome(t, 'sidelit-watch-hs-')
  const server = await serve({ send: async () => ({ turn: 2 }), stop: async () => {} })
  onCleanup(() => server.close())

  const meta = makeMeta(home, {
    status: 'running',
    turn: 2,
    lastTurn: { n: 2, startedAt: T, tools: 0 },
    workerPid: process.pid,
    port: server.port,
    token: server.token,
  })
  writeMeta(meta)
  for (const record of [
    { seq: 1, ts: T, turn: 1, type: 'input', text: 'Turn 1 prompt.' },
    { seq: 2, ts: T, turn: 1, type: 'text', text: 'Turn 1 reply.' },
    { seq: 3, ts: T, turn: 1, type: 'turn_end', outcome: 'done' },
    { seq: 4, ts: T, turn: 1, type: 'handshake_failed', kind: 'provider', detail: 'Transient resume error.' },
    { seq: 5, ts: T, turn: 2, type: 'input', text: 'Turn 2 prompt.' },
  ]) {
    appendEvent(meta.id, record)
  }

  const out = await read(meta.id, false, false, undefined)
  const json = out.json as { notices?: { kind?: string; text?: string }[]; sessions?: { status?: string }[] }
  assert.equal(json.sessions?.[0]?.status, 'running')
  assert.equal(json.notices, undefined, `stale handshake_failed surfaced: ${JSON.stringify(json.notices)}`)
  assert.equal(
    (out.blocks ?? []).some((block) => block.name === 'notices'),
    false,
    `unexpected notices block: ${JSON.stringify(out.blocks)}`,
  )
})

test('read truncates a reply with a surrogate pair straddling the 32000-char boundary into well-formed UTF-16', async (t: TestContext) => {
  const { home } = isolatedHome(t, 'sidelit-watch-utf16-')
  const meta = makeMeta(home)
  writeMeta(meta)

  const reply = `${'a'.repeat(31_999)}🚀${'b'.repeat(100)}`
  assert.equal(reply.slice(0, 32_000).isWellFormed(), false, 'sanity: emoji must straddle the 32000-char boundary')
  writeReply(meta.id, 1, reply)

  const truncated = await read(meta.id, false, false, undefined)
  const jsonReply = (truncated.json as { reply?: { text: string; chars: number; shown: number } }).reply
  assert.ok(jsonReply, 'expected reply in read JSON output')
  assert.equal(jsonReply.text.isWellFormed(), true, 'truncated reply text must be well-formed UTF-16')
  assert.ok(jsonReply.text.length <= 32_000, `expected <= 32000 chars, got ${jsonReply.text.length}`)
  assert.equal(jsonReply.shown, jsonReply.text.length)
  assert.equal(jsonReply.chars, reply.length)

  const replyBlock = (truncated.blocks ?? []).find((block) => block.name === 'reply')
  assert.ok(replyBlock, 'expected reply block')
  assert.equal(replyBlock.lines[0]?.isWellFormed(), true, 'reply block text must be well-formed UTF-16')
  assert.equal(replyBlock.lines[0], jsonReply.text)

  const full = await read(meta.id, true, false, undefined)
  const fullReply = (full.json as { reply?: { text: string } }).reply
  assert.equal(fullReply?.text, reply)
  assert.equal(fullReply?.text.isWellFormed(), true)
})

test('wait deduplicates duplicate session IDs so ready and sessions contain each ID once', async (t: TestContext) => {
  const { home } = isolatedHome(t, 'sidelit-watch-dedup-')
  const meta = makeMeta(home)
  writeMeta(meta)

  const out = await wait([meta.id, meta.id], false, 1, null)
  const json = out.json as { ready?: string[]; sessions?: { id?: string }[] }
  assert.deepEqual(json.ready, [meta.id])
  assert.deepEqual(
    json.sessions?.map((session) => session.id),
    [meta.id],
  )
  assert.equal(out.lines.length, 2, 'expected one session line plus the summary line')
})

test('read surfaces a warning notice mentioning the missing reply file when a done session reply-1.md is missing', async (t: TestContext) => {
  const { home } = isolatedHome(t, 'sidelit-watch-missing-reply-')
  const meta = makeMeta(home)
  writeMeta(meta)
  writeReply(meta.id, 1, 'Turn 1 reply.')
  for (const record of [
    { seq: 1, ts: T, turn: 1, type: 'input', text: 'Turn 1 prompt.' },
    { seq: 2, ts: T, turn: 1, type: 'text', text: 'Turn 1 reply.' },
    { seq: 3, ts: T, turn: 1, type: 'turn_end', outcome: 'done' },
  ]) {
    appendEvent(meta.id, record)
  }
  rmSync(join(sessionDir(meta.id), 'reply-1.md'))

  const out = await read(meta.id, false, false, undefined)
  const json = out.json as { notices?: { kind?: string; text?: string }[]; reply?: unknown }
  assert.equal(json.reply, undefined)
  const warning = json.notices?.find((notice) => notice.kind === 'warning')
  assert.ok(warning, `expected a warning notice, got: ${JSON.stringify(json.notices)}`)
  assert.match(warning.text ?? '', /reply-1\.md|reply file/i)
  assert.match(warning.text ?? '', /missing|not found|deleted|could not|cannot|unavailable/i)

  const noticesBlock = (out.blocks ?? []).find((block) => block.name === 'notices')
  assert.ok(noticesBlock, `expected a notices block, got: ${JSON.stringify(out.blocks)}`)
  assert.ok(
    noticesBlock.lines.some((line) => /^warning: /.test(line) && /reply-1\.md|reply file/i.test(line)),
    `expected warning line mentioning missing reply file in notices block: ${JSON.stringify(noticesBlock.lines)}`,
  )
})

// Session view contract: additive selfKey digest in viewOf and CLI --json output without leaking into text mode.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { type Meta, writeMeta } from '../../sidelit/scripts/host/store.ts'
import { viewOf } from '../../sidelit/scripts/host/view.ts'
import { expectJsonOk, expectOk, isolatedHome, runCli } from '../helpers/cli.ts'

const T0 = '2026-12-10T09:00:00.000Z'
const NOW = Date.parse('2026-12-10T10:00:00.000Z')
const NATIVE_ID = 'cbebafb9-3bc7-4200-96f0-a667461bfeb2'
const EXPECTED_SELF_KEY = createHash('sha256').update(`sidelit-owner-v1:${NATIVE_ID}`).digest('hex').slice(0, 16)

function meta(id: string, cwd: string, more: Partial<Meta> = {}): Meta {
  return {
    v: 4,
    id,
    agent: 'codex',
    cwd,
    title: null,
    owner: null,
    nativeId: null,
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
    ...more,
  }
}

test('viewOf computes selfKey from nativeId and sets selfKey to null when nativeId is null', () => {
  const withNative = viewOf(meta('codex-0000slf1', '/tmp', { nativeId: NATIVE_ID }), null, false, NOW) as unknown as {
    selfKey?: string | null
  }
  assert.equal(withNative.selfKey, EXPECTED_SELF_KEY)

  const withoutNative = viewOf(meta('codex-0000slf2', '/tmp', { nativeId: null }), null, false, NOW) as unknown as {
    selfKey?: string | null
  }
  assert.equal(Object.hasOwn(withoutNative, 'selfKey'), true)
  assert.equal(withoutNative.selfKey, null)
})

test('list --all --json and read --json include selfKey when nativeId is set, omit when null, and hide it in text mode', async (t) => {
  const { home } = isolatedHome(t, 'sidelit-view-')
  const withId = 'codex-0000slf1'
  const withoutId = 'codex-0000slf2'

  writeMeta(
    meta(withId, home, {
      nativeId: NATIVE_ID,
      turn: 1,
      lastTurn: { n: 1, outcome: 'done', startedAt: T0, endedAt: T0, tools: 0 },
      updatedAt: '2026-12-10T09:02:00.000Z',
    }),
  )
  writeMeta(meta(withoutId, home, { nativeId: null, updatedAt: '2026-12-10T09:01:00.000Z' }))

  const env = { SIDELIT_HOME: home }

  const listJson = expectJsonOk<{ sessions: Record<string, unknown>[] }>(
    await runCli(['list', '--all', '--json'], { env }),
    'list --all --json',
  )
  const listedWith = listJson.result.sessions.find((s) => s.id === withId)
  const listedWithout = listJson.result.sessions.find((s) => s.id === withoutId)
  assert.ok(listedWith, `missing ${withId} in list --all --json`)
  assert.ok(listedWithout, `missing ${withoutId} in list --all --json`)
  assert.equal(listedWith.selfKey, EXPECTED_SELF_KEY)
  assert.equal(Object.hasOwn(listedWithout, 'selfKey'), false)
  assert.equal(Object.hasOwn(listedWithout, 'ownerKey'), false)

  const readWithJson = expectJsonOk<{ sessions: Record<string, unknown>[] }>(
    await runCli(['read', withId, '--json'], { env }),
    `read ${withId} --json`,
  )
  assert.equal(readWithJson.result.sessions[0]?.selfKey, EXPECTED_SELF_KEY)

  const readWithoutJson = expectJsonOk<{ sessions: Record<string, unknown>[] }>(
    await runCli(['read', withoutId, '--json'], { env }),
    `read ${withoutId} --json`,
  )
  const readWithoutRow = readWithoutJson.result.sessions[0]
  assert.ok(readWithoutRow, `missing ${withoutId} in read --json`)
  assert.equal(Object.hasOwn(readWithoutRow, 'selfKey'), false)
  assert.equal(Object.hasOwn(readWithoutRow, 'ownerKey'), false)

  for (const args of [
    ['list', '--all'],
    ['read', withId],
    ['read', withoutId],
  ]) {
    const res = await runCli(args, { env })
    expectOk(res)
    assert.doesNotMatch(res.stdout, /\bselfKey=/, `${args.join(' ')} must not print selfKey= in text mode`)
  }
})

// Protocol registry contract: single vendor registry keys, host AGENTS derivation, and coordinator env helpers.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AGENTS } from '../../sidelit/scripts/host/config.ts'
import * as protocolIndex from '../../sidelit/scripts/protocol/index.ts'

const { agents, coordinatorReapsProcesses, detectCoordinatorOwner, diagnostics, models, quotas, vendors } =
  protocolIndex
const EXPECTED_VENDORS = ['codex', 'agy', 'claude']

test('vendors registry exposes exact keys matching agents, quotas, models, and diagnostics', () => {
  assert.deepEqual(Object.keys(vendors), EXPECTED_VENDORS)
  assert.deepEqual(Object.keys(agents), EXPECTED_VENDORS)
  assert.deepEqual(Object.keys(quotas), EXPECTED_VENDORS)
  assert.deepEqual(Object.keys(models), EXPECTED_VENDORS)
  assert.deepEqual(Object.keys(diagnostics), EXPECTED_VENDORS)
  for (const key of EXPECTED_VENDORS) {
    assert.ok(vendors[key as keyof typeof vendors] && typeof vendors[key as keyof typeof vendors] === 'object')
  }
})

test('VENDOR_IDS matches vendors registry keys and host AGENTS derives from VENDOR_IDS', () => {
  const vendorIds: unknown = Reflect.get(protocolIndex, 'VENDOR_IDS')
  assert.ok(Array.isArray(vendorIds), 'protocol/index must export VENDOR_IDS')
  assert.deepEqual(vendorIds, Object.keys(vendors))
  assert.deepEqual(AGENTS, vendorIds)
})

test('detectCoordinatorOwner resolves coordinator session ids and ignores CLAUDE_CODE_HOST_SESSION_ID', () => {
  const all = {
    CODEX_THREAD_ID: 'thread-1',
    CLAUDE_CODE_SESSION_ID: 'session-1',
    ANTIGRAVITY_CONVERSATION_ID: 'conv-1',
  }
  assert.equal(detectCoordinatorOwner(all), 'thread-1')
  assert.equal(detectCoordinatorOwner({ ...all, CODEX_THREAD_ID: '' }), 'session-1')
  assert.equal(detectCoordinatorOwner({ ...all, CODEX_THREAD_ID: '', CLAUDE_CODE_SESSION_ID: '' }), 'conv-1')
  assert.equal(detectCoordinatorOwner({ CODEX_THREAD_ID: 'thread-only' }), 'thread-only')
  assert.equal(detectCoordinatorOwner({ CLAUDE_CODE_SESSION_ID: 'claude-only' }), 'claude-only')
  assert.equal(detectCoordinatorOwner({ ANTIGRAVITY_CONVERSATION_ID: 'conv-only' }), 'conv-only')
  assert.equal(detectCoordinatorOwner({ CLAUDE_CODE_HOST_SESSION_ID: 'host-1' }), null)
  assert.equal(detectCoordinatorOwner({ ANTIGRAVITY_CONVERSATION_ID: '', CLAUDE_CODE_HOST_SESSION_ID: 'host-1' }), null)
  assert.equal(detectCoordinatorOwner({}), null)
})

test('coordinatorReapsProcesses is true only when ANTIGRAVITY_AGENT is set', () => {
  assert.equal(coordinatorReapsProcesses({ ANTIGRAVITY_AGENT: '1' }), true)
  assert.equal(coordinatorReapsProcesses({ ANTIGRAVITY_AGENT: '' }), false)
  assert.equal(coordinatorReapsProcesses({ CODEX_THREAD_ID: 'thread-1', CLAUDE_CODE_SESSION_ID: 'session-1' }), false)
  assert.equal(coordinatorReapsProcesses({}), false)
})

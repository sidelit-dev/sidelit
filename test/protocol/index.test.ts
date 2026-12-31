// Protocol registry contract: single vendor registry keys and vendor-aware coordinator env helpers.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as protocol from '../../sidelit/scripts/protocol/index.ts'

interface ProtocolContract {
  vendors?: Record<string, unknown>
  detectCoordinatorOwner?: (env: NodeJS.ProcessEnv) => string | null
  coordinatorReapsProcesses?: (env: NodeJS.ProcessEnv) => boolean
}

const contract = protocol as unknown as ProtocolContract
const EXPECTED_VENDORS = ['codex', 'agy', 'claude']

test('vendors registry exposes exact keys matching agents, quotas, models, and diagnostics', () => {
  assert.ok(contract.vendors && typeof contract.vendors === 'object', 'protocol/index must export vendors')
  assert.deepEqual(Object.keys(contract.vendors), EXPECTED_VENDORS)
  assert.deepEqual(Object.keys(protocol.agents), EXPECTED_VENDORS)
  assert.deepEqual(Object.keys(protocol.quotas), EXPECTED_VENDORS)
  assert.deepEqual(Object.keys(protocol.models), EXPECTED_VENDORS)
  assert.deepEqual(Object.keys(protocol.diagnostics), EXPECTED_VENDORS)
  for (const key of EXPECTED_VENDORS) {
    assert.ok(contract.vendors[key] && typeof contract.vendors[key] === 'object', `vendors.${key} must be an object`)
  }
})

test('detectCoordinatorOwner resolves coordinator session ids and ignores CLAUDE_CODE_HOST_SESSION_ID', () => {
  assert.equal(typeof contract.detectCoordinatorOwner, 'function', 'protocol/index must export detectCoordinatorOwner')
  const detectOwner = contract.detectCoordinatorOwner as (env: NodeJS.ProcessEnv) => string | null

  const all = {
    CODEX_THREAD_ID: 'thread-1',
    CLAUDE_CODE_SESSION_ID: 'session-1',
    ANTIGRAVITY_CONVERSATION_ID: 'conv-1',
  }
  assert.equal(detectOwner(all), 'thread-1')
  assert.equal(detectOwner({ ...all, CODEX_THREAD_ID: '' }), 'session-1')
  assert.equal(detectOwner({ ...all, CODEX_THREAD_ID: '', CLAUDE_CODE_SESSION_ID: '' }), 'conv-1')
  assert.equal(detectOwner({ CODEX_THREAD_ID: 'thread-only' }), 'thread-only')
  assert.equal(detectOwner({ CLAUDE_CODE_SESSION_ID: 'claude-only' }), 'claude-only')
  assert.equal(detectOwner({ ANTIGRAVITY_CONVERSATION_ID: 'conv-only' }), 'conv-only')
  assert.equal(detectOwner({ CLAUDE_CODE_HOST_SESSION_ID: 'host-1' }), null)
  assert.equal(detectOwner({ ANTIGRAVITY_CONVERSATION_ID: '', CLAUDE_CODE_HOST_SESSION_ID: 'host-1' }), null)
  assert.equal(detectOwner({}), null)
})

test('coordinatorReapsProcesses is true only when ANTIGRAVITY_AGENT is set', () => {
  assert.equal(
    typeof contract.coordinatorReapsProcesses,
    'function',
    'protocol/index must export coordinatorReapsProcesses',
  )
  const reaps = contract.coordinatorReapsProcesses as (env: NodeJS.ProcessEnv) => boolean

  assert.equal(reaps({ ANTIGRAVITY_AGENT: '1' }), true)
  assert.equal(reaps({ ANTIGRAVITY_AGENT: '' }), false)
  assert.equal(reaps({ CODEX_THREAD_ID: 'thread-1', CLAUDE_CODE_SESSION_ID: 'session-1' }), false)
  assert.equal(reaps({}), false)
})

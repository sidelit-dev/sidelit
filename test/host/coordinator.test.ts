// What the coordinator's environment says: whether this is a sub-session, who owns new sessions, which markers to drop.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'sidelit-coordinator-'))
process.env.SIDELIT_HOME = home
after(() => rmSync(home, { recursive: true, force: true }))
const { SUB_SESSION_ENV, dropCoordinatorMarkers, isSubSession, ownerOf, reapsLeftoverProcesses } = await import(
  '../../sidelit/scripts/host/coordinator.ts'
)

/** The environment of a command run by every kind of coordinator at once. */
const MARKED: NodeJS.ProcessEnv = {
  CLAUDECODE: '1',
  Claude_Effort: 'high',
  CLAUDE_PID: '9999',
  CLAUDE_AGENT_SDK_VERSION: '1.0.0',
  CLAUDE_CONFIG_DIR: 'C:\\claude-config',
  CLAUDE_CODE_OAUTH_TOKEN: 'oauth-token',
  CLAUDE_CODE_GIT_BASH_PATH: 'C:\\git\\bash.exe',
  CLAUDE_CODE_CA_CERTS: 'C:\\certs\\ca.pem',
  CLAUDE_CODE_CLIENT_CERT: 'C:\\certs\\client.pem',
  CLAUDE_CODE_CLIENT_KEY: 'C:\\certs\\client.key',
  CLAUDE_CODE_PROXY_URL: 'http://proxy.local:8080',
  CLAUDE_CODE_USE_BEDROCK: '1',
  CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8192',
  CLAUDE_CODE_API_KEY_HELPER_TTL_MS: '60000',
  CLAUDE_CODE_ENTRYPOINT: 'cli',
  CLAUDE_CODE_SESSION_ID: 'session-1',
  Claude_Code_Not_Invented_Yet: 'strip-me',
  CLAUDE_CODE_SSE_PORT: '41234',
  CODEX_THREAD_ID: 'thread-1',
  CODEX_SESSION_ID: 'codex-session-1',
  CODEX_SANDBOX_NETWORK_DISABLED: '1',
  CODEX_HOME: 'C:\\codex-home',
  CODEX_CA_CERTIFICATE: 'C:\\certs\\codex-ca.pem',
  ANTIGRAVITY_AGENT: '1',
  ANTIGRAVITY_FOO: 'foo',
  ELECTRON_RUN_AS_NODE: '1',
  CHROME_CRASHPAD_PIPE_NAME: '\\\\.\\pipe\\crashpad',
  AI_AGENT: 'agent',
  SIDELIT_COMMAND: 'node sidelit.mjs',
  SIDELIT_KEEP_ALIVE: '1',
  PATH: 'C:\\bin',
}

test('dropCoordinatorMarkers strips coordinator session markers while keeping user-level settings and certs', () => {
  const env = { ...MARKED }
  dropCoordinatorMarkers(env)
  assert.deepEqual(env, {
    CLAUDE_CONFIG_DIR: 'C:\\claude-config',
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth-token',
    CLAUDE_CODE_GIT_BASH_PATH: 'C:\\git\\bash.exe',
    CLAUDE_CODE_CA_CERTS: 'C:\\certs\\ca.pem',
    CLAUDE_CODE_CLIENT_CERT: 'C:\\certs\\client.pem',
    CLAUDE_CODE_CLIENT_KEY: 'C:\\certs\\client.key',
    CLAUDE_CODE_PROXY_URL: 'http://proxy.local:8080',
    CLAUDE_CODE_USE_BEDROCK: '1',
    CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8192',
    CLAUDE_CODE_API_KEY_HELPER_TTL_MS: '60000',
    CODEX_HOME: 'C:\\codex-home',
    CODEX_CA_CERTIFICATE: 'C:\\certs\\codex-ca.pem',
    PATH: 'C:\\bin',
  })
})

test('non-shared CLAUDE_CODE_* vars are dropped only when a Claude parent marker is set, while unconditional markers always go', () => {
  const withoutParent: NodeJS.ProcessEnv = {
    CLAUDE_CODE_SESSION_ID: 'session-1',
    CLAUDE_CODE_CUSTOM: 'keep-me',
    CLAUDE_CODE_CLIENT_CERT: 'C:\\certs\\client.pem',
    CLAUDE_CODE_CLIENT_KEY: 'C:\\certs\\client.key',
    CODEX_THREAD_ID: 'thread-1',
    CODEX_CA_CERTIFICATE: 'C:\\certs\\codex-ca.pem',
    ANTIGRAVITY_FOO: 'foo',
    ELECTRON_RUN_AS_NODE: '1',
    AI_AGENT: 'agent',
    PATH: 'C:\\bin',
  }
  dropCoordinatorMarkers(withoutParent)
  assert.deepEqual(withoutParent, {
    CLAUDE_CODE_SESSION_ID: 'session-1',
    CLAUDE_CODE_CUSTOM: 'keep-me',
    CLAUDE_CODE_CLIENT_CERT: 'C:\\certs\\client.pem',
    CLAUDE_CODE_CLIENT_KEY: 'C:\\certs\\client.key',
    CODEX_CA_CERTIFICATE: 'C:\\certs\\codex-ca.pem',
    PATH: 'C:\\bin',
  })

  for (const parentMarker of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT'] as const) {
    const withParent: NodeJS.ProcessEnv = {
      [parentMarker]: '1',
      CLAUDE_CODE_SESSION_ID: 'session-1',
      Claude_Code_Not_Invented_Yet: 'drop-me',
      CLAUDE_CODE_CUSTOM: 'drop-me',
      CLAUDE_CODE_CLIENT_CERT: 'C:\\certs\\client.pem',
      CLAUDE_CODE_CLIENT_KEY: 'C:\\certs\\client.key',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8192',
      CLAUDE_CODE_API_KEY_HELPER_TTL_MS: '60000',
      PATH: 'C:\\bin',
    }
    dropCoordinatorMarkers(withParent)
    assert.deepEqual(
      withParent,
      {
        CLAUDE_CODE_CLIENT_CERT: 'C:\\certs\\client.pem',
        CLAUDE_CODE_CLIENT_KEY: 'C:\\certs\\client.key',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8192',
        CLAUDE_CODE_API_KEY_HELPER_TTL_MS: '60000',
        PATH: 'C:\\bin',
      },
      parentMarker,
    )
  }
})

test('the owner is the first coordinator session id that is set, and the other markers read their variables', () => {
  const ids = {
    CODEX_THREAD_ID: 'thread-1',
    CLAUDE_CODE_SESSION_ID: 'session-1',
    ANTIGRAVITY_CONVERSATION_ID: 'conv-1',
  }
  assert.equal(ownerOf(ids), 'thread-1')
  assert.equal(ownerOf({ ...ids, CODEX_THREAD_ID: '' }), 'session-1')
  assert.equal(ownerOf({ ...ids, CODEX_THREAD_ID: '', CLAUDE_CODE_SESSION_ID: '' }), 'conv-1')
  assert.equal(ownerOf({ ANTIGRAVITY_CONVERSATION_ID: 'conv-1' }), 'conv-1')
  assert.equal(ownerOf({ ANTIGRAVITY_CONVERSATION_ID: '', CLAUDE_CODE_HOST_SESSION_ID: 'host-1' }), null)

  assert.equal(SUB_SESSION_ENV, 'SIDELIT_SESSION')
  assert.equal(isSubSession({ SIDELIT_SESSION: 'codex-0000aaaa' }), true)
  assert.equal(isSubSession({}), false)
  assert.equal(reapsLeftoverProcesses({ ANTIGRAVITY_AGENT: '1' }), true)
  assert.equal(reapsLeftoverProcesses({ ANTIGRAVITY_AGENT: '' }), false)
  assert.equal(reapsLeftoverProcesses({ SIDELIT_KEEP_ALIVE: '1' }), true)
  assert.equal(reapsLeftoverProcesses({ SIDELIT_KEEP_ALIVE: '' }), false)
  assert.equal(reapsLeftoverProcesses({}), false)
})

test('dropCoordinatorMarkers removes SIDELIT_COMMAND and SIDELIT_KEEP_ALIVE unconditionally', () => {
  const env: NodeJS.ProcessEnv = {
    SIDELIT_COMMAND: 'node sidelit.mjs',
    SIDELIT_KEEP_ALIVE: '1',
    PATH: 'C:\\bin',
  }
  dropCoordinatorMarkers(env)
  assert.deepEqual(env, { PATH: 'C:\\bin' })
})

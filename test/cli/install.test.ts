// The skill as users install it: the sidelit folder copied somewhere else, run from there.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const MARKERS = new Set([
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_THREAD_ID',
  'ANTIGRAVITY_AGENT',
  'ANTIGRAVITY_CONVERSATION_ID',
  'AI_AGENT',
])

test('the skill runs wherever it is copied, even below a package.json of type commonjs', {
  timeout: 30_000,
}, async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'sidelit-install-')))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const home = join(dir, 'home')
  const skill = join(home, 'skills', 'sidelit')
  cpSync(join(import.meta.dirname, '..', '..', 'sidelit'), skill, { recursive: true })
  writeFileSync(join(home, 'package.json'), '{"type":"commonjs"}')
  const sessions = join(dir, 'sidelit-home')
  mkdirSync(sessions)

  const inherited = Object.entries(process.env).filter(
    ([name]) => !MARKERS.has(name.toUpperCase()) && !name.toUpperCase().startsWith('SIDELIT_'),
  )
  const result = spawnSync(process.execPath, [join(skill, 'scripts', 'sidelit.mjs'), 'help'], {
    cwd: home,
    env: { ...Object.fromEntries(inherited), SIDELIT_HOME: sessions },
    encoding: 'utf8',
    windowsHide: true,
  })
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
  assert.equal(result.stderr, '')
})

// Probe CLI contract: quota --json and models --json report structured errorCode 'not_installed' when a CLI is missing.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { expectJsonOk, isolatedHome, runCli } from '../helpers/cli.ts'

function missingCliEnv(t: TestContext): Record<string, string> {
  const { home } = isolatedHome(t, 'sidelit-probes-')
  const emptyPath = mkdtempSync(join(tmpdir(), 'sidelit-empty-path-'))
  t.after(() => rmSync(emptyPath, { recursive: true, force: true }))
  return { SIDELIT_HOME: home, PATH: emptyPath }
}

test('quota codex --json reports errorCode not_installed when codex is missing on PATH', async (t) => {
  const env = missingCliEnv(t)
  const quotaJson = expectJsonOk<{ quotas: Record<string, unknown>[] }>(
    await runCli(['quota', 'codex', '--json'], { env }),
    'quota codex --json',
  )
  assert.equal(quotaJson.result.quotas.length, 1)
  const row = quotaJson.result.quotas[0]
  assert.ok(row)
  assert.equal(row.agent, 'codex')
  assert.equal(row.ok, false)
  assert.equal(row.errorCode, 'not_installed')
  assert.match(String(row.error ?? ''), /not found on PATH/i)
})

test('models codex --json reports errorCode not_installed when codex is missing on PATH', async (t) => {
  const env = missingCliEnv(t)
  const modelsJson = expectJsonOk<{ agents: Record<string, unknown>[] }>(
    await runCli(['models', 'codex', '--json'], { env }),
    'models codex --json',
  )
  assert.equal(modelsJson.result.agents.length, 1)
  const row = modelsJson.result.agents[0]
  assert.ok(row)
  assert.equal(row.agent, 'codex')
  assert.equal(row.ok, false)
  assert.equal(row.errorCode, 'not_installed')
  assert.match(String(row.error ?? ''), /not found on PATH/i)
})

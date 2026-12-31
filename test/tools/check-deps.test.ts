// Dependency and vendor boundary checker: enforces vendor name isolation including underscore-joined identifiers.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { REPO_ROOT } from '../helpers/cli.ts'

function runDeps(cwd: string) {
  return spawnSync(process.execPath, ['tools/check-deps.mjs'], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  })
}

test('check-deps rejects underscore-joined vendor names in files outside MAY_NAME_VENDORS', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sidelit-check-deps-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  cpSync(join(REPO_ROOT, 'sidelit', 'scripts'), join(dir, 'sidelit', 'scripts'), { recursive: true })
  cpSync(join(REPO_ROOT, 'tools', 'check-deps.mjs'), join(dir, 'tools', 'check-deps.mjs'))

  const clean = runDeps(dir)
  assert.equal(clean.status, 0, `expected clean copy to pass\nstdout:\n${clean.stdout}\nstderr:\n${clean.stderr}`)

  const target = join(dir, 'sidelit', 'scripts', 'host', 'control.ts')
  const original = readFileSync(target, 'utf8')

  for (const marker of ['CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_AGENT', 'GEMINI_API_KEY']) {
    writeFileSync(target, original)
    appendFileSync(target, `\nexport const leakedVendorMarker = process.env.${marker}\n`)
    const res = runDeps(dir)
    assert.notEqual(res.status, 0, `expected check-deps to reject ${marker} in host/control.ts`)
    assert.match(res.stderr, /vendor/i, `stderr for ${marker}:\n${res.stderr}`)
    assert.match(res.stderr, /host\/control/, `stderr for ${marker}:\n${res.stderr}`)
  }
})

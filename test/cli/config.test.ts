// End-to-end CLI contract tests for zero-config defaults, config.json precedence, send behavior, and fault isolation.
import assert from 'node:assert/strict'
import { type ChildProcess, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { isPidAlive, listMetas, readMeta } from '../../sidelit/scripts/host/store.ts'
import type { Permission } from '../../sidelit/scripts/protocol/index.ts'
import { expectErr, expectJsonErr, expectJsonOk, expectOk, isolatedHome, nodeOnlyDir, runCli } from '../helpers/cli.ts'
import { installFakeCodex, THREAD } from '../host/fixtures/codex-bin.ts'

const opts = { timeout: 90_000 }
const VERSION = 'codex-cli 0.173.0-test'
const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')

test(
  'zero-config start sends no model/effort override, keeps meta null, observes CLI settings, and passes arbitrary --model through',
  opts,
  async (t) => {
    const { run, project, bin } = rig(t, [{ reply: 'Zero-config reply.' }])
    const started = await run(['start', '--agent', 'codex', '--cwd', project, '--prompt', 'Inspect.'])
    const id = fields(expectOk(started)[0]).get('id') ?? assert.fail(`start printed no id:\n${started.stdout}`)
    expectOk(await run(['wait', id]), { allowStderr: true })

    const saved = readMeta(id) ?? assert.fail('meta.json missing')
    assert.equal(saved.v, 4)
    assert.equal(saved.model, null)
    assert.equal(saved.effort, null)
    assert.equal(saved.permission, 'write')
    assert.deepEqual(saved.observed, { model: 'gpt-test', effort: 'high' })

    const turns = turnsStarted(bin)
    assert.equal(turns.length, 1)
    assert.equal(turns[0]?.params?.model, undefined)
    assert.equal(turns[0]?.params?.effort, undefined)

    const readJson = expectJsonOk<{ sessions?: { model?: string; effort?: string }[] }>(
      await run(['read', id, '--json']),
      ['read', id, '--json'],
    )
    const readSession = readJson.result.sessions?.[0]
    assert.equal(readSession?.model, 'gpt-test')
    assert.equal(readSession?.effort, 'high')

    // Arbitrary model name passes straight through untouched without config.json.
    const passThrough = rig(t, [{ reply: 'Future reply.' }])
    const customStarted = await passThrough.run([
      'start',
      '--agent',
      'codex',
      '--model',
      'future-model-9',
      '--cwd',
      passThrough.project,
      '--prompt',
      'Try custom model.',
    ])
    const customId = fields(expectOk(customStarted)[0]).get('id') ?? assert.fail('missing custom id')
    expectOk(await passThrough.run(['wait', customId]), { allowStderr: true })
    assert.equal(readMeta(customId)?.model, 'future-model-9')
    assert.equal(readMeta(customId)?.effort, null)
    const customTurns = turnsStarted(passThrough.bin)
    assert.equal(customTurns[0]?.params?.model, 'future-model-9')
    assert.equal(customTurns[0]?.params?.effort, undefined)
  },
)

test(
  'config.json supplies defaults, permission, and single-hop aliases while CLI flags override independently',
  opts,
  async (t) => {
    const configBody = JSON.stringify({
      permission: 'readonly',
      defaults: {
        codex: { model: 'cfg-codex', effort: 'medium' },
      },
      aliases: {
        fast: 'sub-alias',
        'sub-alias': 'final',
      },
    })

    // Case 1: no CLI overrides -> config.json defaults and permission apply.
    const fromCfg = rig(t, [{ reply: 'From config.' }], 'readonly')
    writeFileSync(join(fromCfg.home, 'config.json'), configBody)
    const cfgStarted = await fromCfg.run(['start', '--agent', 'codex', '--cwd', fromCfg.project, '--prompt', 'Go.'])
    const cfgId = fields(expectOk(cfgStarted)[0]).get('id') ?? assert.fail('missing cfgId')
    expectOk(await fromCfg.run(['wait', cfgId]), { allowStderr: true })

    assert.equal(readMeta(cfgId)?.model, 'cfg-codex')
    assert.equal(readMeta(cfgId)?.effort, 'medium')
    assert.equal(readMeta(cfgId)?.permission, 'readonly')
    const cfgTurn = turnsStarted(fromCfg.bin)[0]
    assert.equal(cfgTurn?.params?.model, 'cfg-codex')
    assert.equal(cfgTurn?.params?.effort, 'medium')

    // Case 2: CLI --model (case-insensitive single-hop alias) and --permission override config while effort stays from config.
    const fromCli = rig(t, [{ reply: 'From CLI.' }], 'write')
    writeFileSync(join(fromCli.home, 'config.json'), configBody)
    const cliStarted = await fromCli.run([
      'start',
      '--agent',
      'codex',
      '--model',
      'FAST',
      '--permission',
      'write',
      '--cwd',
      fromCli.project,
      '--prompt',
      'Override.',
    ])
    const cliId = fields(expectOk(cliStarted)[0]).get('id') ?? assert.fail('missing cliId')
    expectOk(await fromCli.run(['wait', cliId]), { allowStderr: true })

    assert.equal(readMeta(cliId)?.model, 'sub-alias')
    assert.equal(readMeta(cliId)?.effort, 'medium')
    assert.equal(readMeta(cliId)?.permission, 'write')
    const cliTurn = turnsStarted(fromCli.bin)[0]
    assert.equal(cliTurn?.params?.model, 'sub-alias')
    assert.equal(cliTurn?.params?.effort, 'medium')
  },
)

test(
  'send --effort high updates only effort and does not retroactively inject defaults.codex.model from config.json',
  opts,
  async (t) => {
    const { run, home, project, bin } = rig(t, [{ reply: 'Turn 1.' }, { reply: 'Turn 2.' }])
    const started = await run(['start', '--agent', 'codex', '--cwd', project, '--prompt', 'Start unpinned.'])
    const id = fields(expectOk(started)[0]).get('id') ?? assert.fail('missing id')
    expectOk(await run(['wait', id]), { allowStderr: true })
    assert.equal(readMeta(id)?.model, null)
    assert.equal(readMeta(id)?.effort, null)

    // Write valid config.json with defaults.codex.model AFTER the session started with model: null.
    writeFileSync(
      join(home, 'config.json'),
      JSON.stringify({
        defaults: {
          codex: { model: 'cfg-m', effort: 'low' },
        },
      }),
    )

    expectOk(await run(['send', id, '--effort', 'high', '--prompt', 'Follow up with effort only.']))
    expectOk(await run(['wait', id]), { allowStderr: true })

    const after = readMeta(id) ?? assert.fail('meta.json missing after send')
    assert.equal(after.model, null, 'send --effort must not retroactively inject config defaults.codex.model')
    assert.equal(after.effort, 'high')

    const turns = turnsStarted(bin)
    assert.equal(turns.length, 2)
    assert.equal(turns[1]?.params?.model, undefined)
    assert.equal(turns[1]?.params?.effort, 'high')
  },
)

test(
  'Rule 4: broken config.json fails start with code=config while list, read, wait, stop, help, and doctor stay usable',
  opts,
  async (t) => {
    const { run, home, project } = rig(t, [{ reply: 'Existing session reply.' }])
    const started = await run(['start', '--agent', 'codex', '--cwd', project, '--prompt', 'First.'])
    const id = fields(expectOk(started)[0]).get('id') ?? assert.fail('missing id')
    expectOk(await run(['wait', id]), { allowStderr: true })
    assert.ok(isPidAlive(readMeta(id)?.workerPid ?? null), 'worker should still be running before fault test')

    // Break config.json with malformed JSON.
    writeFileSync(join(home, 'config.json'), '{ broken')

    // start fails cleanly with code=config in text mode and next pointing to doctor.
    const startText = await run(['start', '--agent', 'codex', '--cwd', project, '--prompt', 'Should fail.'])
    const errLine = expectErr(startText, 'config')
    assert.ok(errLine.includes('config.json'), `expected config.json in error: ${errLine}`)
    assert.match(startText.out.at(-1) ?? '', /\bdoctor\b/, `next should point to doctor: ${startText.stdout}`)
    assert.deepEqual(sessionIds(home), [id], 'failed start must not create a session folder')

    // start --json fails cleanly with code="config" and next pointing to doctor.
    const startJson = expectJsonErr(
      await run(['start', '--agent', 'codex', '--cwd', project, '--prompt', 'Should fail.', '--json']),
      ['start', '--json'],
    )
    assert.equal(startJson.error.code, 'config')
    assert.ok(startJson.error.message.includes('config.json'), startJson.error.message)
    assert.match(startJson.error.next, /\bdoctor\b/, startJson.error.next)

    // list, read, wait, and stop all remain usable on the existing session.
    const listOut = expectOk(await run(['list', '--all']))
    assert.ok(
      listOut.some((text) => text.includes(id)),
      `list missing ${id}:\n${listOut.join('\n')}`,
    )

    const readOut = expectOk(await run(['read', id]))
    assert.ok(readOut.join('\n').includes('Existing session reply.'), readOut.join('\n'))

    const waitOut = expectOk(await run(['wait', id]), { allowStderr: true })
    assert.ok(
      waitOut.some((text) => text.includes(id)),
      `wait missing ${id}:\n${waitOut.join('\n')}`,
    )

    const stopOut = expectOk(await run(['stop', id]))
    assert.equal(fields(stopOut[0]).get('cleanup'), 'confirmed')
    assert.equal(stopOut.at(-1), 'next: none')
    assert.equal(readMeta(id)?.workerPid, null)

    // help does not crash and prints Config error:.
    const helpRes = await run(['help'])
    expectOk(helpRes)
    assert.ok(helpRes.stdout.includes('Config error:'), `help missing "Config error:":\n${helpRes.stdout}`)

    expectJsonOk(await run(['help', '--json']), ['help', '--json'])

    // doctor exits 0 and reports check=config ok=false with fix pointing to config.json.
    const docText = await run(['doctor'])
    const docLines = expectOk(docText)
    const configLine = docLines.find((text) => text.startsWith('check=config '))
    assert.ok(configLine, `doctor missing check=config row:\n${docText.stdout}`)
    const configRow = fields(configLine)
    assert.equal(configRow.get('ok'), 'false', configLine)
    assert.ok(value(configRow, 'problem').length > 0, configLine)
    assert.ok(value(configRow, 'fix').includes('config.json'), `fix should mention config.json: ${configLine}`)

    const docJson = expectJsonOk<{ checks: { check: string; ok: boolean; problem?: string; fix?: string }[] }>(
      await run(['doctor', '--json']),
      ['doctor', '--json'],
    )
    const jsonCfgCheck = docJson.result.checks.find((c) => c.check === 'config')
    assert.ok(jsonCfgCheck, `doctor --json missing config check: ${JSON.stringify(docJson.result.checks)}`)
    assert.equal(jsonCfgCheck.ok, false)
    assert.ok(jsonCfgCheck.fix?.includes('config.json'), JSON.stringify(jsonCfgCheck))
  },
)

test(
  'schema-invalid config.json fails start and doctor check=config; valid config.json passes doctor and help cleanly',
  opts,
  async (t) => {
    const { run, home, project } = rig(t, [{ reply: 'Ok.' }])
    const file = join(home, 'config.json')

    // Valid JSON, invalid schema (unknown top-level key).
    writeFileSync(file, JSON.stringify({ peers: {} }))
    const badStart = await run(['start', '--agent', 'codex', '--cwd', project, '--prompt', 'Fail schema.'])
    expectErr(badStart, 'config')
    assert.match(badStart.out.at(-1) ?? '', /\bdoctor\b/, badStart.stdout)

    const badDoc = expectOk(await run(['doctor']))
    const badRow = fields(badDoc.find((text) => text.startsWith('check=config ')))
    assert.equal(badRow.get('ok'), 'false')
    assert.ok(value(badRow, 'fix').includes('config.json'))

    // Fix config.json -> doctor check=config passes and help prints no Config error.
    writeFileSync(file, JSON.stringify({ defaults: { codex: { effort: 'medium' } } }))
    const goodDoc = expectOk(await run(['doctor']))
    const goodRow = fields(goodDoc.find((text) => text.startsWith('check=config ')))
    assert.equal(goodRow.get('ok'), 'true')

    const goodHelp = await run(['help'])
    expectOk(goodHelp)
    assert.equal(goodHelp.stdout.includes('Config error:'), false, goodHelp.stdout)
  },
)

test(
  'config.json containing invalid UTF-8 bytes fails start with code=config and doctor check=config instead of silently substituting U+FFFD',
  opts,
  async (t) => {
    const { run, home, project } = rig(t, [{ reply: 'Should not run.' }])
    const file = join(home, 'config.json')
    // Valid JSON structure except for raw Latin-1 0xe9 ("café") inside a string literal.
    const invalidUtf8 = Buffer.concat([
      Buffer.from('{"aliases":{"caf', 'utf8'),
      Buffer.from([0xe9]),
      Buffer.from('":"gpt-5"}}', 'utf8'),
    ])
    writeFileSync(file, invalidUtf8)

    const startText = await run(['start', '--agent', 'codex', '--cwd', project, '--prompt', 'Fail invalid utf8.'])
    const errLine = expectErr(startText, 'config')
    assert.match(errLine, /UTF-8/i)
    assert.match(startText.out.at(-1) ?? '', /\bdoctor\b/, startText.stdout)
    assert.deepEqual(sessionIds(home), [], 'failed start must not create a session folder')

    const startJson = expectJsonErr(
      await run(['start', '--agent', 'codex', '--cwd', project, '--prompt', 'Fail invalid utf8.', '--json']),
      ['start', '--json'],
    )
    assert.equal(startJson.error.code, 'config')
    assert.match(startJson.error.message, /UTF-8/i)
    assert.match(startJson.error.next, /\bdoctor\b/)

    const docText = await run(['doctor'])
    const docLines = expectOk(docText)
    const configRow = fields(docLines.find((text) => text.startsWith('check=config ')))
    assert.equal(configRow.get('ok'), 'false')
    assert.match(value(configRow, 'problem'), /UTF-8/i)
  },
)

// ── Helpers ─────────────────────────────────────────────────────────────────

interface Turn {
  reply: string
  afterMs?: number
}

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
  const { home, onCleanup } = isolatedHome(t, 'sidelit-cfg-cli-')
  const user = join(home, 'user')
  const project = join(home, 'project')
  const bin = join(home, 'bin')
  for (const folder of [user, project, bin]) mkdirSync(folder)
  if (turns) installCodex(bin, turns, permission)

  const env: Record<string, string | undefined> = {
    PATH: `${bin}${delimiter}${nodeOnlyDir()}`,
    HOME: user,
    USERPROFILE: user,
    CLAUDE_CONFIG_DIR: undefined,
    CODEX_HOME: undefined,
    SIDELIT_HOME: home,
    SIDELIT_POLL_MS: '50',
    SIDELIT_KEEPALIVE_MS: '200',
  }
  const children = new Set<ChildProcess>()
  const run = (args: string[]) => runCli(args, { cwd: home, env, timeoutMs: 60_000, track: children })

  onCleanup(async () => {
    for (const child of children) if (child.exitCode === null) child.kill()
    const started = listMetas().filter((meta) => meta.workerPid !== null)
    if (started.length > 0) await run(['stop', ...started.map((meta) => meta.id)])
    for (const { id } of started) {
      const pid = readMeta(id)?.workerPid ?? null
      if (isPidAlive(pid)) killTree(pid)
    }
  })

  return { home, project, bin, run }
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
  writeFileSync(file, JSON.stringify({ ...script, version: VERSION, rules }))
}

function turnsStarted(bin: string): { method?: string; params?: Record<string, unknown> }[] {
  const log = join(bin, 'log.jsonl')
  if (!existsSync(log)) return []
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((text) => JSON.parse(text) as { method?: string; params?: Record<string, unknown> })
    .filter((frame) => frame.method === 'turn/start')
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

function value(row: Map<string, string>, name: string): string {
  const raw = row.get(name) ?? assert.fail(`no ${name} in ${[...row].map(([k, v]) => `${k}=${v}`).join(' ')}`)
  return raw.startsWith('"') ? JSON.parse(raw) : raw
}

function sessionIds(home: string): string[] {
  const root = join(home, 'sessions')
  return existsSync(root) ? readdirSync(root) : []
}

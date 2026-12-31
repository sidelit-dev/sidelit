// CLI argument parsing, version/manifest sync, and top-level and per-command help contracts.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { int, parse, readPrompt } from '../../sidelit/scripts/cli/args.ts'
import { VERSION } from '../../sidelit/scripts/protocol/types.ts'
import { expectJsonErr, expectJsonOk, isolatedHome, REPO_ROOT, runCli } from '../helpers/cli.ts'

const opts = { timeout: 30_000 }

test('VERSION matches package.json, package-lock.json, .claude-plugin/marketplace.json, and sidelit/SKILL.md', () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string }
  const lock = JSON.parse(readFileSync(join(REPO_ROOT, 'package-lock.json'), 'utf8')) as {
    version: string
    packages: { ''?: { version: string } }
  }
  const market = JSON.parse(readFileSync(join(REPO_ROOT, '.claude-plugin', 'marketplace.json'), 'utf8')) as {
    metadata: { version: string }
    plugins: { version: string }[]
  }
  const skillMd = readFileSync(join(REPO_ROOT, 'sidelit', 'SKILL.md'), 'utf8')
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(skillMd)?.[1] ?? ''
  const skillVersion = /^\s*version:\s*["']?([^\s"']+)["']?\s*$/m.exec(fm)?.[1]

  assert.equal(pkg.version, VERSION)
  assert.equal(lock.version, VERSION)
  assert.equal(lock.packages['']?.version, VERSION)
  assert.equal(market.metadata.version, VERSION)
  assert.equal(market.plugins[0]?.version, VERSION)
  assert.equal(skillVersion, VERSION)
})

test(
  'version, --version, and -v report VERSION in text and JSON despite broken config or nested session',
  opts,
  async (t) => {
    const { home } = isolatedHome(t, 'sidelit-args-')
    writeFileSync(join(home, 'config.json'), '{bad', 'utf8')
    const env = { SIDELIT_HOME: home, SIDELIT_SESSION: 'codex-12345678' }

    for (const args of [['version'], ['--version'], ['-v']]) {
      const res = await runCli(args, { env })
      assert.equal(res.code, 0, `${JSON.stringify(args)} stderr:\n${res.stderr}`)
      assert.equal(res.stderr, '')
      assert.equal(res.stdout, `version=${VERSION}\nnext: none\n`)
    }

    for (const args of [
      ['version', '--json'],
      ['--version', '--json'],
      ['-v', '--json'],
      ['--json', 'version'],
      ['--json', '--version'],
      ['--json', '-v'],
    ]) {
      const parsed = expectJsonOk(await runCli(args, { env }), args)
      assert.deepEqual(parsed, { ok: true, result: { version: VERSION, next: 'none' } })
    }

    const badText = await runCli(['--version', 'extra'], { env })
    assert.equal(badText.code, 1)
    assert.match(badText.err.at(-1) ?? '', /^error: usage: \S/)

    const badJson = expectJsonErr(await runCli(['--version', 'extra', '--json'], { env }), ['--version', 'extra'])
    assert.equal(badJson.error.code, 'usage')
  },
)

test('--help and -h match help in text and JSON, include version in usage, and reject extra args', opts, async (t) => {
  const { home } = isolatedHome(t, 'sidelit-args-')
  const env = { SIDELIT_HOME: home }

  const helpText = await runCli(['help'], { env })
  assert.equal(helpText.code, 0, helpText.stderr)
  assert.equal(helpText.stderr, '')

  for (const args of [['--help'], ['-h']]) {
    const res = await runCli(args, { env })
    assert.equal(res.code, 0, `${JSON.stringify(args)} stderr:\n${res.stderr}`)
    assert.equal(res.stderr, '')
    assert.equal(res.stdout, helpText.stdout)
  }

  const helpJson = expectJsonOk<{ usage: string[]; next: string }>(await runCli(['help', '--json'], { env }), [
    'help',
    '--json',
  ])
  assert.ok(
    helpJson.result.usage.includes('version'),
    `usage missing version: ${JSON.stringify(helpJson.result.usage)}`,
  )

  for (const args of [
    ['--help', '--json'],
    ['-h', '--json'],
    ['--json', '--help'],
    ['--json', '-h'],
    ['--json', 'help'],
  ]) {
    const parsed = expectJsonOk(await runCli(args, { env }), args)
    assert.deepEqual(parsed, helpJson)
  }

  const extraText = await runCli(['--help', 'extra'], { env })
  assert.equal(extraText.code, 1)
  assert.match(extraText.err.at(-1) ?? '', /^error: usage: \S/)

  const extraJson = expectJsonErr(await runCli(['--help', 'extra', '--json'], { env }), ['--help', 'extra', '--json'])
  assert.equal(extraJson.error.code, 'usage')
})

test('per-command --help and -h bypass required args, broken config.json, and SIDELIT_SESSION', opts, async (t) => {
  const { home } = isolatedHome(t, 'sidelit-args-')
  writeFileSync(join(home, 'config.json'), '{bad', 'utf8')
  const env = { SIDELIT_HOME: home, SIDELIT_SESSION: 'codex-12345678' }

  const sendHelp = await runCli(['send', '--help'], { env })
  assert.equal(sendHelp.code, 0, sendHelp.stderr)
  assert.equal(sendHelp.stderr, '')
  assert.ok(sendHelp.stdout.includes('send <id> [--model <m>] [--effort <e>] <prompt>'), sendHelp.stdout)
  assert.equal(sendHelp.out.at(-1), 'next: none')
  assert.equal(sendHelp.stdout.includes('Config error:'), false, sendHelp.stdout)

  const startHelp = await runCli(['start', '-h'], { env })
  assert.equal(startHelp.code, 0, startHelp.stderr)
  assert.equal(startHelp.stderr, '')
  assert.match(startHelp.stdout, /\bstart --agent\b/)
  assert.equal(startHelp.out.at(-1), 'next: none')
  assert.equal(startHelp.stdout.includes('Config error:'), false, startHelp.stdout)

  const sendJson = expectJsonOk(await runCli(['send', '--help', '--json'], { env }), ['send', '--help', '--json'])
  assert.deepEqual(sendJson, {
    ok: true,
    result: { usage: ['send <id> [--model <m>] [--effort <e>] <prompt>'], next: 'none' },
  })

  const leadingSendJson = expectJsonOk(await runCli(['--json', 'send', '--help'], { env }), [
    '--json',
    'send',
    '--help',
  ])
  assert.deepEqual(leadingSendJson, sendJson)

  const stopJson = expectJsonOk(await runCli(['stop', '--help', '--json'], { env }), ['stop', '--help', '--json'])
  assert.deepEqual(stopJson, { ok: true, result: { usage: ['stop <id>...'], next: 'none' } })
})

test('parse preserves -h and --help option values and rejects --json as a missing option value', opts, async (t) => {
  const shortVal = parse(['send', 'codex-1234abcd', '--prompt', '-h'])
  assert.equal(shortVal.name, 'send')
  assert.equal(shortVal.values.prompt, '-h')

  const eqVal = parse(['send', 'codex-1234abcd', '--prompt=--help'])
  assert.equal(eqVal.name, 'send')
  assert.equal(eqVal.values.prompt, '--help')

  assert.throws(
    () => parse(['start', '--agent', 'codex', '--prompt', '--json']),
    (err: unknown) => {
      const e = err as { code?: unknown; message?: unknown }
      assert.equal(e.code, 'usage')
      assert.equal(e.message, '--prompt needs a value.')
      return true
    },
  )

  const { home } = isolatedHome(t, 'sidelit-args-')
  const env = { SIDELIT_HOME: home }
  for (const args of [
    ['send', 'codex-1234abcd', '--prompt', '-h', '--json'],
    ['send', 'codex-1234abcd', '--prompt=--help', '--json'],
  ]) {
    const err = expectJsonErr(await runCli(args, { env }), args)
    assert.equal(err.error.code, 'not_found', `option value should not trigger help for ${JSON.stringify(args)}`)
  }
})

test(
  'readPrompt accepts and strips UTF-8 BOM in --prompt-file and rejects UTF-16LE and UTF-16BE with usage',
  opts,
  async (t) => {
    const { home } = isolatedHome(t, 'sidelit-args-bom-')
    const utf8Bom = join(home, 'prompt-utf8-bom.txt')
    writeFileSync(utf8Bom, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('Review the diff.\n', 'utf8')]))
    assert.equal(readPrompt(parse(['start', '--agent', 'codex', '--prompt-file', utf8Bom])), 'Review the diff.\n')

    const utf16Cases: [string, string, Buffer][] = [
      [
        'UTF-16LE',
        join(home, 'prompt-utf16le.txt'),
        Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Review the diff.', 'utf16le')]),
      ],
      ['UTF-16BE', join(home, 'prompt-utf16be.txt'), Buffer.from([0xfe, 0xff, 0x00, 0x52, 0x00, 0x65])],
    ]
    const env = { SIDELIT_HOME: home }
    for (const [label, file, bytes] of utf16Cases) {
      writeFileSync(file, bytes)
      assert.throws(
        () => readPrompt(parse(['start', '--agent', 'codex', '--prompt-file', file])),
        (err: unknown) => {
          const e = err as { code?: unknown; message?: unknown }
          assert.equal(e.code, 'usage', `${label}: expected code=usage`)
          assert.match(String(e.message), /UTF-16/i, `${label}: message must mention UTF-16: ${String(e.message)}`)
          return true
        },
        label,
      )
      const cliErr = expectJsonErr(
        await runCli(['start', '--agent', 'codex', '--prompt-file', file, '--json'], { env }),
        label,
      )
      assert.equal(cliErr.error.code, 'usage', label)
      assert.match(cliErr.error.message, /UTF-16/i, label)
    }
  },
)

test(
  'readPrompt rejects invalid UTF-8 bytes in --prompt-file with usage instead of replacing with U+FFFD',
  opts,
  async (t) => {
    const { home } = isolatedHome(t, 'sidelit-args-utf8-')
    const invalidFile = join(home, 'prompt-latin1.txt')
    // Latin-1 "café" (0xe9 is invalid standalone UTF-8).
    writeFileSync(invalidFile, Buffer.from([0x63, 0x61, 0x66, 0xe9]))

    assert.throws(
      () => readPrompt(parse(['start', '--agent', 'codex', '--prompt-file', invalidFile])),
      (err: unknown) => {
        const e = err as { code?: unknown; message?: unknown }
        assert.equal(e.code, 'usage')
        assert.match(String(e.message), /UTF-8/i)
        return true
      },
    )

    const env = { SIDELIT_HOME: home }
    const cliErr = expectJsonErr(
      await runCli(['start', '--agent', 'codex', '--prompt-file', invalidFile, '--json'], { env }),
      ['start', '--prompt-file', invalidFile, '--json'],
    )
    assert.equal(cliErr.error.code, 'usage')
    assert.match(cliErr.error.message, /UTF-8/i)

    const validFile = join(home, 'prompt-utf8.txt')
    writeFileSync(validFile, Buffer.from('café\n', 'utf8'))
    assert.equal(readPrompt(parse(['start', '--agent', 'codex', '--prompt-file', validFile])), 'café\n')
  },
)

test('int and read --events --since reject whitespace-only numbers with usage instead of 0', opts, async (t) => {
  for (const raw of ['   ', '\t\n']) {
    assert.throws(
      () => int(raw, 'since', 0),
      (err: unknown) => {
        const e = err as { code?: unknown }
        assert.equal(e.code, 'usage')
        return true
      },
      JSON.stringify(raw),
    )
  }

  const { home } = isolatedHome(t, 'sidelit-args-since-')
  const env = { SIDELIT_HOME: home }
  const cliErr = expectJsonErr(
    await runCli(['read', 'codex-1234abcd', '--events', '--since', '   ', '--json'], { env }),
    ['read', 'codex-1234abcd', '--events', '--since', '   ', '--json'],
  )
  assert.equal(cliErr.error.code, 'usage')
})

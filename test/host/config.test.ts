// Agent name normalization, native selection defaults, permission validation, and ~/.sidelit/config.json rules.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  AGENTS,
  configPath,
  loadConfig,
  normalizeAgent,
  resolvePermission,
  resolveSelection,
  type UserConfig,
} from '../../sidelit/scripts/host/config.ts'
import { isolatedHome } from '../helpers/cli.ts'

function assertConfigError(fn: () => unknown, expectedPath: string, label: string): void {
  assert.throws(
    fn,
    (error: unknown) => {
      assert.ok(error instanceof Error, `${label}: expected Error, got ${String(error)}`)
      assert.equal((error as { code?: unknown }).code, 'config', `${label}: expected code=config`)
      assert.ok(
        error.message.includes(expectedPath),
        `${label}: expected message to include "${expectedPath}", got: ${error.message}`,
      )
      return true
    },
    label,
  )
}

test('normalizeAgent accepts canonical names and known aliases, rejecting anything else with usage', () => {
  assert.deepEqual(AGENTS, ['codex', 'agy', 'claude'])
  for (const [raw, expected] of [
    ['codex', 'codex'],
    ['  Codex ', 'codex'],
    ['agy', 'agy'],
    ['antigravity', 'agy'],
    ['ANTIGRAVITY', 'agy'],
    ['claude', 'claude'],
    ['claude-code', 'claude'],
  ]) {
    assert.equal(normalizeAgent(raw), expected, raw)
  }
  for (const bad of ['', '   ', 'gemini', 'openai', null, undefined]) {
    assert.throws(() => normalizeAgent(bad), { code: 'usage' }, String(bad))
  }
})

test('resolveSelection defers to native defaults and forwards explicit models and efforts', () => {
  for (const agent of AGENTS) {
    assert.deepEqual(resolveSelection(agent, undefined, undefined, {}), { model: undefined, effort: undefined }, agent)
  }
  assert.deepEqual(resolveSelection('codex', 'gpt-9-preview', '  XHigh ', {}), {
    model: 'gpt-9-preview',
    effort: 'xhigh',
  })
  assert.throws(() => resolveSelection('claude', '  ', 'low', {}), { code: 'usage' })
  assert.throws(() => resolveSelection('claude', 'opus', '  ', {}), { code: 'usage' })
})

test('resolvePermission defaults to write, accepts write or readonly, and rejects anything else with usage', () => {
  assert.equal(resolvePermission(undefined, {}), 'write')
  assert.equal(resolvePermission('readonly'), 'readonly')
  assert.equal(resolvePermission('  ReadOnly '), 'readonly')
  assert.equal(resolvePermission('write'), 'write')
  assert.equal(resolvePermission('WRITE'), 'write')
  for (const bad of ['', 'ask', 'auto', 'turbo', 'read-only']) {
    assert.throws(() => resolvePermission(bad), { code: 'usage' }, bad)
  }
})

test('zero-config defaults: no config.json yields undefined model/effort, write permission, and pass-through models', (t) => {
  const { home } = isolatedHome(t, 'sidelit-config-')
  assert.deepEqual(AGENTS, ['codex', 'agy', 'claude'])
  assert.equal(configPath(), join(home, 'config.json'))

  const loaded: UserConfig = loadConfig()
  for (const agent of AGENTS) {
    assert.deepEqual(resolveSelection(agent), { model: undefined, effort: undefined }, agent)
    assert.deepEqual(resolveSelection(agent, undefined, undefined, loaded), {
      model: undefined,
      effort: undefined,
    })
  }
  assert.equal(resolvePermission(), 'write')
  assert.equal(resolvePermission(undefined, loaded), 'write')

  // Arbitrary and former-alias model names pass straight through untouched when no aliases are configured.
  assert.deepEqual(resolveSelection('codex', 'future-model-9'), {
    model: 'future-model-9',
    effort: undefined,
  })
  assert.deepEqual(resolveSelection('claude', 'opus'), { model: 'opus', effort: undefined })
  assert.deepEqual(resolveSelection('codex', '  future-model-9  ', '  XHigh '), {
    model: 'future-model-9',
    effort: 'xhigh',
  })
  assert.throws(() => resolveSelection('codex', '   ', undefined), { code: 'usage' })
  assert.throws(() => resolveSelection('codex', undefined, '   '), { code: 'usage' })

  // An explicit empty JSON object config.json is valid and behaves identically to zero-config.
  writeFileSync(configPath(), '{}')
  const emptyCfg: UserConfig = loadConfig()
  assert.deepEqual(resolveSelection('codex', undefined, undefined, emptyCfg), {
    model: undefined,
    effort: undefined,
  })
  assert.equal(resolvePermission(undefined, emptyCfg), 'write')
})

test('precedence: CLI overrides config.json, model and effort resolve independently, and agents stay isolated', (t) => {
  isolatedHome(t, 'sidelit-config-')
  writeFileSync(
    configPath(),
    JSON.stringify({
      permission: 'readonly',
      defaults: {
        codex: { model: 'cfg-codex', effort: 'medium' },
        claude: { effort: 'high' },
        agy: { model: 'cfg-agy' },
      },
    }),
  )
  const cfg: UserConfig = loadConfig()

  // Config defaults apply when CLI flags are omitted.
  assert.deepEqual(resolveSelection('codex', undefined, undefined, cfg), {
    model: 'cfg-codex',
    effort: 'medium',
  })
  assert.deepEqual(resolveSelection('claude', undefined, undefined, cfg), {
    model: undefined,
    effort: 'high',
  })
  assert.deepEqual(resolveSelection('agy', undefined, undefined, cfg), {
    model: 'cfg-agy',
    effort: undefined,
  })
  assert.equal(resolvePermission(undefined, cfg), 'readonly')

  // CLI overrides only the specified dimension; the other still falls back to config.json.
  assert.deepEqual(resolveSelection('codex', 'cli-model', undefined, cfg), {
    model: 'cli-model',
    effort: 'medium',
  })
  assert.deepEqual(resolveSelection('codex', undefined, 'low', cfg), {
    model: 'cfg-codex',
    effort: 'low',
  })
  assert.deepEqual(resolveSelection('codex', 'cli-model', 'xhigh', cfg), {
    model: 'cli-model',
    effort: 'xhigh',
  })
  assert.equal(resolvePermission('write', cfg), 'write')
  assert.throws(() => resolvePermission('ask', cfg), { code: 'usage' })
  assert.throws(() => resolveSelection('codex', '   ', undefined, cfg), { code: 'usage' })
  assert.throws(() => resolveSelection('codex', undefined, '   ', cfg), { code: 'usage' })

  // Trimmed case-insensitive permission in config.json matches --permission.
  writeFileSync(configPath(), JSON.stringify({ permission: '  ReadOnly ' }))
  assert.equal(loadConfig().permission, 'readonly')
})

test('aliases: case-insensitive single-hop lookup never chains and handles cycles safely', (t) => {
  isolatedHome(t, 'sidelit-config-')
  writeFileSync(
    configPath(),
    JSON.stringify({
      aliases: {
        fast: 'sub-alias',
        'sub-alias': 'final',
        MixedCase: 'Exact-Target-9',
        loopA: 'loopB',
        loopB: 'loopA',
      },
    }),
  )
  const cfg: UserConfig = loadConfig()

  assert.deepEqual(resolveSelection('codex', 'FAST', undefined, cfg), {
    model: 'sub-alias',
    effort: undefined,
  })
  assert.deepEqual(resolveSelection('codex', 'fast', undefined, cfg), {
    model: 'sub-alias',
    effort: undefined,
  })
  assert.deepEqual(resolveSelection('codex', 'sub-alias', undefined, cfg), {
    model: 'final',
    effort: undefined,
  })
  assert.deepEqual(resolveSelection('claude', 'mixedcase', undefined, cfg), {
    model: 'Exact-Target-9',
    effort: undefined,
  })
  assert.deepEqual(resolveSelection('agy', 'LOOPA', undefined, cfg), {
    model: 'loopB',
    effort: undefined,
  })
  assert.deepEqual(resolveSelection('codex', 'unmapped-model', undefined, cfg), {
    model: 'unmapped-model',
    effort: undefined,
  })
})

test('config.json __proto__ alias resolves cleanly without mutating Object.prototype', (t) => {
  isolatedHome(t, 'sidelit-config-')
  const protoKeysBefore = Object.getOwnPropertyNames(Object.prototype).sort()
  writeFileSync(configPath(), '{"aliases": {"__proto__": "custom-proto-model"}}')

  const cfg = loadConfig()
  assert.deepEqual(resolveSelection('codex', '__proto__', undefined, cfg), {
    model: 'custom-proto-model',
    effort: undefined,
  })
  assert.deepEqual(resolveSelection('codex', '__proto__'), {
    model: 'custom-proto-model',
    effort: undefined,
  })
  assert.deepEqual(resolveSelection('codex', 'toString', undefined, cfg), {
    model: 'toString',
    effort: undefined,
  })
  assert.deepEqual(Object.getOwnPropertyNames(Object.prototype).sort(), protoKeysBefore)
  assert.equal(Object.getPrototypeOf({}), Object.prototype)
})

test('loadConfig rejects malformed JSON and schema violations with code=config and message including configPath()', (t) => {
  isolatedHome(t, 'sidelit-config-')
  const file = configPath()
  const invalidCases: [string, string][] = [
    ['malformed JSON', '{ broken'],
    ['array root', '[]'],
    ['null root', 'null'],
    ['primitive root', '"hello"'],
    ['unknown top-level key', JSON.stringify({ peers: {} })],
    ['unknown agent in defaults', JSON.stringify({ defaults: { gemini: { model: 'x' } } })],
    ['unknown field in defaults.codex', JSON.stringify({ defaults: { codex: { model: 'x', temperature: 0.5 } } })],
    ['non-object defaults', JSON.stringify({ defaults: [] })],
    ['non-object defaults.codex', JSON.stringify({ defaults: { codex: 'gpt-5' } })],
    ['non-string defaults.codex.model', JSON.stringify({ defaults: { codex: { model: 42 } } })],
    ['empty alias target', JSON.stringify({ aliases: { fast: '' } })],
    ['whitespace alias target', JSON.stringify({ aliases: { fast: '   ' } })],
    ['empty alias key', JSON.stringify({ aliases: { '': 'gpt-5' } })],
    ['non-string alias target', JSON.stringify({ aliases: { fast: 123 } })],
    ['non-object aliases', JSON.stringify({ aliases: ['fast'] })],
    ['duplicate case-insensitive alias', JSON.stringify({ aliases: { fast: 'a', FAST: 'b' } })],
    ['invalid permission value', JSON.stringify({ permission: 'ask' })],
    ['empty permission value', JSON.stringify({ permission: '' })],
    ['non-string permission', JSON.stringify({ permission: true })],
  ]

  for (const [label, content] of invalidCases) {
    writeFileSync(file, content)
    assertConfigError(() => loadConfig(), file, label)
  }
})

test('loadConfig accepts and strips UTF-8 BOM, and rejects UTF-16LE and UTF-16BE with code=config', (t) => {
  isolatedHome(t, 'sidelit-config-bom-')
  const file = configPath()
  const payload = { permission: 'readonly' as const, defaults: { codex: { model: 'bom-model', effort: 'high' } } }

  writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(payload), 'utf8')]))
  assert.deepEqual(loadConfig(), payload)

  const utf16Cases: [string, Buffer][] = [
    ['UTF-16LE', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('{"permission":"readonly"}', 'utf16le')])],
    ['UTF-16BE', Buffer.from([0xfe, 0xff, 0x00, 0x7b, 0x00, 0x7d])],
  ]
  for (const [label, bytes] of utf16Cases) {
    writeFileSync(file, bytes)
    assert.throws(
      () => loadConfig(),
      (error: unknown) => {
        assert.ok(error instanceof Error, `${label}: expected Error`)
        assert.equal((error as { code?: unknown }).code, 'config', `${label}: expected code=config`)
        assert.ok(error.message.includes(file), `${label}: message missing path: ${error.message}`)
        assert.match(error.message, /UTF-16/i, `${label}: message must mention UTF-16: ${error.message}`)
        return true
      },
      label,
    )
  }
})

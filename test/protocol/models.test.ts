// Model discovery for codex, agy, and claude against scripted stand-in CLIs.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, type TestContext, test } from 'node:test'
import type { Command } from '../../sidelit/scripts/protocol/spawn.ts'
import { type Frame, on, type Rule, refuse, reply } from './recording-sink.ts'

const CLI = join(import.meta.dirname, 'fixtures', 'scripted-cli.mjs')
const opts = { timeout: 30_000 }

// The Claude probe reads Claude's own settings and sign-in variables, which must not be those of whoever runs the
// tests: not even while the module loads.
const config = mkdtempSync(join(tmpdir(), 'sidelit-models-claude-config-'))
const saved = ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL'].map(
  (name) => [name, process.env[name]] as const,
)
process.env.CLAUDE_CONFIG_DIR = config
delete process.env.ANTHROPIC_API_KEY
delete process.env.ANTHROPIC_BASE_URL
after(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  rmSync(config, { recursive: true, force: true })
})
const { models } = await import('../../sidelit/scripts/protocol/index.ts')

// ── Codex ────────────────────────────────────────────────────────────────────

test('codex models of every page are listed in order, from a probe that loads no plugins', opts, async (t) => {
  const rig = scriptRig(t, [
    greeting(),
    on('model/list', [page(['gpt-a', 'gpt-b'], 'page-2')]),
    on('model/list', [page(['gpt-c'], 'page-3')]),
    on('model/list', [page(['gpt-d'], null)]),
  ])
  const report = await models.codex(rig.command)
  assert.equal(report.ok, true, report.error)
  assert.deepEqual(
    report.models?.map(({ id }) => id),
    ['gpt-a', 'gpt-b', 'gpt-c', 'gpt-d'],
  )
  assert.partialDeepStrictEqual(report.models?.[0], { efforts: ['low', 'high'], defaultEffort: 'low' })
  assert.deepEqual(
    rig.frames('model/list').map(({ params }) => params?.cursor ?? null),
    [null, 'page-2', 'page-3'],
  )
  assert.deepEqual(
    rig.launches().map(({ args }) => args),
    [['-c', 'approval_policy=on-request', '-c', 'features.plugins=false', 'app-server']],
  )
})

test('a codex that always names a next page cannot hold up the list', opts, async (t) => {
  const pages = 1_000
  for (const [label, cursor] of [
    ['the same cursor', () => 'again'],
    ['a new cursor every time', (index: number) => `page-${index}`],
  ] as const) {
    const endless = Array.from({ length: pages }, (_, index) =>
      on('model/list', [page([`gpt-${index}`], cursor(index))]),
    )
    const rig = scriptRig(t, [greeting(), ...endless])
    const report = await models.codex(rig.command)
    assert.equal(report.ok, true, `${label}: ${report.error}`)
    assert.equal(report.models?.[0]?.id, 'gpt-0', label)
    assert.ok(rig.frames('model/list').length < pages, `${label}: every page the server had was read`)
  }
})

// ── Agy ──────────────────────────────────────────────────────────────────────

test(
  'agy reports the current effort as the default of the current model only, and closes its session',
  opts,
  async (t) => {
    const rig = scriptRig(t, [...agyRules(), on('session/close', [reply({})])], { jsonrpc: true })
    const report = await models.agy(rig.command)
    assertAgyModels(report)
    assert.deepEqual(
      rig.frames('session/close').map(({ params }) => params),
      [{ sessionId: 'sess-models' }],
    )
    assert.deepEqual(rig.launches()[0]?.args, ['acp'])
  },
)

test('agy models are still returned when session/close is refused or never answered', opts, async (t) => {
  for (const [label, close] of [
    ['refused', on('session/close', [refuse('Method not found', -32601)])],
    ['never answered', on('session/close')],
  ] as const) {
    const rig = scriptRig(t, [...agyRules(), close], { jsonrpc: true })
    const startedAt = performance.now()
    const report = await models.agy(rig.command)
    const elapsed = performance.now() - startedAt
    assertAgyModels(report, label)
    // About 2 s for the close, the rest for starting and stopping the process.
    assert.ok(elapsed < 4_000, `${label}: took ${elapsed} ms`)
  }
})

test('agy models are still returned when session/close exits immediately without replying', opts, async (t) => {
  for (const [label, close] of [
    ['exited 0', { ...on('session/close'), exit: 0 }],
    ['exited 1', { ...on('session/close'), exit: 1 }],
  ] as const) {
    const rig = scriptRig(t, [...agyRules(), close], { jsonrpc: true })
    const report = await models.agy(rig.command)
    assertAgyModels(report, label)
    assert.deepEqual(
      rig.frames('session/close').map(({ params }) => params),
      [{ sessionId: 'sess-models' }],
      label,
    )
  }
})

// ── Claude ───────────────────────────────────────────────────────────────────

test('claude models carry their flags, and the applied effort only on the applied model', opts, async (t) => {
  const settings = on(control('get_settings'), [ok({ applied: { model: 'claude-opus-5-6', effort: 'high' } })])
  const rig = scriptRig(t, [claudeModels(), settings])
  const report = await models.claude(rig.command)
  assert.equal(report.ok, true, report.error)
  const [opus, haiku, older] = ['claude-opus-5-6', 'claude-haiku-4-5', 'claude-opus-4-1'].map(
    (id) => report.models?.find((model) => model.id === id) ?? assert.fail(`no ${id} in ${JSON.stringify(report)}`),
  )
  assert.equal(report.models?.length, 3)
  assert.partialDeepStrictEqual(opus, {
    default: true,
    efforts: ['low', 'high'],
    defaultEffort: 'high',
    supportsFastMode: true,
    supportsAutoMode: true,
  })
  assert.partialDeepStrictEqual(older, { overflow: true, efforts: ['low', 'high'] })
  for (const [model, absent] of [
    [opus, ['overflow']],
    [haiku, ['default', 'defaultEffort', 'overflow', 'supportsFastMode', 'supportsAutoMode']],
    [older, ['default', 'defaultEffort', 'supportsFastMode', 'supportsAutoMode']],
  ] as const) {
    for (const key of absent) assert.ok(model && !(key in model), `${key} on ${JSON.stringify(model)}`)
  }

  const { args = [] } = rig.launches()[0] ?? {}
  assert.ok(args.includes('-p') && args.includes('--strict-mcp-config'), args.join(' '))
  assert.equal(args[args.indexOf('--setting-sources') + 1], 'user')
  assert.deepEqual(
    rig.frames().flatMap(({ type, request }) => (type === 'control_request' ? [request?.subtype] : [])),
    ['initialize', 'get_settings'],
  )
})

test('claude models are listed without a default effort when the settings cannot be read', opts, async (t) => {
  for (const [label, rule] of [
    ['refused', on(control('get_settings'), [no('Unsupported control request')])],
    ['exited', { ...on(control('get_settings')), exit: 0 }],
    ['crashed', { ...on(control('get_settings')), exit: 1 }],
  ] as const) {
    const rig = scriptRig(t, [claudeModels(), rule])
    const report = await models.claude(rig.command)
    assert.equal(report.ok, true, `${label}: ${report.error}`)
    assert.equal(report.models?.length, 3, label)
    assert.ok(!report.models?.some((model) => 'defaultEffort' in model), `${label}: ${JSON.stringify(report)}`)
    assert.equal(rig.launches().length, 1, label)
  }
})

test('claude models are listed under an enterprise MCP configuration, still without MCP tools', opts, async (t) => {
  const settings = on(control('get_settings'), [ok({ applied: { model: 'claude-opus-5-6', effort: 'high' } })])
  const rig = scriptRig(t, [claudeModels(), settings], { enterprise: true })
  const report = await models.claude(rig.command)
  assert.equal(report.ok, true, report.error)
  assert.equal(report.models?.length, 3)

  const [first = [], retry = [], ...more] = rig.launches().map(({ args }) => args)
  assert.deepEqual(more, [])
  assert.ok(first.includes('--strict-mcp-config'), first.join(' '))
  assert.ok(!retry.includes('--strict-mcp-config'), retry.join(' '))
  assert.ok(retry.includes('-p'), retry.join(' '))
  assert.equal(retry[retry.indexOf('--disallowedTools') + 1], 'mcp__*')
  assert.equal(retry[retry.indexOf('--setting-sources') + 1], 'user')
})

// ── The scripts ──────────────────────────────────────────────────────────────

function greeting(): Rule {
  return on('initialize', [reply({ userAgent: 'sidelit-test/0.173.0' })])
}

/** One page of Codex's model/list. */
function page(ids: string[], nextCursor: string | null): Frame {
  const data = ids.map((id) => ({
    model: id,
    id,
    displayName: id.toUpperCase(),
    supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
    defaultReasoningEffort: 'low',
    isDefault: id === 'gpt-a',
    hidden: false,
  }))
  return reply({ data, nextCursor })
}

/** An agy whose two models both support the current effort, `high`. */
function agyRules(): Rule[] {
  const configOptions = [
    {
      id: 'model',
      category: 'model',
      currentValue: 'gemini-pro',
      options: [
        { value: 'gemini-flash', name: 'Gemini Flash' },
        { value: 'gemini-pro', name: 'Gemini Pro' },
      ],
    },
    {
      id: 'thought_level',
      category: 'thought_level',
      currentValue: 'high',
      options: [{ value: 'low' }, { value: 'high' }],
    },
  ]
  const availableModels = ['gemini-flash-low', 'gemini-flash-high', 'gemini-pro-low', 'gemini-pro-high'].map(
    (modelId) => ({ modelId }),
  )
  return [
    on('initialize', [reply({ protocolVersion: 1 })]),
    on('session/new', [reply({ sessionId: 'sess-models', configOptions, models: { availableModels } })]),
  ]
}

function assertAgyModels(report: Awaited<ReturnType<typeof models.agy>>, label?: string) {
  assert.equal(report.ok, true, `${label}: ${report.error}`)
  assert.deepEqual(
    report.models?.map(({ id, defaultEffort }) => [id, defaultEffort]),
    [
      ['gemini-flash', undefined],
      ['gemini-pro', 'high'],
    ],
    label,
  )
}

function control(subtype: string): Frame {
  return { type: 'control_request', request: { subtype } } as Frame
}
function ok(response: object): Frame {
  return { type: 'control_response', response: { subtype: 'success', request_id: '$id', response } } as Frame
}
function no(error: string): Frame {
  return { type: 'control_response', response: { subtype: 'error', request_id: '$id', error } } as Frame
}

/** Claude's answer to initialize: three models, the first of them also as `default`. */
function claudeModels(): Rule {
  const efforts = { supportsEffort: true, supportedEffortLevels: ['low', 'high'] }
  const opus = { resolvedModel: 'claude-opus-5-6', ...efforts, supportsFastMode: true, supportsAutoMode: true }
  return on(control('initialize'), [
    ok({
      account: { apiProvider: 'firstParty', tokenSource: 'oauth', apiKeySource: 'none', subscriptionType: 'max' },
      models: [
        { value: 'default', displayName: 'Default (recommended)', ...opus },
        { value: 'opus', displayName: 'Opus 5.6', ...opus },
        {
          value: 'haiku',
          resolvedModel: 'claude-haiku-4-5',
          displayName: 'Haiku 4.5',
          supportsEffort: false,
          overflow: false,
          supportsFastMode: false,
          supportsAutoMode: false,
        },
        {
          value: 'claude-opus-4-1',
          resolvedModel: 'claude-opus-4-1',
          displayName: 'Opus 4.1',
          ...efforts,
          overflow: true,
        },
      ],
    }),
  ])
}

interface Logged extends Frame {
  type?: string
  request?: { subtype?: string }
}

/** A CLI that follows these rules; an `enterprise` one first refuses to start with --strict-mcp-config. */
function scriptRig(t: TestContext, rules: Rule[], options: { jsonrpc?: boolean; enterprise?: boolean } = {}) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'sidelit-models-')))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const log = join(dir, 'log.jsonl')
  const script = join(dir, 'script.json')
  writeFileSync(script, JSON.stringify({ log, env: [], jsonrpc: options.jsonrpc, rules }))

  const command: Command = { file: process.execPath, args: [CLI, script] }
  if (options.enterprise) {
    const wrapper = join(dir, 'wrapper.mjs')
    const refusal = 'You cannot use --strict-mcp-config when an enterprise MCP config is present\n'
    writeFileSync(
      wrapper,
      [
        "import { appendFileSync, writeSync } from 'node:fs'",
        "import { pathToFileURL } from 'node:url'",
        'const [cli, script, ...args] = process.argv.slice(2)',
        "if (args.includes('--strict-mcp-config')) {",
        `  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args }) + '\\n')`,
        `  writeSync(2, ${JSON.stringify(refusal)})`,
        '  process.exit(1)',
        '}',
        'process.argv = [process.argv[0], cli, script, ...args]',
        'await import(pathToFileURL(cli).href)',
      ].join('\n'),
    )
    command.args.unshift(wrapper)
  }

  const entries = (): (Logged & { args?: string[] })[] =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : []
  return {
    command,
    launches: () => entries().flatMap(({ args }) => (args ? [{ args }] : [])),
    frames: (method?: string): Logged[] =>
      entries().filter((entry) => !entry.args && (method === undefined || entry.method === method)),
  }
}

// Protocol quota probes for codex, claude, and agy against scripted stand-in CLIs.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, type TestContext, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import type { Command } from '../../sidelit/scripts/protocol/spawn.ts'
import { type Frame, on, type Rule, refuse, reply } from './recording-sink.ts'

const CLI = join(import.meta.dirname, 'fixtures', 'scripted-cli.mjs')
const RESET_5H_SEC = 1_775_000_000
const RESET_7D_SEC = 1_775_600_000
const EXPECTED_TMP = realpathSync.native(tmpdir())

// The Claude quota probe reads Claude's own settings and sign-in variables, which must not be those of whoever runs
// the tests: not even while the module loads.
const config = mkdtempSync(join(tmpdir(), 'sidelit-quota-claude-config-'))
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
const { quotas } = await import('../../sidelit/scripts/protocol/index.ts')

// ── Codex ────────────────────────────────────────────────────────────────────

test('codex quota sends initialize, initialized, and account/rateLimits/read without jsonrpc and maps plan, windows, and credits', {
  timeout: 30_000,
}, async (t) => {
  const priced = scriptRig(t, [
    on('initialize', [reply({ userAgent: 'sidelit-test/0.173.0' })]),
    on('account/rateLimits/read', [
      reply({
        rateLimits: {
          planType: 'plus',
          primary: { usedPercent: 24, windowDurationMins: 300, resetsAt: RESET_5H_SEC },
          secondary: { usedPercent: 58, windowDurationMins: 10080, resetsAt: RESET_7D_SEC },
          credits: { hasCredits: true, unlimited: false, balance: '2660.2176' },
        },
      }),
    ]),
  ])

  const report = await quotas.codex(priced.command)
  assert.equal(report.ok, true)
  assert.equal(report.plan, 'plus')
  assert.deepEqual(report.windows, [
    { label: '5h', usedPercent: 24, leftPercent: 76, resetsAt: new Date(RESET_5H_SEC * 1000).toISOString() },
    { label: '7d', usedPercent: 58, leftPercent: 42, resetsAt: new Date(RESET_7D_SEC * 1000).toISOString() },
  ])
  assert.deepEqual(report.credits, { balance: 2660.22, unit: 'credits' })

  const sent = priced.frames()
  assert.deepEqual(
    sent.map((frame) => frame.method),
    ['initialize', 'initialized', 'account/rateLimits/read'],
  )
  assert.equal(JSON.stringify(sent).includes('"jsonrpc"'), false)
  assert.equal(realpathSync.native(priced.launches()[0]?.cwd ?? ''), EXPECTED_TMP)
  assert.deepEqual(
    priced.launches().map(({ args }) => args),
    [['-c', 'approval_policy=on-request', '-c', 'features.plugins=false', 'app-server']],
    'a probe loads no plugins',
  )

  const unlimited = scriptRig(t, [
    on('initialize', [reply({ userAgent: 'sidelit-test/0.173.0' })]),
    on('account/rateLimits/read', [
      reply({
        rateLimits: {
          planType: 'enterprise',
          primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: RESET_5H_SEC },
          credits: { hasCredits: true, unlimited: true, balance: null },
        },
      }),
    ]),
  ])
  const unlimitedReport = await quotas.codex(unlimited.command)
  assert.equal(unlimitedReport.ok, true)
  assert.equal(unlimitedReport.plan, 'enterprise')
  assert.equal(unlimitedReport.credits?.unlimited, true)
})

test('codex quota omits out-of-range numeric resetsAt instead of throwing RangeError', {
  timeout: 30_000,
}, async (t) => {
  const rig = scriptRig(t, [
    on('initialize', [reply({ userAgent: 'sidelit-test/0.173.0' })]),
    on('account/rateLimits/read', [
      reply({
        rateLimits: {
          planType: 'plus',
          primary: { usedPercent: 24, windowDurationMins: 300, resetsAt: 1e14 },
          secondary: { usedPercent: 58, windowDurationMins: 10080, resetsAt: Number.MAX_SAFE_INTEGER },
        },
      }),
    ]),
  ])

  const report = await quotas.codex(rig.command)
  assert.equal(report.ok, true)
  assert.equal(report.plan, 'plus')
  assert.deepEqual(report.windows, [
    { label: '5h', usedPercent: 24, leftPercent: 76 },
    { label: '7d', usedPercent: 58, leftPercent: 42 },
  ])
})

test('codex quota maps API-key authentication errors to ok=true with plan api_key and a note', {
  timeout: 30_000,
}, async (t) => {
  const rig = scriptRig(t, [
    on('initialize', [reply({ userAgent: 'sidelit-test/0.173.0' })]),
    on('account/rateLimits/read', [refuse('API key authentication requires a ChatGPT account for usage')]),
  ])
  const report = await quotas.codex(rig.command)
  assert.equal(report.ok, true)
  assert.equal(report.plan, 'api_key')
  assert.ok(report.note && report.note.length > 0, `expected note, got: ${JSON.stringify(report)}`)
})

test('codex quota returns ok=false when initialize fails with an API-key RPC error', { timeout: 30_000 }, async (t) => {
  const rig = scriptRig(t, [on('initialize', [refuse('Invalid API key')])])
  const report = await quotas.codex(rig.command)
  assert.equal(report.ok, false)
  assert.equal(report.plan, undefined)
  assert.match(report.error ?? '', /Invalid API key/i)
})

test('codex quota returns ok=false when account/rateLimits/read fails with Invalid API key while preserving genuine API-key billing', {
  timeout: 30_000,
}, async (t) => {
  const invalid = scriptRig(t, [
    on('initialize', [reply({ userAgent: 'sidelit-test/0.173.0' })]),
    on('account/rateLimits/read', [refuse('Invalid API key')]),
  ])
  const invalidReport = await quotas.codex(invalid.command)
  assert.equal(invalidReport.ok, false)
  assert.equal(invalidReport.plan, undefined)
  assert.match(invalidReport.error ?? '', /Invalid API key/i)

  const billing = scriptRig(t, [
    on('initialize', [reply({ userAgent: 'sidelit-test/0.173.0' })]),
    on('account/rateLimits/read', [refuse('API key authentication requires a ChatGPT account for usage')]),
  ])
  const billingReport = await quotas.codex(billing.command)
  assert.equal(billingReport.ok, true)
  assert.equal(billingReport.plan, 'api_key')
  assert.ok(billingReport.note && billingReport.note.length > 0)
})

test('codex quota returns ok=false for API-key service or request failures while keeping genuine API-key billing as ok=true', {
  timeout: 30_000,
}, async (t) => {
  for (const message of [
    'Cannot access API key billing service: temporarily unavailable.',
    'API key request failed (status 500)',
  ]) {
    const rig = scriptRig(t, [
      on('initialize', [reply({ userAgent: 'sidelit-test/0.173.0' })]),
      on('account/rateLimits/read', [refuse(message)]),
    ])
    const report = await quotas.codex(rig.command)
    assert.equal(report.ok, false, message)
    assert.equal(report.plan, undefined, message)
    assert.ok(
      report.error?.includes(message),
      `expected error containing ${JSON.stringify(message)}, got: ${JSON.stringify(report)}`,
    )
  }

  const billing = scriptRig(t, [
    on('initialize', [reply({ userAgent: 'sidelit-test/0.173.0' })]),
    on('account/rateLimits/read', [refuse('API key authentication requires a ChatGPT account for usage')]),
  ])
  const billingReport = await quotas.codex(billing.command)
  assert.equal(billingReport.ok, true)
  assert.equal(billingReport.plan, 'api_key')
  assert.ok(billingReport.note && billingReport.note.length > 0)
})

test('codex quota returns ok=false when account/rateLimits/read asks the user to sign in to ChatGPT', {
  timeout: 30_000,
}, async (t) => {
  const rig = scriptRig(t, [
    on('initialize', [reply({ userAgent: 'sidelit-test/0.173.0' })]),
    on('account/rateLimits/read', [refuse('Please sign in to your ChatGPT account.')]),
  ])
  const report = await quotas.codex(rig.command)
  assert.equal(report.ok, false)
  assert.equal(report.plan, undefined)
  assert.match(report.error ?? '', /Please sign in to your ChatGPT account/i)
})

test('codex quota reports unexpected exit and generic RPC errors as ok=false', { timeout: 30_000 }, async (t) => {
  const exited = scriptRig(t, [
    on('initialize', [reply({ userAgent: 'sidelit-test/0.173.0' })]),
    { on: { method: 'account/rateLimits/read' }, exit: 1 },
  ])
  const exitReport = await quotas.codex(exited.command)
  assert.equal(exitReport.ok, false)
  assert.ok(exitReport.error && exitReport.error.length > 0)

  const errored = scriptRig(t, [
    on('initialize', [reply({ userAgent: 'sidelit-test/0.173.0' })]),
    on('account/rateLimits/read', [refuse('rate limit service unavailable')]),
  ])
  const errorReport = await quotas.codex(errored.command)
  assert.equal(errorReport.ok, false)
  assert.match(errorReport.error ?? '', /rate limit service unavailable/i)
})

test('codex and claude quota fail promptly with the protocol or connection error when the CLI breaks stdout without exiting', {
  timeout: 30_000,
}, async (t) => {
  const probes = [
    ['codex', quotas.codex],
    ['claude', quotas.claude],
  ] as const
  const modes: ('oversized-line' | 'close-stdout')[] =
    process.platform === 'win32' ? ['oversized-line'] : ['oversized-line', 'close-stdout']
  for (const [name, probe] of probes) {
    for (const mode of modes) {
      const command = hangingCliRig(t, mode)
      const startedAt = performance.now()
      const report = await probe(command)
      const elapsed = performance.now() - startedAt
      assert.equal(report.ok, false, `${name} (${mode}) unexpectedly succeeded`)
      assert.ok(elapsed < 3_000, `${name} (${mode}) took ${elapsed} ms`)
      assert.ok(report.error && report.error.length > 0, `${name} (${mode}) returned an empty error`)
      assert.doesNotMatch(report.error, /timed?\s*out/i, `${name} (${mode}): ${report.error}`)
    }
  }
})

// ── Claude ───────────────────────────────────────────────────────────────────

test('claude quota launches stream-json with --strict-mcp-config, sends initialize and get_usage, and maps usage', {
  timeout: 30_000,
}, async (t) => {
  const rig = scriptRig(t, [
    on(claudeControl('initialize'), [
      claudeOk({
        account: {
          email: 'dev@example.com',
          subscriptionType: 'max',
          apiProvider: 'firstParty',
          tokenSource: 'oauth',
          apiKeySource: 'none',
        },
      }),
    ]),
    on(claudeControl('get_usage'), [
      claudeOk({
        subscription_type: 'max',
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 35, resets_at: '2026-12-24T12:00:00+00:00' },
          seven_day: { utilization: 62, resets_at: '2026-12-30T00:00:00+00:00' },
          spend: {
            enabled: true,
            balance: { amount_minor: 1250, currency: 'USD', exponent: 2 },
          },
          extra_usage: {
            is_enabled: true,
            currency: 'USD',
          },
        },
      }),
    ]),
  ])

  const report = await quotas.claude(rig.command)
  assert.equal(report.ok, true)
  assert.equal(report.plan, 'max')
  assert.deepEqual(report.windows, [
    { label: '5h', usedPercent: 35, leftPercent: 65, resetsAt: '2026-12-24T12:00:00.000Z' },
    { label: '7d', usedPercent: 62, leftPercent: 38, resetsAt: '2026-12-30T00:00:00.000Z' },
  ])
  assert.deepEqual(report.credits, { balance: 12.5, unit: 'USD' })

  const firstLaunch = rig.launches()[0]
  const args = firstLaunch?.args ?? []
  assert.ok(args.includes('-p'), args.join(' '))
  assert.ok(args.includes('--verbose'), args.join(' '))
  assert.ok(args.includes('--strict-mcp-config'), args.join(' '))
  assert.equal(args[args.indexOf('--input-format') + 1], 'stream-json')
  assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json')
  assert.ok(args.includes('--setting-sources'), args.join(' '))
  assert.equal(args[args.indexOf('--setting-sources') + 1], 'user')
  assert.equal(realpathSync.native(firstLaunch?.cwd ?? ''), EXPECTED_TMP)

  const subtypes = rig
    .frames()
    .filter((frame) => frame.type === 'control_request')
    .map((frame) => frame.request?.subtype)
  assert.deepEqual(subtypes, ['initialize', 'get_usage'])
})

test('claude quota reports signed-out state as ok=false and API-key mode as ok=true with plan api_key', {
  timeout: 30_000,
}, async (t) => {
  const signedOut = scriptRig(t, [
    on(claudeControl('initialize'), [
      claudeOk({ account: { apiProvider: 'firstParty', tokenSource: 'none', apiKeySource: 'none' } }),
    ]),
  ])
  const outReport = await quotas.claude(signedOut.command)
  assert.equal(outReport.ok, false)
  assert.match(outReport.error ?? '', /not signed in/i)

  const apiKey = scriptRig(t, [
    on(claudeControl('initialize'), [
      claudeOk({ account: { apiProvider: 'firstParty', tokenSource: 'none', apiKeySource: 'ANTHROPIC_API_KEY' } }),
    ]),
  ])
  const keyReport = await quotas.claude(apiKey.command)
  assert.equal(keyReport.ok, true)
  assert.equal(keyReport.plan, 'api_key')
  assert.ok(keyReport.note && keyReport.note.length > 0)
})

test('claude quota retries once with --disallowedTools mcp__* when --strict-mcp-config hits enterprise MCP config', {
  timeout: 30_000,
}, async (t) => {
  const rig = scriptRig(
    t,
    [
      on(claudeControl('initialize'), [
        claudeOk({
          account: { apiProvider: 'firstParty', tokenSource: 'oauth', apiKeySource: 'none', subscriptionType: 'pro' },
        }),
      ]),
      on(claudeControl('get_usage'), [
        claudeOk({
          subscription_type: 'pro',
          rate_limits: {
            five_hour: { utilization: 20, resets_at: '2026-12-24T12:00:00Z' },
          },
        }),
      ]),
    ],
    {
      failWhenArg: '--strict-mcp-config',
      failStderr: 'You cannot use --strict-mcp-config when an enterprise MCP config is present',
    },
  )

  const report = await quotas.claude(rig.command)
  assert.equal(report.ok, true)
  assert.equal(report.plan, 'pro')
  assert.deepEqual(report.windows, [
    { label: '5h', usedPercent: 20, leftPercent: 80, resetsAt: '2026-12-24T12:00:00.000Z' },
  ])

  const launches = rig.launches()
  assert.equal(launches.length, 2)
  assert.ok(launches[0]?.args.includes('--strict-mcp-config'))
  const retryArgs = launches[1]?.args ?? []
  assert.equal(retryArgs.includes('--strict-mcp-config'), false)
  assert.equal(retryArgs[retryArgs.indexOf('--disallowedTools') + 1], 'mcp__*')
  assert.ok(retryArgs.includes('--setting-sources'), retryArgs.join(' '))
  assert.equal(retryArgs[retryArgs.indexOf('--setting-sources') + 1], 'user')
})

test('claude quota still retries in enterprise MCP mode when stdout closes before stderr delivers the error', {
  timeout: 30_000,
}, async (t) => {
  const rig = scriptRig(
    t,
    [
      on(claudeControl('initialize'), [
        claudeOk({
          account: { apiProvider: 'firstParty', tokenSource: 'oauth', apiKeySource: 'none', subscriptionType: 'pro' },
        }),
      ]),
      on(claudeControl('get_usage'), [
        claudeOk({
          subscription_type: 'pro',
          rate_limits: {
            five_hour: { utilization: 15, resets_at: '2026-12-24T12:00:00Z' },
          },
        }),
      ]),
    ],
    {
      failWhenArg: '--strict-mcp-config',
      failStderr: 'You cannot use --strict-mcp-config when an enterprise MCP config is present',
      closeStdoutBeforeStderrMs: 80,
    },
  )

  const report = await quotas.claude(rig.command)
  assert.equal(report.ok, true)
  assert.equal(report.plan, 'pro')
  assert.deepEqual(report.windows, [
    { label: '5h', usedPercent: 15, leftPercent: 85, resetsAt: '2026-12-24T12:00:00.000Z' },
  ])
  assert.equal(rig.launches().length, 2)
})

test('claude quota ignores an out-of-order control_response for request_id 2 arriving before initialize succeeds', {
  timeout: 30_000,
}, async (t) => {
  const premature = {
    type: 'control_response',
    response: {
      subtype: 'error',
      request_id: '2',
      error: 'Stale response before get_usage was sent',
    },
  } as Frame
  const rig = scriptRig(t, [
    on(claudeControl('initialize'), [
      premature,
      claudeOk({
        account: { apiProvider: 'firstParty', tokenSource: 'oauth', apiKeySource: 'none', subscriptionType: 'pro' },
      }),
    ]),
    on(claudeControl('get_usage'), [
      claudeOk({
        subscription_type: 'pro',
        rate_limits: {
          five_hour: { utilization: 25, resets_at: '2026-12-24T12:00:00Z' },
        },
      }),
    ]),
  ])

  const report = await quotas.claude(rig.command)
  assert.equal(report.ok, true)
  assert.equal(report.plan, 'pro')
  assert.deepEqual(report.windows, [
    { label: '5h', usedPercent: 25, leftPercent: 75, resetsAt: '2026-12-24T12:00:00.000Z' },
  ])
  const subtypes = rig
    .frames()
    .filter((frame) => frame.type === 'control_request')
    .map((frame) => frame.request?.subtype)
  assert.deepEqual(subtypes, ['initialize', 'get_usage'])
})

// ── Agy ──────────────────────────────────────────────────────────────────────

test('agy quota runs --version then usage --output-format json and acp without auto-update, skips disabled buckets, and ignores epoch-0 resets', {
  timeout: 30_000,
}, async (t) => {
  const rig = oneShotRig(t, {
    version: 'agy 1.5.25',
    stdout: JSON.stringify({
      conversation_id: '',
      status: 'SUCCESS',
      num_turns: 0,
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 0.75,
                  reset_time: '2026-12-24T15:00:00Z',
                  disabled: false,
                },
                {
                  id: 'disabled-bucket',
                  name: 'Disabled Bucket',
                  remaining_fraction: 0,
                  reset_time: '1970-01-01T00:00:00Z',
                  disabled: true,
                },
              ],
            },
            {
              name: 'Claude Models',
              buckets: [
                {
                  name: 'Claude Opus',
                  remaining_fraction: 0.4,
                  reset_time: '1970-01-01T00:00:00Z',
                },
              ],
            },
          ],
        },
      },
    }),
  })

  const report = await quotas.agy(rig.command)
  assert.equal(report.ok, true)
  assert.equal(report.plan, undefined)
  assert.deepEqual(report.windows, [
    { label: 'gemini-5h', usedPercent: 25, leftPercent: 75, resetsAt: '2026-12-24T15:00:00.000Z' },
    { label: 'Claude Opus', usedPercent: 60, leftPercent: 40 },
  ])

  const launches = rig.launches()
  assert.equal(launches.length, 3)
  assert.deepEqual(launches[0]?.args, ['--version'])
  assert.deepEqual(
    launches
      .slice(1)
      .map((each) => each.args)
      .sort((a, b) => (a[0] ?? '').localeCompare(b[0] ?? '')),
    [['acp'], ['usage', '--output-format', 'json']],
  )
  for (const launch of launches) {
    assert.equal(launch.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true')
    assert.equal(realpathSync.native(launch.cwd), EXPECTED_TMP)
  }
})

test('agy quota discovers plan tier via acp JSON-RPC handshake, falls back to tier.id, and closes session when sessionId is returned', {
  timeout: 30_000,
}, async (t) => {
  const named = agyRig(t, {
    usage: { stdout: agyUsageJson() },
    acp: {
      rules: [
        on('initialize', [reply({ protocolVersion: 1 })]),
        on('session/new', [
          reply({
            sessionId: 'sess-ultra',
            _meta: {
              antigravity: {
                tier: { name: 'Google AI Ultra', id: 'g1-ultra-tier', upgradeUri: '' },
              },
            },
          }),
        ]),
        on('session/close', [reply({})]),
      ],
    },
  })

  const namedReport = await quotas.agy(named.command)
  assert.equal(namedReport.ok, true)
  assert.equal(namedReport.plan, 'Google AI Ultra')
  assert.deepEqual(namedReport.windows, [
    { label: 'gemini-5h', usedPercent: 25, leftPercent: 75, resetsAt: '2026-12-24T15:00:00.000Z' },
  ])

  const launches = named.launches()
  assert.equal(launches.length, 3)
  assert.deepEqual(launches[0]?.args, ['--version'])
  assert.deepEqual(
    launches
      .slice(1)
      .map((each) => each.args)
      .sort((a, b) => (a[0] ?? '').localeCompare(b[0] ?? '')),
    [['acp'], ['usage', '--output-format', 'json']],
  )
  for (const launch of launches) {
    assert.equal(launch.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true')
    assert.equal(realpathSync.native(launch.cwd), EXPECTED_TMP)
  }

  const frames = named.acpFrames()
  assert.deepEqual(
    frames.map((frame) => frame.method),
    ['initialize', 'session/new', 'session/close'],
  )
  for (const frame of frames) assert.equal(frame.jsonrpc, '2.0')
  assert.equal(frames[0]?.params?.protocolVersion, 1)
  assert.equal(realpathSync.native(String(frames[1]?.params?.cwd ?? '')), EXPECTED_TMP)
  assert.deepEqual(frames[1]?.params?.mcpServers, [])
  assert.deepEqual(frames[2]?.params, { sessionId: 'sess-ultra' })

  for (const tier of [{ name: '', id: 'g1-pro-tier', upgradeUri: '' }, { id: 'g1-free-tier' }]) {
    const fallback = agyRig(t, {
      usage: { stdout: agyUsageJson() },
      acp: {
        rules: [
          on('initialize', [reply({ protocolVersion: 1 })]),
          on('session/new', [reply({ _meta: { antigravity: { tier } } })]),
        ],
      },
    })
    const fallbackReport = await quotas.agy(fallback.command)
    assert.equal(fallbackReport.ok, true)
    assert.equal(fallbackReport.plan, tier.id)
    assert.deepEqual(
      fallback.acpFrames().map((frame) => frame.method),
      ['initialize', 'session/new'],
    )
  }
})

test('agy quota keeps usage ok=true with plan undefined when acp returns no tier or exits without replying', {
  timeout: 30_000,
}, async (t) => {
  const noTier = agyRig(t, {
    usage: { stdout: agyUsageJson() },
    acp: {
      rules: [
        on('initialize', [reply({ protocolVersion: 1 })]),
        on('session/new', [reply({ sessionId: 'sess-empty' })]),
        on('session/close', [reply({})]),
      ],
    },
  })
  const noTierReport = await quotas.agy(noTier.command)
  assert.equal(noTierReport.ok, true)
  assert.equal(noTierReport.plan, undefined)
  assert.deepEqual(noTierReport.windows, [
    { label: 'gemini-5h', usedPercent: 25, leftPercent: 75, resetsAt: '2026-12-24T15:00:00.000Z' },
  ])

  const exited = agyRig(t, {
    usage: { stdout: agyUsageJson() },
    acp: { exitCode: 1 },
  })
  const exitedReport = await quotas.agy(exited.command)
  assert.equal(exitedReport.ok, true)
  assert.equal(exitedReport.plan, undefined)
  assert.deepEqual(exitedReport.windows, [
    { label: 'gemini-5h', usedPercent: 25, leftPercent: 75, resetsAt: '2026-12-24T15:00:00.000Z' },
  ])
})

test('agy quota returns ok=false with plan undefined when usage fails even if acp returns a tier', {
  timeout: 30_000,
}, async (t) => {
  const acpRules = (): Rule[] => [
    on('initialize', [reply({ protocolVersion: 1 })]),
    on('session/new', [
      reply({
        sessionId: 'sess-ultra',
        _meta: {
          antigravity: {
            tier: { name: 'Google AI Ultra', id: 'g1-ultra-tier', upgradeUri: '' },
          },
        },
      }),
    ]),
    on('session/close', [reply({})]),
  ]

  const errEnvelope = agyRig(t, {
    usage: { stdout: JSON.stringify({ status: 'ERROR', error: { message: 'Not signed in' } }) },
    acp: { rules: acpRules() },
  })
  const errReport = await quotas.agy(errEnvelope.command)
  assert.equal(errReport.ok, false)
  assert.equal(errReport.plan, undefined)
  assert.equal(errReport.error, 'Not signed in')

  const nonZero = agyRig(t, {
    usage: { exitCode: 1, stderr: 'usage command failed\n' },
    acp: { rules: acpRules() },
  })
  const nonZeroReport = await quotas.agy(nonZero.command)
  assert.equal(nonZeroReport.ok, false)
  assert.equal(nonZeroReport.plan, undefined)
  assert.ok(nonZeroReport.error && nonZeroReport.error.length > 0)
})

test('agy quota fails with an update hint and skips usage when --version is older than 1.5.22', {
  timeout: 30_000,
}, async (t) => {
  const rig = oneShotRig(t, {
    version: 'agy 1.5.19',
    stdout: JSON.stringify({ status: 'SUCCESS', num_turns: 1, result: 'Should never be called.' }),
  })
  const report = await quotas.agy(rig.command)
  assert.equal(report.ok, false)
  assert.match(report.error ?? '', /Update agy to 1\.5\.22 or later/i)
  assert.deepEqual(
    rig.launches().map((each) => each.args),
    [['--version']],
  )
})

test('agy quota surfaces non-zero --version errors and rejects update banners or 1.5.22 prereleases', {
  timeout: 30_000,
}, async (t) => {
  const broken = oneShotRig(t, {
    exitCode: 3,
    stderr: 'license file corrupt\n',
  })
  const brokenReport = await quotas.agy(broken.command)
  assert.equal(brokenReport.ok, false)
  assert.match(brokenReport.error ?? '', /license file corrupt/)
  assert.doesNotMatch(brokenReport.error ?? '', /1\.5\.22/)
  assert.deepEqual(
    broken.launches().map((each) => each.args),
    [['--version']],
  )

  for (const version of ['Update available: 1.5.26\nagy 1.5.19', 'agy 1.5.22-rc.1']) {
    const oldRig = oneShotRig(t, {
      version,
      stdout: JSON.stringify({ status: 'SUCCESS', num_turns: 0, command: { name: 'usage', data: { groups: [] } } }),
    })
    const report = await quotas.agy(oldRig.command)
    assert.equal(report.ok, false, version)
    assert.match(report.error ?? '', /Update agy to 1\.5\.22 or later/i, version)
    assert.deepEqual(
      oldRig.launches().map((each) => each.args),
      [['--version']],
      version,
    )
  }
})

test('agy quota rejects ERROR envelopes and older-CLI model-turn envelopes', { timeout: 30_000 }, async (t) => {
  const errRig = oneShotRig(t, {
    version: 'agy 1.5.25',
    stdout: JSON.stringify({ status: 'ERROR', error: { message: 'Not signed in' } }),
  })
  const errReport = await quotas.agy(errRig.command)
  assert.equal(errReport.ok, false)
  assert.ok(errReport.error && errReport.error.length > 0)

  for (const envelope of [
    { status: 'SUCCESS', num_turns: 1, result: 'I cannot show usage.' },
    { status: 'SUCCESS', conversation_id: 'conv-123', result: 'I cannot show usage.' },
  ]) {
    const oldRig = oneShotRig(t, { version: 'agy 1.5.25', stdout: JSON.stringify(envelope) })
    const oldReport = await quotas.agy(oldRig.command)
    assert.equal(oldReport.ok, false)
    assert.match(oldReport.error ?? '', /1\.5\.22/)
  }
})

test('agy quota extracts object error.message and parses pretty-printed multi-line JSON', {
  timeout: 30_000,
}, async (t) => {
  const errEnvelope = { status: 'ERROR', error: { message: 'Not signed in to Antigravity' } }
  for (const stdout of [JSON.stringify(errEnvelope), `${JSON.stringify(errEnvelope, null, 2)}\n`]) {
    const errRig = oneShotRig(t, { version: 'agy 1.5.25', stdout })
    const errReport = await quotas.agy(errRig.command)
    assert.equal(errReport.ok, false)
    assert.equal(errReport.error, 'Not signed in to Antigravity')
  }

  const prettyRig = oneShotRig(t, {
    version: 'agy 1.5.25',
    stdout: `${JSON.stringify(
      {
        conversation_id: '',
        status: 'SUCCESS',
        num_turns: 0,
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  {
                    id: 'gemini-5h',
                    remaining_fraction: 0.8,
                    reset_time: '2026-12-24T15:00:00Z',
                  },
                ],
              },
            ],
          },
        },
      },
      null,
      2,
    )}\n`,
  })
  const prettyReport = await quotas.agy(prettyRig.command)
  assert.equal(prettyReport.ok, true)
  assert.deepEqual(prettyReport.windows, [
    { label: 'gemini-5h', usedPercent: 20, leftPercent: 80, resetsAt: '2026-12-24T15:00:00.000Z' },
  ])
})

test('agy quota returns ok=false when usage prints valid JSON to stdout and exits non-zero', {
  timeout: 30_000,
}, async (t) => {
  const rig = oneShotRig(t, {
    version: 'agy 1.5.25',
    exitCode: 3,
    stdout: JSON.stringify({
      conversation_id: '',
      status: 'SUCCESS',
      num_turns: 0,
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini-5h',
                  remaining_fraction: 0.75,
                  reset_time: '2026-12-24T15:00:00Z',
                },
              ],
            },
          ],
        },
      },
    }),
  })
  const report = await quotas.agy(rig.command)
  assert.equal(report.ok, false)
  assert.ok(report.error && report.error.length > 0, `expected error, got: ${JSON.stringify(report)}`)
})

test('agy quota resolves Timed out within a bounded time even when proc.close() leaves the child alive and proc.exited stays pending', {
  timeout: 30_000,
}, async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'sidelit-quota-agy-hang-')))
  const fakeSysRoot = join(dir, 'sysroot')
  mkdirSync(join(fakeSysRoot, 'System32'), { recursive: true })
  const pidFile = join(dir, 'child.pid')
  const hangScript = join(dir, 'hang-agy.mjs')
  const runnerScript = join(dir, 'runner.mjs')
  const quotaModule = join(import.meta.dirname, '..', '..', 'sidelit', 'scripts', 'protocol', 'adapters', 'quota.ts')

  writeFileSync(
    hangScript,
    [
      "import { writeFileSync } from 'node:fs'",
      `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8')`,
      'process.stdin.resume()',
      'setTimeout(() => process.exit(0), 35_000)',
    ].join('\n'),
    'utf8',
  )
  writeFileSync(
    runnerScript,
    [
      "import { ChildProcess } from 'node:child_process'",
      "import { pathToFileURL } from 'node:url'",
      'const [quotaFile, hangFile, fakeRoot] = process.argv.slice(2)',
      'const realRoot = process.env.SystemRoot',
      "if (process.platform === 'win32') process.env.SystemRoot = fakeRoot",
      'const { agyQuota } = await import(pathToFileURL(quotaFile).href)',
      "if (process.platform === 'win32') {",
      '  if (realRoot === undefined) delete process.env.SystemRoot',
      '  else process.env.SystemRoot = realRoot',
      '}',
      "const denied = () => Object.assign(new Error('kill EPERM'), { code: 'EPERM', syscall: 'kill' })",
      'const realKill = process.kill.bind(process)',
      'ChildProcess.prototype.kill = function () {',
      "  this.emit('error', denied())",
      '  return false',
      '}',
      'process.kill = (pid, signal) => {',
      '  if (signal === 0) return realKill(pid, 0)',
      '  throw denied()',
      '}',
      'const startedAt = performance.now()',
      'const report = await agyQuota({ file: process.execPath, args: [hangFile] })',
      'const elapsedMs = Math.round(performance.now() - startedAt)',
      "process.stdout.write(JSON.stringify({ report, elapsedMs }) + '\\n', () => process.exit(0))",
    ].join('\n'),
    'utf8',
  )

  const runner = spawn(process.execPath, [runnerScript, quotaModule, hangScript, fakeSysRoot], {
    cwd: dir,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stdout = ''
  let stderr = ''
  runner.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk
  })
  runner.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk
  })

  const taskkillExe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
  const killPid = (pid: number) => {
    if (process.platform === 'win32') {
      spawnSync(taskkillExe, ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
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

  t.after(async () => {
    if (runner.exitCode === null && runner.pid !== undefined) killPid(runner.pid)
    if (existsSync(pidFile)) {
      const childPid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10)
      if (Number.isInteger(childPid) && childPid > 0) killPid(childPid)
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  const boundMs = process.platform === 'win32' ? 12_000 : 16_000
  const result = await new Promise<{ timedOut: boolean; code: number | null }>((resolve, reject) => {
    const timer = setTimeout(() => resolve({ timedOut: true, code: null }), boundMs)
    runner.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    runner.on('close', (code) => {
      clearTimeout(timer)
      resolve({ timedOut: false, code })
    })
  })

  assert.equal(
    result.timedOut,
    false,
    `agyQuota hung past ${boundMs} ms when proc.close() left child alive (stderr: ${stderr})`,
  )
  assert.equal(result.code, 0, `runner exited with ${result.code}; stderr:\n${stderr}`)
  const parsed = JSON.parse(stdout.trim()) as { report: { ok: boolean; error?: string }; elapsedMs: number }
  assert.equal(parsed.report.ok, false)
  assert.match(parsed.report.error ?? '', /Timed out/i)
  assert.ok(parsed.elapsedMs < boundMs, `expected bounded resolution < ${boundMs} ms, got ${parsed.elapsedMs} ms`)
})

// ── Helpers ──────────────────────────────────────────────────────────────────

interface LoggedFrame extends Frame {
  jsonrpc?: string
  type?: string
  request?: { subtype?: string }
  args?: string[]
  cwd?: string
  env?: Record<string, string | undefined>
}

function claudeControl(subtype: string): Frame {
  return { type: 'control_request', request: { subtype } } as Frame
}

function claudeOk(response: object): Frame {
  return {
    type: 'control_response',
    response: { subtype: 'success', request_id: '$id', response },
  } as Frame
}

function scriptRig(
  t: TestContext,
  rules: Rule[],
  options: { failWhenArg?: string; failStderr?: string; closeStdoutBeforeStderrMs?: number } = {},
) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'sidelit-quota-')))
  const log = join(dir, 'log.jsonl')
  const scriptFile = join(dir, 'script.json')
  writeFileSync(scriptFile, JSON.stringify({ log, env: [], rules }))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

  let command: Command = { file: process.execPath, args: [CLI, scriptFile] }
  if (options.failWhenArg) {
    const wrapper = join(dir, 'wrapper.mjs')
    const failLines = options.closeStdoutBeforeStderrMs
      ? [
          '  process.stdout.destroy()',
          `  await new Promise((resolve) => setTimeout(resolve, ${options.closeStdoutBeforeStderrMs}))`,
          `  process.stderr.write(${JSON.stringify(`${options.failStderr ?? 'failed'}\n`)})`,
          '  process.exit(1)',
        ]
      : [`  process.stderr.write(${JSON.stringify(`${options.failStderr ?? 'failed'}\n`)})`, '  process.exit(1)']
    writeFileSync(
      wrapper,
      [
        "import { appendFileSync } from 'node:fs'",
        "import { pathToFileURL } from 'node:url'",
        'const [cli, script, ...args] = process.argv.slice(2)',
        `if (args.includes(${JSON.stringify(options.failWhenArg)})) {`,
        `  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, cwd: process.cwd() }) + '\\n')`,
        ...failLines,
        '}',
        'process.argv = [process.argv[0], cli, script, ...args]',
        'await import(pathToFileURL(cli).href)',
      ].join('\n'),
    )
    command = { file: process.execPath, args: [wrapper, CLI, scriptFile] }
  }

  const entries = (): LoggedFrame[] =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as LoggedFrame)
      : []

  return {
    command,
    launches: () => entries().filter((entry): entry is LoggedFrame & { args: string[] } => Array.isArray(entry.args)),
    frames: () => entries().filter((entry) => !Array.isArray(entry.args)),
  }
}

function oneShotRig(
  t: TestContext,
  options: { version?: string; stdout?: string; stderr?: string; exitCode?: number },
) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'sidelit-quota-oneshot-')))
  const log = join(dir, 'launches.jsonl')
  const script = join(dir, 'cli.mjs')
  writeFileSync(
    script,
    [
      "import { appendFileSync } from 'node:fs'",
      'const args = process.argv.slice(2)',
      `appendFileSync(${JSON.stringify(log)}, JSON.stringify({`,
      '  args,',
      '  cwd: process.cwd(),',
      '  env: { AGY_CLI_DISABLE_AUTO_UPDATE: process.env.AGY_CLI_DISABLE_AUTO_UPDATE },',
      "}) + '\\n')",
      ...(options.version !== undefined
        ? [
            "if (args.includes('--version')) {",
            `  process.stdout.write(${JSON.stringify(`${options.version}\n`)})`,
            '  process.exit(0)',
            '}',
          ]
        : []),
      ...(options.stdout !== undefined ? [`process.stdout.write(${JSON.stringify(options.stdout)})`] : []),
      ...(options.stderr !== undefined ? [`process.stderr.write(${JSON.stringify(options.stderr)})`] : []),
      `process.exit(${options.exitCode ?? 0})`,
    ].join('\n'),
  )
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

  const launches = (): { args: string[]; cwd: string; env: Record<string, string | undefined> }[] =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : []

  return {
    command: { file: process.execPath, args: [script] } satisfies Command,
    launches,
  }
}

function agyUsageJson() {
  return JSON.stringify({
    conversation_id: '',
    status: 'SUCCESS',
    num_turns: 0,
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-5h',
                remaining_fraction: 0.75,
                reset_time: '2026-12-24T15:00:00Z',
              },
            ],
          },
        ],
      },
    },
  })
}

function agyRig(
  t: TestContext,
  options: {
    version?: string
    usage?: { stdout?: string; stderr?: string; exitCode?: number }
    acp?: { rules: Rule[] } | { exitCode: number }
  },
) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'sidelit-quota-agy-')))
  const launchLog = join(dir, 'launches.jsonl')
  const acpLog = join(dir, 'acp.jsonl')
  const acpScript = join(dir, 'acp-script.json')
  if (options.acp && 'rules' in options.acp) {
    writeFileSync(
      acpScript,
      JSON.stringify({ log: acpLog, env: ['AGY_CLI_DISABLE_AUTO_UPDATE'], jsonrpc: true, rules: options.acp.rules }),
    )
  }
  const script = join(dir, 'cli.mjs')
  const usage = options.usage ?? {}
  const acpBranch =
    options.acp && 'rules' in options.acp
      ? [
          "} else if (args[0] === 'acp') {",
          `  process.argv = [process.argv[0], ${JSON.stringify(CLI)}, ${JSON.stringify(acpScript)}, ...args]`,
          `  await import(${JSON.stringify(pathToFileURL(CLI).href)})`,
        ]
      : [
          "} else if (args[0] === 'acp') {",
          `  process.exit(${options.acp && 'exitCode' in options.acp ? options.acp.exitCode : 0})`,
        ]
  writeFileSync(
    script,
    [
      "import { appendFileSync } from 'node:fs'",
      'const args = process.argv.slice(2)',
      `appendFileSync(${JSON.stringify(launchLog)}, JSON.stringify({`,
      '  args,',
      '  cwd: process.cwd(),',
      '  env: { AGY_CLI_DISABLE_AUTO_UPDATE: process.env.AGY_CLI_DISABLE_AUTO_UPDATE },',
      "}) + '\\n')",
      "if (args.includes('--version')) {",
      `  process.stdout.write(${JSON.stringify(`${options.version ?? 'agy 1.5.25'}\n`)})`,
      '  process.exit(0)',
      ...acpBranch,
      '} else {',
      ...(usage.stdout !== undefined ? [`  process.stdout.write(${JSON.stringify(usage.stdout)})`] : []),
      ...(usage.stderr !== undefined ? [`  process.stderr.write(${JSON.stringify(usage.stderr)})`] : []),
      `  process.exit(${usage.exitCode ?? 0})`,
      '}',
    ].join('\n'),
  )
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

  const launches = (): { args: string[]; cwd: string; env: Record<string, string | undefined> }[] =>
    existsSync(launchLog)
      ? readFileSync(launchLog, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : []

  const acpFrames = (): LoggedFrame[] =>
    existsSync(acpLog)
      ? readFileSync(acpLog, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as LoggedFrame)
          .filter((entry) => !Array.isArray(entry.args))
      : []

  return {
    command: { file: process.execPath, args: [script] } satisfies Command,
    launches,
    acpFrames,
  }
}

function hangingCliRig(t: TestContext, mode: 'close-stdout' | 'oversized-line'): Command {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'sidelit-quota-hang-')))
  const script = join(dir, 'cli.mjs')
  const action =
    mode === 'close-stdout'
      ? ['  process.stdout.destroy()', '  try { closeSync(1) } catch {}']
      : [
          '  const chunk = Buffer.alloc(1024 * 1024, 0x78)',
          '  for (let i = 0; i < 17; i++) process.stdout.write(chunk)',
          "  process.stdout.write('\\n')",
        ]
  writeFileSync(
    script,
    [
      "import { closeSync } from 'node:fs'",
      "process.stdout.on('error', () => {})",
      'setInterval(() => {}, 10_000)',
      'setTimeout(() => process.kill(process.pid), 20_000)',
      'let triggered = false',
      "process.stdin.on('data', () => {",
      '  if (triggered) return',
      '  triggered = true',
      ...action,
      '})',
    ].join('\n'),
  )
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  return { file: process.execPath, args: [script] }
}

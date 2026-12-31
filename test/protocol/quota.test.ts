// Protocol quota probes for codex, claude, and agy against scripted stand-in CLIs.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, type TestContext, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { quotaLines } from '../../sidelit/scripts/cli/output.ts'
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
    ['initialize', 'initialized', 'account/read', 'account/rateLimits/read'],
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

test('codex quota uses account/read for chatgpt, apiKey, amazonBedrock, gcp, and signed-out states', {
  timeout: 30_000,
}, async (t) => {
  for (const [account, expectedPlan] of [
    [{ type: 'apiKey' }, 'api_key'],
    [{ type: 'amazonBedrock' }, 'amazon_bedrock'],
    [{ type: 'gcp' }, 'gcp'],
  ] as const) {
    const rig = scriptRig(t, [
      on('initialize', [reply({ userAgent: 'sidelit-test/0.177.3' })]),
      on('account/read', [reply({ account, requiresOpenaiAuth: false })]),
    ])
    const report = await quotas.codex(rig.command)
    assert.equal(report.ok, true, expectedPlan)
    assert.equal(report.plan, expectedPlan)
    assert.ok(report.note && report.note.length > 0, expectedPlan)
    assert.deepEqual(
      rig.frames().map((frame) => frame.method),
      ['initialize', 'initialized', 'account/read'],
      expectedPlan,
    )
  }

  const signedOut = scriptRig(t, [
    on('initialize', [reply({ userAgent: 'sidelit-test/0.177.3' })]),
    on('account/read', [reply({ account: null, requiresOpenaiAuth: true })]),
  ])
  const signedOutReport = await quotas.codex(signedOut.command)
  assert.equal(signedOutReport.ok, false)
  assert.match(signedOutReport.error ?? '', /not signed in/i)

  const workspace = scriptRig(t, [
    on('initialize', [reply({ userAgent: 'sidelit-test/0.177.3' })]),
    on('account/read', [
      reply({
        account: { type: 'chatgpt', email: 'dev@example.com', planType: 'business', workspaceName: 'Acme Corp' },
        requiresOpenaiAuth: false,
      }),
    ]),
    on('account/rateLimits/read', [
      reply({
        rateLimits: {
          primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: RESET_5H_SEC },
        },
      }),
    ]),
  ])
  const wsReport = await quotas.codex(workspace.command)
  assert.equal(wsReport.ok, true)
  assert.equal(wsReport.plan, 'business')
  assert.equal(wsReport.workspace, 'Acme Corp')
  assert.deepEqual(wsReport.windows, [
    { label: '5h', usedPercent: 18, leftPercent: 82, resetsAt: new Date(RESET_5H_SEC * 1000).toISOString() },
  ])
})

test('codex quota parses multi-bucket rateLimitsByLimitId, spend controls, and numeric or unlimited individualLimit', {
  timeout: 30_000,
}, async (t) => {
  const multi = scriptRig(t, [
    on('initialize', [reply({ userAgent: 'sidelit-test/0.177.3' })]),
    on('account/read', [
      reply({
        account: { type: 'chatgpt', planType: 'team', workspaceName: 'Eng' },
        requiresOpenaiAuth: false,
      }),
    ]),
    on('account/rateLimits/read', [
      reply({
        ordinaryUsageAllowed: false,
        rateLimits: {
          planType: 'team',
          spendControlReached: true,
          rateLimitReachedType: 'usage_limit_reached',
          individualLimit: {
            unit: 'usd',
            limit: 500,
            used: 500,
            remainingPercent: 0,
            resetsAt: RESET_7D_SEC,
          },
        },
        rateLimitsByLimitId: {
          codex_spark: {
            limitId: 'codex_spark',
            limitName: 'Spark',
            rateLimitReachedType: 'usage_limit_reached',
            primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: RESET_5H_SEC },
          },
          codex: {
            limitId: 'codex',
            planType: 'team',
            primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: RESET_5H_SEC },
            secondary: { usedPercent: 70, windowDurationMins: 10_080, resetsAt: RESET_7D_SEC },
          },
        },
      }),
    ]),
  ])

  const report = await quotas.codex(multi.command)
  assert.equal(report.ok, true)
  assert.equal(report.plan, 'team')
  assert.equal(report.workspace, 'Eng')
  assert.deepEqual(report.windows, [
    { label: '5h', usedPercent: 40, leftPercent: 60, resetsAt: new Date(RESET_5H_SEC * 1000).toISOString() },
    { label: '7d', usedPercent: 70, leftPercent: 30, resetsAt: new Date(RESET_7D_SEC * 1000).toISOString() },
    {
      label: 'Spark 5h',
      usedPercent: 100,
      leftPercent: 0,
      resetsAt: new Date(RESET_5H_SEC * 1000).toISOString(),
      scope: 'codex_spark',
      severity: 'limit_reached',
    },
  ])
  assert.equal(report.credits, undefined)
  assert.deepEqual(report.spendLimit, {
    unit: 'USD',
    used: 500,
    limit: 500,
    usedPercent: 100,
    limitReached: true,
    resetsAt: new Date(RESET_7D_SEC * 1000).toISOString(),
  })
  assert.match(report.note ?? '', /usage limit reached/i)
  assert.match(report.note ?? '', /spend control/i)

  const unlimited = scriptRig(t, [
    on('initialize', [reply({ userAgent: 'sidelit-test/0.177.3' })]),
    on('account/read', [reply({ account: { type: 'chatgpt', planType: 'enterprise' }, requiresOpenaiAuth: false })]),
    on('account/rateLimits/read', [
      reply({
        rateLimits: {
          planType: 'enterprise',
          primary: { usedPercent: 5, windowDurationMins: 300 },
          individualLimit: { unit: 'usd', limit: 'unlimited', used: 42.5 },
        },
      }),
    ]),
  ])
  const unlReport = await quotas.codex(unlimited.command)
  assert.equal(unlReport.ok, true)
  assert.equal(unlReport.credits, undefined)
  assert.deepEqual(unlReport.spendLimit, { unit: 'USD', unlimited: true, used: 42.5 })
})

test('codex quota keeps credits balance separate from USD spendLimit and preserves root windows on partial rateLimitsByLimitId', {
  timeout: 30_000,
}, async (t) => {
  const rig = scriptRig(t, [
    on('initialize', [reply({ userAgent: 'sidelit-test/0.177.3' })]),
    on('account/read', [
      reply({ account: { type: 'chatgpt', planType: 'business', workspaceName: 'Acme' }, requiresOpenaiAuth: false }),
    ]),
    on('account/rateLimits/read', [
      reply({
        rateLimits: {
          planType: 'business',
          primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: RESET_5H_SEC },
          secondary: { usedPercent: 45, windowDurationMins: 10_080, resetsAt: RESET_7D_SEC },
          credits: { hasCredits: true, unlimited: false, balance: '42' },
          individualLimit: { unit: 'usd', limit: 100, used: 25, resetsAt: RESET_7D_SEC },
        },
        // Supplemental model bucket only — root 5h/7d windows must still be preserved ahead of it.
        rateLimitsByLimitId: {
          codex_spark: {
            limitId: 'codex_spark',
            limitName: 'Spark',
            primary: { usedPercent: 60, windowDurationMins: 300, resetsAt: RESET_5H_SEC },
          },
        },
      }),
    ]),
  ])

  const report = await quotas.codex(rig.command)
  assert.equal(report.ok, true)
  assert.deepEqual(report.credits, { balance: 42, unit: 'credits' })
  assert.deepEqual(report.spendLimit, {
    unit: 'USD',
    used: 25,
    limit: 100,
    usedPercent: 25,
    resetsAt: new Date(RESET_7D_SEC * 1000).toISOString(),
  })
  assert.deepEqual(report.windows, [
    { label: '5h', usedPercent: 20, leftPercent: 80, resetsAt: new Date(RESET_5H_SEC * 1000).toISOString() },
    { label: '7d', usedPercent: 45, leftPercent: 55, resetsAt: new Date(RESET_7D_SEC * 1000).toISOString() },
    {
      label: 'Spark 5h',
      usedPercent: 60,
      leftPercent: 40,
      resetsAt: new Date(RESET_5H_SEC * 1000).toISOString(),
      scope: 'codex_spark',
    },
  ])
  const pairs = new Map(quotaLines([{ agent: 'codex', ...report }])[0])
  assert.equal(pairs.get('credits'), '42')
  assert.equal(pairs.get('spendLimit'), '25/100USD')

  // Partial default `codex` bucket in rateLimitsByLimitId (only primary) must still merge root secondary (7d).
  const partialDefault = scriptRig(t, [
    on('initialize', [reply({ userAgent: 'sidelit-test/0.177.3' })]),
    on('account/read', [reply({ account: { type: 'chatgpt', planType: 'plus' }, requiresOpenaiAuth: false })]),
    on('account/rateLimits/read', [
      reply({
        rateLimits: {
          planType: 'plus',
          primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: RESET_5H_SEC },
          secondary: { usedPercent: 52, windowDurationMins: 10_080, resetsAt: RESET_7D_SEC },
        },
        rateLimitsByLimitId: {
          codex: {
            limitId: 'codex',
            primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: RESET_5H_SEC },
          },
        },
      }),
    ]),
  ])
  const partialReport = await quotas.codex(partialDefault.command)
  assert.equal(partialReport.ok, true)
  assert.deepEqual(partialReport.windows, [
    { label: '5h', usedPercent: 30, leftPercent: 70, resetsAt: new Date(RESET_5H_SEC * 1000).toISOString() },
    { label: '7d', usedPercent: 52, leftPercent: 48, resetsAt: new Date(RESET_7D_SEC * 1000).toISOString() },
  ])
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

test('claude quota prefers canonical rate_limits.limits[] and surfaces extra_usage monthly cap and limitReached', {
  timeout: 30_000,
}, async (t) => {
  const rig = scriptRig(t, [
    on(claudeControl('initialize'), [
      claudeOk({
        account: { apiProvider: 'firstParty', tokenSource: 'oauth', apiKeySource: 'none', subscriptionType: 'max' },
      }),
    ]),
    on(claudeControl('get_usage'), [
      claudeOk({
        subscription_type: 'max',
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 99, resets_at: '2026-12-24T12:00:00Z' },
          seven_day: { utilization: 99, resets_at: '2026-12-30T00:00:00Z' },
          limits: [
            {
              kind: 'session',
              percent: 30,
              percent_precise: 30.4,
              is_active: true,
              resets_at: '2026-12-24T12:00:00Z',
            },
            {
              kind: 'weekly_all',
              percent_precise: 66.8,
              resets_at: '2026-12-30T00:00:00Z',
            },
            {
              kind: 'weekly_opus',
              group: 'weekly',
              scope: 'opus',
              percent: 85,
              severity: 'warning',
              resets_at: '2026-12-30T00:00:00Z',
            },
          ],
          extra_usage: {
            is_enabled: true,
            currency: 'USD',
            decimal_places: 2,
            monthly_limit: 10_000,
            used_credits: 2_500,
            utilization: 25,
            spend_limit_reached: false,
          },
        },
      }),
    ]),
  ])

  const report = await quotas.claude(rig.command)
  assert.equal(report.ok, true)
  assert.equal(report.plan, 'max')
  assert.deepEqual(report.windows, [
    { label: '5h', usedPercent: 30.4, leftPercent: 69.6, resetsAt: '2026-12-24T12:00:00.000Z', active: true },
    { label: '7d', usedPercent: 66.8, leftPercent: 33.2, resetsAt: '2026-12-30T00:00:00.000Z' },
    {
      label: '7d_opus',
      usedPercent: 85,
      leftPercent: 15,
      resetsAt: '2026-12-30T00:00:00.000Z',
      scope: 'opus',
      severity: 'warning',
    },
  ])
  assert.deepEqual(report.credits, { used: 25, limit: 100, usedPercent: 25, unit: 'USD' })
  assert.equal(report.note, undefined)

  const capped = scriptRig(t, [
    on(claudeControl('initialize'), [
      claudeOk({
        account: { apiProvider: 'firstParty', tokenSource: 'oauth', apiKeySource: 'none', subscriptionType: 'pro' },
      }),
    ]),
    on(claudeControl('get_usage'), [
      claudeOk({
        subscription_type: 'pro',
        rate_limits_available: true,
        rate_limits: {
          limits: [{ kind: 'session', percent: 100 }],
          extra_usage: {
            is_enabled: true,
            currency: 'USD',
            decimal_places: 2,
            monthly_limit: 5_000,
            used_credits: 5_000,
            utilization: 100,
            spend_limit_reached: true,
          },
        },
      }),
    ]),
  ])
  const cappedReport = await quotas.claude(capped.command)
  assert.equal(cappedReport.ok, true)
  assert.equal(cappedReport.credits?.limitReached, true)
  assert.match(cappedReport.note ?? '', /extra usage spend limit reached/i)
})

test('claude quota resolves weekly_scoped object/nested scopes, model_scoped pairing, and standalone model_scoped entries', {
  timeout: 30_000,
}, async (t) => {
  const objectScopes = scriptRig(t, [
    on(claudeControl('initialize'), [
      claudeOk({
        account: { apiProvider: 'firstParty', tokenSource: 'oauth', apiKeySource: 'none', subscriptionType: 'max' },
      }),
    ]),
    on(claudeControl('get_usage'), [
      claudeOk({
        subscription_type: 'max',
        rate_limits_available: true,
        rate_limits: {
          limits: [
            { kind: 'session', group: 'session', percent: 12.7, percent_precise: 12.7, is_active: true },
            { kind: 'weekly_all', group: 'weekly', percent: 5.2, percent_precise: 5.2 },
            {
              kind: 'weekly_scoped',
              group: 'weekly',
              percent: 0,
              resets_at: '2027-01-06T01:00:00Z',
              scope: { display_name: 'Fable', slug: 'fable', model: 'claude-fable-5-2' },
            },
            {
              kind: 'weekly_scoped',
              group: 'weekly',
              percent: 25,
              resets_at: '2027-01-06T01:00:00Z',
              scope: { model: { display_name: 'Sonnet Only' } },
            },
          ],
        },
      }),
    ]),
  ])
  const objectReport = await quotas.claude(objectScopes.command)
  assert.equal(objectReport.ok, true)
  assert.deepEqual(objectReport.windows, [
    { label: '5h', usedPercent: 12.7, leftPercent: 87.3, active: true },
    { label: '7d', usedPercent: 5.2, leftPercent: 94.8 },
    { label: '7d_fable', usedPercent: 0, leftPercent: 100, resetsAt: '2027-01-06T01:00:00.000Z', scope: 'Fable' },
    {
      label: '7d_sonnet_only',
      usedPercent: 25,
      leftPercent: 75,
      resetsAt: '2027-01-06T01:00:00.000Z',
      scope: 'Sonnet Only',
    },
  ])

  const pairedAndStandalone = scriptRig(t, [
    on(claudeControl('initialize'), [
      claudeOk({
        account: { apiProvider: 'firstParty', tokenSource: 'oauth', apiKeySource: 'none', subscriptionType: 'max' },
      }),
    ]),
    on(claudeControl('get_usage'), [
      claudeOk({
        subscription_type: 'max',
        rate_limits_available: true,
        rate_limits: {
          limits: [
            { kind: 'weekly_all', group: 'weekly', percent: 10, resets_at: '2027-01-06T01:00:00Z' },
            { kind: 'weekly_scoped', group: 'weekly', percent: 0, resets_at: '2027-01-06T01:00:00Z', scope: null },
          ],
          model_scoped: [
            { display_name: 'Fable', slug: 'fable', percent: 0, resets_at: '2027-01-06T01:00:00Z' },
            { display_name: 'Opus', slug: 'opus', percent: 40, resets_at: '2027-01-07T00:00:00Z' },
          ],
        },
      }),
    ]),
  ])
  const pairedReport = await quotas.claude(pairedAndStandalone.command)
  assert.equal(pairedReport.ok, true)
  assert.deepEqual(pairedReport.windows, [
    { label: '7d', usedPercent: 10, leftPercent: 90, resetsAt: '2027-01-06T01:00:00.000Z' },
    { label: '7d_fable', usedPercent: 0, leftPercent: 100, resetsAt: '2027-01-06T01:00:00.000Z', scope: 'Fable' },
    { label: '7d_opus', usedPercent: 40, leftPercent: 60, resetsAt: '2027-01-07T00:00:00.000Z', scope: 'Opus' },
  ])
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

test('agy quota retains plan when acp exits immediately on session/close without replying', {
  timeout: 30_000,
}, async (t) => {
  for (const [label, exit] of [
    ['exit 0', 0],
    ['exit 1', 1],
  ] as const) {
    const rig = agyRig(t, {
      version: 'agy 1.5.25',
      usage: { stdout: agyUsageJson() },
      acp: {
        rules: [
          on('initialize', [reply({ protocolVersion: 1 })]),
          on('session/new', [
            reply({
              sessionId: 'sess-ultra',
              _meta: {
                antigravity: {
                  tier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' },
                },
              },
            }),
          ]),
          { ...on('session/close'), exit },
        ],
      },
    })

    const report = await quotas.agy(rig.command)
    assert.equal(report.ok, true, label)
    assert.equal(report.plan, 'Google AI Ultra', label)
    assert.deepEqual(
      report.windows,
      [{ label: 'gemini-5h', usedPercent: 25, leftPercent: 75, resetsAt: '2026-12-24T15:00:00.000Z' }],
      label,
    )
    assert.deepEqual(
      rig.acpFrames().map((frame) => frame.method),
      ['initialize', 'session/new', 'session/close'],
      label,
    )
  }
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

test('agy quota parses parallel /credits balance on >= 1.5.31, omits on error, and rejects model-turn envelopes', {
  timeout: 30_000,
}, async (t) => {
  const withCredits = agyRig(t, {
    version: 'agy 1.5.31',
    usage: { stdout: agyUsageJson() },
    credits: {
      stdout: JSON.stringify({
        conversation_id: '',
        status: 'SUCCESS',
        num_turns: 0,
        command: { name: 'credits', data: { remaining_credits: 420.5 } },
      }),
    },
    acp: { exitCode: 1 },
  })
  const report = await quotas.agy(withCredits.command)
  assert.equal(report.ok, true)
  assert.deepEqual(report.credits, { balance: 420.5, unit: 'credits' })

  for (const credits of [
    { exitCode: 1, stderr: 'Not supported for Workspace accounts\n' },
    { stdout: JSON.stringify({ status: 'ERROR', error: { message: 'Unsupported' } }) },
  ]) {
    const omitted = agyRig(t, {
      version: 'agy 1.5.31',
      usage: { stdout: agyUsageJson() },
      credits,
      acp: { exitCode: 1 },
    })
    const res = await quotas.agy(omitted.command)
    assert.equal(res.ok, true)
    assert.equal(res.credits, undefined)
  }

  const turned = agyRig(t, {
    version: 'agy 1.5.31',
    usage: { stdout: agyUsageJson() },
    credits: {
      stdout: JSON.stringify({
        status: 'SUCCESS',
        num_turns: 1,
        command: { name: 'credits', data: { remaining_credits: 99 } },
      }),
    },
    acp: { exitCode: 1 },
  })
  const turnedRes = await quotas.agy(turned.command)
  assert.equal(turnedRes.ok, false)
  assert.match(turnedRes.error ?? '', /model turn/i)

  // Non-zero exit carrying a generative turn envelope must still fail as a contract violation.
  const erroredTurn = agyRig(t, {
    version: 'agy 1.5.31',
    usage: { stdout: agyUsageJson() },
    credits: {
      exitCode: 1,
      stdout: JSON.stringify({ status: 'ERROR', num_turns: 1, error: { message: 'failed mid-turn' } }),
    },
    acp: { exitCode: 1 },
  })
  const erroredTurnRes = await quotas.agy(erroredTurn.command)
  assert.equal(erroredTurnRes.ok, false)
  assert.match(erroredTurnRes.error ?? '', /model turn/i)
})

test('agy quota handles count-based remaining_amount buckets, denied_actions, 1970 resets, and empty group descriptions', {
  timeout: 30_000,
}, async (t) => {
  const counts = agyRig(t, {
    usage: {
      stdout: JSON.stringify({
        conversation_id: '',
        status: 'SUCCESS',
        num_turns: 0,
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Requests',
                buckets: [
                  {
                    id: 'daily-count',
                    remaining_amount: 15,
                    total_amount: 60,
                    reset_time: '1970-01-01T12:00:00Z',
                  },
                  {
                    id: 'blocked-bucket',
                    denied_actions: ['send_message'],
                  },
                ],
              },
            ],
          },
        },
      }),
    },
    acp: { exitCode: 1 },
  })
  const countsReport = await quotas.agy(counts.command)
  assert.equal(countsReport.ok, true)
  assert.deepEqual(countsReport.windows, [
    { label: 'daily-count', usedPercent: 75, leftPercent: 25, remaining: 15 },
    { label: 'blocked-bucket', usedPercent: 100, leftPercent: 0, severity: 'limit_reached' },
  ])

  const empty = agyRig(t, {
    usage: {
      stdout: JSON.stringify({
        conversation_id: '',
        status: 'SUCCESS',
        num_turns: 0,
        command: {
          name: 'usage',
          data: {
            denied_actions: ['agent_turn'],
            groups: [
              { name: 'Org', description: 'Quota is managed by your workspace admin.', buckets: [] },
              { name: 'Dup', description: 'Quota is managed by your workspace admin.', buckets: [] },
            ],
          },
        },
      }),
    },
    acp: { exitCode: 1 },
  })
  const emptyReport = await quotas.agy(empty.command)
  assert.equal(emptyReport.ok, true)
  assert.deepEqual(emptyReport.windows, [])
  assert.equal(emptyReport.note, 'Quota is managed by your workspace admin. Denied actions: agent_turn.')
})

test('agy quota skips /credits below 1.5.31, bounds slow /credits via short deadline, and avoids fabricating 100% left on count-only buckets', {
  timeout: 30_000,
}, async (t) => {
  const belowGate = agyRig(t, {
    version: 'agy 1.5.30',
    usage: { stdout: agyUsageJson() },
    credits: {
      stdout: JSON.stringify({
        status: 'SUCCESS',
        num_turns: 1,
        conversation_id: 'conv-should-never-run',
      }),
    },
    acp: { exitCode: 1 },
  })
  const belowReport = await quotas.agy(belowGate.command)
  assert.equal(belowReport.ok, true)
  assert.equal(belowReport.credits, undefined)
  assert.equal(
    belowGate.launches().some((launch) => launch.args.includes('/credits')),
    false,
    'agy < 1.5.31 must never invoke -p /credits',
  )

  const countOnly = agyRig(t, {
    version: 'agy 1.5.31',
    usage: {
      stdout: JSON.stringify({
        conversation_id: '',
        status: 'SUCCESS',
        num_turns: 0,
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Requests',
                buckets: [
                  { id: 'count-open', remaining_amount: 15 },
                  { id: 'count-denied', remaining_amount: 0, denied_actions: ['send_message'] },
                ],
              },
            ],
          },
        },
      }),
    },
    acp: { exitCode: 1 },
  })
  const countReport = await quotas.agy(countOnly.command)
  assert.equal(countReport.ok, true)
  assert.deepEqual(countReport.windows, [
    { label: 'count-open', remaining: 15 },
    { label: 'count-denied', remaining: 0, severity: 'limit_reached' },
  ])
  const countPairs = new Map(quotaLines([{ agent: 'agy', ...countReport }])[0])
  assert.equal(countPairs.get('count-open'), '15left')
  assert.equal(countPairs.get('count-denied'), '0left')

  // Slow /credits must time out on its short optional deadline (~8s) instead of stalling for AGY_PROBE_MS (20s).
  const slowCredits = agyRig(t, {
    version: 'agy 1.5.31',
    usage: { stdout: agyUsageJson() },
    credits: { delayMs: 25_000, exitCode: 0 },
    acp: { exitCode: 1 },
  })
  const startedAt = performance.now()
  const slowReport = await quotas.agy(slowCredits.command)
  const elapsedMs = performance.now() - startedAt
  assert.equal(slowReport.ok, true)
  assert.equal(slowReport.credits, undefined)
  assert.ok(elapsedMs < 14_000, `expected short optional /credits deadline < 14s, took ${Math.round(elapsedMs)}ms`)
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
    credits?: { stdout?: string; stderr?: string; exitCode?: number; delayMs?: number }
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
  const credits = options.credits
  const creditsBranch = credits
    ? [
        "} else if (args[0] === '-p' && args[1] === '/credits') {",
        ...(credits.delayMs ? [`  await new Promise((resolve) => setTimeout(resolve, ${credits.delayMs}))`] : []),
        ...(credits.stdout !== undefined ? [`  process.stdout.write(${JSON.stringify(credits.stdout)})`] : []),
        ...(credits.stderr !== undefined ? [`  process.stderr.write(${JSON.stringify(credits.stderr)})`] : []),
        `  process.exit(${credits.exitCode ?? 0})`,
      ]
    : ["} else if (args[0] === '-p' && args[1] === '/credits') {", '  process.exit(1)']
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
      ...creditsBranch,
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

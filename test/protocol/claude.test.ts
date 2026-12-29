// The Claude Code adapter against the stream-json protocol of `claude -p`.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, type TestContext, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Command } from '../../sidelit/scripts/protocol/spawn.ts'
import type { Agent, OpenOptions, Permission, TurnEnd } from '../../sidelit/scripts/protocol/types.ts'
import { type Frame, on, open, type Rig, type Rule } from './recording-sink.ts'

const opts = { timeout: 30_000 }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const RESUME = 'f0e1d2c3-b4a5-4697-8899-aabbccddeeff'
const SIGNED_IN = {
  email: 'dev@example.com',
  organization: 'Example',
  subscriptionType: 'max',
  apiProvider: 'firstParty',
}
const MODE: Record<Permission, string> = { readonly: 'default', write: 'auto' }
const CAPABILITIES = ['interrupt_receipt_v1', 'interrupt_cancel_queued_v1', 'msg_lifecycle_v1']
const COMMON = {
  '-p': true,
  '--input-format': 'stream-json',
  '--output-format': 'stream-json',
  '--verbose': true,
  '--include-partial-messages': true,
  '--thinking-display': 'summarized',
  '--permission-prompt-tool': 'stdio',
  '--strict-mcp-config': true,
}
const ATTENDED = 'AskUserQuestion,EnterPlanMode,ExitPlanMode'
const OUTSIDE =
  'CronCreate,ScheduleWakeup,RemoteTrigger,PushNotification,SendMessage,SendToProject,SendToProjectContext'
const WEB = 'WebSearch,WebFetch'
const USAGE = { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 }
const NOBODY = 'Nobody can approve this in this session. Continue without it.'
const TOO_OLD = 'This Claude Code is too old for this client. Update Claude Code.'
const QUESTIONS = {
  questions: [
    {
      question: 'Which database?',
      header: 'Database',
      options: [{ label: 'SQLite', description: 'Embedded' }, { label: 'Postgres' }],
      multiSelect: false,
    },
  ],
}

// The adapter reads Claude's own settings and sign-in variables, which must not be those of whoever runs the tests:
// not even while it loads.
const config = mkdtempSync(join(tmpdir(), 'sidelit-claude-config-'))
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
const { claude } = await import('../../sidelit/scripts/protocol/adapters/claude.ts')

// Starting

test('each permission launches its own tools and mode, without MCP servers, model or effort', opts, async (t) => {
  const agent = claude.create({ file: process.execPath, args: [] })
  assert.equal(claude.command, 'claude')
  assert.equal(agent.stallAfterSec, 600)
  for (const permission of ['readonly', 'write'] as Permission[]) {
    for (const webSearch of [true, undefined]) {
      const { sink, launch } = await opened(t, { permission, webSearch })
      assert.deepEqual(sink.trace, ['ready'])
      const nativeId = sink.of('ready')[0]?.nativeId ?? ''
      assert.match(nativeId, UUID)
      const { args = [], env = {} } = launch() ?? {}
      const disallowed = permission === 'write' ? [ATTENDED, OUTSIDE, ...(webSearch ? [] : [WEB])].join(',') : undefined
      const expected = {
        ...COMMON,
        '--permission-mode': MODE[permission],
        '--session-id': nativeId,
        ...(permission === 'readonly' ? { '--tools': 'Read,Grep,Glob', '--setting-sources': 'user' } : {}),
        ...(disallowed ? { '--disallowedTools': disallowed } : {}),
      }
      assert.deepEqual(flags(args), expected, `${permission}, webSearch ${webSearch}`)
      assert.equal(env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS, '1')
    }
  }
  const { sink, launch } = await opened(t, { resumeId: RESUME })
  assert.deepEqual(sink.of('ready'), [{ nativeId: RESUME, resumable: true }])
  const resumed = flags(launch()?.args ?? [])
  assert.deepEqual([resumed['--resume'], resumed['--session-id']], [RESUME, undefined])
})

test('a new session with a title sends best-effort rename_session; omitted or resumed does not', opts, async (t) => {
  const title = '[ShortVideo] Concurrency review'

  const named = await opened(t, { title }, [on(control('rename_session'), [ok()])])
  const nativeId = named.sink.of('ready')[0]?.nativeId ?? ''
  await named.sink.until(() => controls(named, 'rename_session').length > 0, 1, 'rename_session')
  assert.deepEqual(
    controls(named, 'rename_session').map((each) => each.request),
    [{ subtype: 'rename_session', title, session_id: nativeId }],
  )
  assert.deepEqual(
    controls(named).map((each) => each.request?.subtype),
    ['initialize', 'rename_session'],
  )

  const failedRename = await opened(t, { title }, [on(control('rename_session'), [no('unsupported')])])
  await failedRename.sink.until(() => controls(failedRename, 'rename_session').length > 0, 1, 'failed rename_session')
  assert.deepEqual(failedRename.sink.trace, ['ready'])

  const untitled = await opened(t)
  await untitled.close()
  assert.deepEqual(controls(untitled, 'rename_session'), [])

  const resumed = await opened(t, { resumeId: RESUME, title })
  await resumed.close()
  assert.deepEqual(controls(resumed, 'rename_session'), [])
})

test('a Claude not signed in is closed as auth, and one in another permission mode as config', opts, async (t) => {
  const signedOut = { tokenSource: 'none', apiProvider: 'firstParty' }
  t.after(() => delete process.env.ANTHROPIC_BASE_URL)
  for (const [account, url, outcome] of [
    [signedOut, undefined, 'closed auth'],
    [signedOut, 'https://api.anthropic.com', 'closed auth'],
    [signedOut, 'https://gateway.example.com', 'ready'],
    [{ ...signedOut, apiKeySource: 'ANTHROPIC_API_KEY' }, undefined, 'ready'],
    [SIGNED_IN, undefined, 'ready'],
  ] as const) {
    if (url) process.env.ANTHROPIC_BASE_URL = url
    else delete process.env.ANTHROPIC_BASE_URL
    const { sink } = await opened(t, { account })
    assert.deepEqual(sink.trace, [outcome], JSON.stringify({ account, url }))
    if (outcome === 'ready') continue
    const told = 'Claude Code is not signed in. Run claude in a terminal and sign in with /login.'
    assert.equal(sink.of('closed')[0]?.message, told)
  }
  const { sink } = await opened(t, { permission: 'write', mode: 'default' })
  assert.deepEqual(sink.trace, ['closed config'])
  assert.match(sink.of('closed')[0]?.message ?? '', /"default".*"auto"|"auto".*"default"/)
})

test('only the official endpoint is judged signed out at the handshake', opts, async (t) => {
  const before = process.env.ANTHROPIC_BASE_URL
  t.after(() => {
    if (before === undefined) delete process.env.ANTHROPIC_BASE_URL
    else process.env.ANTHROPIC_BASE_URL = before
  })
  const account = { tokenSource: 'none', apiProvider: 'firstParty' }
  // The first one only names the official host as its user name: the host it reaches is the gateway.
  for (const [url, outcome] of [
    ['https://api.anthropic.com:8080@gateway.example.test/', 'ready'],
    ['https://api.anthropic.com/v1', 'closed auth'],
  ]) {
    process.env.ANTHROPIC_BASE_URL = url
    const { sink } = await opened(t, { account })
    assert.deepEqual(sink.trace, [outcome], url)
  }
})

test('an exit before ready is told apart, and an enterprise MCP config gets one relaunch', opts, async (t) => {
  const missing = `No conversation found with session ID: ${RESUME}`
  const exits = (more: object): Rule => {
    const failed = result({ subtype: 'error_during_execution', is_error: true, result: undefined, ...more })
    return { ...on(control('initialize'), [failed]), exit: 1 }
  }
  const cases: [Setup, Rule[], string][] = [
    [
      { resumeId: RESUME },
      [exits({ errors: ['Resume failed.'], startup_failure_reason: 'resume_target_not_found' })],
      'closed session_lost',
    ],
    [{ resumeId: RESUME }, [exits({ errors: [missing] })], 'closed session_lost'],
    [{}, [exits({ errors: [missing] })], 'closed crashed'],
    [{ fails: { stderr: "error: unknown option '--thinking-display'", when: '-p' } }, [], 'closed config'],
    [{ fails: { stderr: 'TypeError: Cannot read properties of undefined', when: '-p' } }, [], 'closed crashed'],
  ]
  for (const [setup, rules, outcome] of cases) {
    const { sink } = await opened(t, setup, rules)
    assert.deepEqual(sink.trace, [outcome], JSON.stringify(setup))
    if (outcome === 'closed config') assert.equal(sink.of('closed')[0]?.message, TOO_OLD)
  }

  const enterprise = 'Error: You cannot use --strict-mcp-config when an enterprise MCP config is present'
  const rig = await opened(t, { permission: 'write', fails: { stderr: enterprise, when: '--strict-mcp-config' } })
  assert.deepEqual(rig.sink.trace, ['ready'])
  assert.ok(rig.launch()?.args.includes('--strict-mcp-config'))
  const relaunches = received(rig).flatMap(({ args }) => (args ? [args] : []))
  assert.equal(relaunches.length, 1, 'one relaunch')
  const relaunched = flags(relaunches[0] ?? [])
  assert.equal(relaunched['--strict-mcp-config'], undefined)
  assert.equal(relaunched['--disallowedTools'], `${ATTENDED},${OUTSIDE},mcp__*`)
  assert.equal(relaunched['--session-id'], rig.sink.of('ready')[0]?.nativeId)
})

test('an exit before ready is classified from any startup result', opts, async (t) => {
  const failed = (more: object) =>
    result({ subtype: 'error_during_execution', is_error: true, result: undefined, ...more })
  const generic = failed({ errors: ['Something went wrong.'] })
  const lost = failed({ errors: ['Resume failed.'], startup_failure_reason: 'resume_target_not_found' })
  const exits = { ...on(control('initialize'), [generic, lost]), exit: 1 }
  const { sink } = await opened(t, { resumeId: RESUME }, [exits])
  assert.deepEqual(sink.trace, ['closed session_lost'])
})

test('model and effort are set and confirmed before the prompt, and only when they change', opts, async (t) => {
  const model = 'claude-sonnet-5-5'
  const rig = await opened(t, {}, [
    on(control('set_model', { model }), [ok()]),
    on(control('apply_flag_settings', { settings: { effortLevel: 'high' } }), [ok()]),
    on(control('get_settings'), [ok({ applied: { model, effort: 'high' } })]),
    on(control('apply_flag_settings', { settings: { effortLevel: 'max' } }), [ok()]),
    on(control('get_settings'), [ok({ applied: { model, effort: 'max' } })]),
    prompt(turn()),
    prompt(turn()),
    prompt(turn()),
  ])
  const confirmed = () => Object.assign({}, ...rig.sink.of('settings'))
  rig.session.prompt('Review the diff.', { model, effort: 'high' })
  await rig.sink.until('end')
  assert.deepEqual(confirmed(), { model, effort: 'high' })
  const methods = rig.sink.calls.map(([method]) => method)
  assert.ok(methods.lastIndexOf('settings') < methods.indexOf('delivered'), 'confirmed before the prompt is written')

  rig.session.prompt('And the tests?', { model, effort: 'high' })
  await rig.sink.until('end', 2)
  rig.session.prompt('Think harder.', { model, effort: 'max' })
  await rig.sink.until('end', 3)
  assert.deepEqual(confirmed(), { model, effort: 'max' })
  const written = received(rig).map(({ type, request }) => (type === 'user' ? 'user' : request?.subtype))
  const once = ['set_model', 'apply_flag_settings', 'get_settings', 'user']
  assert.deepEqual(written, ['initialize', ...once, 'user', 'apply_flag_settings', 'get_settings', 'user'])
})

test(
  'native model aliases resolve to canonical applied models without re-sending set_model, while unapplied effort still fails',
  opts,
  async (t) => {
    const resolved = 'claude-opus-5-6'
    const rig = await opened(t, {}, [
      on(control('set_model', { model: 'opus' }), [ok()]),
      on(control('apply_flag_settings', { settings: { effortLevel: 'high' } }), [ok()]),
      on(control('get_settings'), [ok({ applied: { model: resolved, effort: 'high' } })]),
      prompt(turn([], result({ result: '' }))),
      prompt(turn([], result({ result: '' }))),
    ])
    rig.session.prompt('hi', { model: 'opus', effort: 'high' })
    await rig.sink.until('end')
    assert.deepEqual(rig.sink.trace, ['ready', 'delivered', 'end done'])
    assert.deepEqual(Object.assign({}, ...rig.sink.of('settings')), { model: resolved, effort: 'high' })
    assert.equal(users(rig).length, 1)

    rig.session.prompt('again', { model: 'opus', effort: 'high' })
    await rig.sink.until('end', 2)
    assert.equal(controls(rig, 'set_model').length, 1)
    assert.equal(controls(rig, 'apply_flag_settings').length, 1)
    assert.equal(controls(rig, 'get_settings').length, 1)
    assert.equal(users(rig).length, 2)

    const mismatch = await opened(t, {}, [
      on(control('set_model', { model: 'opus' }), [ok()]),
      on(control('apply_flag_settings', { settings: { effortLevel: 'high' } }), [ok()]),
      on(control('get_settings'), [ok({ applied: { model: resolved, effort: 'medium' } })]),
    ])
    mismatch.session.prompt('hi', { model: 'opus', effort: 'high' })
    await mismatch.sink.until('end')
    assert.partialDeepStrictEqual(mismatch.sink.of('turnEnd')[0], { reason: 'error', kind: 'config' })
    assert.deepEqual(users(mismatch), [])
  },
)

test('a model or effort Claude does not take ends the turn as an error, the prompt unsent', opts, async (t) => {
  const credits = 'API error: 429 Usage credits are required for this model · model not changed'
  const applied = ok({ applied: { model: 'claude-opus-5-5', effort: 'medium' } })
  const cases: [Rule[], { model?: string; effort?: string }, string, string][] = [
    [
      [on(control('set_model'), [no(credits, { error_code: 'credits_required' })])],
      { model: 'claude-fable-5' },
      'quota',
      credits,
    ],
    [
      [on(control('set_model'), [no("Model 'claude-x' not found", { error_code: 'not_found' })])],
      { model: 'claude-x' },
      'config',
      "Model 'claude-x' not found",
    ],
    [
      [on(control('apply_flag_settings'), [ok()]), on(control('get_settings'), [applied])],
      { effort: 'max' },
      'config',
      'Claude runs medium instead of max.',
    ],
  ]
  for (const [rules, options, kind, why] of cases) {
    const rig = await opened(t, {}, rules)
    rig.session.prompt('Review the diff.', options)
    await rig.sink.until('end')
    assert.deepEqual(rig.sink.trace, ['ready', 'delivered', `end error/${kind}`], JSON.stringify(options))
    const detail = rig.sink.of('turnEnd')[0]?.detail ?? ''
    assert.ok(detail.startsWith('Prompt was not sent. ') && detail.includes(why), detail)
    assert.deepEqual(users(rig), [])
  }
})

test('after a settings change fails part way, the next prompt sets and confirms both again', opts, async (t) => {
  const [sonnet, opus] = ['claude-sonnet-5-5', 'claude-opus-5-5']
  const settle = (model: string, effort: string, applied = effort): Rule[] => [
    on(control('set_model', { model }), [ok()]),
    on(control('apply_flag_settings', { settings: { effortLevel: effort } }), [ok()]),
    on(control('get_settings'), [ok({ applied: { model, effort: applied } })]),
  ]
  // The second change takes the model and drops the effort: what Claude runs afterwards is known to nobody.
  const rig = await opened(t, {}, [
    ...settle(sonnet, 'high'),
    ...settle(opus, 'max', 'medium'),
    ...settle(sonnet, 'high'),
    prompt(turn([], result({ result: '' }))),
    prompt(turn([], result({ result: '' }))),
  ])
  rig.session.prompt('Review the diff.', { model: sonnet, effort: 'high' })
  await rig.sink.until('end')
  rig.session.prompt('Think harder.', { model: opus, effort: 'max' })
  await rig.sink.until('end', 2)
  rig.session.prompt('Back to the diff.', { model: sonnet, effort: 'high' })
  await rig.sink.until('end', 3)
  const turns = ['delivered', 'end done', 'delivered', 'end error/config', 'delivered', 'end done']
  assert.deepEqual(rig.sink.trace, ['ready', ...turns])
  const written = received(rig).map(({ type, request }) => (type === 'user' ? 'user' : request?.subtype))
  const settled = ['set_model', 'apply_flag_settings', 'get_settings']
  assert.deepEqual(written, ['initialize', ...settled, 'user', ...settled, ...settled, 'user'])
})

test('partial selection failure rolls set_model back to the prior native default before turnEnd', opts, async (t) => {
  const nativeModel = 'claude-sonnet-4-6'
  const otherModel = 'other-model'
  const rig = await opened(t, {}, [
    prompt(turn([init({ model: nativeModel }), says('First.')])),
    on(control('set_model', { model: otherModel }), [ok()]),
    on(control('apply_flag_settings', { settings: { effortLevel: 'bogus' } }), [no('Unknown effort level: bogus')]),
    on(control('set_model', { model: nativeModel }), [ok()]),
    prompt(turn([says('Third.')])),
  ])

  rig.session.prompt('First.')
  await rig.sink.until('end', 1)

  rig.session.prompt('Second.', { model: otherModel, effort: 'bogus' })
  await rig.sink.until('end', 2)
  assert.partialDeepStrictEqual(rig.sink.of('turnEnd')[1], { reason: 'error', kind: 'config', unsent: true })
  assert.equal(users(rig).length, 1)
  assert.deepEqual(
    controls(rig, 'set_model').map((each) => each.request),
    [
      { subtype: 'set_model', model: otherModel },
      { subtype: 'set_model', model: nativeModel },
    ],
  )

  rig.session.prompt('Third.')
  await rig.sink.until('end', 3)
  assert.equal(users(rig).length, 2)
  assert.equal(controls(rig, 'set_model').length, 2)
  assert.deepEqual(rig.sink.trace, [
    'ready',
    'delivered',
    'text First.',
    'end done',
    'delivered',
    'end error/config',
    'delivered',
    'text Third.',
    'end done',
  ])
})

test('set_model timeout emits unsent and dirty without sending the prompt', opts, async (t) => {
  const rig = await opened(t, {}, [on(control('set_model', { model: 'claude-opus-5-5' }))])
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    rig.session.prompt('Review the diff.', { model: 'claude-opus-5-5' })
    await rig.sink.until(() => controls(rig, 'set_model').length === 1, 1, 'set_model request')
    assert.equal(rig.sink.of('turnEnd').length, 0)
    t.mock.timers.tick(30_000)
  } finally {
    t.mock.timers.reset()
  }
  await rig.sink.until('end')
  const end = rig.sink.of('turnEnd')[0]
  assert.match(end?.detail ?? '', /Prompt was not sent\./)
  assert.match(end?.detail ?? '', /set_model/)
  assert.match(end?.detail ?? '', /timed?\s*out|within 30 seconds|did not answer/i)
  assert.deepEqual(users(rig), [])
  assert.partialDeepStrictEqual(end, { reason: 'error', kind: 'provider', unsent: true, dirty: true })
})

test('apply_flag_settings timeout emits unsent and dirty for effort-only and after set_model', opts, async (t) => {
  await t.test('effort-only', async (sub) => {
    const effortOnly = await opened(sub, {}, [
      on(control('apply_flag_settings', { settings: { effortLevel: 'high' } })),
    ])
    sub.mock.timers.enable({ apis: ['setTimeout'] })
    try {
      effortOnly.session.prompt('Review the diff.', { effort: 'high' })
      await effortOnly.sink.until(
        () => controls(effortOnly, 'apply_flag_settings').length === 1,
        1,
        'apply_flag_settings',
      )
      assert.equal(effortOnly.sink.of('turnEnd').length, 0)
      sub.mock.timers.tick(30_000)
    } finally {
      sub.mock.timers.reset()
    }
    await effortOnly.sink.until('end')
    const effortEnd = effortOnly.sink.of('turnEnd')[0]
    assert.match(effortEnd?.detail ?? '', /Prompt was not sent\./)
    assert.match(effortEnd?.detail ?? '', /apply_flag_settings/)
    assert.match(effortEnd?.detail ?? '', /timed?\s*out|within 30 seconds|did not answer/i)
    assert.deepEqual(users(effortOnly), [])
    assert.partialDeepStrictEqual(effortEnd, { reason: 'error', kind: 'provider', unsent: true, dirty: true })
  })

  await t.test('after set_model even when set_model rollback succeeds', async (sub) => {
    const nativeModel = 'claude-sonnet-4-6'
    const otherModel = 'claude-opus-5-5'
    const afterModel = await opened(sub, {}, [
      prompt(turn([init({ model: nativeModel }), says('First.')])),
      on(control('set_model', { model: otherModel }), [ok()]),
      on(control('apply_flag_settings', { settings: { effortLevel: 'high' } })),
      on(control('set_model', { model: nativeModel }), [ok()]),
    ])
    afterModel.session.prompt('First.')
    await afterModel.sink.until('end', 1)

    sub.mock.timers.enable({ apis: ['setTimeout'] })
    try {
      afterModel.session.prompt('Second.', { model: otherModel, effort: 'high' })
      await afterModel.sink.until(
        () => controls(afterModel, 'apply_flag_settings').length === 1,
        1,
        'apply_flag_settings',
      )
      assert.equal(afterModel.sink.of('turnEnd').length, 1)
      sub.mock.timers.tick(30_000)
    } finally {
      sub.mock.timers.reset()
    }
    await afterModel.sink.until('end', 2)
    const afterModelEnd = afterModel.sink.of('turnEnd')[1]
    assert.match(afterModelEnd?.detail ?? '', /Prompt was not sent\./)
    assert.match(afterModelEnd?.detail ?? '', /apply_flag_settings/)
    assert.match(afterModelEnd?.detail ?? '', /timed?\s*out|within 30 seconds|did not answer/i)
    assert.equal(users(afterModel).length, 1)
    assert.partialDeepStrictEqual(afterModelEnd, { reason: 'error', kind: 'provider', unsent: true, dirty: true })
  })
})

// A turn

test('a prompt that starts with a slash is sent as text, not run as a command', opts, async (t) => {
  const rig = await opened(t, {}, [prompt(turn())])
  rig.session.prompt('/cost')
  await rig.sink.until('end')
  assert.equal(textOf(users(rig)[0]), ' /cost')
  assert.match(users(rig)[0]?.uuid ?? '', UUID)
})

test('a turn ends when Claude is idle and its input is complete, not on a result alone', opts, async (t) => {
  const started = [state('running'), life('$id', 'queued'), life('$id', 'started')]
  const endedFlag = (sink: Rig['sink']) => sink.trace.some((line) => line.startsWith('end'))

  const late = await prompted(t, [
    prompt([...started, says('One.'), result()], 400, [life('$id', 'completed'), state('idle')]),
  ])
  await late.sink.until(() => takenAfter(late.sink, (call) => call[0] === 'delivered') >= 5, 1, 'the result')
  assert.ok(!endedFlag(late.sink), 'a result is not the end')
  await late.sink.until('end')

  const quiet = await prompted(t, [
    prompt([...started, says('One.'), result(), life('$id', 'completed'), state('idle')], 100, [state('idle')]),
  ])
  await quiet.sink.until('end')
  await quiet.sink.until(() => takenAfter(quiet.sink, (call) => call[0] === 'turnEnd') >= 1, 1, 'another idle')
  assert.deepEqual(quiet.sink.trace, ['ready', 'delivered', 'text One.', 'end done'])
})

test(
  'an idle from before a prompt does not end its turn; the next idle does, and its result counts',
  opts,
  async (t) => {
    // The second prompt's input completes while the last state Claude reported is still the idle of the first turn.
    const rig = await opened(t, {}, [
      prompt(turn([says('One.')])),
      prompt([life('$id', 'started'), life('$id', 'completed')], 200, [says('Two.'), result(), state('idle')]),
    ])
    rig.session.prompt('Review the diff.')
    await rig.sink.until('end')
    rig.session.prompt('And the tests?')
    const secondDelivered = () => {
      let seen = 0
      return rig.sink.calls.findIndex((call) => call[0] === 'delivered' && ++seen === 2)
    }
    await rig.sink.until(
      () => {
        const from = secondDelivered()
        return from >= 0 && rig.sink.calls.slice(from).filter(([method]) => method === 'progress').length >= 2
      },
      1,
      'the input completed',
    )
    assert.equal(rig.sink.of('turnEnd').length, 1, 'the input completed before Claude went idle again')
    await rig.sink.until('end', 2)
    const turns = ['delivered', 'text One.', 'end done', 'delivered', 'text Two.', 'end done']
    assert.deepEqual(rig.sink.trace, ['ready', ...turns])
  },
)

test('a duplicate idle arriving while turn 2 is still written does not prematurely end turn 2', opts, async (t) => {
  const rig = await opened(t, {}, [
    prompt(turn([says('One.')])),
    prompt([state('idle')], 150, [
      life('$id', 'started'),
      life('$id', 'completed'),
      says('Intended.'),
      result(),
      state('idle'),
    ]),
  ])
  rig.session.prompt('Review the diff.')
  await rig.sink.until('end', 1)
  rig.session.prompt('And the tests?')
  const secondDelivered = () => {
    let seen = 0
    return rig.sink.calls.findIndex((call) => call[0] === 'delivered' && ++seen === 2)
  }
  await rig.sink.until(
    () => {
      const from = secondDelivered()
      return from >= 0 && rig.sink.calls.slice(from).filter(([method]) => method === 'progress').length >= 1
    },
    1,
    'the duplicate idle frame',
  )
  assert.equal(rig.sink.of('turnEnd').length, 1, 'duplicate idle while still written must not end turn 2')
  await rig.sink.until('end', 2)
  assert.deepEqual(rig.sink.trace, [
    'ready',
    'delivered',
    'text One.',
    'end done',
    'delivered',
    'text Intended.',
    'end done',
  ])
})

test(
  'late prior-turn assistant text arriving while turn 2 awaits pre-prompt set_model or get_settings is ignored',
  opts,
  async (t) => {
    const model = 'claude-sonnet-5-5'
    const rig = await opened(t, {}, [
      prompt(turn([says('First.')])),
      on(control('set_model', { model }), [says('Late during set_model.'), ok()]),
      on(control('get_settings'), [says('Late during get_settings.'), ok({ applied: { model } })]),
      prompt(turn([says('Second.')])),
    ])

    rig.session.prompt('Turn 1.')
    await rig.sink.until('end', 1)
    rig.session.prompt('Turn 2.', { model })
    await rig.sink.until('end', 2)

    assert.deepEqual(rig.sink.trace, [
      'ready',
      'delivered',
      'text First.',
      'end done',
      'delivered',
      'text Second.',
      'end done',
    ])
  },
)

test(
  'duplicate idle after matching-UUID command_lifecycle started does not prematurely fail turn 2 or leak into turn 3',
  opts,
  async (t) => {
    const rig = await opened(t, {}, [
      prompt(turn([says('One.')])),
      prompt([life('$id', 'started'), state('idle')], 150, [
        says('Two.'),
        result(),
        life('$id', 'completed'),
        state('idle'),
      ]),
      prompt(turn([says('Three.')])),
    ])

    rig.session.prompt('Turn 1.')
    await rig.sink.until('end', 1)
    rig.session.prompt('Turn 2.')
    const secondDelivered = () => {
      let seen = 0
      return rig.sink.calls.findIndex((call) => call[0] === 'delivered' && ++seen === 2)
    }
    await rig.sink.until(
      () => {
        const from = secondDelivered()
        return from >= 0 && rig.sink.calls.slice(from).filter(([method]) => method === 'progress').length >= 2
      },
      1,
      'started and duplicate idle frames',
    )
    assert.equal(rig.sink.of('turnEnd').length, 1, 'duplicate idle after started must not end turn 2 prematurely')

    await rig.sink.until('end', 2)
    rig.session.prompt('Turn 3.')
    await rig.sink.until('end', 3)

    assert.deepEqual(rig.sink.trace, [
      'ready',
      'delivered',
      'text One.',
      'end done',
      'delivered',
      'text Two.',
      'end done',
      'delivered',
      'text Three.',
      'end done',
    ])
    assert.deepEqual(rig.sink.of('turnEnd'), [{ reason: 'done' }, { reason: 'done' }, { reason: 'done' }])
  },
)

test(
  'a result with subtype error_during_execution and is_error: false ends as a protocol error, never done',
  opts,
  async (t) => {
    const { sink } = await ended(t, [
      prompt(turn([says('Interim.')], result({ subtype: 'error_during_execution', is_error: false }))),
    ])
    const end = sink.of('turnEnd')[0]
    assert.partialDeepStrictEqual(end, { reason: 'error', kind: 'protocol' })
    assert.notEqual(end?.reason, 'done')
  },
)

test(
  'turn 2 omitting session_state_changed running and emitting started, idle, then cancelled without a result ends immediately as aborted',
  opts,
  async (t) => {
    const rig = await opened(t, {}, [
      prompt(turn([says('One.')])),
      prompt([life('$id', 'started'), state('idle'), life('$id', 'cancelled')]),
    ])

    rig.session.prompt('Turn 1.')
    await rig.sink.until('end', 1)

    rig.session.prompt('Turn 2.')
    await rig.sink.until('end', 2)

    assert.partialDeepStrictEqual(rig.sink.of('turnEnd')[1], {
      reason: 'error',
      kind: 'other',
      detail: 'The turn was aborted.',
    })
  },
)

test(
  'turn 2 omitting session_state_changed running and emitting started, says, idle, result, completed finishes cleanly as done',
  opts,
  async (t) => {
    const rig = await opened(t, {}, [
      prompt(turn([says('One.')])),
      prompt([
        life('$id', 'started'),
        says('Second.'),
        state('idle'),
        result({ result: 'Second.' }),
        life('$id', 'completed'),
      ]),
    ])

    rig.session.prompt('Turn 1.')
    await rig.sink.until('end', 1)

    rig.session.prompt('Turn 2.')
    await rig.sink.until('end', 2)

    assert.deepEqual(rig.sink.trace, [
      'ready',
      'delivered',
      'text One.',
      'end done',
      'delivered',
      'text Second.',
      'end done',
    ])
    assert.deepEqual(rig.sink.of('turnEnd'), [{ reason: 'done' }, { reason: 'done' }])
  },
)

test(
  'a multi-step single turn where step 2 emits only a partial delta before its final result emits the step-2 result text',
  opts,
  async (t) => {
    const { sink } = await ended(t, [
      prompt(turn([says('Working'), result({ result: 'Working' }), delta('Fi')], result({ result: 'Final answer.' }))),
    ])

    const texts = sink.of('event').flatMap((event) => (event.type === 'text' ? [event.text] : []))
    assert.equal(texts.at(-1), 'Final answer.', `expected final text to be Final answer., got ${JSON.stringify(texts)}`)
    assert.deepEqual(sink.of('turnEnd'), [{ reason: 'done' }])
  },
)

test(
  'contradictory success result frames with api_error or terminal_reason api_error end as error, never done',
  opts,
  async (t) => {
    const cases: [label: string, fields: object][] = [
      ['api_error usage_limit_reached', { subtype: 'success', is_error: false, api_error: 'usage_limit_reached' }],
      ['terminal_reason api_error', { subtype: 'success', is_error: false, terminal_reason: 'api_error' }],
    ]

    for (const [label, extra] of cases) {
      const { sink } = await ended(t, [prompt(turn([says('Partial.')], result(extra)))])
      const end = sink.of('turnEnd')[0]
      assert.equal(end?.reason, 'error', `${label}: ${JSON.stringify(end)}`)
      assert.ok(end?.kind, `${label}: expected error kind in ${JSON.stringify(end)}`)
      assert.notEqual(end?.reason, 'done', label)
    }
  },
)

test(
  'empty current_permission_mode on initialize or invalid auto --permission-mode stderr closes as config mentioning update/too old',
  opts,
  async (t) => {
    const emptyMode = await opened(t, { mode: '' })
    assert.deepEqual(emptyMode.sink.trace, ['closed config'])
    const emptyMsg = emptyMode.sink.of('closed')[0]?.message ?? ''
    assert.match(emptyMsg, /too old/i)
    assert.match(emptyMsg, /update/i)

    const invalidAuto = await opened(t, {
      permission: 'write',
      fails: { stderr: "error: option '--permission-mode <mode>' argument 'auto' is invalid", when: '-p' },
    })
    assert.deepEqual(invalidAuto.sink.trace, ['closed config'])
    const invalidMsg = invalidAuto.sink.of('closed')[0]?.message ?? ''
    assert.match(invalidMsg, /too old/i)
    assert.match(invalidMsg, /update/i)
  },
)

test('the end of a turn says how it went, by the first of its rules that holds', opts, async (t) => {
  const failure = (text: string, error: string) =>
    turn(
      [says(text, { error, is_api_error_message: true })],
      result({ is_error: true, terminal_reason: 'api_error', result: text }),
    )
  const unchecked =
    'Auto mode could not check some actions Claude tried, so they did not run: Bash. [auto_mode_unchecked]'
  const denials = [{ tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: {}, auto_mode_unchecked: 'no_verdict' }]
  const outcomes: [rule: string, frames: Frame[], end: TurnEnd][] = [
    [
      'an input refused before it started',
      [state('running'), life('$id', 'refused'), state('idle')],
      { reason: 'error', kind: 'other', detail: 'Claude refused the input without running it.' },
    ],
    [
      "no result but a helper's",
      turn([says('Asked a helper.'), result({ parent_tool_use_id: 'toolu_A' })], null),
      { reason: 'error', kind: 'protocol', detail: 'Claude went idle without a result.' },
    ],
    ['a last step cut short, called an error', turn([], aborted()), { reason: 'error', kind: 'other' }],
    [
      'a last step cut short, called a success',
      turn([], result({ terminal_reason: 'aborted_tools' })),
      { reason: 'error', kind: 'other' },
    ],
    ['a step cut short, then a whole one', turn([aborted()], result({ result: '' })), { reason: 'done' }],
    [
      'not signed in',
      failure('Not logged in · Please run /login', 'authentication_failed'),
      { reason: 'error', kind: 'auth', detail: 'Not logged in · Please run /login' },
    ],
    [
      'the usage limit',
      failure("You've hit your weekly limit · resets Mon 9am", 'rate_limit'),
      { reason: 'error', kind: 'quota' },
    ],
    [
      'the usage limit of older versions',
      failure('Claude AI usage limit reached|1767225600', 'rate_limit'),
      { reason: 'error', kind: 'quota' },
    ],
    [
      'a rate limit',
      failure('API Error: Request rejected (429) · rate limited', 'rate_limit'),
      { reason: 'error', kind: 'provider' },
    ],
    [
      'a model that does not exist',
      failure('The model claude-x does not exist.', 'model_not_found'),
      { reason: 'error', kind: 'config' },
    ],
    [
      'any other failure',
      turn(
        [],
        result({ subtype: 'error_during_execution', is_error: true, result: '', errors: ['Overloaded', 'Gave up'] }),
      ),
      { reason: 'error', kind: 'provider', detail: 'Overloaded; Gave up' },
    ],
    [
      'actions auto mode could not check after a reply',
      turn(
        [says('The build is green.')],
        result({
          is_error: true,
          result: 'The build is green.',
          errors: [unchecked],
          permission_denials: [
            { tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: {}, reason: 'auto_mode_unchecked' },
          ],
        }),
      ),
      { reason: 'done' },
    ],
    [
      'actions auto mode could not check without a reply',
      turn([], result({ is_error: true, result: '', errors: [unchecked], permission_denials: denials })),
      {
        reason: 'error',
        kind: 'provider',
        detail: `Claude's safety check could not review some actions: ${unchecked}`,
      },
    ],
    ['a whole step without a reply', turn([], result({ result: '' })), { reason: 'done' }],
  ]
  const rig = await opened(
    t,
    {},
    outcomes.map(([, frames]) => prompt(frames)),
  )
  for (const [index, [rule, , end]] of outcomes.entries()) {
    rig.session.prompt('Go on.')
    await rig.sink.until('end', index + 1)
    assert.partialDeepStrictEqual(rig.sink.of('turnEnd')[index], end, rule)
  }
  const texts = rig.sink.trace.filter((line) => line.startsWith('text'))
  assert.deepEqual(texts, ['text Asked a helper.', 'text The build is green.'], 'failures are not replies')
  const notices = rig.sink.of('event').filter((event) => event.type === 'notice')
  assert.equal(notices.length, 1, 'only the recovered auto_mode_unchecked turn emits a permission_denied notice')
  assert.equal(notices[0]?.kind, 'permission_denied')
  assert.match(notices[0]?.text ?? '', /auto_mode_unchecked/)
})

test('a sign-in that retrying cannot fix interrupts the turn and ends it as an error', opts, async (t) => {
  const retry = (attempt: number, status: number) =>
    system('api_retry', {
      attempt,
      max_retries: 10,
      retry_delay_ms: 500,
      error_status: status,
      error: 'authentication_failed',
    })
  const started = [state('running'), life('$id', 'queued'), life('$id', 'started')]

  const denied = await prompted(t, [prompt([...started, retry(1, 403)])])
  await denied.sink.until('end')
  assert.deepEqual(denied.sink.trace, ['ready', 'delivered', 'end error/provider'])
  assert.equal(denied.sink.of('turnEnd')[0]?.detail, 'Claude was denied access (HTTP 403).')
  assert.equal(controls(denied, 'interrupt').length, 1)
  assert.partialDeepStrictEqual(controls(denied, 'interrupt')[0]?.request, { cancel_queued: true })

  const signedOut = await prompted(t, [
    prompt([...started, retry(1, 401), retry(2, 401)], 100, [retry(3, 401), retry(4, 401)]),
  ])
  await signedOut.sink.until('end')
  const retried = ['notice provider_retry', 'notice provider_retry']
  assert.deepEqual(signedOut.sink.trace, ['ready', 'delivered', ...retried, 'end error/auth'])
  assert.equal(signedOut.sink.of('turnEnd')[0]?.hint, 'Run claude in a terminal and sign in with /login.')
  assert.equal(controls(signedOut, 'interrupt').length, 1)
  assert.partialDeepStrictEqual(controls(signedOut, 'interrupt')[0]?.request, { cancel_queued: true })
})

test('a sign-in failure outranks a denied access in the same turn', opts, async (t) => {
  const retry = (attempt: number, status: number) =>
    system('api_retry', {
      attempt,
      max_retries: 10,
      retry_delay_ms: 500,
      error_status: status,
      error: 'authentication_failed',
    })
  const started = [state('running'), life('$id', 'queued'), life('$id', 'started')]
  const { sink } = await ended(t, [prompt([...started, retry(1, 403), retry(2, 401), retry(3, 401)])])
  assert.equal(sink.trace.at(-1), 'end error/auth')
  assert.equal(sink.of('turnEnd')[0]?.hint, 'Run claude in a terminal and sign in with /login.')
})

test(
  'a rate limit that only quotes the usage-limit line further down is a provider error, not quota',
  opts,
  async (t) => {
    const quoted = [
      "Upstream responded:\nYou've hit your weekly limit · resets Mon 9am",
      'Upstream responded:\nClaude AI usage limit reached|1767225600',
    ]
    const limited = (text: string) =>
      turn(
        [says(text, { error: 'rate_limit', is_api_error_message: true })],
        result({ is_error: true, terminal_reason: 'api_error', result: text }),
      )
    const rig = await opened(
      t,
      {},
      quoted.map((text) => prompt(limited(text))),
    )
    for (const [index, text] of quoted.entries()) {
      rig.session.prompt('Go on.')
      await rig.sink.until('end', index + 1)
      assert.partialDeepStrictEqual(rig.sink.of('turnEnd')[index], { reason: 'error', kind: 'provider' }, text)
    }
  },
)

test(
  'a structured usage_limit_reached api_error classifies as quota regardless of message wording',
  opts,
  async (t) => {
    const text = 'Plan usage cap reached for this window'
    const cases: [name: string, frames: Frame[]][] = [
      [
        'on the result frame alone',
        turn(
          [],
          result({ is_error: true, terminal_reason: 'api_error', api_error: 'usage_limit_reached', result: text }),
        ),
      ],
      [
        'on the result frame after a rate_limit assistant frame',
        turn(
          [says(text, { error: 'rate_limit', is_api_error_message: true })],
          result({ is_error: true, terminal_reason: 'api_error', api_error: 'usage_limit_reached', result: text }),
        ),
      ],
      [
        'on the error assistant frame',
        turn(
          [says(text, { error: 'rate_limit', api_error: 'usage_limit_reached', is_api_error_message: true })],
          result({ is_error: true, terminal_reason: 'api_error', result: text }),
        ),
      ],
    ]
    const rig = await opened(
      t,
      {},
      cases.map(([, frames]) => prompt(frames)),
    )
    for (const [index, [name]] of cases.entries()) {
      rig.session.prompt('Go on.')
      await rig.sink.until('end', index + 1)
      assert.partialDeepStrictEqual(rig.sink.of('turnEnd')[index], { reason: 'error', kind: 'quota' }, name)
    }
  },
)

test('a denial that only mentions auto_mode_unchecked in a value is not the safety-check failure', opts, async (t) => {
  const denials = [{ tool_name: 'Write', tool_use_id: 'toolu_1', tool_input: { file_path: 'auto_mode_unchecked.log' } }]
  const failed = result({
    is_error: true,
    result: 'Could not write the log.',
    errors: ['Write failed'],
    permission_denials: denials,
  })
  const { sink } = await ended(t, [prompt(turn([], failed))])
  const end = { reason: 'error', kind: 'provider', detail: 'Could not write the log.' }
  assert.partialDeepStrictEqual(sink.of('turnEnd')[0], end)
})

test(
  'deltas preview the reply and the thinking; contiguous text blocks in one assistant frame combine into one event',
  opts,
  async (t) => {
    const thinking = assistant([{ type: 'thinking', thinking: 'Check cancel.', signature: 'sig' }])
    const blocks = [
      { type: 'text', text: 'Part one.' },
      { type: 'text', text: '  ' },
      { type: 'text', text: 'Part two.' },
    ]
    const reply = [thought('Check '), thought('cancel.'), thinking, delta('All '), delta('good.'), says('All good.')]
    const { sink } = await ended(t, [prompt(turn([...reply, assistant(blocks)]))])
    assert.deepEqual(sink.trace, ['ready', 'delivered', 'text All good.', 'text Part one.\n\nPart two.', 'end done'])
    assert.ok(sink.of('progress').some(({ thinking }) => thinking === 'Check cancel.'))
    const previews = new Set(sink.of('progress').flatMap(({ preview }) => preview || []))
    assert.deepEqual([...previews], ['All ', 'All good.'])
  },
)

test(
  'interleaved text and tool_use flushes pre-tool text before tool start, and auto_mode_unchecked without post-tool reply fails as error/provider',
  opts,
  async (t) => {
    const unchecked =
      'Auto mode could not check some actions Claude tried, so they did not run: Bash. [auto_mode_unchecked]'

    // Case 1: single assistant frame interleaving [text, tool_use, text] flushes Intro before tool start.
    const singleFrame = await ended(t, [
      prompt(
        turn([
          assistant([
            { type: 'text', text: 'Intro.' },
            { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'npm test' } },
            { type: 'text', text: 'Outro.' },
          ]),
          returns('toolu_1'),
        ]),
      ),
    ])
    assert.deepEqual(singleFrame.sink.trace, [
      'ready',
      'delivered',
      'text Intro.',
      'tool toolu_1 started',
      'text Outro.',
      'tool toolu_1 completed',
      'end done',
    ])

    // Case 2: across frames, text -> tool_use -> tool_result -> text preserves order.
    const acrossFrames = await ended(t, [
      prompt(
        turn([says('Intro.'), uses('toolu_2', 'Bash', { command: 'npm test' }), returns('toolu_2'), says('Outro.')]),
      ),
    ])
    assert.deepEqual(acrossFrames.sink.trace, [
      'ready',
      'delivered',
      'text Intro.',
      'tool toolu_2 started',
      'tool toolu_2 completed',
      'text Outro.',
      'end done',
    ])

    // Case 3: pre-tool narration + tool failure + auto_mode_unchecked with NO post-tool reply must end as error/provider.
    const noPostToolReply = await ended(t, [
      prompt(
        turn(
          [
            says('I am going to run tests.'),
            uses('toolu_3', 'Bash', { command: 'npm test' }),
            returns('toolu_3', true),
          ],
          result({
            is_error: true,
            subtype: 'success',
            result: '',
            errors: [unchecked],
            permission_denials: [
              { tool_name: 'Bash', tool_use_id: 'toolu_3', tool_input: {}, reason: 'auto_mode_unchecked' },
            ],
          }),
        ),
      ),
    ])
    assert.equal(noPostToolReply.sink.trace.at(-1), 'end error/provider')
    assert.partialDeepStrictEqual(noPostToolReply.sink.of('turnEnd')[0], { reason: 'error', kind: 'provider' })
    assert.notEqual(noPostToolReply.sink.of('turnEnd')[0]?.reason, 'done')
  },
)

test('a tool call ends once under its id, failed if denied or left open at turn end', opts, async (t) => {
  const rig = await prompted(t, [
    prompt([
      state('running'),
      life('$id', 'queued'),
      life('$id', 'started'),
      uses('toolu_1', 'Bash', { command: 'npm test', description: 'Run the tests' }),
      returns('toolu_1', true),
      uses('toolu_2', 'Read', { file_path: 'src/a.ts' }),
      returns('toolu_2'),
      uses('toolu_3', 'Grep', { pattern: 'cancel' }),
      uses('toolu_5', 'Bash', { command: 'git push' }),
      canUse('r-5', 'Bash', { command: 'git push' }, { tool_use_id: 'toolu_5' }),
    ]),
    // A denied call can come back without is_error: the denial alone makes it fail.
    on(answered('r-5'), [returns('toolu_5'), result({ result: '' }), life('$prompt', 'completed'), state('idle')]),
  ])
  await rig.sink.until('end')
  assert.deepEqual(rig.sink.trace, [
    'ready',
    'delivered',
    'tool toolu_1 started',
    'tool toolu_1 failed',
    'tool toolu_2 started',
    'tool toolu_2 completed',
    'tool toolu_3 started',
    'tool toolu_5 started',
    'notice permission_denied',
    'tool toolu_5 failed',
    'tool toolu_3 failed',
    'end done',
  ])
  const details = rig.sink
    .of('event')
    .flatMap((event) => (event.type === 'tool' && event.status === 'started' ? [event.detail] : []))
  assert.deepEqual(details, ['npm test', 'src/a.ts', 'cancel', 'git push'])
})

// Requests

test('readonly and write deny every unexpected request directly and emit notices', opts, async (t) => {
  const outside = { decision_reason: 'Path is outside allowed working directories' }
  const asks = [
    canUse('r-1', 'Read', { file_path: 'C:\\elsewhere\\a.txt' }, outside),
    canUse('r-2', 'AskUserQuestion', QUESTIONS),
  ]
  for (const permission of ['readonly', 'write'] as Permission[]) {
    const rig = await prompted(t, [prompt(turn(asks, result({ result: '' })))], { permission })
    await rig.sink.until('end')
    for (const id of ['r-1', 'r-2']) {
      await rig.sink.until(() => replies(rig, id).length > 0, 1, `the reply to ${id}`)
      assert.deepEqual(replies(rig, id), [success(id, { behavior: 'deny', message: NOBODY, toolUseID: `toolu_${id}` })])
    }
    const told = ['notice permission_denied', 'notice question_skipped']
    assert.deepEqual(rig.sink.trace, ['ready', 'delivered', ...told, 'end done'], permission)
    const [denied, unasked] = rig.sink.of('event').flatMap((event) => (event.type === 'notice' ? [event.text] : []))
    assert.match(denied ?? '', /Read.*Path is outside allowed working directories/)
    assert.ok((unasked ?? '').length > 0)
  }
})

// Notices and usage

test('a fallback model and another permission mode are warnings; the model in use is reported', opts, async (t) => {
  const fallback = (model: string, scope: string) =>
    system('model_refusal_fallback', { original_model: 'claude-opus-5-5', fallback_model: model, scope })
  const { sink } = await ended(t, [
    prompt(
      turn([
        init({ permissionMode: 'acceptEdits' }),
        says('Step one.'),
        result(),
        init({ permissionMode: 'acceptEdits' }),
        fallback('claude-sonnet-5-5', 'session'),
        fallback('claude-haiku-5', 'local'),
        init({ model: 'claude-sonnet-5-5' }),
        init({ model: 'claude-sonnet-5-5', permissionMode: 'plan' }),
      ]),
    ),
  ])
  const warned = ['notice warning', 'text Step one.', 'notice warning', 'notice warning']
  assert.deepEqual(sink.trace, ['ready', 'delivered', ...warned, 'end done'])
  const notices = sink.of('event').flatMap((event) => (event.type === 'notice' ? [event.text] : []))
  assert.equal(notices.length, 3)
  assert.match(notices[0] ?? '', /"acceptEdits".*"default"/)
  assert.match(notices[1] ?? '', /claude-opus-5-5.*claude-sonnet-5-5/)
  assert.match(notices[2] ?? '', /"plan".*"default"/)
  assert.deepEqual(sink.of('settings'), [{ model: 'claude-opus-5-5' }, { model: 'claude-sonnet-5-5' }])
})

test('the usage of a turn is the sum of its own results, told once before its end', opts, async (t) => {
  const usage = (input: number, read: number, created: number, oneHour: number, output: number) => ({
    input_tokens: input,
    cache_read_input_tokens: read,
    cache_creation_input_tokens: created,
    cache_creation: { ephemeral_1h_input_tokens: oneHour, ephemeral_5m_input_tokens: created - oneHour },
    output_tokens: output,
  })
  const steps = [
    says('One.'),
    result({ usage: usage(10, 100, 5, 4, 20) }),
    result({ parent_tool_use_id: 'toolu_A', usage: usage(1000, 1000, 1000, 1000, 1000) }),
    says('Two.'),
  ]
  const rig = await ended(t, [prompt(turn(steps, result({ usage: usage(3, 50, 2, 1, 7) }))), prompt(turn([], null))])
  assert.deepEqual(rig.sink.of('usage'), [
    {
      inputTokens: 170,
      cachedInputTokens: 150,
      cacheWriteInputTokens: 7,
      cacheWrite1hInputTokens: 5,
      outputTokens: 27,
    },
  ])
  const methods = rig.sink.calls.map(([method]) => method)
  assert.ok(methods.indexOf('usage') < methods.indexOf('turnEnd'))
  rig.session.prompt('Again.')
  await rig.sink.until('end', 2)
  assert.equal(rig.sink.of('usage').length, 1, 'a turn without a result tells no usage')
})

test('each turn reports only what it added to the totals of the whole tree of agents', opts, async (t) => {
  const usage = spent(1, 0, 0, 1)
  const rig = await opened(t, {}, [
    prompt(
      turn(
        [
          says('One.'),
          result({ usage, total_cost_usd: 0.125, modelUsage: { opus: tally(10, 100, 20, 5, 0.125, { oneHour: 20 }) } }),
          says('Two.'),
        ],
        result({
          usage,
          total_cost_usd: 0.5,
          modelUsage: {
            opus: tally(20, 300, 50, 15, 0.25, { oneHour: 30 }),
            haiku: tally(100, 0, 0, 40, 0.25),
          },
        }),
      ),
    ),
    prompt(
      turn(
        [],
        result({
          usage,
          total_cost_usd: 0.75,
          modelUsage: {
            opus: tally(25, 700, 60, 20, 0.375, { oneHour: 30 }),
            haiku: tally(100, 0, 0, 40, 0.25),
            sonnet: tally(7, 0, 0, 3, 0.125),
          },
        }),
      ),
    ),
  ])
  await play(rig, 2)
  assert.deepEqual(rig.sink.of('usage'), [
    {
      inputTokens: 470,
      cachedInputTokens: 300,
      cacheWriteInputTokens: 50,
      cacheWrite1hInputTokens: 30,
      outputTokens: 55,
      costUsd: 0.5,
    },
    { inputTokens: 422, cachedInputTokens: 400, cacheWriteInputTokens: 10, outputTokens: 8, costUsd: 0.25 },
  ])
})

test('a resumed session never reports the spend of earlier runs as its own', opts, async (t) => {
  const rig = await opened(t, { resumeId: RESUME }, [
    prompt(
      turn(
        [],
        result({
          usage: spent(10, 200, 30, 5),
          total_cost_usd: 5,
          modelUsage: { opus: tally(9_000, 80_000, 7_000, 600, 5) },
        }),
      ),
    ),
    prompt(
      turn(
        [],
        result({
          usage: spent(1, 0, 0, 1),
          total_cost_usd: 5.25,
          modelUsage: { opus: tally(9_004, 80_300, 7_000, 610, 5.25) },
        }),
      ),
    ),
  ])
  await play(rig, 2)
  assert.deepEqual(rig.sink.of('usage'), [
    { inputTokens: 240, cachedInputTokens: 200, cacheWriteInputTokens: 30, outputTokens: 5 },
    { inputTokens: 304, cachedInputTokens: 300, outputTokens: 10, costUsd: 0.25 },
  ])
})

test('totals that drop to zero and come back are not charged to the turn that brings them back', opts, async (t) => {
  // Every turn says the same of itself as its totals do, so that what it reports does not hang on which one is read.
  const usage = spent(10, 200, 0, 5)
  const own = { inputTokens: 210, cachedInputTokens: 200, outputTokens: 5 }
  const step = (count: number, cost: number) =>
    prompt(
      turn(
        [],
        result({
          usage,
          total_cost_usd: cost,
          modelUsage: { opus: tally(10 * count, 200 * count, 0, 5 * count, cost) },
        }),
      ),
    )
  const crash = prompt(
    turn(
      [],
      result({
        subtype: 'error_during_execution',
        is_error: true,
        result: undefined,
        errors: ['Crashed.'],
        usage,
        total_cost_usd: 0,
        modelUsage: {},
      }),
    ),
  )

  const fresh = await opened(t, {}, [step(1, 1), crash, step(3, 1.5), step(4, 1.75)])
  await play(fresh, 4)
  const [first, crashed, back, after] = fresh.sink.of('usage')
  assert.deepEqual([first, crashed], [{ ...own, costUsd: 1 }, own])
  const { costUsd = 0, ...tokens } = back ?? assert.fail('the turn after the crash reported no usage')
  assert.ok(costUsd <= 0.5, `it added at most 0.5, not ${costUsd}`)
  assert.ok(tokens.inputTokens <= 420, `it added at most 420 tokens, not ${tokens.inputTokens}`)
  assert.deepEqual(after, { ...own, costUsd: 0.25 })

  const resumed = await opened(t, { resumeId: RESUME }, [crash, step(50, 5), step(51, 5.25)])
  await play(resumed, 3)
  assert.deepEqual(resumed.sink.of('usage'), [own, own, { ...own, costUsd: 0.25 }])
})

test('a turn whose cost Claude does not know has none', opts, async (t) => {
  const usage = spent(10, 40, 0, 5)
  for (const more of [
    { modelUsage: { opus: tally(10, 40, 0, 5, 0.5) } },
    {
      total_cost_usd: 0.5,
      modelUsage: { opus: tally(8, 40, 0, 4, 0.5), custom: tally(2, 0, 0, 1, 0, { costBasis: 'unknown' }) },
    },
  ]) {
    const { sink } = await ended(t, [prompt(turn([], result({ usage, ...more })))])
    assert.deepEqual(
      sink.of('usage'),
      [{ inputTokens: 50, cachedInputTokens: 40, outputTokens: 5 }],
      JSON.stringify(more),
    )
  }
})

test('a turn stopped by its own turn or budget limit says so and what to do', opts, async (t) => {
  const limits = ['error_max_turns', 'error_max_budget_usd'].flatMap((subtype) =>
    [true, false].map((is_error) => ({ subtype, is_error, result: undefined, terminal_reason: undefined })),
  )
  const rig = await opened(
    t,
    {},
    limits.map((limit) => prompt(turn([says('Halfway.')], result(limit)))),
  )
  await play(rig, limits.length)
  for (const [index, end] of rig.sink.of('turnEnd').entries()) {
    const which = JSON.stringify(limits[index])
    assert.partialDeepStrictEqual(end, { reason: 'error', kind: 'other' }, which)
    assert.match(end.detail ?? '', /\S/, which)
    assert.match(end.hint ?? '', /\S/, which)
  }
})

test('a usage limit coming close or reached is one warning with its reset time', opts, async (t) => {
  const limit = (status: string, rateLimitType: string, utilization: number) =>
    frame({
      type: 'rate_limit_event',
      rate_limit_info: { status, resetsAt: Date.UTC(2027, 0, 1) / 1000, rateLimitType, utilization },
    })
  const { sink } = await ended(t, [
    prompt(
      turn([
        limit('allowed', 'five_hour', 0.2),
        limit('allowed_warning', 'five_hour', 0.85),
        limit('allowed_warning', 'five_hour', 0.85),
        limit('rejected', 'five_hour', 1),
        limit('rejected', 'five_hour', 1),
        says('Done.'),
      ]),
    ),
  ])
  const [near, reached, ...rest] = warnings(sink)
  assert.match(near ?? '', /2027-01-01T00:00/)
  assert.match(near ?? '', /\b85\s?%/)
  assert.match(reached ?? '', /2027-01-01T00:00/)
  assert.deepEqual(rest, [])
})

test(
  'what Claude tells the person running it comes through as a warning, except plain information',
  opts,
  async (t) => {
    const { sink } = await ended(t, [
      prompt(
        turn([
          system('informational', { content: 'Tip: try plan mode.', level: 'info' }),
          system('informational', { content: 'The hook is slow.', level: 'warning' }),
          system('informational', { content: 'A hook stopped Claude.', level: 'info', prevent_continuation: true }),
          system('session_writes_lost', { error_code: 'ENOSPC', lost: ['transcript'] }),
          system('model_refusal_no_fallback', { original_model: 'claude-opus-5-5', content: 'Opus refused this.' }),
          says('Done.'),
        ]),
      ),
    ])
    const told = warnings(sink)
    assert.equal(told.length, 4, told.join('\n'))
    for (const [index, text] of [
      'The hook is slow.',
      'A hook stopped Claude.',
      'ENOSPC',
      'Opus refused this.',
    ].entries())
      assert.ok(told[index]?.includes(text), `${text} in ${told[index]}`)
  },
)

test('negative or fractional token counts in Claude results never emit invalid usage counts', opts, async (t) => {
  const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
  const rig = await opened(t, {}, [
    prompt(
      turn(
        [says('Negative.')],
        result({
          usage: {
            input_tokens: 10,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: -1,
          },
        }),
      ),
    ),
    prompt(
      turn(
        [says('Fractional.')],
        result({
          usage: {
            input_tokens: 1.5,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: 4,
          },
        }),
      ),
    ),
    prompt(
      turn(
        [says('Valid.')],
        result({
          usage: {
            input_tokens: 20,
            cache_read_input_tokens: 5,
            cache_creation_input_tokens: 0,
            output_tokens: 8,
          },
        }),
      ),
    ),
  ])

  for (const index of [0, 1, 2]) {
    rig.session.prompt('Go on.')
    await rig.sink.until('end', index + 1)
  }
  assert.deepEqual(rig.sink.of('turnEnd'), [{ reason: 'done' }, { reason: 'done' }, { reason: 'done' }])
  for (const usage of rig.sink.of('usage')) {
    assert.ok(isNonNegInt(usage.inputTokens), `invalid inputTokens: ${JSON.stringify(usage)}`)
    assert.ok(isNonNegInt(usage.outputTokens), `invalid outputTokens: ${JSON.stringify(usage)}`)
    if (usage.cachedInputTokens !== undefined) {
      assert.ok(isNonNegInt(usage.cachedInputTokens), `invalid cachedInputTokens: ${JSON.stringify(usage)}`)
    }
  }
  assert.deepEqual(rig.sink.of('usage').at(-1), { inputTokens: 25, cachedInputTokens: 5, outputTokens: 8 })
})

test(
  'replayed prior-turn assistant/result frames before started or with seen uuids do not pollute turn 2',
  opts,
  async (t) => {
    const used = (input: number, output: number) => ({
      input_tokens: input,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: output,
    })

    // Case 1: replayed turn-1 assistant and result arrive after turn 2 prompt write, before turn 2 started,
    // and turn 2 produces no new result -> must end as error/protocol, never done with turn 1's reply/usage.
    const preStarted = await opened(t, {}, [
      prompt(
        turn(
          [says('Turn 1 reply.', { uuid: 'ast-1' })],
          result({ uuid: 'res-1', result: 'Turn 1 reply.', usage: used(100, 20) }),
        ),
      ),
      prompt([
        says('Turn 1 reply.', { uuid: 'ast-1' }),
        result({ uuid: 'res-1', result: 'Turn 1 reply.', usage: used(100, 20) }),
        state('running'),
        life('$id', 'queued'),
        life('$id', 'started'),
        life('$id', 'completed'),
        state('idle'),
      ]),
    ])
    preStarted.session.prompt('Turn 1.')
    await preStarted.sink.until('end', 1)
    const beforeT2 = preStarted.sink.trace.length
    preStarted.session.prompt('Turn 2.')
    await preStarted.sink.until('end', 2)
    assert.deepEqual(preStarted.sink.trace.slice(beforeT2), ['delivered', 'end error/protocol'])
    assert.partialDeepStrictEqual(preStarted.sink.of('turnEnd')[1], { reason: 'error', kind: 'protocol' })
    assert.deepEqual(preStarted.sink.of('usage'), [{ inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 }])

    // Case 2: replayed frames carrying already-seen uuids arrive after turn 2 started, followed by genuine turn-2 frames.
    const seenUuid = await opened(t, {}, [
      prompt(
        turn(
          [says('Turn 1 reply.', { uuid: 'ast-1' })],
          result({ uuid: 'res-1', result: 'Turn 1 reply.', usage: used(100, 20) }),
        ),
      ),
      prompt([
        state('running'),
        life('$id', 'queued'),
        life('$id', 'started'),
        says('Turn 1 reply.', { uuid: 'ast-1' }),
        result({ uuid: 'res-1', result: 'Turn 1 reply.', usage: used(100, 20) }),
        says('Turn 2 real reply.', { uuid: 'ast-2' }),
        result({ uuid: 'res-2', result: 'Turn 2 real reply.', usage: used(40, 10) }),
        life('$id', 'completed'),
        state('idle'),
      ]),
    ])
    seenUuid.session.prompt('Turn 1.')
    await seenUuid.sink.until('end', 1)
    const beforeSeenT2 = seenUuid.sink.trace.length
    seenUuid.session.prompt('Turn 2.')
    await seenUuid.sink.until('end', 2)
    assert.deepEqual(seenUuid.sink.trace.slice(beforeSeenT2), ['delivered', 'text Turn 2 real reply.', 'end done'])
    assert.deepEqual(seenUuid.sink.of('usage'), [
      { inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 },
      { inputTokens: 40, cachedInputTokens: 0, outputTokens: 10 },
    ])

    // Case 3: unowned frames arriving after turn 2 prompt write before started (even with fresh uuids) are ignored.
    const unownedBeforeStart = await opened(t, {}, [
      prompt(turn([says('Turn 1 reply.', { uuid: 'ast-1' })], result({ uuid: 'res-1', usage: used(50, 5) }))),
      prompt([
        says('Late stray before started.', { uuid: 'ast-stray' }),
        result({ uuid: 'res-stray', result: 'Late stray before started.', usage: used(99, 9) }),
        state('running'),
        life('$id', 'started'),
        says('Turn 2 clean reply.', { uuid: 'ast-2' }),
        result({ uuid: 'res-2', result: 'Turn 2 clean reply.', usage: used(12, 3) }),
        life('$id', 'completed'),
        state('idle'),
      ]),
    ])
    unownedBeforeStart.session.prompt('Turn 1.')
    await unownedBeforeStart.sink.until('end', 1)
    const beforeUnownedT2 = unownedBeforeStart.sink.trace.length
    unownedBeforeStart.session.prompt('Turn 2.')
    await unownedBeforeStart.sink.until('end', 2)
    assert.deepEqual(unownedBeforeStart.sink.trace.slice(beforeUnownedT2), [
      'delivered',
      'text Turn 2 clean reply.',
      'end done',
    ])
    assert.deepEqual(unownedBeforeStart.sink.of('usage'), [
      { inputTokens: 50, cachedInputTokens: 0, outputTokens: 5 },
      { inputTokens: 12, cachedInputTokens: 0, outputTokens: 3 },
    ])
  },
)

test(
  'result with api_error usage_limit_reached and auto_mode_unchecked after interim text ends as error/quota, never done',
  opts,
  async (t) => {
    const { sink } = await ended(t, [
      prompt(
        turn(
          [says('Interim progress.')],
          result({
            subtype: 'success',
            is_error: true,
            terminal_reason: 'api_error',
            api_error: 'usage_limit_reached',
            result: 'Usage limit reached.',
            permission_denials: [
              { tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: {}, reason: 'auto_mode_unchecked' },
            ],
          }),
        ),
      ),
    ])
    assert.equal(sink.trace.at(-1), 'end error/quota')
    assert.partialDeepStrictEqual(sink.of('turnEnd')[0], { reason: 'error', kind: 'quota' })
  },
)

test(
  'post-start command_lifecycle cancelled after result(success) ends as error/other, never done',
  opts,
  async (t) => {
    const { sink } = await ended(t, [
      prompt([
        state('running'),
        life('$id', 'started'),
        says('Interim.'),
        result(),
        life('$id', 'cancelled'),
        state('idle'),
      ]),
    ])
    assert.equal(sink.trace.at(-1), 'end error/other')
    assert.partialDeepStrictEqual(sink.of('turnEnd')[0], { reason: 'error', kind: 'other' })
    assert.match(sink.of('turnEnd')[0]?.detail ?? '', /abort|cancel/i)
  },
)

test(
  'idle arriving before command_lifecycle cancelled after result(success) still ends as aborted error, never done',
  opts,
  async (t) => {
    const cases: [name: string, rule: Rule][] = [
      [
        'same chunk',
        prompt([
          state('running'),
          life('$id', 'started'),
          says('Interim.'),
          result({ subtype: 'success', is_error: false }),
          state('idle'),
          life('$id', 'cancelled'),
        ]),
      ],
      [
        'a few ms apart',
        prompt(
          [
            state('running'),
            life('$id', 'started'),
            says('Interim.'),
            result({ subtype: 'success', is_error: false }),
            state('idle'),
          ],
          10,
          [life('$id', 'cancelled')],
        ),
      ],
    ]
    for (const [name, rule] of cases) {
      const { sink } = await ended(t, [rule])
      const end = sink.of('turnEnd')[0]
      assert.equal(sink.trace.at(-1), 'end error/other', name)
      assert.deepEqual(end, { reason: 'error', kind: 'other', detail: 'The turn was aborted.' }, name)
    }
  },
)

test(
  'late command_lifecycle cancelled arriving 120 ms after idle still ends as aborted error, never done',
  opts,
  async (t) => {
    const { sink } = await ended(t, [
      prompt(
        [
          state('running'),
          life('$id', 'started'),
          says('Interim.'),
          result({ subtype: 'success', is_error: false }),
          state('idle'),
        ],
        120,
        [life('$id', 'cancelled')],
      ),
    ])
    const end = sink.of('turnEnd')[0]
    assert.equal(sink.trace.at(-1), 'end error/other')
    assert.deepEqual(end, { reason: 'error', kind: 'other', detail: 'The turn was aborted.' })
  },
)

test(
  'concrete quota error result followed by command_lifecycle cancelled preserves error/quota regardless of idle order',
  opts,
  async (t) => {
    const detail = "You've hit your 5-hour limit · resets 10:20pm (America/Los_Angeles)"
    const body = [
      state('running'),
      life('$id', 'queued'),
      life('$id', 'started'),
      says(detail, { error: 'rate_limit', api_error: 'usage_limit_reached', is_api_error_message: true }),
      result({
        subtype: 'success',
        is_error: true,
        terminal_reason: 'api_error',
        api_error: 'usage_limit_reached',
        result: detail,
      }),
    ]
    const cases: [name: string, tail: Frame[]][] = [
      ['cancelled before idle', [life('$id', 'cancelled'), state('idle')]],
      ['idle before cancelled', [state('idle'), life('$id', 'cancelled')]],
    ]
    for (const [name, tail] of cases) {
      const { sink } = await ended(t, [prompt([...body, ...tail])])
      assert.deepEqual(sink.trace, ['ready', 'delivered', 'end error/quota'], name)
      assert.deepEqual(sink.of('turnEnd')[0], { reason: 'error', kind: 'quota', detail }, name)
    }
  },
)

test(
  'non-quota api_error result followed by command_lifecycle cancelled preserves error/provider and detail',
  opts,
  async (t) => {
    const { sink } = await ended(t, [
      prompt([
        state('running'),
        life('$id', 'queued'),
        life('$id', 'started'),
        result({ is_error: true, terminal_reason: 'api_error', result: 'Overloaded' }),
        life('$id', 'cancelled'),
        state('idle'),
      ]),
    ])
    assert.equal(sink.trace.at(-1), 'end error/provider')
    assert.deepEqual(sink.of('turnEnd')[0], { reason: 'error', kind: 'provider', detail: 'Overloaded' })
  },
)

test(
  'aborted or empty-detail error result followed by command_lifecycle cancelled still ends as aborted',
  opts,
  async (t) => {
    const cases: [name: string, frame: Frame][] = [
      ['aborted_streaming', aborted('aborted_streaming')],
      ['empty-detail error', result({ is_error: true, terminal_reason: undefined, result: '' })],
    ]
    for (const [name, endFrame] of cases) {
      const { sink } = await ended(t, [
        prompt([
          state('running'),
          life('$id', 'queued'),
          life('$id', 'started'),
          endFrame,
          life('$id', 'cancelled'),
          state('idle'),
        ]),
      ])
      assert.deepEqual(sink.of('turnEnd')[0], { reason: 'error', kind: 'other', detail: 'The turn was aborted.' }, name)
      assert.equal(sink.trace.at(-1), 'end error/other', name)
    }
  },
)

test(
  'turn 2 omitting session_state_changed running completes cleanly on terminal command_lifecycle after idle',
  opts,
  async (t) => {
    const doneRig = await opened(t, {}, [
      prompt(turn([says('One.')])),
      prompt([
        life('$id', 'started'),
        says('Two.'),
        result({ subtype: 'success', is_error: false }),
        state('idle'),
        life('$id', 'completed'),
      ]),
    ])
    doneRig.session.prompt('Turn 1.')
    await doneRig.sink.until('end', 1)
    doneRig.session.prompt('Turn 2.')
    await doneRig.sink.until('end', 2)
    assert.deepEqual(doneRig.sink.trace, [
      'ready',
      'delivered',
      'text One.',
      'end done',
      'delivered',
      'text Two.',
      'end done',
    ])
    assert.deepEqual(doneRig.sink.of('turnEnd')[1], { reason: 'done' })

    const cancelledRig = await opened(t, {}, [
      prompt(turn([says('One.')])),
      prompt([
        life('$id', 'started'),
        says('Two.'),
        result({ subtype: 'success', is_error: false }),
        state('idle'),
        life('$id', 'cancelled'),
      ]),
    ])
    cancelledRig.session.prompt('Turn 1.')
    await cancelledRig.sink.until('end', 1)
    cancelledRig.session.prompt('Turn 2.')
    await cancelledRig.sink.until('end', 2)
    assert.equal(cancelledRig.sink.trace.at(-1), 'end error/other')
    assert.deepEqual(cancelledRig.sink.of('turnEnd')[1], {
      reason: 'error',
      kind: 'other',
      detail: 'The turn was aborted.',
    })
  },
)

test(
  'partial text_delta without an assistant text block uses result.result when non-empty and emits no text when empty',
  opts,
  async (t) => {
    const withResult = await ended(t, [prompt(turn([delta('Part')], result({ result: 'Part one and part two.' })))])
    const emitted = withResult.sink.of('event').flatMap((event) => (event.type === 'text' ? [event.text] : []))
    assert.deepEqual(emitted, ['Part one and part two.'])
    assert.deepEqual(withResult.sink.trace, ['ready', 'delivered', 'text Part one and part two.', 'end done'])

    const emptyResult = await ended(t, [prompt(turn([delta('Part')], result({ result: '' })))])
    const emptyEmitted = emptyResult.sink.of('event').flatMap((event) => (event.type === 'text' ? [event.text] : []))
    assert.deepEqual(emptyEmitted, [])
    assert.deepEqual(emptyResult.sink.trace, ['ready', 'delivered', 'end done'])
  },
)

test(
  'pre-turn settings rejection marks dirty only when session state could not be rolled back or verified',
  opts,
  async (t) => {
    // Rejected set_model before any state changed: unsent without dirty.
    const rejected = await opened(t, {}, [
      on(control('set_model', { model: 'bad-model' }), [
        no("Model 'bad-model' not found", { error_code: 'not_found' }),
      ]),
    ])
    rejected.session.prompt('Review.', { model: 'bad-model' })
    await rejected.sink.until('end')
    const rejectedEnd = rejected.sink.of('turnEnd')[0] as (TurnEnd & { dirty?: true }) | undefined
    assert.partialDeepStrictEqual(rejectedEnd, { reason: 'error', kind: 'config', unsent: true })
    assert.equal(rejectedEnd?.dirty, undefined)
    assert.deepEqual(users(rejected), [])

    // set_model succeeded, apply_flag_settings failed, and set_model rollback failed: unsent + dirty.
    const rollbackFailed = await opened(t, {}, [
      prompt(turn([init({ model: 'claude-sonnet-4-6' }), says('First.')])),
      on(control('set_model', { model: 'other-model' }), [ok()]),
      on(control('apply_flag_settings', { settings: { effortLevel: 'bogus' } }), [no('Unknown effort level: bogus')]),
      on(control('set_model', { model: 'claude-sonnet-4-6' }), [no('Rollback failed')]),
    ])
    rollbackFailed.session.prompt('First.')
    await rollbackFailed.sink.until('end', 1)
    rollbackFailed.session.prompt('Second.', { model: 'other-model', effort: 'bogus' })
    await rollbackFailed.sink.until('end', 2)
    assert.partialDeepStrictEqual(rollbackFailed.sink.of('turnEnd')[1], {
      reason: 'error',
      kind: 'config',
      unsent: true,
      dirty: true,
    })
    assert.equal(users(rollbackFailed).length, 1)

    // apply_flag_settings succeeded, then get_settings failed: unsent + dirty.
    const verifyFailed = await opened(t, {}, [
      on(control('apply_flag_settings', { settings: { effortLevel: 'max' } }), [ok()]),
      on(control('get_settings'), [no('Settings unavailable')]),
    ])
    verifyFailed.session.prompt('Review.', { effort: 'max' })
    await verifyFailed.sink.until('end')
    assert.partialDeepStrictEqual(verifyFailed.sink.of('turnEnd')[0], {
      reason: 'error',
      unsent: true,
      dirty: true,
    })
    assert.deepEqual(users(verifyFailed), [])
  },
)

test(
  'result text is emitted as the final text event when no post-tool assistant text frame follows a tool call',
  opts,
  async (t) => {
    const { sink } = await ended(t, [
      prompt(
        turn(
          [says('Checking.'), uses('t1', 'Bash', { command: 'echo ok' }), returns('t1')],
          result({ result: 'Final answer.' }),
        ),
      ),
    ])
    const texts = sink.of('event').flatMap((event) => (event.type === 'text' ? [event.text] : []))
    assert.equal(texts.at(-1), 'Final answer.')
    assert.deepEqual(sink.trace, [
      'ready',
      'delivered',
      'text Checking.',
      'tool t1 started',
      'tool t1 completed',
      'text Final answer.',
      'end done',
    ])
    assert.deepEqual(sink.of('turnEnd'), [{ reason: 'done' }])
  },
)

test(
  'mid-turn text before aborted() uses recovered result text, fails error/other on empty result, and fails error/provider on auto_mode_unchecked without post-abort text',
  opts,
  async (t) => {
    const unchecked =
      'Auto mode could not check some actions Claude tried, so they did not run: Bash. [auto_mode_unchecked]'

    const recovered = await ended(t, [prompt(turn([says('UNFINISHED'), aborted()], result({ result: 'REAL FINAL' })))])
    const recoveredTexts = recovered.sink.of('event').flatMap((event) => (event.type === 'text' ? [event.text] : []))
    assert.equal(recoveredTexts.at(-1), 'REAL FINAL')
    assert.deepEqual(recovered.sink.of('turnEnd'), [{ reason: 'done' }])

    const emptyRecovered = await ended(t, [prompt(turn([says('UNFINISHED'), aborted()], result({ result: '' })))])
    const emptyEnd = emptyRecovered.sink.of('turnEnd')[0]
    assert.equal(emptyRecovered.sink.trace.at(-1), 'end error/other')
    assert.partialDeepStrictEqual(emptyEnd, { reason: 'error', kind: 'other' })
    assert.notEqual(emptyEnd?.reason, 'done')

    const uncheckedRecovered = await ended(t, [
      prompt(
        turn(
          [says('UNFINISHED'), aborted()],
          result({
            is_error: true,
            subtype: 'success',
            result: '',
            errors: [unchecked],
            permission_denials: [
              { tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: {}, reason: 'auto_mode_unchecked' },
            ],
          }),
        ),
      ),
    ])
    const uncheckedEnd = uncheckedRecovered.sink.of('turnEnd')[0]
    assert.equal(uncheckedRecovered.sink.trace.at(-1), 'end error/provider')
    assert.partialDeepStrictEqual(uncheckedEnd, { reason: 'error', kind: 'provider' })
    assert.notEqual(uncheckedEnd?.reason, 'done')
  },
)

test(
  'post-start command_lifecycle terminal state failed or unknown expired after result(success) ends error/protocol, never done',
  opts,
  async (t) => {
    for (const terminal of ['failed', 'expired']) {
      const { sink } = await ended(t, [
        prompt([
          state('running'),
          life('$id', 'started'),
          says('Interim.'),
          result({ subtype: 'success', is_error: false }),
          life('$id', terminal),
          state('idle'),
        ]),
      ])
      const end = sink.of('turnEnd')[0]
      assert.equal(sink.trace.at(-1), 'end error/protocol', terminal)
      assert.partialDeepStrictEqual(end, { reason: 'error', kind: 'protocol' }, terminal)
      assert.notEqual(end?.reason, 'done', terminal)
    }
  },
)

// The end of a session

test('closing a turn interrupts it and stays silent afterwards', opts, async (t) => {
  const cancelled = [returns('toolu_1', true), aborted('aborted_tools'), life('$prompt', 'cancelled')]
  const rig = await prompted(t, [
    on(control('interrupt'), [ok({ still_queued: [], cancelled: [] }), ...cancelled, state('idle')]),
    prompt([
      state('running'),
      life('$id', 'queued'),
      life('$id', 'started'),
      uses('toolu_1', 'Bash', { command: 'sleep 100' }),
    ]),
  ])
  await rig.sink.until('tool toolu_1 started')
  const asked = performance.now()
  assert.deepEqual(await rig.close(), { cleanup: 'confirmed' })
  assert.ok(performance.now() - asked < 4_000, 'it does not sit out the grace period')
  assert.equal(controls(rig, 'interrupt').length, 1)
  assert.partialDeepStrictEqual(controls(rig, 'interrupt')[0]?.request, { cancel_queued: true })
  assert.ok(!rig.sink.trace.some((line) => line.startsWith('end')), 'no end once close() began')
  const calls = rig.sink.calls.length
  await delay(300)
  assert.equal(rig.sink.calls.length, calls, 'the sink stays silent once close() resolved')
})

test('closing a turn still reports usage carried by its cancelled result', opts, async (t) => {
  const used = {
    input_tokens: 120,
    cache_read_input_tokens: 300,
    cache_creation_input_tokens: 50,
    output_tokens: 45,
  }
  const cancelled = [
    result({ subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming', usage: used }),
    life('$prompt', 'cancelled'),
    state('idle'),
  ]
  const rig = await prompted(t, [
    on(control('interrupt'), [ok({ still_queued: [], cancelled: [] }), ...cancelled]),
    prompt([state('running'), life('$id', 'queued'), life('$id', 'started'), delta('Working')]),
  ])
  await rig.sink.until(() => rig.sink.of('progress').some(({ preview }) => preview === 'Working'))
  assert.deepEqual(await rig.close(), { cleanup: 'confirmed' })
  assert.deepEqual(rig.sink.of('usage'), [
    { inputTokens: 470, cachedInputTokens: 300, cacheWriteInputTokens: 50, outputTokens: 45 },
  ])
  assert.equal(rig.sink.of('turnEnd').length, 0)
})

test('close() publishes what Claude wrote before it exited', opts, async (t) => {
  const rig = await prompted(t, [
    {
      ...on(control('interrupt'), [ok({ still_queued: [], cancelled: [] }), says('Stopped before the tests.')]),
      exit: 0,
    },
    prompt([state('running'), life('$id', 'queued'), life('$id', 'started'), says('Working.')]),
  ])
  await rig.sink.until('text Working.')
  await rig.close()
  assert.deepEqual(rig.sink.trace, ['ready', 'delivered', 'text Working.', 'text Stopped before the tests.'])
})

test('disconnecting mid-turn fails any open tool before reporting closed', opts, async (t) => {
  const rig = await prompted(t, [
    {
      ...prompt(
        [
          state('running'),
          life('$id', 'queued'),
          life('$id', 'started'),
          uses('toolu_open', 'Bash', { command: 'npm test' }),
        ],
        50,
      ),
      exit: 1,
    },
  ])
  await rig.sink.until('closed')
  assert.deepEqual(rig.sink.trace, [
    'ready',
    'delivered',
    'tool toolu_open started',
    'tool toolu_open failed',
    'closed crashed',
  ])
})

test('close() with an open tool whose turn does not finish fails that tool exactly once', opts, async (t) => {
  const rig = await prompted(t, [
    {
      ...on(control('interrupt'), [ok({ still_queued: [], cancelled: [] })]),
      exit: 0,
    },
    prompt([
      state('running'),
      life('$id', 'queued'),
      life('$id', 'started'),
      uses('toolu_open', 'Bash', { command: 'sleep 100' }),
    ]),
  ])
  await rig.sink.until('tool toolu_open started')
  await rig.close()
  assert.deepEqual(rig.sink.trace, ['ready', 'delivered', 'tool toolu_open started', 'tool toolu_open failed'])
  const failedEvents = rig.sink
    .of('event')
    .filter((event) => event.type === 'tool' && event.key === 'toolu_open' && event.status === 'failed')
  assert.equal(failedEvents.length, 1)
})

// Frames that are not this turn's

test("what Claude's own subagents do shows only as signs of life", opts, async (t) => {
  const helper = 'toolu_A'
  const frames = turn([
    uses(helper, 'Agent', { description: 'Survey the tests', prompt: 'List the test files.' }),
    delta('sub', helper),
    says('Sub reply.', { parent_tool_use_id: helper }),
    uses('toolu_S', 'Bash', { command: 'ls' }, helper),
    returns('toolu_S', false, helper),
    system('api_retry', {
      attempt: 1,
      max_retries: 10,
      error_status: 529,
      error: 'overloaded',
      parent_tool_use_id: helper,
    }),
    result({ parent_tool_use_id: helper, is_error: true, result: 'Failed.' }),
    returns(helper),
    says('Main reply.'),
  ])
  const { sink } = await ended(t, [prompt(frames)])
  const own = ['tool toolu_A started', 'tool toolu_A completed', 'text Main reply.']
  assert.deepEqual(sink.trace, ['ready', 'delivered', ...own, 'end done'])
  assert.ok(!sink.of('progress').some(({ preview }) => preview?.includes('sub')))
  const taken = takenAfter(sink, (call) => call[0] === 'delivered')
  assert.ok(taken >= frames.length, `every frame is a sign of life: ${taken} of ${frames.length}`)
})

test('an API key the user rejected in Claude is not passed to it', opts, async (t) => {
  const key = ' sk-ant-api03-test-0123456789abcdefghijKLMN '
  const suffix = key.trim().slice(-20)
  const file = join(config, '.claude.json')
  process.env.ANTHROPIC_API_KEY = key
  t.after(() => {
    delete process.env.ANTHROPIC_API_KEY
    rmSync(file, { force: true })
  })
  for (const [responses, passed] of [
    [{ rejected: [suffix], approved: [] }, undefined],
    [{ rejected: [suffix], approved: [suffix] }, key],
    [undefined, key],
  ] as const) {
    if (responses) writeFileSync(file, JSON.stringify({ customApiKeyResponses: responses }))
    else rmSync(file, { force: true })
    const { sink, launch } = await opened(t)
    assert.deepEqual(sink.trace, ['ready'])
    assert.equal(launch()?.env.ANTHROPIC_API_KEY, passed, JSON.stringify(responses))
  }
})

test('a Claude Code that cannot track or withdraw queued input is closed as config', opts, async (t) => {
  for (const capabilities of [['msg_lifecycle_v1'], ['interrupt_cancel_queued_v1'], undefined]) {
    const { sink } = await prompted(t, [prompt(turn([init({ capabilities }), says('Hello.')]))])
    await sink.until('closed')
    assert.deepEqual(sink.trace, ['ready', 'delivered', 'closed config'], JSON.stringify(capabilities))
    assert.equal(sink.of('closed')[0]?.message, TOO_OLD)
  }
})

test(
  'an explicit claude-* model rejects substituted models pre-prompt while accepting date-stamped snapshots',
  opts,
  async (t) => {
    const requested = 'claude-opus-4-6'
    const substituted = await opened(t, {}, [
      on(control('set_model', { model: requested }), [ok()]),
      on(control('get_settings'), [ok({ applied: { model: 'claude-haiku-4-5' } })]),
    ])
    substituted.session.prompt('Review the diff.', { model: requested })
    await substituted.sink.until('end')
    assert.deepEqual(substituted.sink.trace, ['ready', 'delivered', 'end error/config'])
    assert.partialDeepStrictEqual(substituted.sink.of('turnEnd')[0], {
      reason: 'error',
      kind: 'config',
      detail: 'Prompt was not sent. Claude runs claude-haiku-4-5 instead of claude-opus-4-6.',
    })
    assert.deepEqual(users(substituted), [])

    const snapshot = 'claude-opus-4-6-20261101'
    const accepted = await opened(t, {}, [
      on(control('set_model', { model: requested }), [ok()]),
      on(control('get_settings'), [ok({ applied: { model: snapshot } })]),
      prompt(turn([], result({ result: '' }))),
    ])
    accepted.session.prompt('Review the diff.', { model: requested })
    await accepted.sink.until('end')
    assert.deepEqual(accepted.sink.trace, ['ready', 'delivered', 'end done'])
    assert.deepEqual(Object.assign({}, ...accepted.sink.of('settings')), { model: snapshot })
    assert.equal(users(accepted).length, 1)
  },
)

test(
  'model matching strips [1m] context suffix and matches alias names by hyphen token, not raw substring',
  opts,
  async (t) => {
    const context = await opened(t, {}, [
      on(control('set_model', { model: 'claude-opus-5-6[1m]' }), [ok()]),
      on(control('get_settings'), [ok({ applied: { model: 'claude-opus-5-6' } })]),
      prompt(turn([], result({ result: '' }))),
    ])
    context.session.prompt('Review the diff.', { model: 'claude-opus-5-6[1m]' })
    await context.sink.until('end')
    assert.deepEqual(context.sink.trace, ['ready', 'delivered', 'end done'])
    assert.deepEqual(Object.assign({}, ...context.sink.of('settings')), { model: 'claude-opus-5-6' })
    assert.equal(users(context).length, 1)

    const token = await opened(t, {}, [
      on(control('set_model', { model: 'fable' }), [ok()]),
      on(control('get_settings'), [ok({ applied: { model: 'claude-fable-5-2' } })]),
      prompt(turn([], result({ result: '' }))),
    ])
    token.session.prompt('Review the diff.', { model: 'fable' })
    await token.sink.until('end')
    assert.deepEqual(token.sink.trace, ['ready', 'delivered', 'end done'])
    assert.deepEqual(Object.assign({}, ...token.sink.of('settings')), { model: 'claude-fable-5-2' })
    assert.equal(users(token).length, 1)

    const substring = await opened(t, {}, [
      on(control('set_model', { model: 'opus' }), [ok()]),
      on(control('get_settings'), [ok({ applied: { model: 'claude-sonnet-4-6-octopus' } })]),
    ])
    substring.session.prompt('Review the diff.', { model: 'opus' })
    await substring.sink.until('end')
    assert.deepEqual(substring.sink.trace, ['ready', 'delivered', 'end error/config'])
    assert.partialDeepStrictEqual(substring.sink.of('turnEnd')[0], {
      reason: 'error',
      kind: 'config',
      unsent: true,
      detail: 'Prompt was not sent. Claude runs claude-sonnet-4-6-octopus instead of opus.',
    })
    assert.deepEqual(users(substring), [])
  },
)

test(
  'C1/O1/O3: Claude passes repeatable --add-dir, reports context fill and compact_boundary, and emits non-ambient subagent notices',
  opts,
  async (t) => {
    const dirA = '/workspace/extra-a'
    const dirB = '/workspace/extra-b'
    const ambientStarted = frame({
      type: 'system',
      subtype: 'task_started',
      ambient: true,
      description: 'Ambient indexing',
    })
    const ambientProgress = frame({ type: 'system', subtype: 'task_progress', ambient: true })
    const ambientDone = frame({
      type: 'system',
      subtype: 'task_notification',
      ambient: true,
      status: 'completed',
      summary: 'Ambient finished',
    })
    const realStarted = frame({
      type: 'system',
      subtype: 'task_started',
      description: 'Audit auth module',
    })
    const realProgress = frame({ type: 'system', subtype: 'task_progress' })
    const realDone = frame({
      type: 'system',
      subtype: 'task_notification',
      status: 'completed',
      summary: 'Found 1 bug',
    })
    const compacted = frame({ type: 'system', subtype: 'compact_boundary' })
    const assistantWithUsage = frame({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Done.' }],
        usage: spent(12_000, 30_000, 3_000, 500),
      },
    })
    const doneResult = result({
      modelUsage: {
        'claude-opus-5-6': { ...tally(12_000, 30_000, 3_000, 500, 0.25), contextWindow: 200_000 },
      },
    })

    const rig = await ended(
      t,
      [
        prompt(
          turn(
            [
              ambientStarted,
              ambientProgress,
              ambientDone,
              realStarted,
              realProgress,
              realDone,
              compacted,
              assistantWithUsage,
            ],
            doneResult,
          ),
        ),
      ],
      { addDirs: [dirA, dirB] },
    )

    const args = rig.launch()?.args ?? []
    const added: string[] = []
    for (let i = 0; i < args.length; i++) if (args[i] === '--add-dir' && args[i + 1]) added.push(args[i + 1] as string)
    assert.deepEqual(added, [dirA, dirB])

    assert.deepEqual(rig.sink.of('context'), [{ used: 45_500, size: 200_000 }])
    const notices = rig.sink
      .of('event')
      .filter((ev) => ev.type === 'notice')
      .map((ev) => ({ kind: ev.kind, text: ev.text }))
    assert.deepEqual(notices, [
      { kind: 'subagent', text: 'Subagent started: Audit auth module' },
      { kind: 'subagent', text: 'Subagent completed: Found 1 bug' },
      { kind: 'compacted', text: 'Claude compacted the conversation context.' },
    ])
    assert.equal(
      rig.sink.of('progress').some((p) => p.active === true),
      true,
      'non-ambient task_progress must emit active: true progress',
    )

    // Ambient-only task_* frames must emit neither notices nor progress calls.
    const ambientOnly = await ended(t, [prompt(turn([ambientStarted, ambientProgress, ambientDone, says('Clean.')]))])
    assert.equal(
      ambientOnly.sink.of('event').some((ev) => ev.type === 'notice'),
      false,
    )
    assert.equal(
      ambientOnly.sink.of('progress').some((p) => p.active === true),
      false,
    )
  },
)

// ── The script ──────────────────────────────────────────────────────────────

interface Setup extends Partial<OpenOptions> {
  /** What initialize says of the account. */
  account?: object
  /** The permission mode Claude says it runs in, when not the one it was started in. */
  mode?: string
  /** A CLI that prints `stderr` and exits with 1 when its arguments include `when`, and is the scripted one otherwise. */
  fails?: { stderr: string; when: string }
}

/** What the CLI received: the frames the adapter wrote, and the first line of each later launch. */
interface Wire {
  type?: string
  uuid?: string
  message?: { content?: string | { type?: string; text?: string }[] }
  request?: { subtype?: string; [key: string]: unknown }
  response?: { request_id?: string }
  args?: string[]
}

/** Opens a session. `rules` come before those of an ordinary handshake. */
function start(t: TestContext, setup: Setup = {}, rules: Rule[] = []): Rig {
  const { account = SIGNED_IN, mode, fails, ...options } = setup
  const reported = mode ?? MODE[options.permission ?? 'readonly']
  const handshake = [
    on(control('initialize'), [ok({ account, current_permission_mode: reported })]),
    // For a turn that a test leaves open.
    on(control('interrupt'), [
      ok({ still_queued: [], cancelled: [] }),
      aborted(),
      life('$prompt', 'cancelled'),
      state('idle'),
    ]),
  ]
  const env = ['CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS', 'ANTHROPIC_API_KEY']
  const create = fails ? failing(fails) : claude.create
  return open(t, create, { rules: [...rules, ...handshake], env }, { webSearch: true, ...options })
}

/** The same, once the handshake has come to its end, good or bad. */
async function opened(t: TestContext, setup?: Setup, rules?: Rule[]): Promise<Rig> {
  const rig = start(t, setup, rules)
  await rig.sink.until(() => rig.sink.trace.length > 0)
  return rig
}
/** The same, with a prompt written. */
async function prompted(t: TestContext, rules: Rule[], setup?: Setup): Promise<Rig> {
  const rig = await opened(t, setup, rules)
  rig.session.prompt('Review the diff.')
  return rig
}
/** The same, after its turn. */
async function ended(t: TestContext, rules: Rule[], setup?: Setup): Promise<Rig> {
  const rig = await prompted(t, rules, setup)
  await rig.sink.until('end')
  return rig
}

/** Sends `count` prompts, each after the turn before it. */
async function play(rig: Rig, count: number): Promise<void> {
  for (let index = 1; index <= count; index++) {
    rig.session.prompt('Go on.')
    await rig.sink.until('end', index)
  }
}

/** The scripted CLI behind a stand-in, so that it can fail on stderr as Claude Code does before the handshake. */
function failing({ stderr, when }: { stderr: string; when: string }): (command: Command) => Agent {
  const code = [
    'const [cli, script, ...args] = process.argv.slice(1)',
    `if (args.includes(${JSON.stringify(when)})) {`,
    "  const fs = require('node:fs')",
    "  fs.appendFileSync(JSON.parse(fs.readFileSync(script, 'utf8')).log, JSON.stringify({ args }) + '\\n')",
    `  process.stderr.write(${JSON.stringify(`${stderr}\n`)})`,
    '  process.exitCode = 1',
    "} else import(require('node:url').pathToFileURL(cli).href)",
  ].join('\n')
  return (command) => claude.create({ file: command.file, args: ['-e', code, ...command.args] })
}

/** What the next prompt gets from Claude; `$prompt` is its uuid afterwards. */
function prompt(...write: NonNullable<Rule['write']>): Rule {
  return { ...on(user(), ...write), as: 'prompt' }
}
/** Claude's whole turn for the input the rule took, in one chunk. `end: null` leaves its result out. */
function turn(frames: Frame[] = [], end: Frame | null = result()): Frame[] {
  const opening = [state('running'), life('$id', 'queued'), life('$id', 'started')]
  return [...opening, ...frames, ...(end ? [end] : []), life('$id', 'completed'), state('idle')]
}

// What the adapter writes, as patterns, and what Claude writes.
function frame(value: object): Frame {
  return value as Frame
}
function control(subtype: string, more: object = {}): Frame {
  return frame({ type: 'control_request', request: { subtype, ...more } })
}
function user(more: object = {}): Frame {
  return frame({ type: 'user', ...more })
}
function answered(id: string): Frame {
  return frame({ type: 'control_response', response: { request_id: id } })
}
function ok(response: object = {}): Frame {
  return frame({ type: 'control_response', response: { subtype: 'success', request_id: '$id', response } })
}
function no(error: string, more: object = {}): Frame {
  return frame({ type: 'control_response', response: { subtype: 'error', request_id: '$id', error, ...more } })
}
function system(subtype: string, more: object = {}): Frame {
  return frame({ type: 'system', subtype, ...more })
}
function state(value: string): Frame {
  return system('session_state_changed', { state: value })
}
function life(uuid: string, value: string): Frame {
  return frame({ type: 'command_lifecycle', command_uuid: uuid, state: value })
}
function init(more: object = {}): Frame {
  const tools = ['Bash', 'Read', 'Edit', 'Grep', 'Glob']
  return system('init', {
    model: 'claude-opus-5-5',
    permissionMode: 'default',
    capabilities: CAPABILITIES,
    tools,
    ...more,
  })
}
function stream(event: object, parent: string | null = null): Frame {
  return frame({ type: 'stream_event', event, parent_tool_use_id: parent })
}
function delta(text: string, parent: string | null = null): Frame {
  return stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }, parent)
}
function thought(thinking: string): Frame {
  return stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking } })
}
function assistant(content: object[], more: object = {}): Frame {
  const message = { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content }
  return frame({ type: 'assistant', message, parent_tool_use_id: null, ...more })
}
function says(text: string, more: object = {}): Frame {
  return assistant([{ type: 'text', text }], more)
}
function uses(id: string, name: string, input: object, parent: string | null = null): Frame {
  return assistant([{ type: 'tool_use', id, name, input }], { parent_tool_use_id: parent })
}
function returns(id: string, isError = false, parent: string | null = null): Frame {
  const content = [{ type: 'tool_result', tool_use_id: id, content: 'output', is_error: isError }]
  return frame({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: parent })
}
function result(more: object = {}): Frame {
  const base = { type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', result: 'Done.' }
  return frame({ ...base, usage: USAGE, permission_denials: [], ...more })
}
/** What a result says of its own tokens. */
function spent(input: number, read: number, created: number, output: number): object {
  return {
    input_tokens: input,
    cache_read_input_tokens: read,
    cache_creation_input_tokens: created,
    output_tokens: output,
  }
}
/** What `modelUsage` says of one model since the conversation began. */
function tally(
  inputTokens: number,
  cacheReadInputTokens: number,
  cacheCreationInputTokens: number,
  outputTokens: number,
  costUSD: number,
  { oneHour, costBasis }: { oneHour?: number; costBasis?: string } = {},
): object {
  const counts = { inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens, costUSD, costBasis }
  return { ...counts, cacheCreationEphemeral1hInputTokens: oneHour }
}
/** The real shape of a step cut short. */
function aborted(reason = 'aborted_streaming'): Frame {
  const errors = ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null']
  return result({
    subtype: 'error_during_execution',
    is_error: true,
    terminal_reason: reason,
    result: undefined,
    errors,
  })
}
function canUse(id: string, tool: string, input: object, more: object = {}): Frame {
  const request = { subtype: 'can_use_tool', tool_name: tool, input, tool_use_id: `toolu_${id}`, ...more }
  return frame({ type: 'control_request', request_id: id, request })
}
function success(id: string, response: object): object {
  return { type: 'control_response', response: { subtype: 'success', request_id: id, response } }
}

// Reading what the sink and the CLI got.
function warnings(sink: Rig['sink']): string[] {
  return sink.of('event').flatMap((event) => (event.type === 'notice' && event.kind === 'warning' ? [event.text] : []))
}
function received(rig: Rig): Wire[] {
  return rig.frames() as unknown as Wire[]
}
function controls(rig: Rig, subtype?: string): Wire[] {
  return received(rig).filter(
    (each) => each.type === 'control_request' && (!subtype || each.request?.subtype === subtype),
  )
}
function users(rig: Rig): Wire[] {
  return received(rig).filter(({ type }) => type === 'user')
}
function replies(rig: Rig, id: string): Wire[] {
  return received(rig).filter((each) => each.type === 'control_response' && each.response?.request_id === id)
}
function textOf(each: Wire | undefined): string | undefined {
  const content = each?.message?.content
  return typeof content === 'string' ? content : content?.find(({ type }) => type === 'text')?.text
}
/** The command line as flags and their values, `true` for a flag without one. */
function flags(args: string[]): Record<string, string | true> {
  const found = args.flatMap((arg, index): [string, string | true][] => {
    const next = args[index + 1]
    return arg.startsWith('-') ? [[arg, next !== undefined && !next.startsWith('-') ? next : true]] : []
  })
  assert.equal(new Set(found.map(([flag]) => flag)).size, found.length, `a flag given twice: ${args.join(' ')}`)
  return Object.fromEntries(found)
}
/** How many frames the adapter has taken since the first call that `since` picks. */
function takenAfter(sink: Rig['sink'], since: (call: Rig['sink']['calls'][number]) => boolean): number {
  const from = sink.calls.findIndex(since)
  return from < 0 ? 0 : sink.calls.slice(from).filter(([method]) => method === 'progress').length
}

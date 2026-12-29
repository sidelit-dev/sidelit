// The Codex adapter against the protocol of `codex app-server`.
import assert from 'node:assert/strict'
import { type TestContext, test } from 'node:test'
import { codex } from '../../sidelit/scripts/protocol/adapters/codex.ts'
import type { OpenOptions, Permission } from '../../sidelit/scripts/protocol/types.ts'
import { type Frame, on, open, type Rig, type Rule, refuse, reply } from './recording-sink.ts'

const opts = { timeout: 30_000 }
const windows = { skip: process.platform !== 'win32', timeout: 30_000 }
const THREAD = 'thread-1'
const POLICY: Record<Permission, { approvalPolicy: string; sandbox: string; approvalsReviewer?: string }> = {
  readonly: { approvalPolicy: 'never', sandbox: 'read-only' },
  write: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' },
}
const SANDBOX: Record<string, string> = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite' }

// Opening a thread

test('the preset uses codex', () => {
  assert.equal(codex.command, 'codex')
  assert.equal(typeof codex.create({ file: process.execPath, args: [] }).open, 'function')
})

test('each permission opens the thread under its own policy without interactive user-input mode', opts, async (t) => {
  const steps = ['initialize', 'initialized', 'config/read', 'thread/start']
  for (const [permission, policy] of Object.entries(POLICY) as [Permission, (typeof POLICY)[Permission]][]) {
    const { sink, cwd, frames, launch } = await opened(t, { permission })
    assert.deepEqual(sink.of('ready'), [{ nativeId: THREAD, resumable: true }])
    const taken = frames().flatMap(({ method }) => (method && steps.includes(method) ? method : []))
    assert.deepEqual(taken, steps)
    assert.ok(!JSON.stringify(frames()).includes('"jsonrpc"'))
    assert.partialDeepStrictEqual(frames('initialize')[0]?.params, { capabilities: { experimentalApi: true } })
    const params = frames('thread/start')[0]?.params ?? {}
    assert.partialDeepStrictEqual(params, { cwd, threadSource: 'user', ...policy })
    assert.match(String(params.developerInstructions), permission === 'readonly' ? /read-?only|write|modify/i : /\w/)
    const { args = [] } = launch() ?? {}
    assert.equal(args[0], 'app-server')
    assert.equal(args.includes('features.default_mode_request_user_input=true'), false)
  }
})

test('the model and effort reported are those Codex opened the thread with', opts, async (t) => {
  const { sink } = await opened(t)
  await sink.until(() => sink.of('settings').length > 0)
  assert.deepEqual(Object.assign({}, ...sink.of('settings')), { model: 'gpt-6.2-sol', effort: 'high' })
})

test('the handshake names the client the host gave', opts, async (t) => {
  const client = { name: 'my-host', version: '2.4.1' }
  // Codex starts its userAgent with the client's name.
  const greeting = on('initialize', [reply({ userAgent: 'my-host/0.173.0' })])
  const { sink, frames } = await opened(t, { client }, [greeting])
  assert.deepEqual(frames('initialize')[0]?.params?.clientInfo, client)
  assert.deepEqual(sink.trace, ['ready'])
})

test('checkSignIn probes sign-in via account/read during handshake; omitting it skips the probe', opts, async (t) => {
  const unauth = await opened(t, { checkSignIn: true }, [
    on('account/read', [reply({ account: null, requiresOpenaiAuth: true })]),
  ])
  assert.deepEqual(unauth.sink.trace, ['closed auth'])
  assert.deepEqual(
    unauth.frames('account/read').map((frame) => frame.params),
    [{ refreshToken: false }],
  )

  for (const [label, response] of [
    ['signed in', reply({ account: { type: 'chatgpt' }, requiresOpenaiAuth: true })],
    ['custom provider', reply({ account: null, requiresOpenaiAuth: false })],
    ['older cli without account/read', refuse('Method not found', -32601)],
  ] as const) {
    const okRig = await opened(t, { checkSignIn: true }, [on('account/read', [response])])
    assert.deepEqual(okRig.sink.trace, ['ready'], label)
    assert.deepEqual(
      okRig.frames('account/read').map((frame) => frame.params),
      [{ refreshToken: false }],
      label,
    )
  }

  for (const name of ['sidelit', 'sidelit_doctor']) {
    const skipped = await opened(t, { client: { name, version: '0.0.0' } }, [
      on('initialize', [reply({ userAgent: `${name}/0.173.0` })]),
      on('account/read', [reply({ account: null, requiresOpenaiAuth: true })]),
    ])
    assert.deepEqual(skipped.sink.trace, ['ready'], name)
    assert.deepEqual(skipped.frames('account/read'), [], name)
  }
})

test('a sign-in check leaves no thread behind, while an ordinary session keeps its own', opts, async (t) => {
  const check = await opened(t, { checkSignIn: true }, [
    on('account/read', [reply({ account: { type: 'chatgpt' }, requiresOpenaiAuth: true })]),
  ])
  assert.equal(check.frames('thread/start')[0]?.params?.ephemeral, true)
  const ordinary = await opened(t)
  assert.equal('ephemeral' in (ordinary.frames('thread/start')[0]?.params ?? {}), false)
})

test("a sub-session runs without the person's MCP servers, plugins and web search", opts, async (t) => {
  const loginShell = process.platform === 'win32' ? { allow_login_shell: false } : {}
  for (const resumeId of [undefined, THREAD]) {
    const { cwd, frames } = await opened(t, { config: mcpServers(['github', 'probe']), resumeId })
    assert.partialDeepStrictEqual(frames('config/read')[0]?.params, { cwd })
    const config = frames(resumeId ? 'thread/resume' : 'thread/start')[0]?.params?.config
    assert.partialDeepStrictEqual(config, {
      'mcp_servers.github.enabled': false,
      'mcp_servers.probe.enabled': false,
      'features.plugins': false,
      'features.apps': false,
      web_search: 'disabled',
      ...loginShell,
    })
  }
})

test('a sub-session allowed to search the web loses only the web_search override', opts, async (t) => {
  const loginShell = process.platform === 'win32' ? { allow_login_shell: false } : {}
  for (const resumeId of [undefined, THREAD]) {
    const { frames } = await opened(t, { webSearch: true, config: mcpServers(['github']), resumeId })
    const config = frames(resumeId ? 'thread/resume' : 'thread/start')[0]?.params?.config ?? {}
    assert.doesNotMatch(JSON.stringify(config), /"web_search"/)
    assert.partialDeepStrictEqual(config, {
      'mcp_servers.github.enabled': false,
      'features.plugins': false,
      'features.apps': false,
      ...loginShell,
    })
  }
})

test('a sub-session that cannot be isolated is not started', opts, async (t) => {
  for (const [why, config] of Object.entries({
    'the configuration cannot be read': refuse('config/read unsupported', -32601),
    'a server name cannot be addressed': mcpServers(['my.server']),
    'a managed file turns the server on': mcpServers(['probe'], 'legacyManagedConfigTomlFromFile'),
    'a managed profile turns the server on': mcpServers(['probe'], 'legacyManagedConfigTomlFromMdm'),
  })) {
    const { sink, frames } = await opened(t, { permission: 'write', config })
    assert.deepEqual(sink.trace, ['closed config'], why)
    assert.deepEqual(frames('thread/start'), [], why)
  }
})

test('a thread that Codex opened under another policy is closed before the first prompt', opts, async (t) => {
  for (const setup of [
    { permission: 'readonly' as const, thread: { approvalPolicy: 'on-request' } },
    { permission: 'readonly' as const, thread: { sandbox: { type: 'dangerFullAccess' } } },
    { permission: 'write' as const, thread: { approvalsReviewer: 'user' } },
    { permission: 'write' as const, thread: { approvalsReviewer: 'user' }, resumeId: THREAD },
  ]) {
    const { sink } = await opened(t, setup)
    assert.deepEqual(sink.trace, ['closed config'], JSON.stringify(setup))
  }
})

test(
  'on Windows, a write thread downgraded to readOnly sandbox explains config.toml [windows] and --permission readonly',
  windows,
  async (t) => {
    const { sink } = await opened(t, { permission: 'write', thread: { sandbox: { type: 'readOnly' } } })
    assert.deepEqual(sink.trace, ['closed config'])
    const msg = sink.of('closed')[0]?.message ?? ''
    assert.match(msg, /\[windows\]|config\.toml/i)
    assert.match(msg, /--permission readonly/)
  },
)

test('a Codex older than 0.148 is refused with the advice to update', opts, async (t) => {
  for (const version of ['0.147.3', '0.99.0']) {
    const { sink } = await opened(t, { version })
    assert.deepEqual(sink.trace, ['closed config'], version)
    assert.match(sink.of('closed')[0]?.message ?? '', /update/i)
  }
  assert.deepEqual((await opened(t, { version: '0.148.0' })).sink.trace, ['ready'])
})

test(
  'initialize returning a multi-word userAgent such as Codex Desktop/0.177.3 passes the version check and opens cleanly',
  opts,
  async (t) => {
    const { sink } = await opened(t, {}, [
      on('initialize', [reply({ userAgent: 'Codex Desktop/0.177.3 (Windows 10; x86_64)' })]),
    ])
    assert.deepEqual(sink.trace, ['ready'])
    assert.deepEqual(sink.of('ready'), [{ nativeId: THREAD, resumable: true }])
  },
)

test(
  'a resumable thread syncs its title via thread/name/set, retrying on turn/started if naming first fails',
  opts,
  async (t) => {
    const title = '[ShortVideo] Concurrency review'
    const direct = await ended(t, [turn([says('Ok.'), completed()])], { title })
    assert.deepEqual(
      direct.frames('thread/name/set').map((f) => f.params),
      [{ threadId: THREAD, name: title }],
    )

    const retried = await ended(
      t,
      [
        on('thread/name/set', [refuse('rollout is still empty')]),
        on('thread/name/set', [reply({})]),
        turn([says('Ok.'), completed()]),
      ],
      { title },
    )
    await retried.sink.until(() => retried.frames('thread/name/set').length >= 2, 1, 'the retried thread/name/set')
    assert.deepEqual(
      retried.frames('thread/name/set').map((f) => f.params),
      [
        { threadId: THREAD, name: title },
        { threadId: THREAD, name: title },
      ],
    )

    const untitled = await opened(t)
    await untitled.close()
    assert.deepEqual(untitled.frames('thread/name/set'), [])

    const ephemeral = await opened(t, { title, thread: { thread: { id: THREAD, ephemeral: true } } })
    await ephemeral.close()
    assert.deepEqual(ephemeral.sink.of('ready'), [{ nativeId: THREAD, resumable: false }])
    assert.deepEqual(ephemeral.frames('thread/name/set'), [])
  },
)

test(
  'initial thread/name/set error arriving 100+ ms after turn/start reply and turn/started still triggers one retry',
  opts,
  async (t) => {
    const title = '[ShortVideo] Late title retry'
    const rig = await opened(t, { title }, [
      { ...on('thread/name/set'), as: 'rename' },
      on('thread/name/set', [reply({})]),
      on(
        'turn/start',
        [named('turn-1'), started('turn-1')],
        150,
        [{ id: '$rename', error: { code: -32600, message: 'rollout is still empty' } }],
        150,
        [says('Ok.', 'turn-1'), completed('turn-1')],
      ),
    ])

    await rig.sent('thread/name/set')
    rig.session.prompt('Go on.')
    await rig.sink.until('end', 1)
    await rig.sink.until(() => rig.frames('thread/name/set').length >= 2, 1, 'the retried thread/name/set')

    assert.deepEqual(
      rig.frames('thread/name/set').map((f) => f.params),
      [
        { threadId: THREAD, name: title },
        { threadId: THREAD, name: title },
      ],
    )
    assert.deepEqual(rig.sink.trace, ['ready', 'delivered', 'text Ok.', 'end done'])
  },
)

test('a conversation is resumed under the same policy, without its history', opts, async (t) => {
  const { sink, cwd, frames } = await opened(t, { permission: 'write', resumeId: THREAD })
  assert.deepEqual(sink.of('ready'), [{ nativeId: THREAD, resumable: true }])
  const params = { threadId: THREAD, cwd, excludeTurns: true, ...POLICY.write }
  assert.partialDeepStrictEqual(frames('thread/resume')[0]?.params, params)
  assert.deepEqual(frames('thread/start'), [])
})

test('a thread that is archived, closing or still being written is resumed all the same', opts, async (t) => {
  for (const state of ['is archived', 'is closing', 'already has an active writer']) {
    const { sink, frames } = await opened(t, { resumeId: THREAD }, [
      on('thread/resume', [refuse(`thread ${THREAD} ${state}`)]),
      on('thread/unarchive', [reply({})]),
    ])
    assert.deepEqual(sink.trace, ['ready'], state)
    assert.equal(frames('thread/unarchive').length, state === 'is archived' ? 1 : 0, state)
  }
})

test(
  'a resume still held by another writer retries with backoff, forks the thread, syncs its title, and warns',
  opts,
  async (t) => {
    const forked = 'thread-forked-2'
    const title = '[ShortVideo] Concurrency review'
    const forkedFrame = reply({
      thread: { id: forked },
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      sandbox: { type: 'readOnly' },
    })
    const held = () => on('thread/resume', [refuse(`thread ${THREAD} already has an active writer`)])
    const { sink, cwd, frames, sent, close } = await opened(t, { resumeId: THREAD, title }, [
      held(),
      held(),
      held(),
      held(),
      on('thread/fork', [forkedFrame]),
    ])
    await sink.until('ready')
    await sink.until('notice warning')
    await sent('thread/name/set')

    assert.equal(frames('thread/resume').length, 4, 'initial attempt plus 3 retries')
    assert.partialDeepStrictEqual(frames('thread/fork')[0]?.params, {
      threadId: THREAD,
      cwd,
      excludeTurns: true,
      threadSource: 'user',
      ...POLICY.readonly,
    })
    assert.deepEqual(sink.of('ready'), [{ nativeId: forked, resumable: true }])
    assert.deepEqual(
      frames('thread/name/set').map((f) => f.params),
      [{ threadId: forked, name: title }],
    )
    const warnings = sink
      .of('event')
      .flatMap((event) => (event.type === 'notice' && event.kind === 'warning' ? [event.text] : []))
    assert.equal(warnings.length, 1)
    assert.match(warnings[0] ?? '', /fork/i)
    assert.equal((warnings[0] ?? '').includes(forked), false, 'fork notice must not leak raw forked nativeId')
    assert.equal((warnings[0] ?? '').includes(THREAD), false, 'fork notice must not leak raw original nativeId')

    assert.deepEqual(await close(), { cleanup: 'confirmed' })
    assert.deepEqual(
      frames('thread/unsubscribe').map((f) => f.params),
      [{ threadId: forked }],
    )
  },
)

test('only a conversation that Codex no longer has is reported as lost', opts, async (t) => {
  const resumed = async (error: Frame) =>
    (await opened(t, { resumeId: THREAD }, [on('thread/resume', [error])])).sink.trace.join()
  assert.equal(await resumed(refuse(`no rollout found for thread id ${THREAD}`)), 'closed session_lost')
  assert.match(await resumed(refuse('failed to load configuration', -32603)), /^closed (?!session_lost)/)
})

// A turn

test('a prompt delivers its turn when turn/start replies, not before', opts, async (t) => {
  const rig = await opened(t, {}, [on('turn/start', 300, [named(), started(), completed()])])
  const asked = performance.now()
  rig.session.prompt('Review the diff.', { model: 'gpt-6.2-astra', effort: 'xhigh' })
  const request = await rig.sent('turn/start')
  const input = [{ type: 'text', text: 'Review the diff.' }]
  const params = { threadId: THREAD, input, model: 'gpt-6.2-astra', effort: 'xhigh' }
  assert.partialDeepStrictEqual(request.params, params)
  if (performance.now() - asked < 250) {
    assert.equal(rig.sink.of('delivered').length, 0, 'delivered must not fire before turn/start replies')
  }
  await rig.sink.until('delivered')
  assert.ok(performance.now() - asked >= 250, 'delivered fired before the delayed turn/start reply')
  await rig.sink.until('end')
  assert.deepEqual(rig.sink.trace, ['ready', 'delivered', 'end done'])
})

test(
  'a delayed turn/start RPC rejection emits delivered and unsent turnEnd synchronously in the same tick',
  opts,
  async (t) => {
    let deliveredCount = 0
    let turnEndCount = 0
    let microtaskBetween = false
    const create: typeof codex.create = (command) => {
      const inner = codex.create(command)
      return {
        ...inner,
        open(options, sink) {
          return inner.open(options, {
            ready: (session) => sink.ready(session),
            delivered() {
              deliveredCount += 1
              sink.delivered()
              queueMicrotask(() => {
                if (turnEndCount < deliveredCount) microtaskBetween = true
              })
            },
            event: (event) => sink.event(event),
            progress: (progress) => sink.progress(progress),
            settings: (settings) => sink.settings(settings),
            usage: (usage, total) => sink.usage(usage, total),
            context: (fill) => sink.context(fill),
            turnEnd(end) {
              turnEndCount += 1
              sink.turnEnd(end)
            },
            closed: (error) => sink.closed(error),
          })
        },
      }
    }

    const { sandbox, ...policy } = POLICY.readonly
    const openedFrame = reply({
      thread: { id: THREAD },
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
      approvalsReviewer: 'user',
      ...policy,
      sandbox: { type: SANDBOX[sandbox] },
    })
    const rig = open(t, create, {
      version: 'codex-cli 0.173.0',
      rules: [
        on('turn/start', 50, [refuse('unknown model gpt-0')]),
        on('initialize', [reply({ userAgent: 'sidelit/0.173.0' })]),
        on('config/read', [reply({ config: {}, origins: {} })]),
        on('thread/start', [openedFrame]),
        on('thread/unsubscribe', [reply({})]),
      ],
    })
    await rig.sink.until('ready')

    rig.session.prompt('Review the diff.', { model: 'gpt-0', effort: 'high' })
    await rig.sink.until('end')

    assert.equal(deliveredCount, 1)
    assert.equal(turnEndCount, 1)
    assert.equal(microtaskBetween, false, 'delivered and turnEnd must fire synchronously in the same tick')
    assert.match(rig.sink.trace.join(), /^ready,delivered,end error/)
    assert.partialDeepStrictEqual(rig.sink.of('turnEnd')[0], { reason: 'error', unsent: true })
    assert.match(rig.sink.of('turnEnd')[0]?.detail ?? '', /unknown model gpt-0/)
  },
)

test('a prompt that Codex refuses ends its turn as an unsent error that says why', opts, async (t) => {
  const { sink } = await ended(t, [on('turn/start', [refuse('unknown model gpt-0')])])
  assert.match(sink.trace.join(), /^ready,delivered,end error/)
  assert.partialDeepStrictEqual(sink.of('turnEnd')[0], { reason: 'error', unsent: true })
  assert.match(sink.of('turnEnd')[0]?.detail ?? '', /unknown model gpt-0/)
})

test('a turn that arrives in one read with the reply to its prompt is a whole turn', opts, async (t) => {
  const { session, sink } = await ended(t, [
    on('turn/start', [named(), started(), says('First.'), completed()]),
    on('turn/start', [started('turn-2'), named('turn-2'), says('Second.', 'turn-2'), completed('turn-2')]),
  ])
  session.prompt('And the tests?')
  await sink.until('end', 2)
  assert.deepEqual(sink.trace, [
    'ready',
    'delivered',
    'text First.',
    'end done',
    'delivered',
    'text Second.',
    'end done',
  ])
})

test(
  'replayed prior-turn notifications arriving before turn 2 turn/start RPC response do not hijack turn 2',
  opts,
  async (t) => {
    const { session, sink } = await opened(t, {}, [
      turn([says('First.', 'turn-1'), completed('turn-1')], 'turn-1'),
      on('turn/start', [started('turn-1'), says('Stale first.', 'turn-1'), completed('turn-1')], 50, [
        named('turn-2'),
        started('turn-2'),
        says('Second.', 'turn-2'),
        completed('turn-2'),
      ]),
    ])

    session.prompt('Turn 1.')
    await sink.until('end', 1)
    session.prompt('Turn 2.')
    await sink.until('end', 2)

    assert.deepEqual(sink.trace, [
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

test('frames of other threads and other turns leave the turn alone', opts, async (t) => {
  const foreign = (frame: Frame) => ({ ...frame, params: { ...frame.params, threadId: 'helper-1' } })
  const failure = note('error', { turnId: 'turn-1', willRetry: false, error: { message: 'helper failed' } })
  const helper = [says('From a helper.'), failure, completed()].map(foreign)
  const earlier = [says('Left over.', 'turn-0'), completed('turn-0', 'interrupted')]
  const { sink } = await ended(t, [turn([...helper, ...earlier, says('Mine.'), completed()])])
  assert.deepEqual(sink.trace, ['ready', 'delivered', 'text Mine.', 'end done'])
})

test('a reply is previewed as it grows and published once; a thought is never a reply', opts, async (t) => {
  const thought = { turnId: 'turn-1', itemId: 'r-1', delta: 'Cancel first.' }
  const noise = { method: 'account/rateLimits/updated', params: { rateLimits: {} } }
  const reasoning = note('item/reasoning/summaryTextDelta', thought)
  const replyFrames = [delta('All '), delta('good.'), says('All good.')]
  const { sink } = await ended(t, [turn([reasoning, ...replyFrames, noise, noise, completed()])])
  assert.deepEqual(sink.trace, ['ready', 'delivered', 'text All good.', 'end done'])
  assert.ok(sink.of('progress').some(({ thinking }) => thinking === 'Cancel first.'))
  const previews = new Set(sink.of('progress').flatMap(({ preview }) => preview || []))
  assert.deepEqual([...previews], ['All ', 'All good.'])
  const methods = sink.calls.map(([method]) => method)
  const afterReply = methods.slice(methods.indexOf('event'), methods.indexOf('turnEnd'))
  assert.ok(afterReply.filter((method) => method === 'progress').length >= 2, 'any frame is a sign of life')
})

test('a tool call starts once and ends once, with its detail and duration', opts, async (t) => {
  const command = { type: 'commandExecution', id: 'cmd', command: 'npm test', status: 'inProgress' }
  const patch = { type: 'fileChange', id: 'patch', changes: [{ path: 'a.ts', kind: { type: 'add' }, diff: 'x' }] }
  const { sink } = await ended(t, [
    turn([
      item('started', command),
      note('item/commandExecution/outputDelta', { turnId: 'turn-1', itemId: 'cmd', delta: 'not ok' }),
      item('completed', { ...command, status: 'failed', exitCode: 1, durationMs: 1200 }),
      item('started', { ...patch, status: 'inProgress' }),
      item('completed', { ...patch, status: 'declined' }),
      completed(),
    ]),
  ])
  const calls = ['tool cmd started', 'tool cmd failed', 'tool patch started', 'tool patch failed']
  assert.deepEqual(sink.trace, ['ready', 'delivered', ...calls, 'end done'])
  assert.partialDeepStrictEqual(sink.of('event').slice(0, 2), [{ detail: 'npm test' }, { ms: 1200 }])
})

test('open tools are synthesized as failed without ms before turnEnd or unexpected close', opts, async (t) => {
  const cmd = (id: string, command = 'npm test') => ({ type: 'commandExecution', id, command, status: 'inProgress' })
  const patch = (id: string) => ({
    type: 'fileChange',
    id,
    changes: [{ path: 'a.ts', kind: { type: 'add' }, diff: 'x' }],
    status: 'inProgress',
  })

  const { session, sink } = await opened(t, {}, [
    turn(
      [
        item('started', cmd('done1', 'git status'), 'turn-1'),
        item('completed', { ...cmd('done1', 'git status'), status: 'completed', durationMs: 50 }, 'turn-1'),
        item('started', cmd('open1', 'npm test'), 'turn-1'),
        completed('turn-1', 'completed'),
      ],
      'turn-1',
    ),
    turn(
      [
        item('started', patch('done2'), 'turn-2'),
        item('completed', { ...patch('done2'), status: 'declined' }, 'turn-2'),
        item('started', patch('open2'), 'turn-2'),
        completed('turn-2', 'interrupted'),
      ],
      'turn-2',
    ),
    turn([says('Clean.', 'turn-3'), completed('turn-3', 'completed')], 'turn-3'),
  ])

  const t1Start = sink.trace.length
  session.prompt('Turn 1.')
  await sink.until('end', 1)
  assert.deepEqual(sink.trace.slice(t1Start), [
    'delivered',
    'tool done1 started',
    'tool done1 completed',
    'tool open1 started',
    'tool open1 failed',
    'end done',
  ])

  const t2Start = sink.trace.length
  session.prompt('Turn 2.')
  await sink.until('end', 2)
  const t2Trace = sink.trace.slice(t2Start)
  assert.deepEqual(t2Trace.slice(0, -1), [
    'delivered',
    'tool done2 started',
    'tool done2 failed',
    'tool open2 started',
    'tool open2 failed',
  ])
  assert.match(t2Trace.at(-1) ?? '', /^end /)

  const t3Start = sink.trace.length
  session.prompt('Turn 3.')
  await sink.until('end', 3)
  assert.deepEqual(sink.trace.slice(t3Start), ['delivered', 'text Clean.', 'end done'])

  const tools = sink.of('event').filter((event) => event.type === 'tool')
  for (const key of ['open1', 'open2']) {
    const startedTool = tools.find((event) => event.key === key && event.status === 'started') ?? assert.fail()
    const failedTool = tools.find((event) => event.key === key && event.status === 'failed')
    assert.deepEqual(failedTool, { type: 'tool', key, name: startedTool.name, status: 'failed' })
  }

  const crashed = await prompted(t, [{ ...turn([item('started', cmd('open3', 'npm test'))]), exit: 3 }])
  await crashed.sink.until('closed')
  assert.deepEqual(crashed.sink.trace, [
    'ready',
    'delivered',
    'tool open3 started',
    'tool open3 failed',
    'closed crashed',
  ])
  const crashedTools = crashed.sink.of('event').filter((event) => event.type === 'tool')
  const started3 = crashedTools.find((event) => event.key === 'open3' && event.status === 'started') ?? assert.fail()
  const failed3 = crashedTools.find((event) => event.key === 'open3' && event.status === 'failed')
  assert.deepEqual(failed3, { type: 'tool', key: 'open3', name: started3.name, status: 'failed' })

  const graceful = await prompted(t, [turn([item('started', cmd('open4', 'npm test'))])])
  await graceful.sink.until('tool open4 started')
  assert.deepEqual(await graceful.close(), { cleanup: 'confirmed' })
  assert.deepEqual(graceful.sink.trace, ['ready', 'delivered', 'tool open4 started', 'tool open4 failed'])
  const gracefulTools = graceful.sink.of('event').filter((event) => event.type === 'tool')
  const started4 = gracefulTools.find((event) => event.key === 'open4' && event.status === 'started') ?? assert.fail()
  assert.deepEqual(
    gracefulTools.filter((event) => event.status === 'failed'),
    [{ type: 'tool', key: 'open4', name: started4.name, status: 'failed' }],
  )
  assert.equal(graceful.sink.of('turnEnd').length, 0)
  assert.equal(graceful.sink.of('closed').length, 0)

  const forced = await prompted(t, [
    turn([item('started', cmd('open5', 'npm test'))]),
    on('turn/interrupt', [reply({})]),
  ])
  await forced.sink.until('tool open5 started')
  assert.deepEqual(await forced.close(), { cleanup: 'confirmed' })
  assert.deepEqual(forced.sink.trace, ['ready', 'delivered', 'tool open5 started', 'tool open5 failed'])
  const forcedTools = forced.sink.of('event').filter((event) => event.type === 'tool')
  const started5 = forcedTools.find((event) => event.key === 'open5' && event.status === 'started') ?? assert.fail()
  assert.deepEqual(
    forcedTools.filter((event) => event.status === 'failed'),
    [{ type: 'tool', key: 'open5', name: started5.name, status: 'failed' }],
  )
  assert.equal(forced.sink.of('turnEnd').length, 0)
  assert.equal(forced.sink.of('closed').length, 0)
})

test('a retry is a notice; a failure is told once, by the end of the turn and its kind', opts, async (t) => {
  const http = (httpStatusCode: number) => ({ responseStreamDisconnected: { httpStatusCode } })
  const failures: [codexErrorInfo: unknown, kind: string][] = [
    ['unauthorized', 'auth'],
    [http(401), 'auth'],
    ['usageLimitExceeded', 'quota'],
    ['rateLimitExceeded', 'quota'],
    ['apiKeySpendLimitExceeded', 'quota'],
    ['projectSpendLimitExceeded', 'quota'],
    ['organizationSpendLimitExceeded', 'quota'],
    ['modelNotFound', 'config'],
    ['contextWindowExceeded', 'other'],
    ['sessionBudgetExceeded', 'other'],
    ['tooManyDenials', 'provider'],
    ['cyberPolicy', 'provider'],
    ['serverOverloaded', 'provider'],
    [http(503), 'provider'],
    ['other', 'provider'],
  ]
  const problem = (turnId: string, willRetry: boolean, error: object) => note('error', { turnId, willRetry, error })
  const retried = { message: 'Reconnecting... 2/5', codexErrorInfo: http(401) }
  const { session, sink } = await ended(t, [
    turn([problem('turn-1', true, retried), says('Recovered.'), completed()]),
    ...failures.map(([codexErrorInfo], index) => {
      const error = { message: `failure ${index}`, codexErrorInfo }
      return turn([problem(`f${index}`, false, error), completed(`f${index}`, 'failed', error)], `f${index}`)
    }),
  ])
  assert.deepEqual(sink.trace.slice(2), ['notice provider_retry', 'text Recovered.', 'end done'])
  for (const [index, [info, kind]] of failures.entries()) {
    session.prompt('Again.')
    await sink.until('end', index + 2)
    assert.deepEqual(sink.trace.slice(-2), ['delivered', `end error/${kind}`], JSON.stringify(info))
    const { detail = '', hint = '' } = sink.of('turnEnd').at(-1) ?? {}
    assert.match(detail, new RegExp(`failure ${index}`))
    // Neither goes away by asking this thread again.
    if (info === 'contextWindowExceeded' || info === 'sessionBudgetExceeded') assert.match(hint, /fresh.*session/i)
  }
})

test('a reroute is a warning that names both models, and is not blamed on the next turn', opts, async (t) => {
  const rerouted = { fromModel: 'gpt-6.2-sol', toModel: 'gpt-6.2-mini', reason: 'highRiskCyberActivity' }
  const { session, sink } = await opened(t, {}, [
    turn([note('model/rerouted', { turnId: 'turn-1', ...rerouted }), completed()]),
    turn([completed('turn-2')], 'turn-2'),
  ])
  /** The model last reported before the end of the latest turn. */
  const model = () => {
    const end = sink.calls.findLastIndex(([method]) => method === 'turnEnd')
    return sink.calls.slice(0, end).findLast((call) => call[0] === 'settings' && call[1].model)?.[1]
  }
  session.prompt('First.')
  await sink.until('end', 1)
  assert.partialDeepStrictEqual(model(), { model: 'gpt-6.2-mini' })
  session.prompt('Second.')
  await sink.until('end', 2)
  assert.partialDeepStrictEqual(model(), { model: 'gpt-6.2-sol' })

  assert.deepEqual(sink.trace, ['ready', 'delivered', 'notice warning', 'end done', 'delivered', 'end done'])
  for (const name of [/gpt-6\.2-sol/, /gpt-6\.2-mini/]) assert.match(JSON.stringify(sink.of('event')), name)
})

test('a new model without an effort does not inherit one that it cannot run', opts, async (t) => {
  const listed = on('model/list', [
    reply({
      data: [
        listedModel('gpt-6.2-sol', ['medium', 'high'], 'medium'),
        listedModel('gpt-6.2-astra', ['high', 'xhigh'], 'xhigh'),
        listedModel('gpt-6.2-mini', ['low', 'medium'], 'low'),
      ],
      nextCursor: null,
    }),
  ])
  // The thread opens as gpt-6.2-sol with effort high.
  for (const [label, options, rules, effort, lists] of [
    ['the new model supports it', { model: 'gpt-6.2-astra' }, [listed], undefined, 1],
    ['the new model does not', { model: 'gpt-6.2-mini' }, [listed], 'low', 1],
    ['the models cannot be listed', { model: 'gpt-6.2-mini' }, [on('model/list', [refuse('down')])], undefined, 1],
    ['an effort was asked for', { model: 'gpt-6.2-mini', effort: 'medium' }, [listed], 'medium', 0],
    ['the model is the same', { model: 'gpt-6.2-sol' }, [listed], undefined, 0],
    ['no model was named', {}, [listed], undefined, 0],
  ] as const) {
    const { session, sink, frames } = await opened(t, {}, [...rules, turn([completed()])])
    session.prompt('Go on.', options)
    await sink.until('end')
    assert.deepEqual(sink.trace, ['ready', 'delivered', 'end done'], label)
    const { params = {} } = frames('turn/start')[0] ?? {}
    assert.equal(params.effort, effort, label)
    if ('model' in options) assert.equal(params.model, options.model, label)
    assert.equal(frames('model/list').length, lists, label)
  }
})

test(
  'agentMessage with phase commentary is marked as commentary while final and unphased messages are not',
  opts,
  async (t) => {
    const message = (id: string, text: string, phase?: string, turnId = 'turn-1') =>
      item('completed', { type: 'agentMessage', id, text, ...(phase && { phase }) }, turnId)

    const { session, sink } = await opened(t, {}, [
      turn([
        message('m1', 'Checking the diff.', 'commentary'),
        message('m2', 'All clear.', 'final_answer'),
        completed(),
      ]),
      turn([message('m3', 'Plain answer.', undefined, 'turn-2'), completed('turn-2')], 'turn-2'),
      turn([message('m4', 'Still investigating.', 'commentary', 'turn-3'), completed('turn-3')], 'turn-3'),
    ])

    session.prompt('Turn 1.')
    await sink.until('end', 1)
    session.prompt('Turn 2.')
    await sink.until('end', 2)
    session.prompt('Turn 3.')
    await sink.until('end', 3)

    const texts = sink.of('event').filter((event) => event.type === 'text')
    assert.deepEqual(texts, [
      { type: 'text', text: 'Checking the diff.', commentary: true },
      { type: 'text', text: 'All clear.' },
      { type: 'text', text: 'Plain answer.' },
      { type: 'text', text: 'Still investigating.', commentary: true },
    ])
    assert.deepEqual(sink.of('turnEnd'), [{ reason: 'done' }, { reason: 'done' }, { reason: 'done' }])
  },
)

test('a turn reports the sum of its own token counts once, before its end', opts, async (t) => {
  // outputTokens already includes the reasoning.
  const counts = (inputTokens: number, cachedInputTokens: number, outputTokens: number) => ({
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens: 9,
    totalTokens: inputTokens + outputTokens,
  })
  // `total` counts the whole thread, earlier sessions included: only `last` belongs to this turn.
  const used = (last: object, total: object, threadId = THREAD, turnId = 'turn-1'): Frame => ({
    method: 'thread/tokenUsage/updated',
    params: { threadId, turnId, tokenUsage: { total, last } },
  })
  const foreign = [
    used(counts(7, 0, 7), counts(90_000, 80_000, 4_000), 'helper-1'),
    used(counts(7, 0, 7), counts(90_000, 80_000, 4_000), THREAD, 'turn-0'),
  ]
  const { session, sink } = await ended(t, [
    turn([
      used(counts(1_000, 600, 50), counts(90_000, 80_000, 4_000)),
      ...foreign,
      used(counts(1_200, 1_000, 80), counts(91_200, 81_000, 4_080)),
      completed(),
    ]),
    turn([completed('turn-2')], 'turn-2'),
  ])
  assert.deepEqual(sink.of('usage'), [{ inputTokens: 2_200, cachedInputTokens: 1_600, outputTokens: 130 }])
  session.prompt('Next.')
  await sink.until('end', 2)
  const order = sink.calls.flatMap(([method]) => (['delivered', 'usage', 'turnEnd'].includes(method) ? method : []))
  assert.deepEqual(order, ['delivered', 'usage', 'turnEnd', 'delivered', 'turnEnd'], 'a turn without counts has none')
})

test(
  'cache writes are summed over the turn as a part of its input, and left out when there are none',
  opts,
  async (t) => {
    const used = (turnId: string, inputTokens: number, written: number | undefined, total: number): Frame => {
      const last = { inputTokens, cachedInputTokens: 100, cacheWriteInputTokens: written, outputTokens: 10 }
      const sum = { inputTokens: total, cachedInputTokens: 0, outputTokens: total / 10 }
      return note('thread/tokenUsage/updated', { turnId, tokenUsage: { total: sum, last } })
    }
    const { session, sink } = await opened(t, {}, [
      turn([used('turn-1', 1_000, 300, 1_000), used('turn-1', 1_200, 50, 2_200), completed()]),
      turn([used('turn-2', 500, 0, 2_700), completed('turn-2')], 'turn-2'),
      turn([used('turn-3', 400, undefined, 3_100), completed('turn-3')], 'turn-3'),
    ])
    for (const count of [1, 2, 3]) {
      session.prompt('Go on.')
      await sink.until('end', count)
    }
    assert.deepEqual(sink.of('usage'), [
      { inputTokens: 2_200, cachedInputTokens: 200, cacheWriteInputTokens: 350, outputTokens: 20 },
      { inputTokens: 500, cachedInputTokens: 100, outputTokens: 10 },
      { inputTokens: 400, cachedInputTokens: 100, outputTokens: 10 },
    ])
  },
)

test(
  'stale thread/tokenUsage/updated frames with an unchanged total are deduplicated across turns',
  opts,
  async (t) => {
    const counts = (inputTokens: number, cachedInputTokens: number, outputTokens: number) => ({
      inputTokens,
      cachedInputTokens,
      outputTokens,
      reasoningOutputTokens: 0,
      totalTokens: inputTokens + outputTokens,
    })
    const used = (turnId: string, total: object, last: object): Frame =>
      note('thread/tokenUsage/updated', { turnId, tokenUsage: { total, last } })
    const step1 = counts(1_000, 600, 50)
    const step3 = counts(1_500, 800, 70)
    const total3 = counts(2_500, 1_400, 120)
    const err = { message: 'overloaded', codexErrorInfo: 'serverOverloaded' }

    const { session, sink } = await opened(t, {}, [
      turn([used('turn-1', step1, step1), says('First.', 'turn-1'), completed('turn-1')], 'turn-1'),
      turn([used('turn-2', step1, step1), completed('turn-2', 'failed', err)], 'turn-2'),
      turn(
        [used('turn-3', total3, step3), used('turn-3', total3, step3), says('Third.', 'turn-3'), completed('turn-3')],
        'turn-3',
      ),
    ])

    session.prompt('First.')
    await sink.until('end', 1)
    session.prompt('Second.')
    await sink.until('end', 2)
    session.prompt('Third.')
    await sink.until('end', 3)

    assert.deepEqual(sink.of('usage'), [
      { inputTokens: 1_000, cachedInputTokens: 600, outputTokens: 50 },
      { inputTokens: 1_500, cachedInputTokens: 800, outputTokens: 70 },
    ])
    const order = sink.calls.flatMap(([method]) => (['delivered', 'usage', 'turnEnd'].includes(method) ? method : []))
    assert.deepEqual(order, ['delivered', 'usage', 'turnEnd', 'delivered', 'turnEnd', 'delivered', 'usage', 'turnEnd'])
  },
)

test('priorUsage deduplicates a stale thread/tokenUsage/updated frame on a resumed failed turn', opts, async (t) => {
  const stale = {
    inputTokens: 1_000,
    cachedInputTokens: 600,
    outputTokens: 50,
    reasoningOutputTokens: 0,
    totalTokens: 1_050,
  }
  const fresh = {
    inputTokens: 400,
    cachedInputTokens: 100,
    outputTokens: 30,
    reasoningOutputTokens: 0,
    totalTokens: 430,
  }
  const total2 = {
    inputTokens: 1_400,
    cachedInputTokens: 700,
    outputTokens: 80,
    reasoningOutputTokens: 0,
    totalTokens: 1_480,
  }
  const used = (turnId: string, total: object, last: object): Frame =>
    note('thread/tokenUsage/updated', { turnId, tokenUsage: { total, last } })
  const err = { message: 'overloaded', codexErrorInfo: 'serverOverloaded' }

  const { session, sink } = await opened(
    t,
    { resumeId: THREAD, priorUsage: { inputTokens: 1_000, outputTokens: 50 } },
    [
      turn([used('turn-1', stale, stale), completed('turn-1', 'failed', err)], 'turn-1'),
      turn([used('turn-2', total2, fresh), says('Recovered.', 'turn-2'), completed('turn-2')], 'turn-2'),
    ],
  )

  session.prompt('First after resume.')
  await sink.until('end', 1)
  assert.deepEqual(sink.of('usage'), [])

  session.prompt('Second after resume.')
  await sink.until('end', 2)
  assert.deepEqual(sink.of('usage'), [{ inputTokens: 400, cachedInputTokens: 100, outputTokens: 30 }])
})

test(
  'replayed thread/tokenUsage/updated in the same chunk as thread/resume captures cumulative baseline for deduplication',
  opts,
  async (t) => {
    const baseline = {
      inputTokens: 5_000,
      cachedInputTokens: 3_000,
      outputTokens: 200,
      reasoningOutputTokens: 0,
      totalTokens: 5_200,
    }
    const prevLast = {
      inputTokens: 1_000,
      cachedInputTokens: 600,
      outputTokens: 50,
      reasoningOutputTokens: 0,
      totalTokens: 1_050,
    }
    const fresh = {
      inputTokens: 400,
      cachedInputTokens: 100,
      outputTokens: 30,
      reasoningOutputTokens: 0,
      totalTokens: 430,
    }
    const nextTotal = {
      inputTokens: 5_400,
      cachedInputTokens: 3_100,
      outputTokens: 230,
      reasoningOutputTokens: 0,
      totalTokens: 5_630,
    }
    const resumedFrame = reply({
      thread: { id: THREAD },
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      sandbox: { type: 'readOnly' },
    })
    const used = (turnId: string, total: object, last: object): Frame =>
      note('thread/tokenUsage/updated', { turnId, tokenUsage: { total, last } })
    const err = { message: 'overloaded', codexErrorInfo: 'serverOverloaded' }

    const { session, sink } = await opened(t, { resumeId: THREAD }, [
      on('thread/resume', [resumedFrame, used('turn-0', baseline, prevLast)]),
      turn([used('turn-1', baseline, prevLast), completed('turn-1', 'failed', err)], 'turn-1'),
      turn([used('turn-2', nextTotal, fresh), says('Recovered.', 'turn-2'), completed('turn-2')], 'turn-2'),
    ])

    session.prompt('First after resume.')
    await sink.until('end', 1)
    assert.deepEqual(sink.of('usage'), [])

    session.prompt('Second after resume.')
    await sink.until('end', 2)
    assert.deepEqual(sink.of('usage'), [{ inputTokens: 400, cachedInputTokens: 100, outputTokens: 30 }])
  },
)

test('turn/completed with inProgress or missing status emits a protocol error instead of done', opts, async (t) => {
  const { session, sink } = await opened(t, {}, [
    turn([says('Still running.', 'turn-1'), completed('turn-1', 'inProgress')], 'turn-1'),
    turn(
      [says('Missing status.', 'turn-2'), note('turn/completed', { turn: { id: 'turn-2', error: null } })],
      'turn-2',
    ),
  ])

  session.prompt('First.')
  await sink.until('end', 1)
  session.prompt('Second.')
  await sink.until('end', 2)

  assert.partialDeepStrictEqual(sink.of('turnEnd')[0], { reason: 'error', kind: 'protocol' })
  assert.partialDeepStrictEqual(sink.of('turnEnd')[1], { reason: 'error', kind: 'protocol' })
})

test('a usage notification without a populated last step adds nothing', opts, async (t) => {
  const total = { inputTokens: 90_000, cachedInputTokens: 80_000, outputTokens: 4_000, totalTokens: 94_000 }
  for (const tokenUsage of [{ total }, { total, last: {} }]) {
    const used = note('thread/tokenUsage/updated', { turnId: 'turn-1', tokenUsage })
    const { sink } = await ended(t, [turn([used, completed()])])
    assert.deepEqual(sink.trace, ['ready', 'delivered', 'end done'])
    assert.deepEqual(sink.of('usage'), [])
  }
})

test(
  'negative or fractional token counts from thread/tokenUsage/updated never emit invalid usage counts',
  opts,
  async (t) => {
    const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
    const used = (turnId: string, total: object, last: object): Frame =>
      note('thread/tokenUsage/updated', { turnId, tokenUsage: { total, last } })
    const valid = { inputTokens: 200, cachedInputTokens: 50, outputTokens: 25, totalTokens: 225 }

    const { session, sink } = await opened(t, {}, [
      turn(
        [
          used(
            'turn-1',
            { inputTokens: -1, cachedInputTokens: 0, outputTokens: 10 },
            { inputTokens: -1, cachedInputTokens: 0, outputTokens: 10 },
          ),
          says('Negative handled.', 'turn-1'),
          completed('turn-1'),
        ],
        'turn-1',
      ),
      turn(
        [
          used(
            'turn-2',
            { inputTokens: 100, cachedInputTokens: 1.5, outputTokens: 2.5 },
            { inputTokens: 100, cachedInputTokens: 1.5, outputTokens: 2.5 },
          ),
          says('Fractional handled.', 'turn-2'),
          completed('turn-2'),
        ],
        'turn-2',
      ),
      turn([used('turn-3', valid, valid), says('Valid turn.', 'turn-3'), completed('turn-3')], 'turn-3'),
    ])

    session.prompt('First.')
    await sink.until('end', 1)
    session.prompt('Second.')
    await sink.until('end', 2)
    session.prompt('Third.')
    await sink.until('end', 3)

    assert.deepEqual(sink.of('turnEnd'), [{ reason: 'done' }, { reason: 'done' }, { reason: 'done' }])
    for (const call of sink.calls) {
      if (call[0] !== 'usage') continue
      const [, usage, threadTotal] = call
      assert.ok(isNonNegInt(usage.inputTokens), `invalid inputTokens: ${JSON.stringify(usage)}`)
      assert.ok(isNonNegInt(usage.outputTokens), `invalid outputTokens: ${JSON.stringify(usage)}`)
      if (usage.cachedInputTokens !== undefined) {
        assert.ok(isNonNegInt(usage.cachedInputTokens), `invalid cachedInputTokens: ${JSON.stringify(usage)}`)
      }
      if (threadTotal !== undefined) {
        assert.ok(
          isNonNegInt(threadTotal.inputTokens),
          `invalid threadTotal.inputTokens: ${JSON.stringify(threadTotal)}`,
        )
        assert.ok(
          isNonNegInt(threadTotal.outputTokens),
          `invalid threadTotal.outputTokens: ${JSON.stringify(threadTotal)}`,
        )
      }
    }
    assert.deepEqual(sink.of('usage').at(-1), { inputTokens: 200, cachedInputTokens: 50, outputTokens: 25 })
  },
)

test(
  'non-contiguous replayed thread/tokenUsage/updated snapshot is ignored without double-counting or regressing threadTotal',
  opts,
  async (t) => {
    const counts = (inputTokens: number, outputTokens: number) => ({
      inputTokens,
      cachedInputTokens: 0,
      outputTokens,
      reasoningOutputTokens: 0,
      totalTokens: inputTokens + outputTokens,
    })
    const used = (turnId: string, total: object, last: object): Frame =>
      note('thread/tokenUsage/updated', { turnId, tokenUsage: { total, last } })

    const { session, sink } = await opened(t, {}, [
      turn(
        [
          used('turn-1', counts(100, 1), counts(100, 1)),
          used('turn-1', counts(160, 2), counts(60, 1)),
          used('turn-1', counts(100, 1), counts(100, 1)),
          says('First.', 'turn-1'),
          completed('turn-1'),
        ],
        'turn-1',
      ),
      turn(
        [
          used('turn-2', counts(160, 2), counts(60, 1)),
          says('Second without new usage.', 'turn-2'),
          completed('turn-2'),
        ],
        'turn-2',
      ),
      turn([used('turn-3', counts(210, 4), counts(50, 2)), says('Third.', 'turn-3'), completed('turn-3')], 'turn-3'),
    ])

    session.prompt('First.')
    await sink.until('end', 1)
    session.prompt('Second.')
    await sink.until('end', 2)
    session.prompt('Third.')
    await sink.until('end', 3)

    const usageCalls = sink.calls.filter((call) => call[0] === 'usage')
    assert.equal(usageCalls.length, 2, `expected 2 usage emissions, got ${JSON.stringify(usageCalls)}`)
    assert.deepEqual(usageCalls[0]?.[1], { inputTokens: 160, cachedInputTokens: 0, outputTokens: 2 })
    assert.deepEqual(usageCalls[0]?.[2], { inputTokens: 160, outputTokens: 2 })
    assert.deepEqual(usageCalls[1]?.[1], { inputTokens: 50, cachedInputTokens: 0, outputTokens: 2 })
    assert.deepEqual(usageCalls[1]?.[2], { inputTokens: 210, outputTokens: 4 })
  },
)

test(
  'out-of-order lower thread/tokenUsage/updated arriving between turns does not regress lastUsageTotal or inflate turn 2',
  opts,
  async (t) => {
    const counts = (inputTokens: number, outputTokens: number) => ({
      inputTokens,
      cachedInputTokens: 0,
      outputTokens,
      reasoningOutputTokens: 0,
      totalTokens: inputTokens + outputTokens,
    })
    const used = (turnId: string, total: object, last: object): Frame =>
      note('thread/tokenUsage/updated', { turnId, tokenUsage: { total, last } })

    const { session, sink } = await opened(t, {}, [
      on('turn/start', [
        named('turn-1'),
        started('turn-1'),
        used('turn-1', counts(300, 30), counts(300, 30)),
        says('First.', 'turn-1'),
        completed('turn-1'),
        // Arrives after turn/completed (!turn) with a lower total than turn 1's 300.
        used('turn-1', counts(100, 10), counts(100, 10)),
      ]),
      turn(
        [
          used('turn-2', counts(300, 30), counts(300, 30)),
          used('turn-2', counts(350, 35), counts(50, 5)),
          says('Second.', 'turn-2'),
          completed('turn-2'),
        ],
        'turn-2',
      ),
    ])

    session.prompt('First.')
    await sink.until('end', 1)
    session.prompt('Second.')
    await sink.until('end', 2)

    const usageCalls = sink.calls.filter((call) => call[0] === 'usage')
    assert.equal(usageCalls.length, 2, `expected 2 usage emissions, got ${JSON.stringify(usageCalls)}`)
    assert.deepEqual(usageCalls[0]?.[1], { inputTokens: 300, cachedInputTokens: 0, outputTokens: 30 })
    assert.deepEqual(usageCalls[0]?.[2], { inputTokens: 300, outputTokens: 30 })
    assert.deepEqual(usageCalls[1]?.[1], { inputTokens: 50, cachedInputTokens: 0, outputTokens: 5 })
    assert.deepEqual(usageCalls[1]?.[2], { inputTokens: 350, outputTokens: 35 })
  },
)

test(
  'step-only tokenUsage without total emits undefined threadTotal and deduplicates a subsequent replay of the combined total',
  opts,
  async (t) => {
    const counts = (inputTokens: number, outputTokens: number) => ({
      inputTokens,
      cachedInputTokens: 0,
      outputTokens,
      reasoningOutputTokens: 0,
      totalTokens: inputTokens + outputTokens,
    })
    const used = (turnId: string, tokenUsage: object): Frame =>
      note('thread/tokenUsage/updated', { turnId, tokenUsage })

    const { session, sink } = await opened(t, {}, [
      turn(
        [
          used('turn-1', { total: counts(100, 10), last: counts(100, 10) }),
          says('First.', 'turn-1'),
          completed('turn-1'),
        ],
        'turn-1',
      ),
      turn([used('turn-2', { last: counts(20, 2) }), says('Second.', 'turn-2'), completed('turn-2')], 'turn-2'),
      turn(
        [
          used('turn-3', { total: counts(120, 12), last: counts(20, 2) }),
          says('Third.', 'turn-3'),
          completed('turn-3'),
        ],
        'turn-3',
      ),
    ])

    session.prompt('First.')
    await sink.until('end', 1)
    session.prompt('Second.')
    await sink.until('end', 2)
    session.prompt('Third.')
    await sink.until('end', 3)

    const usageCalls = sink.calls.filter((call) => call[0] === 'usage')
    assert.equal(usageCalls.length, 2, `expected 2 usage emissions, got ${JSON.stringify(usageCalls)}`)
    assert.deepEqual(usageCalls[0]?.[1], { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10 })
    assert.deepEqual(usageCalls[0]?.[2], { inputTokens: 100, outputTokens: 10 })
    assert.deepEqual(usageCalls[1]?.[1], { inputTokens: 20, cachedInputTokens: 0, outputTokens: 2 })
    assert.equal(usageCalls[1]?.[2], undefined)
  },
)

test(
  'step-only turn 1 without total deduplicates a turn 2 replay carrying that same total and last',
  opts,
  async (t) => {
    const counts = (inputTokens: number, outputTokens: number) => ({
      inputTokens,
      cachedInputTokens: 0,
      outputTokens,
      reasoningOutputTokens: 0,
      totalTokens: inputTokens + outputTokens,
    })
    const used = (turnId: string, tokenUsage: object): Frame =>
      note('thread/tokenUsage/updated', { turnId, tokenUsage })

    const { session, sink } = await opened(t, {}, [
      turn([used('turn-1', { last: counts(20, 2) }), says('First.', 'turn-1'), completed('turn-1')], 'turn-1'),
      turn(
        [used('turn-2', { total: counts(20, 2), last: counts(20, 2) }), says('Second.', 'turn-2'), completed('turn-2')],
        'turn-2',
      ),
    ])

    session.prompt('First.')
    await sink.until('end', 1)
    session.prompt('Second.')
    await sink.until('end', 2)

    const usageCalls = sink.calls.filter((call) => call[0] === 'usage')
    assert.equal(usageCalls.length, 1, `expected only turn 1 usage, got ${JSON.stringify(usageCalls)}`)
    assert.deepEqual(usageCalls[0]?.[1], { inputTokens: 20, cachedInputTokens: 0, outputTokens: 2 })
    const order = sink.calls.flatMap(([method]) => (['delivered', 'usage', 'turnEnd'].includes(method) ? method : []))
    assert.deepEqual(order, ['delivered', 'usage', 'turnEnd', 'delivered', 'turnEnd'])
  },
)

test(
  'when thread/resume falls back to thread/fork, cumulative usage starting lower than priorUsage is still counted',
  opts,
  async (t) => {
    const forked = 'thread-forked-usage'
    const forkedFrame = reply({
      thread: { id: forked },
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      sandbox: { type: 'readOnly' },
    })
    const forkedNote = (method: string, params: object): Frame => ({
      method,
      params: { threadId: forked, ...params },
    })
    const step = {
      inputTokens: 300,
      cachedInputTokens: 100,
      outputTokens: 20,
      reasoningOutputTokens: 0,
      totalTokens: 320,
    }
    const held = () => on('thread/resume', [refuse(`thread ${THREAD} already has an active writer`)])
    const { session, sink } = await opened(
      t,
      { resumeId: THREAD, priorUsage: { inputTokens: 10_000, outputTokens: 500 } },
      [
        held(),
        held(),
        held(),
        held(),
        on('thread/fork', [forkedFrame]),
        on('turn/start', [
          named('turn-1'),
          forkedNote('turn/started', { turn: { id: 'turn-1', status: 'inProgress', error: null } }),
          forkedNote('thread/tokenUsage/updated', { turnId: 'turn-1', tokenUsage: { total: step, last: step } }),
          forkedNote('item/completed', {
            turnId: 'turn-1',
            item: { type: 'agentMessage', id: 'msg-1', text: 'Forked reply.' },
          }),
          forkedNote('turn/completed', { turn: { id: 'turn-1', status: 'completed', error: null } }),
        ]),
      ],
    )

    session.prompt('First turn on forked thread.')
    await sink.until('end', 1)

    assert.deepEqual(sink.of('ready'), [{ nativeId: forked, resumable: true }])
    assert.deepEqual(sink.of('usage'), [{ inputTokens: 300, cachedInputTokens: 100, outputTokens: 20 }])
  },
)

// Requests and automatic review

test('`readonly` and `write` settle every unexpected request directly and emit notices', opts, async (t) => {
  const question = ask('r-3', 'tool/requestUserInput', { questions: [{ id: 'q', question: 'Which?', options: null }] })
  for (const permission of ['readonly', 'write'] as Permission[]) {
    const asks = [
      approval('r-1', { availableDecisions: ['accept', 'decline', 'cancel'] }),
      approval('r-2', { availableDecisions: ['accept', 'cancel'] }),
      question,
    ]
    const { sink, sent } = await prompted(t, [turn(asks)], { permission })
    assert.deepEqual((await sent('r-1')).result, { decision: 'decline' }, permission)
    assert.deepEqual((await sent('r-2')).result, { decision: 'cancel' }, permission)
    assert.deepEqual((await sent('r-3')).result, { answers: {} }, permission)
    assert.ok(sink.trace.includes('notice permission_denied'), permission)
    assert.ok(sink.trace.includes('notice question_skipped'), permission)
  }
})

test('requests nobody can be asked about get the reply that grants nothing', opts, async (t) => {
  const replies: Record<string, Frame> = {
    'item/permissions/requestApproval': { result: { permissions: {}, scope: 'turn' } },
    'item/tool/call': { result: { contentItems: [], success: false } },
    applyPatchApproval: { result: { decision: 'abort' } },
    execCommandApproval: { result: { decision: 'abort' } },
    'mcpServer/elicitation/request': { result: { content: null } },
    'account/chatgptAuthTokens/refresh': { error: {} },
    'thread/notInventedYet': { error: {} },
  }
  const asks = Object.keys(replies).map((method) => ({ id: `r ${method}`, ...note(method, { turnId: 'turn-1' }) }))
  const { sent } = await prompted(t, [turn(asks)])
  for (const [method, safe] of Object.entries(replies)) {
    assert.partialDeepStrictEqual(await sent(`r ${method}`), safe, method)
  }
})

test('what the automatic review denied is a notice that names the action and the reason', opts, async (t) => {
  const reviewed = (status: string, command: string) => {
    const review = { status, riskLevel: 'high', rationale: 'It publishes.' }
    return note('item/autoApprovalReview/completed', { turnId: 'turn-1', review, action: { type: 'command', command } })
  }
  const frames = [reviewed('approved', 'npm test'), reviewed('denied', 'npm publish'), completed()]
  const { sink } = await ended(t, [turn(frames)], { permission: 'write' })
  assert.deepEqual(sink.trace, ['ready', 'delivered', 'notice permission_denied', 'end done'])
  for (const part of [/npm publish/, /It publishes\./]) assert.match(JSON.stringify(sink.of('event')), part)
})

// The end of a session

test('closing interrupts the turn, waits for its end and keeps the reply being written', opts, async (t) => {
  const last = [delta('answer'), completed('turn-1', 'interrupted')]
  const rules = [turn([delta('Half an ')]), on('turn/interrupt', [reply({})], 300, last)]
  const { sink, frames, close } = await prompted(t, rules)
  await sink.until(() => sink.of('progress').some(({ preview }) => preview === 'Half an '))
  const asked = performance.now()
  assert.deepEqual(await close(), { cleanup: 'confirmed' })
  assert.ok(performance.now() - asked < 4_000, 'it does not sit out the grace period')
  assert.deepEqual(frames('turn/interrupt')[0]?.params, { threadId: THREAD, turnId: 'turn-1' })
  // Whether the turn still ends on the sink is up to the adapter.
  assert.match(sink.trace.join(), /^ready,delivered,text Half an answer(,end \w+)?$/)
  assert.deepEqual(await close(), { cleanup: 'confirmed' }, 'what was confirmed stays confirmed')
})

test('a Codex that ignores the interrupt is killed after five seconds', opts, async (t) => {
  const { sink, close } = await prompted(t, [turn([delta('Half')]), on('turn/interrupt', [reply({})])])
  await sink.until(() => sink.of('progress').some(({ preview }) => preview === 'Half'))
  const asked = performance.now()
  assert.deepEqual(await close(), { cleanup: 'confirmed' })
  const waited = performance.now() - asked
  assert.ok(waited > 4_000 && waited < 10_000, `waited ${waited} ms`)
  assert.ok(sink.trace.includes('text Half'))
})

test('closing an open thread unsubscribes it before tearing down the process', opts, async (t) => {
  const { frames, close } = await opened(t)
  assert.deepEqual(await close(), { cleanup: 'confirmed' })
  assert.deepEqual(
    frames('thread/unsubscribe').map((f) => f.params),
    [{ threadId: THREAD }],
  )
})

test('closing settles promptly when Codex exits on thread/unsubscribe without replying', opts, async (t) => {
  const { sink, frames, close } = await opened(t, {}, [{ ...on('thread/unsubscribe'), exit: 0 }])
  const asked = performance.now()
  const closed = await close()
  const waited = performance.now() - asked
  assert.ok(waited < 400, `waited ${waited} ms (expected well under the 500 ms unsubscribe timeout)`)
  assert.ok(closed.cleanup === 'confirmed' || closed.cleanup === 'unconfirmed')
  assert.deepEqual(sink.trace, ['ready'])
  assert.deepEqual(
    frames('thread/unsubscribe').map((f) => f.params),
    [{ threadId: THREAD }],
  )
})

test(
  'calling close() concurrently twice shares shutdown and sends thread/unsubscribe at most once',
  opts,
  async (t) => {
    const { frames, close } = await opened(t, {}, [on('thread/unsubscribe', 200, [reply({})])])
    const [first, second] = await Promise.all([close(), close()])
    assert.deepEqual(first, { cleanup: 'confirmed' })
    assert.deepEqual(second, { cleanup: 'confirmed' })
    assert.deepEqual(
      frames('thread/unsubscribe').map((f) => f.params),
      [{ threadId: THREAD }],
    )
  },
)

test('closing during the handshake ends it without a word', opts, async (t) => {
  const { sink, frames, sent, close } = start(t, {}, [on('initialize')])
  await sent('initialize')
  assert.deepEqual(await close(), { cleanup: 'confirmed' })
  assert.deepEqual(sink.trace, [])
  assert.deepEqual(frames('thread/unsubscribe'), [])
})

test('a Codex that exits in a turn has crashed, and its last words count', opts, async (t) => {
  const { sink, close } = await prompted(t, [{ ...turn([says('Last words.')]), exit: 3 }])
  await sink.until('closed')
  assert.deepEqual(sink.trace, ['ready', 'delivered', 'text Last words.', 'closed crashed'])
  assert.deepEqual(await close(), { cleanup: 'unconfirmed', root: 'exited' })
})

test('a Codex that cannot be started leaves nothing to clean up', opts, async (t) => {
  const missing = process.platform === 'win32' ? 'C:\\nowhere\\codex.exe' : '/nonexistent/codex'
  const create = () => codex.create({ file: missing, args: [] })
  const { sink, close } = open(t, create, { rules: [] })
  await sink.until('closed')
  assert.deepEqual(await close(), { cleanup: 'confirmed' })
})

test('a line of more than 128 MiB is a protocol failure, not a crash', opts, async (t) => {
  const { sink } = await prompted(t, [on('turn/start', [{ fill: 129 * 2 ** 20 }])])
  await sink.until('closed')
  assert.deepEqual(sink.trace, ['ready', 'closed protocol'])
})

test(
  'C1/O1/O3: Codex merges addDirs into writable_roots, reports context fill and compaction, and emits subagent notices without raw IDs',
  opts,
  async (t) => {
    const existingRoot = '/workspace/existing'
    const extraDir = '/workspace/sibling'
    const tokenUsage = note('thread/tokenUsage/updated', {
      turnId: 'turn-1',
      tokenUsage: {
        modelContextWindow: 258_400,
        last: {
          inputTokens: 40_000,
          cachedInputTokens: 20_000,
          outputTokens: 1_200,
          reasoningOutputTokens: 200,
          totalTokens: 41_200,
        },
        total: {
          inputTokens: 40_000,
          cachedInputTokens: 20_000,
          outputTokens: 1_200,
          reasoningOutputTokens: 200,
          totalTokens: 41_200,
        },
      },
    })
    const rig = await ended(
      t,
      [
        turn([
          item('started', {
            type: 'collabAgentToolCall',
            id: 'collab-1',
            tool: 'spawn_agent',
            model: 'gpt-6.3-astra',
            agentThreadId: 'secret-sub-uuid-1234',
          }),
          item('completed', {
            type: 'collabAgentToolCall',
            id: 'collab-1',
            tool: 'spawn_agent',
            status: 'completed',
          }),
          note('subAgentActivity', { kind: 'searching', status: 'running' }),
          note('thread/compacted', {}),
          tokenUsage,
          says('Reviewed.'),
          completed(),
        ]),
      ],
      {
        permission: 'write',
        addDirs: [extraDir, existingRoot],
        config: reply({
          config: { sandbox_workspace_write: { writable_roots: [existingRoot] } },
          origins: {},
        }),
      },
    )

    const startParams = rig.frames('thread/start')[0]?.params as { config?: Record<string, unknown> } | undefined
    assert.deepEqual(startParams?.config?.['sandbox_workspace_write.writable_roots'], [existingRoot, extraDir])
    assert.deepEqual(rig.sink.of('context'), [{ used: 41_200, size: 258_400 }])

    const notices = rig.sink
      .of('event')
      .filter((ev) => ev.type === 'notice')
      .map((ev) => ({ kind: ev.kind, text: ev.text }))
    assert.deepEqual(notices, [
      { kind: 'subagent', text: 'Subagent spawn_agent (gpt-6.3-astra) started.' },
      { kind: 'subagent', text: 'Subagent spawn_agent completed.' },
      { kind: 'subagent', text: 'Subagent searching running.' },
      { kind: 'compacted', text: 'Codex compacted the conversation context.' },
    ])
    assert.equal(JSON.stringify(notices).includes('secret-sub-uuid-1234'), false)
  },
)

test(
  'thread/compacted resets lastUsageTotal so a post-compaction lower counter counts while out-of-order replays stay ignored',
  opts,
  async (t) => {
    const usageNote = (turnId: string, lastIn: number, lastOut: number, totalIn: number, totalOut: number) =>
      note('thread/tokenUsage/updated', {
        turnId,
        tokenUsage: {
          last: { inputTokens: lastIn, cachedInputTokens: 0, outputTokens: lastOut, totalTokens: lastIn + lastOut },
          total: {
            inputTokens: totalIn,
            cachedInputTokens: 0,
            outputTokens: totalOut,
            totalTokens: totalIn + totalOut,
          },
        },
      })

    const { sink, session } = await opened(t, {}, [
      turn(
        [
          usageNote('turn-1', 1000, 100, 1000, 100),
          // Out-of-order replay lower than 1000 without compaction must still be ignored.
          usageNote('turn-1', 400, 40, 400, 40),
          says('Before compaction.', 'turn-1'),
          completed('turn-1'),
        ],
        'turn-1',
      ),
      turn(
        [
          note('thread/compacted', {}),
          // Post-compaction cumulative counter resets lower (200 < 1000) and MUST be counted.
          usageNote('turn-2', 200, 25, 200, 25),
          says('After compaction.', 'turn-2'),
          completed('turn-2'),
        ],
        'turn-2',
      ),
    ])

    session.prompt('First.')
    await sink.until('end', 1)
    session.prompt('Second.')
    await sink.until('end', 2)

    assert.deepEqual(sink.of('usage'), [
      { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 100 },
      { inputTokens: 200, cachedInputTokens: 0, outputTokens: 25 },
    ])
  },
)

// ── The script ──────────────────────────────────────────────────────────────

interface Setup extends Partial<OpenOptions> {
  version?: string
  /** The frame that answers config/read. */
  config?: Frame
  /** What the thread reports differently from what was asked. */
  thread?: object
}

/** Opens a session. `rules` come before those of an ordinary handshake. */
function start(t: TestContext, setup: Setup = {}, rules: Rule[] = []): Rig {
  const { version = '0.173.0', config = reply({ config: {}, origins: {} }), thread, ...options } = setup
  const { sandbox, ...policy } = POLICY[options.permission ?? 'readonly']
  const granted = { approvalsReviewer: 'user', ...policy, sandbox: { type: SANDBOX[sandbox] }, ...thread }
  const openedFrame = reply({ thread: { id: THREAD }, model: 'gpt-6.2-sol', reasoningEffort: 'high', ...granted })
  const handshake = [
    on('initialize', [reply({ userAgent: `sidelit/${version}` })]),
    on('config/read', [config]),
    on('thread/start', [openedFrame]),
    on('thread/resume', [openedFrame]),
    on('thread/name/set', [reply({})]),
    // For a turn that a test leaves open.
    on('turn/interrupt', [reply({}), completed('turn-1', 'interrupted')]),
    on('thread/unsubscribe', [reply({})]),
  ]
  return open(t, codex.create, { version: `codex-cli ${version}`, rules: [...rules, ...handshake] }, options)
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
  rig.session.prompt('Review the diff.', { model: 'gpt-6.2-astra', effort: 'xhigh' })
  return rig
}
/** The same, after its turn. */
async function ended(t: TestContext, rules: Rule[], setup?: Setup): Promise<Rig> {
  const rig = await prompted(t, rules, setup)
  await rig.sink.until('end')
  return rig
}

/** What Codex writes for the next prompt, in one chunk. */
function turn(frames: Frame[], id?: string): Rule {
  return on('turn/start', [named(id), started(id), ...frames])
}
function named(id = 'turn-1'): Frame {
  return reply({ turn: { id, status: 'inProgress', error: null } })
}
function note(method: string, params: object): Frame {
  return { method, params: { threadId: THREAD, ...params } }
}
function started(id = 'turn-1'): Frame {
  return note('turn/started', { turn: { id, status: 'inProgress', error: null } })
}
function completed(id = 'turn-1', status = 'completed', error: object | null = null): Frame {
  return note('turn/completed', { turn: { id, status, error } })
}
function item(when: 'started' | 'completed', item: object, turnId = 'turn-1'): Frame {
  return note(`item/${when}`, { turnId, item })
}
function says(text: string, turnId?: string): Frame {
  return item('completed', { type: 'agentMessage', id: 'msg-1', text }, turnId)
}
function delta(text: string): Frame {
  return note('item/agentMessage/delta', { turnId: 'turn-1', itemId: 'msg-1', delta: text })
}
function ask(id: string, method: string, params: object = {}): Frame {
  return { id, ...note(`item/${method}`, { turnId: 'turn-1', itemId: 'call-1', ...params }) }
}
function approval(id: string, params?: object): Frame {
  return ask(id, 'commandExecution/requestApproval', {
    command: 'git push',
    reason: 'It needs the network.',
    ...params,
  })
}

/** One row of model/list. */
function listedModel(id: string, efforts: string[], defaultReasoningEffort: string) {
  const supportedReasoningEfforts = efforts.map((reasoningEffort) => ({ reasoningEffort }))
  return { model: id, id, displayName: id, supportedReasoningEfforts, defaultReasoningEffort, hidden: false }
}

/** A configuration with these MCP servers, each turned on by a layer of this type. */
function mcpServers(names: string[], type = 'user'): Frame {
  const servers = names.map((name) => [name, { command: 'python3', enabled: true }])
  const origins = names.map((name) => [`mcp_servers.${name}.enabled`, { name: { type }, version: 'sha256:x' }])
  return reply({ config: { mcp_servers: Object.fromEntries(servers) }, origins: Object.fromEntries(origins) })
}

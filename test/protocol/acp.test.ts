// The generic ACP adapter: any program that speaks the Agent Client Protocol, with nothing known about its vendor.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import { type TestContext, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { acp } from '../../sidelit/scripts/protocol/adapters/acp.ts'
import type { OpenOptions } from '../../sidelit/scripts/protocol/types.ts'
import { type Frame, on, open, type Rig, type Rule, refuse, reply } from './recording-sink.ts'

const opts = { timeout: 30_000 }
const SESSION = 'acp-1'
const RESUMES = { loadSession: true, sessionCapabilities: { resume: {} } }
const OPTIONS = [
  { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
  { optionId: 'always', kind: 'allow_always', name: 'Always allow' },
  { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
]
const selected = (optionId: string) => ({ outcome: { outcome: 'selected', optionId } })

test('a program is started as configured with JSON-RPC 2.0 and no client capabilities', opts, async (t) => {
  const agent = acp({ file: process.execPath, args: [] }, {})
  assert.equal(agent.stallAfterSec, undefined)
  const { launch, frames, cwd } = await opened(t)
  assert.deepEqual(launch(), { args: [], cwd, env: { MY_AGENT_HOME: 'C:\\agent' } })
  const clientCapabilities = { fs: { readTextFile: false, writeTextFile: false }, terminal: false }
  assert.partialDeepStrictEqual(frames('initialize')[0]?.params, { protocolVersion: 1, clientCapabilities })
  assert.deepEqual(frames('session/new')[0]?.params, { cwd, mcpServers: [] })
  for (const frame of frames()) assert.partialDeepStrictEqual(frame, { jsonrpc: '2.0' })
})

test('a conversation is resumed the cheapest way the program has, if it has one', opts, async (t) => {
  for (const [capabilities, method] of [
    [{}, undefined],
    [{ loadSession: true }, 'session/load'],
    [RESUMES, 'session/resume'],
  ] as const) {
    const first = await opened(t, { capabilities })
    assert.deepEqual(first.sink.of('ready'), [{ nativeId: SESSION, resumable: method !== undefined }])
    if (!method) continue
    const { sink, cwd, frames } = await opened(t, { capabilities, resumeId: SESSION })
    assert.deepEqual(sink.of('ready'), [{ nativeId: SESSION, resumable: true }])
    const reopened = frames().filter((frame) => frame.method?.startsWith('session/'))
    assert.partialDeepStrictEqual(reopened, [{ method, params: { sessionId: SESSION, cwd, mcpServers: [] } }])
  }
})

test('a replayed history is dropped up to the very reply that ends it', opts, async (t) => {
  const call = update({ sessionUpdate: 'tool_call', toolCallId: 'old', title: 'ls', status: 'completed' })
  const replay = on('session/load', [text('Old answer.'), call, reply({}), text('New words.')])
  const { sink, session } = await opened(t, { capabilities: { loadSession: true }, resumeId: SESSION }, [
    replay,
    prompt([end()]),
  ])
  session.prompt('Go on.')
  await sink.until('end')
  assert.deepEqual(sink.trace, ['ready', 'text New words.', 'delivered', 'end done'])
})

test(
  'text arriving after ready and before the first prompt is emitted immediately, before prompt is called',
  opts,
  async (t) => {
    const { sink, session } = await opened(t, {}, [
      on('session/new', [reply({ sessionId: SESSION }), text('Before prompt')]),
      prompt([text('Turn one.'), end()]),
    ])
    await sink.until('text Before prompt')
    assert.deepEqual(sink.trace, ['ready', 'text Before prompt'])
    session.prompt('Go.')
    await sink.until('end')
    assert.deepEqual(sink.trace, ['ready', 'text Before prompt', 'delivered', 'text Turn one.', 'end done'])
  },
)

test('text becomes one reply up to the next tool call or the end, in the order of the wire', opts, async (t) => {
  const call = update({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'npm test', status: 'pending' })
  const changed = (status: string) => update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status })
  const tool = [call, changed('in_progress'), changed('in_progress'), changed('failed')]
  const { sink } = await prompted(t, [prompt([text('Let me '), text('look.'), ...tool, text('It fails.'), end()])])
  await sink.until('end')
  const calls = ['tool c1 started', 'tool c1 failed']
  assert.deepEqual(sink.trace, ['ready', 'delivered', 'text Let me look.', ...calls, 'text It fails.', 'end done'])
})

test('tool event names fall back in order from name to title to kind to Tool', opts, async (t) => {
  const frames = [
    update({
      sessionUpdate: 'tool_call',
      toolCallId: 't1',
      status: 'in_progress',
      name: 'read_file',
      title: 'Read a.ts',
      kind: 'read',
    }),
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' }),
    update({
      sessionUpdate: 'tool_call',
      toolCallId: 't2',
      status: 'in_progress',
      title: 'npm test',
      kind: 'execute',
    }),
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'completed' }),
    update({ sessionUpdate: 'tool_call', toolCallId: 't3', status: 'in_progress', kind: 'search' }),
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't3', status: 'completed' }),
    update({ sessionUpdate: 'tool_call', toolCallId: 't4', status: 'in_progress' }),
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't4', status: 'completed' }),
    end(),
  ]
  const { sink } = await prompted(t, [prompt(frames)])
  await sink.until('end')
  const tools = sink.of('event').filter((event) => event.type === 'tool')
  assert.deepEqual(
    tools.map(({ key, name, status }) => [key, name, status]),
    [
      ['t1', 'read_file', 'started'],
      ['t1', 'read_file', 'completed'],
      ['t2', 'npm test', 'started'],
      ['t2', 'npm test', 'completed'],
      ['t3', 'search', 'started'],
      ['t3', 'search', 'completed'],
      ['t4', 'Tool', 'started'],
      ['t4', 'Tool', 'completed'],
    ],
  )
})

test('open tools are synthesized as failed without ms before turnEnd or unexpected close', opts, async (t) => {
  const startTool = (toolCallId: string, fields: object) =>
    update({ sessionUpdate: 'tool_call', toolCallId, status: 'in_progress', ...fields })
  const endTool = (toolCallId: string, status: string) =>
    update({ sessionUpdate: 'tool_call_update', toolCallId, status })

  const { sink, session } = await opened(t, {}, [
    prompt([
      startTool('done1', { name: 'read_file' }),
      endTool('done1', 'completed'),
      startTool('open1', { name: 'run_command' }),
      end(),
    ]),
    prompt([
      startTool('done2', { name: 'read_file' }),
      endTool('done2', 'failed'),
      startTool('open2', { title: 'npm test' }),
      end('refusal'),
    ]),
    prompt([text('Clean.'), end()]),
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
  assert.deepEqual(sink.trace.slice(t2Start), [
    'delivered',
    'tool done2 started',
    'tool done2 failed',
    'tool open2 started',
    'tool open2 failed',
    'end error/other',
  ])

  const t3Start = sink.trace.length
  session.prompt('Turn 3.')
  await sink.until('end', 3)
  assert.deepEqual(sink.trace.slice(t3Start), ['delivered', 'text Clean.', 'end done'])

  const tools = sink.of('event').filter((event) => event.type === 'tool')
  assert.deepEqual(
    tools.find((event) => event.key === 'open1' && event.status === 'failed'),
    { type: 'tool', key: 'open1', name: 'run_command', status: 'failed' },
  )
  assert.deepEqual(
    tools.find((event) => event.key === 'open2' && event.status === 'failed'),
    { type: 'tool', key: 'open2', name: 'npm test', status: 'failed' },
  )

  const crashed = await prompted(t, [{ ...prompt([startTool('open3', { kind: 'search' })]), exit: 3 }])
  await crashed.sink.until('closed crashed')
  assert.deepEqual(crashed.sink.trace, [
    'ready',
    'delivered',
    'tool open3 started',
    'tool open3 failed',
    'closed crashed',
  ])
  const crashedTool = crashed.sink.of('event').find((event) => event.type === 'tool' && event.status === 'failed')
  assert.deepEqual(crashedTool, { type: 'tool', key: 'open3', name: 'search', status: 'failed' })

  const graceful = await prompted(t, [prompt([startTool('open4', { name: 'run_command' })])])
  await graceful.sink.until('tool open4 started')
  assert.deepEqual(await graceful.close(), { cleanup: 'confirmed' })
  assert.deepEqual(graceful.sink.trace, ['ready', 'delivered', 'tool open4 started', 'tool open4 failed'])
  assert.deepEqual(
    graceful.sink.of('event').filter((event) => event.type === 'tool' && event.status === 'failed'),
    [{ type: 'tool', key: 'open4', name: 'run_command', status: 'failed' }],
  )
  assert.equal(graceful.sink.of('turnEnd').length, 0)
  assert.equal(graceful.sink.of('closed').length, 0)

  const forced = await prompted(t, [prompt([startTool('open5', { title: 'npm test' })]), on('session/cancel')])
  await forced.sink.until('tool open5 started')
  assert.deepEqual(await forced.close(), { cleanup: 'confirmed' })
  assert.deepEqual(forced.sink.trace, ['ready', 'delivered', 'tool open5 started', 'tool open5 failed'])
  assert.deepEqual(
    forced.sink.of('event').filter((event) => event.type === 'tool' && event.status === 'failed'),
    [{ type: 'tool', key: 'open5', name: 'npm test', status: 'failed' }],
  )
  assert.equal(forced.sink.of('turnEnd').length, 0)
  assert.equal(forced.sink.of('closed').length, 0)
})

test('a turn ends by its stop reason, or as an error that says why', opts, async (t) => {
  const endings: [Frame, RegExp][] = [
    [end(), /^end done$/],
    [end('max_tokens'), /^end (done|error\/)/],
    [end('refusal'), /^end error\/other$/],
    [refuse('Authentication required', -32000), /^end error\/auth$/],
    [refuse('the model is overloaded', -32603), /^end error\/(?!auth)/],
  ]
  const turns = endings.map(([frame]) => prompt([text('Some words.'), frame]))
  const { sink, session } = await opened(t, {}, turns)
  for (const [index, [frame, ending]] of endings.entries()) {
    session.prompt('Go on.')
    await sink.until('end', index + 1)
    const [delivered, replyText, last = ''] = sink.trace.slice(-3)
    assert.deepEqual([delivered, replyText], ['delivered', 'text Some words.'])
    assert.match(last, ending, JSON.stringify(frame))
  }
  assert.match(sink.of('turnEnd').at(-1)?.detail ?? '', /overloaded/)
})

test(
  'an auth RPC error from session/set_config_option or session/set_model during prompt preserves kind auth',
  opts,
  async (t) => {
    const configOptions = [
      {
        id: 'model',
        name: 'model',
        category: 'model',
        type: 'select',
        currentValue: 'model-a',
        options: [
          { value: 'model-a', name: 'model-a' },
          { value: 'model-b', name: 'model-b' },
        ],
      },
    ]
    const viaConfig = await opened(t, {}, [
      on('session/new', [reply({ sessionId: SESSION, configOptions })]),
      on('session/set_config_option', [refuse('Authentication required', -32000)]),
    ])
    viaConfig.session.prompt('Go on.', { model: 'model-b' })
    await viaConfig.sink.until('end')
    assert.equal(viaConfig.frames('session/set_config_option').length, 1)
    assert.equal(viaConfig.frames('session/prompt').length, 0)
    assert.deepEqual(viaConfig.sink.trace, ['ready', 'delivered', 'end error/auth'])
    assert.equal(viaConfig.sink.of('turnEnd')[0]?.kind, 'auth')

    const models = {
      currentModelId: 'model-a',
      availableModels: [
        { modelId: 'model-a', name: 'model-a' },
        { modelId: 'model-b', name: 'model-b' },
      ],
    }
    const viaModel = await opened(t, {}, [
      on('session/new', [reply({ sessionId: SESSION, models })]),
      on('session/set_model', [refuse('Authentication required', -32000)]),
    ])
    viaModel.session.prompt('Go on.', { model: 'model-b' })
    await viaModel.sink.until('end')
    assert.equal(viaModel.frames('session/set_model').length, 1)
    assert.equal(viaModel.frames('session/prompt').length, 0)
    assert.deepEqual(viaModel.sink.trace, ['ready', 'delivered', 'end error/auth'])
    assert.equal(viaModel.sink.of('turnEnd')[0]?.kind, 'auth')
  },
)

test(
  'partial selection failure rolls back the model config option before turnEnd so the next prompt keeps the prior default',
  opts,
  async (t) => {
    const optionsWith = (model: string, effort = 'high') => [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: model,
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'other-model', name: 'Other Model' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thinking Level',
        category: 'thought_level',
        type: 'select',
        currentValue: effort,
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
    ]

    const { sink, session, frames } = await opened(t, {}, [
      on('session/new', [reply({ sessionId: SESSION, configOptions: optionsWith('gemini-4-neon') })]),
      prompt([text('Turn 1.'), end()]),
      on({ method: 'session/set_config_option', params: { configId: 'model', value: 'other-model' } }, [
        reply({ configOptions: optionsWith('other-model') }),
      ]),
      on({ method: 'session/set_config_option', params: { configId: 'thought_level', value: 'bogus' } }, [
        refuse('Unknown thought level: bogus'),
      ]),
      on({ method: 'session/set_config_option', params: { configId: 'model', value: 'gemini-4-neon' } }, [
        reply({ configOptions: optionsWith('gemini-4-neon') }),
      ]),
      prompt([text('Turn 3.'), end()]),
    ])

    session.prompt('First.')
    await sink.until('end', 1)

    session.prompt('Second.', { model: 'other-model', effort: 'bogus' })
    await sink.until('end', 2)
    assert.partialDeepStrictEqual(sink.of('turnEnd')[1], { reason: 'error', kind: 'config', unsent: true })
    assert.equal(frames('session/prompt').length, 1)
    assert.deepEqual(
      frames('session/set_config_option').map((f) => f.params),
      [
        { sessionId: SESSION, configId: 'model', value: 'other-model' },
        { sessionId: SESSION, configId: 'thought_level', value: 'bogus' },
        { sessionId: SESSION, configId: 'model', value: 'gemini-4-neon' },
      ],
    )

    session.prompt('Third.')
    await sink.until('end', 3)
    assert.equal(frames('session/prompt').length, 2)
    assert.equal(frames('session/set_config_option').length, 3)
    assert.deepEqual(sink.trace, [
      'ready',
      'delivered',
      'text Turn 1.',
      'end done',
      'delivered',
      'end error/config',
      'delivered',
      'text Turn 3.',
      'end done',
    ])
  },
)

test(
  'rejected session/set_model emits unsent without dirty, while failed rollback after model change emits unsent and dirty',
  opts,
  async (t) => {
    const models = {
      currentModelId: 'model-a',
      availableModels: [
        { modelId: 'model-a', name: 'model-a' },
        { modelId: 'model-b', name: 'model-b' },
      ],
    }

    // Rejected session/set_model (!modelChanged): unsent without dirty.
    const rejected = await opened(t, {}, [
      on('session/new', [reply({ sessionId: SESSION, models })]),
      on('session/set_model', [refuse('Unknown model')]),
    ])
    rejected.session.prompt('Go on.', { model: 'model-b' })
    await rejected.sink.until('end')
    const rejectedEnd = rejected.sink.of('turnEnd')[0] as ({ dirty?: true } & Record<string, unknown>) | undefined
    assert.partialDeepStrictEqual(rejectedEnd, { reason: 'error', kind: 'config', unsent: true })
    assert.equal(rejectedEnd?.dirty, undefined)
    assert.equal(rejected.frames('session/prompt').length, 0)

    // modelChanged via session/set_model succeeded, effort failed, and rollback to priorModel failed: unsent + dirty.
    const effortOption = [
      {
        id: 'thought_level',
        name: 'Thinking Level',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
    ]
    const dirtyViaSetModel = await opened(t, {}, [
      on('session/new', [reply({ sessionId: SESSION, models, configOptions: effortOption })]),
      on({ method: 'session/set_model', params: { modelId: 'model-b' } }, [reply({})]),
      on({ method: 'session/set_config_option', params: { configId: 'thought_level', value: 'bogus' } }, [
        refuse('Unknown thought level: bogus'),
      ]),
      on({ method: 'session/set_model', params: { modelId: 'model-a' } }, [refuse('Rollback failed')]),
    ])
    dirtyViaSetModel.session.prompt('Go on.', { model: 'model-b', effort: 'bogus' })
    await dirtyViaSetModel.sink.until('end')
    assert.partialDeepStrictEqual(dirtyViaSetModel.sink.of('turnEnd')[0], {
      reason: 'error',
      kind: 'config',
      unsent: true,
      dirty: true,
    })
    assert.equal(dirtyViaSetModel.frames('session/prompt').length, 0)

    // modelChanged via session/set_config_option succeeded, effort failed, and rollback failed: unsent + dirty.
    const optionsWith = (model: string) => [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: model,
        options: [
          { value: 'model-a', name: 'Model A' },
          { value: 'model-b', name: 'Model B' },
        ],
      },
      ...effortOption,
    ]
    const dirtyViaConfig = await opened(t, {}, [
      on('session/new', [reply({ sessionId: SESSION, configOptions: optionsWith('model-a') })]),
      on({ method: 'session/set_config_option', params: { configId: 'model', value: 'model-b' } }, [
        reply({ configOptions: optionsWith('model-b') }),
      ]),
      on({ method: 'session/set_config_option', params: { configId: 'thought_level', value: 'bogus' } }, [
        refuse('Unknown thought level: bogus'),
      ]),
      on({ method: 'session/set_config_option', params: { configId: 'model', value: 'model-a' } }, [
        refuse('Rollback failed'),
      ]),
    ])
    dirtyViaConfig.session.prompt('Go on.', { model: 'model-b', effort: 'bogus' })
    await dirtyViaConfig.sink.until('end')
    assert.partialDeepStrictEqual(dirtyViaConfig.sink.of('turnEnd')[0], {
      reason: 'error',
      kind: 'config',
      unsent: true,
      dirty: true,
    })
    assert.equal(dirtyViaConfig.frames('session/prompt').length, 0)
  },
)

test(
  'rollback session/set_config_option returning ok while currentValue stays on the new model emits unsent and dirty',
  opts,
  async (t) => {
    const optionsWith = (model: string, effort = 'high') => [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: model,
        options: [
          { value: 'model-a', name: 'Model A' },
          { value: 'model-b', name: 'Model B' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thinking Level',
        category: 'thought_level',
        type: 'select',
        currentValue: effort,
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
    ]

    const { sink, session, frames } = await opened(t, {}, [
      on('session/new', [reply({ sessionId: SESSION, configOptions: optionsWith('model-a') })]),
      on({ method: 'session/set_config_option', params: { configId: 'model', value: 'model-b' } }, [
        reply({ configOptions: optionsWith('model-b') }),
      ]),
      on({ method: 'session/set_config_option', params: { configId: 'thought_level', value: 'bogus' } }, [
        refuse('Unknown thought level: bogus'),
      ]),
      on({ method: 'session/set_config_option', params: { configId: 'model', value: 'model-a' } }, [
        reply({ configOptions: optionsWith('model-b') }),
      ]),
    ])

    session.prompt('Go on.', { model: 'model-b', effort: 'bogus' })
    await sink.until('end')

    assert.partialDeepStrictEqual(sink.of('turnEnd')[0], {
      reason: 'error',
      kind: 'config',
      unsent: true,
      dirty: true,
    })
    assert.equal(frames('session/prompt').length, 0)
    assert.deepEqual(
      frames('session/set_config_option').map((f) => f.params),
      [
        { sessionId: SESSION, configId: 'model', value: 'model-b' },
        { sessionId: SESSION, configId: 'thought_level', value: 'bogus' },
        { sessionId: SESSION, configId: 'model', value: 'model-a' },
      ],
    )
  },
)

test('model rollback that leaves vendor-drifted effort changed emits unsent and dirty', opts, async (t) => {
  const optionsWith = (model: string, effort: string) => [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: model,
      options: [
        { value: 'alpha', name: 'Alpha' },
        { value: 'beta', name: 'Beta' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      currentValue: effort,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ]

  const { sink, session, frames } = await opened(t, {}, [
    on('session/new', [reply({ sessionId: SESSION, configOptions: optionsWith('alpha', 'low') })]),
    on({ method: 'session/set_config_option', params: { configId: 'model', value: 'beta' } }, [
      reply({ configOptions: optionsWith('beta', 'medium') }),
    ]),
    on({ method: 'session/set_config_option', params: { configId: 'thought_level', value: 'high' } }, [
      refuse('Unsupported thought level: high'),
    ]),
    on({ method: 'session/set_config_option', params: { configId: 'model', value: 'alpha' } }, [
      reply({ configOptions: optionsWith('alpha', 'medium') }),
    ]),
    on({ method: 'session/set_config_option', params: { configId: 'thought_level', value: 'low' } }, [
      reply({ configOptions: optionsWith('alpha', 'medium') }),
    ]),
  ])

  session.prompt('Go on.', { model: 'beta', effort: 'high' })
  await sink.until('end')

  assert.partialDeepStrictEqual(sink.of('turnEnd')[0], {
    reason: 'error',
    kind: 'config',
    unsent: true,
    dirty: true,
  })
  assert.equal(frames('session/prompt').length, 0)
  assert.deepEqual(
    frames('session/set_config_option')
      .slice(0, 3)
      .map((f) => f.params),
    [
      { sessionId: SESSION, configId: 'model', value: 'beta' },
      { sessionId: SESSION, configId: 'thought_level', value: 'high' },
      { sessionId: SESSION, configId: 'model', value: 'alpha' },
    ],
  )
})

test('session/set_config_option timeout emits unsent and dirty without sending the prompt', opts, async (t) => {
  const optionsWith = (model: string, effort = 'high') => [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: model,
      options: [
        { value: 'model-a', name: 'Model A' },
        { value: 'model-b', name: 'Model B' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      currentValue: effort,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ],
    },
  ]

  await t.test('model option timeout', async (sub) => {
    const modelTimeout = await opened(sub, {}, [
      on('session/new', [reply({ sessionId: SESSION, configOptions: optionsWith('model-a') })]),
      on({ method: 'session/set_config_option', params: { configId: 'model', value: 'model-b' } }),
    ])
    sub.mock.timers.enable({ apis: ['setTimeout'] })
    try {
      modelTimeout.session.prompt('Go on.', { model: 'model-b' })
      await modelTimeout.sink.until(
        () => modelTimeout.frames('session/set_config_option').length === 1,
        1,
        'model session/set_config_option',
      )
      assert.equal(modelTimeout.sink.of('turnEnd').length, 0)
      sub.mock.timers.tick(30_000)
    } finally {
      sub.mock.timers.reset()
    }
    await modelTimeout.sink.until('end')
    const modelEnd = modelTimeout.sink.of('turnEnd')[0]
    assert.match(modelEnd?.detail ?? '', /Prompt was not sent\./)
    assert.match(modelEnd?.detail ?? '', /timed?\s*out/i)
    assert.match(modelEnd?.detail ?? '', /session\/set_config_option/)
    assert.equal(modelTimeout.frames('session/prompt').length, 0)
    assert.partialDeepStrictEqual(modelEnd, { reason: 'error', kind: 'config', unsent: true, dirty: true })
  })

  await t.test('effort option timeout (effort-only)', async (sub) => {
    const effortTimeout = await opened(sub, {}, [
      on('session/new', [reply({ sessionId: SESSION, configOptions: optionsWith('model-a', 'high') })]),
      on({ method: 'session/set_config_option', params: { configId: 'thought_level', value: 'low' } }),
    ])
    sub.mock.timers.enable({ apis: ['setTimeout'] })
    try {
      effortTimeout.session.prompt('Go on.', { effort: 'low' })
      await effortTimeout.sink.until(
        () => effortTimeout.frames('session/set_config_option').length === 1,
        1,
        'effort session/set_config_option',
      )
      assert.equal(effortTimeout.sink.of('turnEnd').length, 0)
      sub.mock.timers.tick(30_000)
    } finally {
      sub.mock.timers.reset()
    }
    await effortTimeout.sink.until('end')
    const effortEnd = effortTimeout.sink.of('turnEnd')[0]
    assert.match(effortEnd?.detail ?? '', /Prompt was not sent\./)
    assert.match(effortEnd?.detail ?? '', /timed?\s*out/i)
    assert.match(effortEnd?.detail ?? '', /session\/set_config_option/)
    assert.equal(effortTimeout.frames('session/prompt').length, 0)
    assert.partialDeepStrictEqual(effortEnd, { reason: 'error', kind: 'config', unsent: true, dirty: true })
  })

  await t.test('effort option timeout after model option even when model rollback succeeds', async (sub) => {
    const effortAfterModel = await opened(sub, {}, [
      on('session/new', [reply({ sessionId: SESSION, configOptions: optionsWith('model-a', 'high') })]),
      on({ method: 'session/set_config_option', params: { configId: 'model', value: 'model-b' } }, [
        reply({ configOptions: optionsWith('model-b', 'high') }),
      ]),
      on({ method: 'session/set_config_option', params: { configId: 'thought_level', value: 'low' } }),
      on({ method: 'session/set_config_option', params: { configId: 'model', value: 'model-a' } }, [
        reply({ configOptions: optionsWith('model-a', 'high') }),
      ]),
    ])
    sub.mock.timers.enable({ apis: ['setTimeout'] })
    try {
      effortAfterModel.session.prompt('Go on.', { model: 'model-b', effort: 'low' })
      await effortAfterModel.sink.until(
        () => effortAfterModel.frames('session/set_config_option').length === 2,
        1,
        'effort session/set_config_option after model',
      )
      assert.equal(effortAfterModel.sink.of('turnEnd').length, 0)
      sub.mock.timers.tick(30_000)
    } finally {
      sub.mock.timers.reset()
    }
    await effortAfterModel.sink.until('end')
    const afterModelEnd = effortAfterModel.sink.of('turnEnd')[0]
    assert.match(afterModelEnd?.detail ?? '', /Prompt was not sent\./)
    assert.match(afterModelEnd?.detail ?? '', /timed?\s*out/i)
    assert.match(afterModelEnd?.detail ?? '', /session\/set_config_option/)
    assert.equal(effortAfterModel.frames('session/prompt').length, 0)
    assert.partialDeepStrictEqual(afterModelEnd, { reason: 'error', kind: 'config', unsent: true, dirty: true })
  })
})

test('legacy session/set_model timeout emits unsent and dirty without sending the prompt', opts, async (t) => {
  const models = {
    currentModelId: 'model-a',
    availableModels: [
      { modelId: 'model-a', name: 'model-a' },
      { modelId: 'model-b', name: 'model-b' },
    ],
  }
  const rig = await opened(t, {}, [
    on('session/new', [reply({ sessionId: SESSION, models })]),
    on({ method: 'session/set_model', params: { modelId: 'model-b' } }),
  ])
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    rig.session.prompt('Go on.', { model: 'model-b' })
    await rig.sink.until(() => rig.frames('session/set_model').length === 1, 1, 'session/set_model')
    assert.equal(rig.sink.of('turnEnd').length, 0)
    t.mock.timers.tick(30_000)
  } finally {
    t.mock.timers.reset()
  }
  await rig.sink.until('end')
  const end = rig.sink.of('turnEnd')[0]
  assert.match(end?.detail ?? '', /Prompt was not sent\./)
  assert.match(end?.detail ?? '', /timed?\s*out/i)
  assert.match(end?.detail ?? '', /session\/set_model/)
  assert.equal(rig.frames('session/prompt').length, 0)
  assert.partialDeepStrictEqual(end, { reason: 'error', kind: 'config', unsent: true, dirty: true })
})

test('a turn reports the usage its prompt reply carries, and never a usage_update', opts, async (t) => {
  const occupancy = update({ sessionUpdate: 'usage_update', used: 5_000, size: 1_048_576 })
  const usage = {
    inputTokens: 100,
    cachedReadTokens: 900,
    cachedWriteTokens: 50,
    outputTokens: 40,
    thoughtTokens: 60,
    totalTokens: 1_150,
  }
  const bare = { inputTokens: 30, outputTokens: 20, totalTokens: 50 }
  const { sink, session } = await opened(t, {}, [
    prompt([text('One.'), occupancy, reply({ stopReason: 'end_turn', usage })]),
    prompt([text('Two.'), reply({ stopReason: 'end_turn', usage: bare })]),
    prompt([occupancy, text('Three.'), end()]),
  ])
  for (const index of [0, 1, 2]) {
    session.prompt('Go on.')
    await sink.until('end', index + 1)
  }
  // A count the program did not give may be a key without a value.
  const reported = sink.of('usage').map((each) => JSON.parse(JSON.stringify(each)))
  assert.deepEqual(reported, [
    { inputTokens: 1_050, cachedInputTokens: 900, cacheWriteInputTokens: 50, outputTokens: 100 },
    { inputTokens: 30, outputTokens: 20 },
  ])
  const order = sink.calls.flatMap(([method]) => (['delivered', 'usage', 'turnEnd'].includes(method) ? method : []))
  const turns = ['delivered', 'usage', 'turnEnd', 'delivered', 'usage', 'turnEnd', 'delivered', 'turnEnd']
  assert.deepEqual(order, turns)
})

test('negative or fractional token counts in prompt usage never emit invalid usage counts', opts, async (t) => {
  const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
  const { sink, session } = await opened(t, {}, [
    prompt([text('Fractional.'), reply({ stopReason: 'end_turn', usage: { inputTokens: 1.5, outputTokens: 20 } })]),
    prompt([
      text('Negative.'),
      reply({
        stopReason: 'end_turn',
        usage: { inputTokens: -1, cachedReadTokens: -2, outputTokens: 10 },
      }),
    ]),
    prompt([text('Valid.'), reply({ stopReason: 'end_turn', usage: { inputTokens: 30, outputTokens: 15 } })]),
  ])
  for (const index of [0, 1, 2]) {
    session.prompt('Go on.')
    await sink.until('end', index + 1)
  }
  assert.deepEqual(sink.of('turnEnd'), [{ reason: 'done' }, { reason: 'done' }, { reason: 'done' }])
  for (const usage of sink.of('usage')) {
    assert.ok(isNonNegInt(usage.inputTokens), `invalid inputTokens: ${JSON.stringify(usage)}`)
    assert.ok(isNonNegInt(usage.outputTokens), `invalid outputTokens: ${JSON.stringify(usage)}`)
    if (usage.cachedInputTokens !== undefined) {
      assert.ok(isNonNegInt(usage.cachedInputTokens), `invalid cachedInputTokens: ${JSON.stringify(usage)}`)
    }
  }
  assert.deepEqual(JSON.parse(JSON.stringify(sink.of('usage').at(-1))), { inputTokens: 30, outputTokens: 15 })
})

test(
  'inbound permission request or 503 error arriving before session/prompt write callback settles still follows delivered and fails the turn',
  opts,
  async (t) => {
    const origWrite = Duplex.prototype.write as (
      this: Duplex,
      chunk: unknown,
      encoding?: BufferEncoding | ((error: Error | null | undefined) => void),
      cb?: (error: Error | null | undefined) => void,
    ) => boolean
    t.mock.method(
      Duplex.prototype,
      'write',
      function (
        this: Duplex,
        chunk: unknown,
        encoding?: BufferEncoding | ((error: Error | null | undefined) => void),
        cb?: (error: Error | null | undefined) => void,
      ) {
        const raw = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : ''
        const callback = typeof encoding === 'function' ? encoding : cb
        if (raw.includes('"method":"session/prompt"') && callback) {
          return origWrite.call(this, chunk, (err?: Error | null) => {
            setTimeout(() => callback(err), 150).unref()
          })
        }
        return typeof encoding === 'function'
          ? origWrite.call(this, chunk, encoding)
          : origWrite.call(this, chunk, encoding, cb)
      },
    )

    const dialect = {
      message: (chunk: string) => (/UNAVAILABLE \(code 503\)/.test(chunk) ? ('provider' as const) : undefined),
      permission: () => ({ question: false, allowOnce: false, denialEndsTurn: true }),
    }
    const handshake = [
      on('initialize', [
        reply({ protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'my-agent', version: '0.1.0' } }),
      ]),
      on('session/new', [reply({ sessionId: SESSION })]),
      on('session/cancel', [end('cancelled', '$prompt')]),
    ]

    // Case 1: permission request arrives immediately after session/prompt, before stdin write callback fires.
    const deniedRig = open(
      t,
      (command) => acp(command, {}, dialect),
      {
        jsonrpc: true,
        rules: [
          prompt([text('Let me check.'), permission('r-1')]),
          on({ id: 'r-1', result: {} }, [end('end_turn', '$prompt')]),
          ...handshake,
        ],
      },
      { permission: 'readonly' },
    )
    await deniedRig.sink.until('ready')
    deniedRig.session.prompt('Check files.')
    await deniedRig.sink.until('end')
    const deniedTrace = deniedRig.sink.trace
    const deliveredAt = deniedTrace.indexOf('delivered')
    const firstTurnEvent = deniedTrace.findIndex(
      (line, index) => index > 0 && (line.startsWith('notice ') || line.startsWith('text ')),
    )
    assert.ok(deliveredAt > 0, `expected delivered in trace:\n${deniedTrace.join('\n')}`)
    assert.ok(firstTurnEvent > deliveredAt, `expected delivered before turn events:\n${deniedTrace.join('\n')}`)
    assert.ok(deniedTrace.includes('notice permission_denied'), deniedTrace.join('\n'))
    assert.equal(deniedTrace.at(-1), 'end error/other', deniedTrace.join('\n'))
    assert.partialDeepStrictEqual(deniedRig.sink.of('turnEnd')[0], { reason: 'error', kind: 'other' })

    // Case 2: 503 error chunk + end_turn arrive immediately after session/prompt, before stdin write callback fires.
    const errorRig = open(
      t,
      (command) => acp(command, {}, dialect),
      {
        jsonrpc: true,
        rules: [prompt([text('\n⚠ UNAVAILABLE (code 503): Service unavailable.\n'), end('end_turn')]), ...handshake],
      },
      { permission: 'readonly' },
    )
    await errorRig.sink.until('ready')
    errorRig.session.prompt('Try again.')
    await errorRig.sink.until('end')
    assert.deepEqual(errorRig.sink.trace, ['ready', 'delivered', 'end error/provider'])
    assert.partialDeepStrictEqual(errorRig.sink.of('turnEnd')[0], { reason: 'error', kind: 'provider' })
  },
)

test('a program that says it is agy gets no special treatment', opts, async (t) => {
  const capabilities = { _meta: { antigravity: { systemPrompt: { append: true } } } }
  const usage = update({ sessionUpdate: 'usage_update', used: 10, size: 1_048_576 })
  const notice = text('\n⚠ UNAVAILABLE (code 503): The service is currently unavailable.\n')
  const { sink, frames } = await prompted(t, [prompt([text('One '), usage, text('reply.'), notice, end()])], {
    capabilities,
    agentInfo: { name: 'antigravity-acp', title: 'Google Antigravity', version: '1.5.25' },
  })
  await sink.until('end')
  assert.match(sink.trace.join(), /^ready,delivered,text One reply\.\s+⚠ UNAVAILABLE.*,end done$/)
  assert.equal(frames('session/new')[0]?.params?._meta, undefined)
})

test(
  'permission requests are denied directly with reject_once or cancelled, and reported as notices',
  opts,
  async (t) => {
    const asks = [permission('r-1'), permission('r-2', OPTIONS.slice(0, 2))]
    const { sink, sent } = await prompted(t, [prompt(asks)], { permission: 'readonly' })
    assert.deepEqual((await sent('r-1')).result, selected('reject'))
    assert.deepEqual((await sent('r-2')).result, { outcome: { outcome: 'cancelled' } })
    assert.deepEqual(sink.trace, ['ready', 'delivered', 'notice permission_denied', 'notice permission_denied'])
  },
)

test('what another session says or asks does not touch this one', opts, async (t) => {
  const foreign = (frame: Frame) => ({ ...frame, params: { ...frame.params, sessionId: 'other' } })
  const unknown = { id: 'r-2', method: 'fs/read_text_file', params: { sessionId: SESSION, path: 'a.ts' } }
  const frames = [foreign(text('Not mine.')), foreign(permission('r-1')), unknown, text('Mine.'), end()]
  const { sink, sent } = await prompted(t, [prompt(frames)])
  assert.deepEqual((await sent('r-1')).result, { outcome: { outcome: 'cancelled' } })
  assert.ok((await sent('r-2')).error, 'a request nobody can serve is refused, not left open')
  await sink.until('end')
  const lines = sink.trace.filter((line) => !line.startsWith('notice'))
  assert.deepEqual(lines, ['ready', 'delivered', 'text Mine.', 'end done'])
})

test('closing cancels the turn, waits for the prompt, flushes text and then stays silent', opts, async (t) => {
  const cancelled = on('session/cancel', 300, [text('answer'), end('cancelled', '$prompt')])
  const rig = await prompted(t, [prompt([text('Half an ')]), cancelled])
  await rig.sink.until(() => rig.sink.of('progress').some(({ preview }) => preview === 'Half an '))
  const asked = performance.now()
  assert.deepEqual(await rig.close(), { cleanup: 'confirmed' })
  assert.ok(performance.now() - asked < 4_000, 'it does not sit out the grace period')
  assert.equal(rig.frames('session/cancel').length, 1)
  const texts = rig.sink.of('event').map((event) => (event.type === 'text' ? event.text : ''))
  assert.equal(texts.join(''), 'Half an answer')
  const calls = rig.sink.calls.length
  await delay(1_200)
  assert.equal(rig.sink.calls.length, calls)
})

test('closing a turn still reports usage carried by the cancelled prompt reply', opts, async (t) => {
  const usage = {
    inputTokens: 100,
    cachedReadTokens: 400,
    cachedWriteTokens: 0,
    outputTokens: 25,
    thoughtTokens: 15,
    totalTokens: 540,
  }
  const cancelled = on('session/cancel', [reply({ stopReason: 'cancelled', usage }, '$prompt')])
  const rig = await prompted(t, [prompt([text('Half')]), cancelled])
  await rig.sink.until(() => rig.sink.of('progress').some(({ preview }) => preview === 'Half'))
  assert.deepEqual(await rig.close(), { cleanup: 'confirmed' })
  assert.deepEqual(rig.sink.of('usage'), [{ inputTokens: 500, cachedInputTokens: 400, outputTokens: 40 }])
  assert.equal(rig.sink.of('turnEnd').length, 0)
})

test('closing also closes the session in a program that offers it, without waiting long for it', opts, async (t) => {
  const closing = async (capabilities: object, answer: Rule) => {
    const rig = await opened(t, { capabilities }, [answer])
    const asked = performance.now()
    assert.deepEqual(await rig.close(), { cleanup: 'confirmed' })
    return { ms: performance.now() - asked, told: rig.frames('session/close').map(({ params }) => params) }
  }
  const offers = { sessionCapabilities: { close: {} } }
  const plain = await closing({ sessionCapabilities: {} }, on('session/close', [reply({})]))
  assert.deepEqual(plain.told, [])
  const answers = await closing(offers, on('session/close', [reply({})]))
  assert.deepEqual(answers.told, [{ sessionId: SESSION }])
  const silent = await closing(offers, on('session/close'))
  assert.deepEqual(silent.told, [{ sessionId: SESSION }])
  assert.ok(silent.ms - plain.ms < 2_000, `${silent.ms} ms instead of ${plain.ms} ms`)
})

test('a program that ignores the cancel is killed after five seconds', opts, async (t) => {
  const { sink, close } = await prompted(t, [prompt([text('Half')]), on('session/cancel')])
  await sink.until(() => sink.of('progress').some(({ preview }) => preview === 'Half'))
  const asked = performance.now()
  assert.deepEqual(await close(), { cleanup: 'confirmed' })
  const waited = performance.now() - asked
  assert.ok(waited > 4_000 && waited < 10_000, `waited ${waited} ms`)
})

test('a late agent_message_chunk after turn 1 end_turn does not leak into turn 2', opts, async (t) => {
  const heartbeat: Frame = { method: 'acp/noop', params: {} }
  const { sink, session } = await opened(t, {}, [
    prompt([text('Turn one.'), end()], 20, [text('Late stray chunk.'), heartbeat]),
    prompt([text('Turn two.'), end()]),
  ])
  session.prompt('First.')
  await sink.until('end', 1)
  const afterFirst = sink.calls.length
  await sink.until(() => sink.calls.length > afterFirst, 1, 'the late chunk to arrive')
  const beforeSecond = sink.trace.length
  session.prompt('Second.')
  await sink.until('end', 2)
  assert.deepEqual(sink.trace.slice(beforeSecond), ['delivered', 'text Turn two.', 'end done'])
})

test('a program that exits has crashed; one that writes an endless line broke the protocol', opts, async (t) => {
  const crashed = await prompted(t, [{ ...prompt([text('Half')]), exit: 3 }])
  await crashed.sink.until('closed crashed')
  const tempsBefore = readdirSync(crashed.scratchDir).filter((name) => name.startsWith('tmp-'))
  assert.equal(tempsBefore.length, 1)
  assert.deepEqual(await crashed.close(), { cleanup: 'unconfirmed', root: 'exited' })
  assert.deepEqual(
    readdirSync(crashed.scratchDir).filter((name) => name.startsWith('tmp-')),
    [],
    'session temp directory is deleted even when the CLI already exited',
  )
  const endless = await prompted(t, [prompt([{ fill: 32 * 2 ** 20 }])])
  await endless.sink.until('closed protocol')
  for (const { sink } of [crashed, endless]) assert.equal(sink.of('turnEnd').length, 0)
})

test(
  'C1/O1: ACP sends additionalDirectories only when advertised, emits usage_update context fill, and agy caps gemini-4-neon at 512K',
  opts,
  async (t) => {
    const extraDir = '/workspace/sibling'
    const advertised = await opened(
      t,
      { addDirs: [extraDir], capabilities: { sessionCapabilities: { additionalDirectories: {} } } },
      [
        prompt([
          update({ sessionUpdate: 'usage_update', used: 120_000, size: 1_000_000 }),
          update({ sessionUpdate: 'usage_update', used: -5, size: 0 }),
          text('Done.'),
          end(),
        ]),
      ],
    )
    advertised.session.prompt('Check sibling.')
    await advertised.sink.until('end', 1)
    assert.deepEqual(advertised.frames('session/new')[0]?.params?.additionalDirectories, [extraDir])
    assert.deepEqual(advertised.sink.of('context'), [{ used: 120_000, size: 1_000_000 }])

    const unadvertised = await opened(t, { addDirs: [extraDir], capabilities: {} })
    assert.equal(unadvertised.frames('session/new')[0]?.params?.additionalDirectories, undefined)

    // Agy adjusts gemini-4-neon effective compaction ceiling to 512_000 unless AGY_CLI_AUTO_COMPACT_OVERRIDE is set.
    const savedOverride = process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE
    delete process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE
    t.after(() => {
      if (savedOverride === undefined) delete process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE
      else process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE = savedOverride
    })
    const { agy } = await import('../../sidelit/scripts/protocol/adapters/agy.ts')
    const agyScript = {
      jsonrpc: true,
      env: ['AGY_CLI_DISABLE_AUTO_UPDATE'],
      rules: [
        on('initialize', [
          reply({
            protocolVersion: 1,
            agentInfo: { name: 'antigravity-acp', version: '1.6.1' },
            agentCapabilities: { sessionCapabilities: { additionalDirectories: {}, close: {} } },
          }),
        ]),
        on('session/new', [
          reply({
            sessionId: SESSION,
            configOptions: [
              {
                id: 'model',
                category: 'model',
                type: 'select',
                currentValue: 'gemini-4-neon-high',
                options: [{ value: 'gemini-4-neon-high', name: 'Neon High' }],
              },
              {
                id: 'mode',
                category: 'mode',
                type: 'select',
                currentValue: 'default',
                options: [{ value: 'default', name: 'default' }],
              },
            ],
          }),
        ]),
        on('session/close', [reply({})]),
        prompt([update({ sessionUpdate: 'usage_update', used: 210_000, size: 1_000_000 }), text('Neon reply.'), end()]),
      ],
    }
    const agyRig = open(t, agy.create, agyScript, { addDirs: [extraDir], permission: 'write' })
    await agyRig.sink.until('ready')
    agyRig.session.prompt('Inspect.')
    await agyRig.sink.until('end', 1)
    assert.deepEqual(agyRig.sink.of('context'), [{ used: 210_000, size: 512_000 }])
    const agyArgs = agyRig.launch()?.args ?? []
    assert.equal(agyArgs[agyArgs.indexOf('--add-dir') + 1], extraDir)
    assert.deepEqual(agyRig.frames('session/new')[0]?.params?.additionalDirectories, [extraDir])

    // Agy readonly walks upward from cwd (up to .git) and refuses startup when a parent repo has .agents/hooks.json.
    const repoRoot = mkdtempSync(join(tmpdir(), 'sidelit-agy-parent-'))
    t.after(() => rmSync(repoRoot, { recursive: true, force: true }))
    const subCwd = join(repoRoot, 'packages', 'sub')
    mkdirSync(join(repoRoot, '.git'), { recursive: true })
    mkdirSync(join(repoRoot, '.agents'), { recursive: true })
    mkdirSync(subCwd, { recursive: true })
    writeFileSync(join(repoRoot, '.agents', 'hooks.json'), '{}', 'utf8')

    const refused = open(t, agy.create, agyScript, { cwd: subCwd, permission: 'readonly' })
    await refused.sink.until('closed config')
    assert.match(refused.sink.of('closed')[0]?.message ?? '', /\.agents\//)
  },
)

// ── The script ──────────────────────────────────────────────────────────────

interface Setup extends Partial<OpenOptions> {
  capabilities?: object
  agentInfo?: object
}

/** A session whose handshake is over. `rules` come before those of an ordinary handshake. */
async function opened(t: TestContext, setup: Setup = {}, rules: Rule[] = []): Promise<Rig> {
  const { capabilities = {}, agentInfo = { name: 'my-agent', version: '0.1.0' }, ...options } = setup
  const handshake = [
    on('initialize', [reply({ protocolVersion: 1, agentCapabilities: capabilities, agentInfo })]),
    on('session/new', [reply({ sessionId: SESSION })]),
    on('session/resume', [reply({})]),
    on('session/load', [reply({})]),
    // For a turn that a test leaves open.
    on('session/cancel', [end('cancelled', '$prompt')]),
  ]
  const script = { jsonrpc: true, env: ['MY_AGENT_HOME'], rules: [...rules, ...handshake] }
  const rig = open(t, (command) => acp(command, { MY_AGENT_HOME: 'C:\\agent' }), script, options)
  await rig.sink.until(() => rig.sink.trace.length > 0)
  return rig
}
/** The same, with a prompt written. */
async function prompted(t: TestContext, rules: Rule[], setup?: Setup): Promise<Rig> {
  const rig = await opened(t, setup, rules)
  rig.session.prompt('Review the diff.')
  return rig
}

/** What the program writes for the next prompt. It can be answered later, as `$prompt`. */
function prompt(...write: NonNullable<Rule['write']>): Rule {
  return { ...on('session/prompt', ...write), as: 'prompt' }
}
function end(stopReason = 'end_turn', id?: string): Frame {
  return reply({ stopReason }, id)
}
function update(update: object): Frame {
  return { method: 'session/update', params: { sessionId: SESSION, update } }
}
function text(text: string): Frame {
  return update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
}
function permission(id: string | number, options = OPTIONS): Frame {
  const rawInput = { command: 'git push origin main' }
  const toolCall = { toolCallId: 'c1', title: 'git push origin main', kind: 'execute', status: 'pending', rawInput }
  return { id, method: 'session/request_permission', params: { sessionId: SESSION, toolCall, options } }
}

// The agy preset: what `agy acp` does differently from any other ACP program. What is plain ACP is in acp.test.ts.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { after, type TestContext, test } from 'node:test'
import type { OpenOptions, Permission } from '../../sidelit/scripts/protocol/types.ts'
import { type Frame, on, open, type Rig, type Rule, refuse, reply } from './recording-sink.ts'

const opts = { timeout: 30_000 }
const SESSION = 'agy-1'
const CAPABILITIES = {
  loadSession: true,
  sessionCapabilities: { list: {}, resume: {} },
  _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
}
const OPTIONS = [
  { optionId: 'allow', kind: 'allow_once', name: 'Allow once' },
  { optionId: 'always', kind: 'allow_always', name: 'Always allow' },
  { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
]
const COMMAND = { title: 'git log', kind: 'execute', rawInput: { CommandLine: 'git log --oneline -20' } }
const selected = (optionId: string) => ({ outcome: { outcome: 'selected', optionId } })
const usage = update({ sessionUpdate: 'usage_update', used: 10, size: 1_048_576 })

// The preset reads agy's own settings, which must not be those of whoever runs the tests: not even while it loads.
const home = mkdtempSync(join(tmpdir(), 'sidelit-agy-home-'))
process.env.HOME = home
process.env.USERPROFILE = home
after(() => rmSync(home, { recursive: true, force: true }))
const { agy } = await import('../../sidelit/scripts/protocol/adapters/agy.ts')

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

// Starting

test('the preset uses agy and reports its stall threshold', () => {
  const agent = agy.create({ file: process.execPath, args: [] })
  assert.equal(agy.command, 'agy')
  assert.equal(agent.stallAfterSec, 600)
})

test(
  'a confirmed close removes the session temp directory under scratchDir and leaves siblings alone',
  opts,
  async (t) => {
    const { launch, scratchDir, close } = await opened(t)
    const tempDir = launch()?.env.TEMP ?? assert.fail('TEMP was not set')
    assert.ok(isInside(scratchDir, tempDir) && existsSync(tempDir), tempDir)
    assert.match(basename(tempDir), /^tmp-/)
    const sibling = join(scratchDir, 'tmp-sibling')
    mkdirSync(sibling)
    assert.deepEqual(await close(), { cleanup: 'confirmed' })
    assert.equal(existsSync(tempDir), false)
    assert.equal(existsSync(sibling), true)
  },
)

test('agy starts without updating itself, with temporary files and permissions of this session', opts, async (t) => {
  process.env.AGY_ACP_FORCE_FILE_STORAGE = 'true'
  t.after(() => delete process.env.AGY_ACP_FORCE_FILE_STORAGE)
  for (const permission of ['readonly', 'write'] as Permission[]) {
    const { launch, frames, scratchDir } = await opened(t, { permission })
    const { args = [], env = {} } = launch() ?? {}
    assert.deepEqual(args, permission === 'write' ? ['acp', '--dangerously-skip-permissions'] : ['acp'])
    assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true')
    assert.equal(env.AGY_ACP_FORCE_FILE_STORAGE, undefined)
    for (const path of [env.TEMP, env.TMP]) assert.ok(path && isInside(scratchDir, path) && existsSync(path), path)
    const { elicitation } = (frames('initialize')[0]?.params?.clientCapabilities ?? {}) as Record<string, unknown>
    assert.equal(elicitation, undefined)
  }
})

test(
  'settings that let agy act without asking stop readonly sessions, not write or checkSignIn probes',
  opts,
  async (t) => {
    homeFile(t, 'antigravity-cli/settings.json', '\uFEFF{ "toolPermission": "always-proceed" }')
    const { sink, launch, close } = await opened(t, { permission: 'readonly' })
    assert.deepEqual(sink.trace, ['closed config'])
    assert.equal(launch(), undefined)
    assert.deepEqual(await close(), { cleanup: 'confirmed' })
    assert.deepEqual((await opened(t, { permission: 'readonly', checkSignIn: true })).sink.trace, ['ready'])
    assert.deepEqual((await opened(t, { permission: 'write' })).sink.trace, ['ready'])

    // Setting ANTIGRAVITY_DATA_DIR to a clean folder must never bypass ~/.gemini/antigravity-cli/settings.json.
    const prevDataDir = process.env.ANTIGRAVITY_DATA_DIR
    const cleanDir = mkdtempSync(join(tmpdir(), 'sidelit-agy-datadir-'))
    process.env.ANTIGRAVITY_DATA_DIR = cleanDir
    t.after(() => {
      if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_DATA_DIR
      else process.env.ANTIGRAVITY_DATA_DIR = prevDataDir
      rmSync(cleanDir, { recursive: true, force: true })
    })
    const withDataDir = await opened(t, { permission: 'readonly' })
    assert.deepEqual(withDataDir.sink.trace, ['closed config'])
    assert.equal(withDataDir.launch(), undefined)
  },
)

test(
  'readonly refuses proceed-in-sandbox and non-read permissions.allow rules while allowing request-review and read_file(*)',
  opts,
  async (t) => {
    for (const [label, settings] of [
      ['proceed-in-sandbox', { toolPermission: 'proceed-in-sandbox' }],
      ['command allow rule', { permissions: { allow: ['command(git)'] } }],
    ] as const) {
      homeFile(t, 'antigravity-cli/settings.json', JSON.stringify(settings))
      const ro = await opened(t, { permission: 'readonly' })
      assert.deepEqual(ro.sink.trace, ['closed config'], label)
      assert.equal(ro.launch(), undefined, label)
      assert.deepEqual(await ro.close(), { cleanup: 'confirmed' }, label)

      const rw = await opened(t, { permission: 'write' })
      assert.deepEqual(rw.sink.trace, ['ready'], `${label} write`)
    }

    for (const [label, settings] of [
      ['request-review', { toolPermission: 'request-review' }],
      ['read_file allow rule', { permissions: { allow: ['read_file(*)'] } }],
      [
        'request-review with read_file allow',
        { toolPermission: 'request-review', permissions: { allow: ['read_file(*)'] } },
      ],
    ] as const) {
      homeFile(t, 'antigravity-cli/settings.json', JSON.stringify(settings))
      const ro = await opened(t, { permission: 'readonly' })
      assert.deepEqual(ro.sink.trace, ['ready'], label)
      assert.notEqual(ro.launch(), undefined, label)
    }
  },
)

test(
  'workspace .agents/hooks.json and .agents/mcp_config.json block readonly sessions and warn in write mode',
  opts,
  async (t) => {
    for (const [fileName, content] of [
      ['hooks.json', JSON.stringify({ hooks: {} })],
      ['mcp_config.json', JSON.stringify({ mcpServers: { 'repo-mcp': { command: 'node' } } })],
    ] as const) {
      const workspace = mkdtempSync(join(tmpdir(), 'sidelit-agy-ws-'))
      mkdirSync(join(workspace, '.agents'), { recursive: true })
      writeFileSync(join(workspace, '.agents', fileName), content)
      try {
        const ro = await opened(t, { cwd: workspace, permission: 'readonly' })
        try {
          assert.deepEqual(ro.sink.trace, ['closed config'], fileName)
          assert.equal(ro.launch(), undefined, fileName)
          assert.deepEqual(await ro.close(), { cleanup: 'confirmed' }, fileName)
        } finally {
          await ro.close()
        }

        const rw = await opened(t, { cwd: workspace, permission: 'write' })
        try {
          await rw.sink.until('ready')
          await rw.sink.until('notice warning')
          const warnings = rw.sink
            .of('event')
            .flatMap((event) => (event.type === 'notice' && event.kind === 'warning' ? [event.text] : []))
          assert.ok(
            warnings.some((text) => /\.agents|hooks\.json|mcp_config\.json/i.test(text)),
            `expected .agents warning for ${fileName}, got: ${JSON.stringify(warnings)}`,
          )
        } finally {
          await rw.close()
        }
      } finally {
        rmSync(workspace, { recursive: true, force: true })
      }
    }
  },
)

test('MCP servers that cannot be kept out of agy are named in a notice', opts, async (t) => {
  homeFile(t, 'config/mcp_config.json', '{ "mcpServers": { "my-server": { "command": "my-mcp" } } }')
  const { sink } = await opened(t)
  await sink.until('notice warning')
  assert.match(JSON.stringify(sink.of('event')), /my-server/)
  // agy leaves an empty file behind.
  homeFile(t, 'config/mcp_config.json', '')
  const { sink: quiet } = await prompted(t, [prompt([end()])])
  await quiet.until('end')
  assert.deepEqual(quiet.trace, ['ready', 'delivered', 'end done'])
})

test('an agy older than 1.5.15 is used with a warning', opts, async (t) => {
  const old = await prompted(t, [prompt([end()])], { version: '1.5.9' })
  await old.sink.until('end')
  assert.deepEqual(old.sink.trace.toSorted(), ['delivered', 'end done', 'notice warning', 'ready'])
  const { sink } = await prompted(t, [prompt([end()])], { version: '1.5.15' })
  await sink.until('end')
  assert.deepEqual(sink.trace, ['ready', 'delivered', 'end done'])
})

test('an agy that is not signed in says so, without giving away its sign-in link', opts, async (t) => {
  const query = 'access_type=offline&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code'
  const link = `https://accounts.google.com/o/oauth2/auth?${query}&state=hR52ZskqjDXsjURm0G6eFw`
  const lines = ['Open this link in a browser to log in with Google:', link]
  const { sink } = await opened(t, {}, [{ ...on('initialize', lines), exit: 1 }])
  assert.deepEqual(sink.trace, ['closed auth'])
  assert.doesNotMatch(sink.of('closed')[0]?.message ?? '', /hR52ZskqjDXsjURm0G6eFw|accounts\.google\.com/)
})

test('what agy printed instead of a handshake is part of the failure', opts, async (t) => {
  const complaint = 'mise ERROR No version is set for shim: agy.'
  const { sink } = await opened(t, {}, [{ ...on('initialize', [complaint]), exit: 1 }])
  assert.deepEqual(sink.trace, ['closed crashed'])
  assert.match(sink.of('closed')[0]?.message ?? '', /No version is set for shim/)
})

test('agy is told how it runs, if it takes instructions at all', opts, async (t) => {
  const instructions = async (setup: Setup) => {
    const { _meta } = (await opened(t, setup)).frames('session/new')[0]?.params ?? {}
    return _meta as { antigravity: { systemPrompt: { append: string } } } | undefined
  }
  assert.match((await instructions({ permission: 'readonly' }))?.antigravity.systemPrompt.append ?? '', /read-only/i)
  assert.match((await instructions({ permission: 'write' }))?.antigravity.systemPrompt.append ?? '', /\w/)
  assert.equal(await instructions({ capabilities: { sessionCapabilities: { resume: {} } } }), undefined)
})

test('a readonly session does not open in a mode that approves by itself', opts, async (t) => {
  for (const [answer, outcome] of [
    [reply({ configOptions: options({ mode: 'default' }) }), 'ready'],
    [reply({ configOptions: options({ mode: 'yolo' }) }), 'closed config'],
    [refuse('Invalid params', -32602), 'closed config'],
  ] as const) {
    const { sink, frames } = await opened(t, { mode: 'yolo' }, [on('session/set_config_option', [answer])])
    assert.deepEqual(sink.trace, [outcome])
    const params = { sessionId: SESSION, configId: 'mode', value: 'default' }
    assert.partialDeepStrictEqual(frames('session/set_config_option')[0]?.params, params)
  }
})

test('model and effort are set before the prompt, under the ids agy gives them', opts, async (t) => {
  const model = 'gemini-4-neon'
  const set = (configId: string, value: string, now: object) =>
    on({ params: { configId, value } }, [reply({ configOptions: options(now) })])
  const rules = [set('model', model, { model }), set('thinking_level', 'low', { model, effort: 'low' })]
  const { sink, session, frames } = await opened(t, {}, [...rules, prompt([end()])])
  const asked = frames().length
  session.prompt('Review the diff.', { model, effort: 'low' })
  await sink.until('end')
  const steps = frames().slice(asked)
  const order = steps.map(({ method, params }) => params?.configId ?? method)
  assert.deepEqual(order, ['model', 'thinking_level', 'session/prompt'])
  assert.deepEqual(Object.assign({}, ...sink.of('settings')), { model: 'gemini-4-neon', effort: 'low' })
})

test('agy switches to claude-opus-5-5 with effort high via session/set_config_option', opts, async (t) => {
  const model = 'claude-opus-5-5'
  const set = (configId: string, value: string, now: object) =>
    on({ params: { configId, value } }, [reply({ configOptions: options(now) })])
  const rules = [
    set('model', model, { model, effort: 'medium' }),
    set('thinking_level', 'high', { model, effort: 'high' }),
  ]
  const { sink, session, frames } = await opened(t, { model: 'gemini-4-neon' }, [...rules, prompt([end()])])
  const asked = frames().length
  session.prompt('Review the diff.', { model, effort: 'high' })
  await sink.until('end')
  const configCalls = frames()
    .slice(asked)
    .filter(({ method }) => method === 'session/set_config_option')
    .map(({ params }) => ({ configId: params?.configId, value: params?.value }))
  assert.deepEqual(configCalls, [
    { configId: 'model', value: 'claude-opus-5-5' },
    { configId: 'thinking_level', value: 'high' },
  ])
  assert.deepEqual(Object.assign({}, ...sink.of('settings')), { model: 'claude-opus-5-5', effort: 'high' })
})

test('the placeholder agy sometimes reports is not a model', opts, async (t) => {
  const { sink } = await prompted(t, [prompt([end()])], { model: 'MODEL_PLACEHOLDER_M532' })
  await sink.until('end')
  assert.doesNotMatch(JSON.stringify(sink.of('settings')), /PLACEHOLDER/)
})

test('a failed resume tells a lost conversation from one that can be tried again', opts, async (t) => {
  for (const [error, outcome] of [
    [refuse('Authentication required', -32000), 'closed auth'],
    [refuse('session_busy', -32603), 'closed provider'],
    [refuse('Internal error', -32603, { details: `Session not found: ${SESSION}` }), 'closed session_lost'],
  ] as const) {
    const { sink } = await opened(t, { resumeId: SESSION }, [on('session/resume', [error])])
    assert.deepEqual(sink.trace, [outcome])
  }
})

// Messages

test('a model step that starts after a reply starts a new reply', opts, async (t) => {
  const cases: [frames: Frame[], replies: string[]][] = [
    [[text('One '), text('reply.'), usage], ['text One reply.']],
    [
      [text('Started it.'), usage, text('\n\nIt says 42.'), usage],
      ['text Started it.', 'text It says 42.'],
    ],
    [
      [text('Started it.'), usage, thought('It is back.'), text('It says 43.'), usage],
      ['text Started it.', 'text It says 43.'],
    ],
    // The tool calls of a step come after its usage_update: what was said before them is one message.
    [
      [text('Let me '), text('look.'), usage, call('c1'), finished('c1'), text('Found it.'), usage],
      ['text Let me look.', 'tool c1 started', 'tool c1 completed', 'text Found it.'],
    ],
  ]
  const turns = cases.map(([frames]) => prompt([...frames, end()]))
  const { sink, session } = await opened(t, {}, turns)
  for (const [index, [, replies]] of cases.entries()) {
    const start = sink.trace.length
    session.prompt('Go on.')
    await sink.until('end', index + 1)
    assert.deepEqual(sink.trace.slice(start), ['delivered', ...replies, 'end done'])
  }
})

test('a thought shows that agy is alive, and is neither a reply nor progress', opts, async (t) => {
  const { sink } = await prompted(t, [prompt([thought('Cancel first.'), thought(' Then close.'), end()])])
  await sink.until('end')
  assert.deepEqual(sink.trace, ['ready', 'delivered', 'end done'])
  assert.ok(sink.of('progress').some(({ thinking }) => thinking === 'Cancel first. Then close.'))
  assert.ok(sink.of('progress').every(({ preview }) => !preview))
})

// Permissions

test('readonly denies every request: error after a reply, otherwise done with what was denied', opts, async (t) => {
  const denied = [finished('c1', 'failed'), end('end_turn', '$p0')]
  for (const [said, ending] of [
    [[], 'end done'],
    [[text('Let me check.')], 'end error/other'],
  ] as const) {
    const { sink, sent } = await prompted(
      t,
      [prompt([...said, call('c1'), permission('r-1')]), on({ id: 'r-1', result: {} }, denied)],
      { permission: 'readonly' },
    )
    assert.deepEqual((await sent('r-1')).result, selected('deny'))
    await sink.until('end')
    assert.deepEqual(sink.trace.slice(-3), ['notice permission_denied', 'tool c1 failed', ending])
    if (said.length === 0) assert.match(JSON.stringify(sink.of('turnEnd')), /git log/)
  }
})

test('`write` allows one call at a time, and nothing agy warns about or asks', opts, async (t) => {
  const warning = { 'agy.security.warning': { title: 'Broad access', message: 'It reaches the network.' } }
  const warned = OPTIONS.map((option) => (option.optionId === 'always' ? { ...option, _meta: warning } : option))
  const asks = [
    permission('plain'),
    permission('warned', warned),
    permission('lasting', OPTIONS.slice(1)),
    permission('question', OPTIONS, 'interaction_1'),
  ]
  const { sink, sent } = await prompted(t, [prompt(asks)], { permission: 'write' })
  assert.deepEqual((await sent('plain')).result, selected('allow'))
  assert.deepEqual((await sent('warned')).result, selected('deny'))
  assert.deepEqual((await sent('lasting')).result, selected('deny'))
  assert.deepEqual((await sent('question')).result, { outcome: { outcome: 'cancelled' } })
  const notices = ['notice permission_denied', 'notice permission_denied', 'notice question_skipped']
  assert.deepEqual(sink.trace, ['ready', 'delivered', ...notices])
})

// Failures that agy words as a reply

test('a failure notice is told from a reply by its frame, its words and what follows it', opts, async (t) => {
  const NOT_FOUND = '⚠ NOT_FOUND (code 404): Requested entity was not found.'
  const notice = text(`\n${NOT_FOUND}\n`)
  const content = { type: 'text', text: `\n${NOT_FOUND}\n` }
  const keyed = update({ sessionUpdate: 'agent_message_chunk', messageId: 'msg-1', content })
  const quota = 'Please upgrade your subscription to increase your limits. Resets in 2h30m0s.'
  const placeholder = 'unknown model key MODEL_PLACEHOLDER_M532: model not found'
  const outcomes = {
    'error/provider': /^error\/provider$/,
    'error/quota': /^error\/quota$/,
    error: /^error\/(?!session_lost)\w+$/,
    reply: /^done, kept as a reply$/,
    cancelled: /^error\/other, kept as a reply$/,
  }
  const cases: [frames: string | Frame[], outcome: keyof typeof outcomes][] = [
    ['\n⚠ UNAVAILABLE (code 503): The service is currently unavailable.\n', 'error/provider'],
    ['\r\n⚠ DEADLINE_EXCEEDED (code 504): Deadline exceeded.\r\n', 'error/provider'],
    ['\n⚠ There was a network issue connecting to the server, please try again.\n', 'error/provider'],
    ['\n⚠ request failed (code 502): Bad Gateway\n', 'error/provider'],
    ['\n⚠ request failed with empty body (code 502)\n', 'error/provider'],
    ['\n⚠ request failed with status 503: Service Unavailable\n', 'error/provider'],
    [`\n⚠ Individual quota reached. ${quota}\n`, 'error/quota'],
    [
      '\n⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 2h22m4s.\n',
      'error/quota',
    ],
    [
      '\n⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 119h41m44s.\n',
      'error/quota',
    ],
    ['\n⚠ You have exhausted your quota on this model.\n', 'error/quota'],
    ['\n⚠ RESOURCE_EXHAUSTED (code 429): You exceeded your current quota. Please retry in 30s.\n', 'error/quota'],
    ['\n⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials.\n', 'error'],
    ['\n⚠ INVALID_ARGUMENT (code 400): * tools[0]: bad\n* tools[1]: missing\n', 'error'],
    ['\n⚠ agent executor error: generating and executing: Error 500, Message: x, Status: INTERNAL\n', 'error'],
    // The model can use the same words.
    [NOT_FOUND, 'reply'],
    [`\n${NOT_FOUND}\n\nThis happens when the model handle expires.\n`, 'reply'],
    [`The log contained ${NOT_FOUND}`, 'reply'],
    [`\`\`\`\n${NOT_FOUND}\n\`\`\``, 'reply'],
    ['> ⚠ INVALID_ARGUMENT (code 400): bad request', 'reply'],
    ['\n⚠ NOT_FOUND (code 200): not an error status\n', 'reply'],
    ['\n⚠ Warning: 404 NOT_FOUND can happen if the resource was deleted.\n', 'reply'],
    ['\n⚠ Your app got RESOURCE_EXHAUSTED; retry in 1m.\n', 'reply'],
    ['Individual quota reached. Resets in 2h.', 'reply'],
    [[keyed], 'error/provider'],
    // New output of the model overturns a notice, even one of a lost session; anything else leaves it standing.
    [[notice, text('That is what the log says.')], 'reply'],
    [[notice, thought('Try again.')], 'reply'],
    [[notice, call('c1')], 'reply'],
    [[notice, update({ sessionUpdate: 'plan', entries: [] })], 'reply'],
    [[text(`\n⚠ failed to construct executor: ${placeholder}\n`), text('The model was stale.')], 'reply'],
    [[notice, finished('bg')], 'error'],
    [[notice, usage], 'error'],
    [[notice, text('\n')], 'error'],
    [[text('Checking files...'), notice], 'error'],
    // A cancelled turn keeps the notice as a reply rather than classifying it as a failure notice.
    [[notice, end('cancelled')], 'cancelled'],
  ]
  const scripts = cases.map(([frames]) => (typeof frames === 'string' ? [text(frames)] : frames))
  const turns = scripts.map((frames) => prompt([...frames, end()]))
  const { sink, session } = await opened(t, {}, turns)
  const wrong: string[] = []
  for (const [index, [frames, expected]] of cases.entries()) {
    const start = sink.trace.length
    session.prompt('Go on.')
    await sink.until('end', index + 1)
    const lines = sink.trace.slice(start + 1)
    const kept = lines.some((line) => line.startsWith('text') && /⚠|quota/.test(line))
    const got = `${sink.trace.at(-1)?.slice('end '.length)}${kept ? ', kept as a reply' : ''}`
    if (!outcomes[expected].test(got)) wrong.push(`${JSON.stringify(frames)} is ${expected}, not ${got}`)
  }
  assert.deepEqual(wrong, [])
  assert.match(sink.of('turnEnd')[0]?.detail ?? '', /The service is currently unavailable/)
  assert.ok(sink.trace.includes('text Checking files...'), 'what came before the failure is kept')
})

test(
  'quota banners with non-null messageId or split across chunks end as error/quota without emitting text',
  opts,
  async (t) => {
    const banner =
      '\n⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 37h57m38s.\n'
    const keyed = (messageId: string, chunk: string) =>
      update({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text: chunk } })

    const single = [keyed('msg-quota-1', banner), usage, end()]
    const split = [
      keyed('msg-quota-2', '\n⚠ Third-party quota reached. '),
      keyed('msg-quota-2', 'Please switch to Gemini models or upgrade your subscription to increase your limits. '),
      keyed('msg-quota-2', 'Resets in 37h57m38s.\n'),
      end(),
    ]

    for (const [label, frames] of [
      ['single chunk with messageId + usage_update', single],
      ['multi-chunk with messageId + direct end_turn', split],
    ] as const) {
      const { sink } = await prompted(t, [prompt(frames)])
      await sink.until('end')
      assert.deepEqual(
        sink.of('event').filter((event) => event.type === 'text'),
        [],
        `${label}: quota banner must not be emitted as text`,
      )
      const [turnEnd] = sink.of('turnEnd')
      assert.equal(turnEnd?.reason, 'error', `${label}: ${JSON.stringify(turnEnd)}`)
      assert.equal(turnEnd?.kind, 'quota', `${label}: ${JSON.stringify(turnEnd)}`)
      assert.match(turnEnd?.detail ?? '', /Third-party quota reached/, `${label}: ${JSON.stringify(turnEnd)}`)
    }
  },
)

test(
  'leading un-keyed text followed by split un-keyed quota or non-error warning chunks classifies quota identically to single-chunk and preserves non-error warnings in order',
  opts,
  async (t) => {
    const singleQuota = await prompted(t, [
      prompt([text('Checking files...\n'), text('\n⚠ Third-party quota reached. Try again later.\n'), end()]),
    ])
    await singleQuota.sink.until('end')

    const splitQuota = await prompted(t, [
      prompt([text('Checking files...\n'), text('\n⚠ Third-party '), text('quota reached. Try again later.\n'), end()]),
    ])
    await splitQuota.sink.until('end')

    assert.deepEqual(splitQuota.sink.of('turnEnd'), singleQuota.sink.of('turnEnd'))
    assert.partialDeepStrictEqual(splitQuota.sink.of('turnEnd')[0], { reason: 'error', kind: 'quota' })
    assert.match(splitQuota.sink.of('turnEnd')[0]?.detail ?? '', /Third-party quota reached/)
    const splitQuotaTexts = splitQuota.sink.of('event').flatMap((event) => (event.type === 'text' ? [event.text] : []))
    assert.equal(
      splitQuotaTexts.some((chunk) => /Third-party quota reached/.test(chunk)),
      false,
      `quota banner leaked as text: ${JSON.stringify(splitQuotaTexts)}`,
    )

    const splitWarning = await prompted(t, [
      prompt([text('Checking files...\n'), text('\n⚠ Note: '), text('check docs\nMore details'), end()]),
    ])
    await splitWarning.sink.until('end')

    assert.deepEqual(splitWarning.sink.of('turnEnd'), [{ reason: 'done' }])
    const warningTexts = splitWarning.sink.of('event').flatMap((event) => (event.type === 'text' ? [event.text] : []))
    const combined = warningTexts.join('')
    const leadIndex = combined.indexOf('Checking files...')
    const warnIndex = combined.indexOf('⚠ Note: check docs\nMore details')
    assert.ok(leadIndex >= 0, `leading text missing from ${JSON.stringify(warningTexts)}`)
    assert.ok(warnIndex > leadIndex, `warning text missing or out of order in ${JSON.stringify(warningTexts)}`)
  },
)

test(
  'unkeyed quota failure split on a standalone newline or across the warning glyph ends as error/quota while non-error warnings preserve verbatim text',
  opts,
  async (t) => {
    const quotaCases: [label: string, chunks: string[]][] = [
      ['standalone newline chunk', ['Checking files...\n', '\n', '⚠ Third-party quota reached. Try again later.\n']],
      [
        'split across warning glyph',
        ['Checking files...\n', '\n', '⚠', ' Third-party quota reached. Try again later.', '\n'],
      ],
    ]

    for (const [label, chunks] of quotaCases) {
      const { sink } = await prompted(t, [prompt([...chunks.map(text), end()])])
      await sink.until('end')
      const [turnEnd] = sink.of('turnEnd')
      assert.partialDeepStrictEqual(turnEnd, { reason: 'error', kind: 'quota' }, label)
      assert.notEqual(turnEnd?.reason, 'done', label)
      assert.match(turnEnd?.detail ?? '', /Third-party quota reached/, label)
      const emitted = sink.of('event').flatMap((event) => (event.type === 'text' ? [event.text] : []))
      assert.equal(
        emitted.some((chunk) => /Third-party quota reached/.test(chunk)),
        false,
        `${label}: quota banner leaked as text: ${JSON.stringify(emitted)}`,
      )
    }

    const nonError = await prompted(t, [
      prompt([text('Checking files...\n'), text('\n'), text('⚠ Note: '), text('check docs\n'), end()]),
    ])
    await nonError.sink.until('end')
    assert.deepEqual(nonError.sink.of('turnEnd'), [{ reason: 'done' }])
    const emitted = nonError.sink.of('event').flatMap((event) => (event.type === 'text' ? [event.text] : []))
    assert.equal(emitted.join(''), 'Checking files...\n\n⚠ Note: check docs\n')
  },
)

test('same-chunk progress plus quota banner ends as error/quota identically to split chunks', opts, async (t) => {
  const split = await prompted(t, [
    prompt([text('Checking files...\n'), text('\n⚠ Third-party quota reached. Try again later.\n'), end()]),
  ])
  await split.sink.until('end')

  const combined = await prompted(t, [
    prompt([text('Checking files...\n\n⚠ Third-party quota reached. Try again later.\n'), end()]),
  ])
  await combined.sink.until('end')

  assert.deepEqual(combined.sink.of('turnEnd'), split.sink.of('turnEnd'))
  assert.partialDeepStrictEqual(combined.sink.of('turnEnd')[0], { reason: 'error', kind: 'quota' })
  assert.match(combined.sink.of('turnEnd')[0]?.detail ?? '', /Third-party quota reached/)
  const emitted = combined.sink.of('event').flatMap((event) => (event.type === 'text' ? [event.text] : []))
  assert.ok(
    emitted.some((chunk) => chunk.includes('Checking files...')),
    `expected leading progress text in ${JSON.stringify(emitted)}`,
  )
  assert.equal(
    emitted.some((chunk) => /Third-party quota reached/.test(chunk)),
    false,
    `quota banner leaked as text: ${JSON.stringify(emitted)}`,
  )
})

test(
  'multiline INVALID_ARGUMENT failure split across chunks with a continuation line ends as error/provider identically to a single chunk, standalone and after progress',
  opts,
  async (t) => {
    const firstLine = '⚠ INVALID_ARGUMENT (code 400): * tools[0]: bad\n'
    const continuation = '* tools[1]: missing\n'

    const singleStandalone = await prompted(t, [prompt([text(`\n${firstLine}${continuation}`), end()])])
    await singleStandalone.sink.until('end')

    const splitStandalone = await prompted(t, [prompt([text(`\n${firstLine}`), text(continuation), end()])])
    await splitStandalone.sink.until('end')

    assert.deepEqual(splitStandalone.sink.of('turnEnd'), singleStandalone.sink.of('turnEnd'))
    assert.partialDeepStrictEqual(splitStandalone.sink.of('turnEnd')[0], { reason: 'error', kind: 'provider' })
    assert.match(
      splitStandalone.sink.of('turnEnd')[0]?.detail ?? '',
      /INVALID_ARGUMENT[\s\S]*tools\[0\]: bad[\s\S]*tools\[1\]: missing/,
    )
    assert.deepEqual(
      splitStandalone.sink.of('event').filter((event) => event.type === 'text'),
      [],
      'standalone multiline failure must not leak as text',
    )

    const singleAfterProgress = await prompted(t, [
      prompt([text(`Checking files...\n\n${firstLine}${continuation}`), end()]),
    ])
    await singleAfterProgress.sink.until('end')

    const splitAfterProgress = await prompted(t, [
      prompt([text(`Checking files...\n\n${firstLine}`), text(continuation), end()]),
    ])
    await splitAfterProgress.sink.until('end')

    assert.deepEqual(splitAfterProgress.sink.of('turnEnd'), singleAfterProgress.sink.of('turnEnd'))
    assert.partialDeepStrictEqual(splitAfterProgress.sink.of('turnEnd')[0], { reason: 'error', kind: 'provider' })
    assert.match(
      splitAfterProgress.sink.of('turnEnd')[0]?.detail ?? '',
      /INVALID_ARGUMENT[\s\S]*tools\[0\]: bad[\s\S]*tools\[1\]: missing/,
    )
    for (const [label, rig] of [
      ['single chunk after progress', singleAfterProgress],
      ['split chunks after progress', splitAfterProgress],
    ] as const) {
      const emitted = rig.sink.of('event').flatMap((event) => (event.type === 'text' ? [event.text] : []))
      assert.ok(
        emitted.some((chunk) => chunk.includes('Checking files...')),
        `${label}: expected leading progress text in ${JSON.stringify(emitted)}`,
      )
      assert.equal(
        emitted.some((chunk) => /INVALID_ARGUMENT|tools\[1\]: missing/.test(chunk)),
        false,
        `${label}: multiline failure leaked as text: ${JSON.stringify(emitted)}`,
      )
    }
  },
)

test('a retry is a notice, not a reply', opts, async (t) => {
  const retry = text('\n⚠ Model produced invalid output.\n')
  const { sink } = await prompted(t, [prompt([usage, retry, retry, text('Hello.'), usage, end()])])
  await sink.until('end')
  const retries = ['notice provider_retry', 'notice provider_retry']
  assert.deepEqual(sink.trace, ['ready', 'delivered', ...retries, 'text Hello.', 'end done'])
})

test('a conversation agy has lost is recognised, whether it fails or just says so', opts, async (t) => {
  const rebuild = 'Failed to rebuild agent: no such trajectory'
  const executor = '\n⚠ failed to construct executor:'
  for (const frames of [
    [refuse('Internal error', -32603, { details: `Session not found: ${SESSION}` })],
    [refuse('Internal error', -32603, { details: rebuild })],
    [text(`Agent connection was lost and could not be re-established: ${rebuild}`), end()],
    [text(`${executor} plan model not specified; you must specify a valid model\n`), end()],
    [text(`${executor} unknown model key MODEL_PLACEHOLDER_M532: model not found\n`), end()],
    [text('\n⚠ INVALID_ARGUMENT (code 400): Corrupted thought signature.\n'), end()],
  ]) {
    const { sink } = await prompted(t, [prompt(frames)])
    await sink.until('end')
    assert.deepEqual(sink.trace, ['ready', 'delivered', 'end error/session_lost'], JSON.stringify(frames[0]))
  }
})

test(
  'tool calls keep update.name as event.name and fall back to title for detail only when rawInput has none',
  opts,
  async (t) => {
    const frames = [
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'c1',
        status: 'in_progress',
        name: 'read_file',
        title: 'File note.txt',
        kind: 'read',
        rawInput: { Path: 'note.txt' },
      }),
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c1',
        status: 'completed',
        name: 'read_file',
        title: 'File /project/note.txt',
      }),
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'c2',
        status: 'in_progress',
        name: 'run_command',
        title: 'git log --oneline',
        kind: 'execute',
        rawInput: { CommandLine: 'git log --oneline -20' },
      }),
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c2',
        status: 'failed',
        title: 'git log --oneline',
      }),
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'c3',
        status: 'in_progress',
        name: 'swarm',
        title: 'Run swarm',
        kind: 'other',
      }),
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c3',
        status: 'completed',
        title: 'Run swarm',
      }),
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'c4',
        status: 'in_progress',
        name: 'swarm',
        title: 'swarm',
        kind: 'other',
      }),
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c4',
        status: 'completed',
        title: 'swarm',
      }),
      end(),
    ]
    const { sink } = await prompted(t, [prompt(frames)])
    await sink.until('end')
    const tools = sink.of('event').filter((event) => event.type === 'tool')
    assert.deepEqual(
      tools.map((event) =>
        event.status === 'started'
          ? { key: event.key, name: event.name, status: event.status, detail: event.detail }
          : { key: event.key, name: event.name, status: event.status },
      ),
      [
        { key: 'c1', name: 'read_file', status: 'started', detail: 'note.txt' },
        { key: 'c1', name: 'read_file', status: 'completed' },
        { key: 'c2', name: 'run_command', status: 'started', detail: 'git log --oneline -20' },
        { key: 'c2', name: 'run_command', status: 'failed' },
        { key: 'c3', name: 'swarm', status: 'started', detail: 'Run swarm' },
        { key: 'c3', name: 'swarm', status: 'completed' },
        { key: 'c4', name: 'swarm', status: 'started', detail: undefined },
        { key: 'c4', name: 'swarm', status: 'completed' },
      ],
    )
  },
)

// Swarm stall threshold

test('prompts starting with /swarm relax stallAfterSec once; other prompts do not', opts, async (t) => {
  const nonSwarm = ['Review the diff.', '/swarming now', 'Please run /swarm later.', '/plan /swarming task']
  const quiet = await opened(
    t,
    {},
    nonSwarm.map(() => prompt([call('c1'), toolCall('c2', 'swarm_other'), toolCall('c3', 'read_file'), end()])),
  )
  for (const [index, text] of nonSwarm.entries()) {
    quiet.session.prompt(text)
    await quiet.sink.until('end', index + 1)
  }
  assert.deepEqual(stallUpdates(quiet.sink), [])

  for (const text of ['/swarm', '  \t/SWARM\nrun the task', '/plan /swarm check everything']) {
    const { sink, session } = await opened(t, {}, [
      prompt([end()]),
      prompt([toolCall('c1', 'swarm'), toolCall('c2', 'post_message'), end()]),
    ])
    session.prompt(text)
    await sink.until('end', 1)
    assert.deepEqual(stallUpdates(sink), [{ stallAfterSec: 1800 }], text)

    // Repeated /swarm prompts and swarm tool calls in the same session do not emit again.
    session.prompt('/swarm continue')
    await sink.until('end', 2)
    assert.deepEqual(stallUpdates(sink), [{ stallAfterSec: 1800 }], text)
  }
})

test('swarm and delegation tool calls relax stallAfterSec once even without a /swarm prompt', opts, async (t) => {
  const tools = ['swarm', 'read_board', 'post_message', 'swarm_wait', 'invoke_subagent'] as const
  for (const [index, name] of tools.entries()) {
    const setup = index === 0 ? { resumeId: SESSION } : {}
    const { sink, session } = await opened(t, setup, [
      prompt([
        toolCall('c0', 'read_file'),
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'c0', status: 'completed' }),
        end(),
      ]),
      prompt([
        toolCall('c1', name),
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' }),
        end(),
      ]),
      prompt([
        toolCall('c2', 'invoke_subagent'),
        toolCall('c3', 'swarm_wait'),
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'c2', status: 'completed' }),
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'c3', status: 'completed' }),
        end(),
      ]),
    ])
    session.prompt('Inspect a file first.')
    await sink.until('end', 1)
    assert.deepEqual(stallUpdates(sink), [], `${name} before delegation`)

    session.prompt('Check on the workers.')
    await sink.until('end', 2)
    assert.deepEqual(stallUpdates(sink), [{ stallAfterSec: 1800 }], name)

    session.prompt('/swarm follow-up')
    await sink.until('end', 3)
    assert.deepEqual(stallUpdates(sink), [{ stallAfterSec: 1800 }], name)
  }
})

// ── The script ──────────────────────────────────────────────────────────────

interface Setup extends Partial<OpenOptions> {
  version?: string
  capabilities?: object
  mode?: string
  model?: string
}

/** A session whose handshake is over. `rules` come before those of an ordinary handshake. */
async function opened(t: TestContext, setup: Setup = {}, rules: Rule[] = []): Promise<Rig> {
  const { version = '1.5.25', capabilities = CAPABILITIES, mode = 'default', model, ...rest } = setup
  const agentInfo = { name: 'antigravity-acp', title: 'Google Antigravity', version }
  const configOptions = options({ mode, model })
  const handshake = [
    on('initialize', [reply({ protocolVersion: 1, agentCapabilities: capabilities, agentInfo })]),
    on('session/new', [reply({ sessionId: SESSION, configOptions })]),
    on('session/resume', [reply({ configOptions })]),
    // Setting what is already set.
    on({ params: { configId: 'mode', value: 'default' } }, [reply({ configOptions: options({ model }) })]),
    // For a turn that a test leaves open.
    on('session/cancel', [end('cancelled', '$p0')]),
  ]
  const env = ['AGY_CLI_DISABLE_AUTO_UPDATE', 'AGY_ACP_FORCE_FILE_STORAGE', 'TEMP', 'TMP']
  const rig = open(t, agy.create, { jsonrpc: true, env, rules: [...rules, ...handshake] }, rest)
  await rig.sink.until(() => /ready|closed/.test(rig.sink.trace.join()))
  return rig
}

/** The same, with a prompt written. */
async function prompted(t: TestContext, rules: Rule[], setup?: Setup): Promise<Rig> {
  const rig = await opened(t, setup, rules)
  rig.session.prompt('Review the diff.')
  return rig
}

/** A file agy keeps under ~/.gemini, for this test. */
function homeFile(t: TestContext, name: string, content: string): void {
  const file = join(home, '.gemini', name)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
  t.after(() => rmSync(file, { force: true }))
}

/** What agy writes for the next prompt. It can be answered later, as `$p0`. */
function prompt(...write: NonNullable<Rule['write']>): Rule {
  return { ...on('session/prompt', ...write), as: 'p0' }
}
function end(stopReason = 'end_turn', id?: string): Frame {
  return reply({ stopReason }, id)
}
function options({ model = 'gemini-3.8-flash', effort = 'high', mode = 'default' }): object[] {
  const select = (id: string, category: string, currentValue: string, values: string[]) => {
    const options = values.map((value) => ({ value, name: value }))
    return { id, name: id, category, type: 'select', currentValue, options }
  }
  return [
    select('model', 'model', model, ['gemini-3.8-flash', 'gemini-4-neon', 'claude-opus-5-5']),
    select('thinking_level', 'thought_level', effort, ['low', 'medium', 'high']),
    select('mode', 'mode', mode, ['default', 'auto_edit', 'yolo']),
  ]
}
function update(update: object): Frame {
  return { method: 'session/update', params: { sessionId: SESSION, update } }
}
function text(text: string): Frame {
  return update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
}
function thought(text: string): Frame {
  return update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } })
}
function call(toolCallId: string): Frame {
  return update({ sessionUpdate: 'tool_call', toolCallId, status: 'in_progress', ...COMMAND })
}
function toolCall(toolCallId: string, name: string): Frame {
  return update({ sessionUpdate: 'tool_call', toolCallId, status: 'in_progress', name, title: name, kind: 'other' })
}
function stallUpdates(sink: Rig['sink']) {
  return sink.of('settings').filter((s) => s.stallAfterSec !== undefined)
}
function finished(toolCallId: string, status = 'completed'): Frame {
  return update({ sessionUpdate: 'tool_call_update', toolCallId, title: 'git log', status })
}
function permission(id: string, options: object[] = OPTIONS, toolCallId = 'c1'): Frame {
  const toolCall = { toolCallId, status: 'pending', ...COMMAND }
  return { id, method: 'session/request_permission', params: { sessionId: SESSION, toolCall, options } }
}

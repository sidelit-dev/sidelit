// Drives Claude Code through its stream-json protocol and translates its turns into ordered session facts.
import { randomUUID } from 'node:crypto'
import { type Frames, openFrames, ProtocolError } from '../frames.ts'
import { count, type Fields, fields, list, nonNegInt, num, object, str } from '../json.ts'
import { type Cli, type Command, startCli } from '../spawn.ts'
import {
  type Agent,
  AgentError,
  type ContextFill,
  type ErrorKind,
  MAX_TEXT_CHARS,
  type OpenOptions,
  type Session,
  type Sink,
  type TurnEnd,
  type Usage,
} from '../types.ts'
import { claudeEnv, ENTERPRISE_MCP, isClaudeSignedOut } from './claude-auth.ts'

type Turn = {
  uuid: string
  state: string
  idled: boolean
  sawIdle?: boolean
  worked?: boolean
  replied?: boolean
  stepReplied?: boolean
  stepDelta?: boolean
  abortedStep?: boolean
  last?: Fields
  failure?: { error: string; apiError: string; text: string }
  refused?: string
  cancelled?: boolean
  lifecycleError?: string
  signIn?: 'auth' | 'denied'
  usage?: Usage
  contextTokens?: number
  context?: ContextFill
}

const failed = (kind: ErrorKind, detail: string, hint?: string): TurnEnd =>
  hint ? { reason: 'error', kind, detail, hint } : { reason: 'error', kind, detail }

function matchModel(wanted: string, applied: string): 'ok' | 'warn' | 'mismatch' {
  const [w = '', a = ''] = [wanted, applied].map((m) => m.toLowerCase().replace(/\[1m\]$/, ''))
  if (/^claude-/.test(w)) return a === w || (a.startsWith(w) && /^-\d{8}$/.test(a.slice(w.length))) ? 'ok' : 'mismatch'
  if (/^(opus|sonnet|haiku|fable)$/.test(w)) return a.split('-').includes(w) ? 'ok' : 'mismatch'
  return a === w ? 'ok' : 'warn'
}

const HANDSHAKE_MS = 60_000
const CONTROL_MS = 30_000
const GRACE_MS = 5_000
const MAX_FRAME_BYTES = 128 * 1024 * 1024
const READONLY_TOOLS = 'Read,Grep,Glob'
const DETAIL_KEYS = ['command', 'file_path', 'pattern', 'url', 'query', 'description']
const ATTENDED_TOOLS = 'AskUserQuestion,EnterPlanMode,ExitPlanMode'
const OUTSIDE_TOOLS =
  'CronCreate,ScheduleWakeup,RemoteTrigger,PushNotification,SendMessage,SendToProject,SendToProjectContext'
const UNTAKEN = new Set(['written', 'queued'])
const LIVE = new Set([...UNTAKEN, 'started'])
const REFUSALS = new Set(['refused', 'discarded', 'cancelled'])
const LIMIT_LINES = [
  /^You(?:'|’)ve hit your (?:[\w-]+ )*limit\b/i,
  /^Claude AI usage limit reached\|\d+/,
  /all available accounts have exhausted a shared session or weekly usage limit/i,
]
// Limits the person set for a run, not a fault of the protocol or the service.
const RUN_LIMITS = new Map<string, [detail: string, hint: string]>([
  ['error_max_turns', ['Claude reached the maximum number of turns.', 'Send a follow-up to let it continue.']],
  [
    'error_max_budget_usd',
    ['Claude reached the maximum budget in USD.', 'Raise the budget limit, or continue in a fresh session.'],
  ],
])
const SIGN_IN = 'Run claude in a terminal and sign in with /login.'
const CHECK_SETTINGS = 'Choose readonly permission, or check the Claude settings and account.'
const TOO_OLD = 'This Claude Code is too old for this client. Update Claude Code.'
const TIMED_OUT = 'Timed out waiting for Claude Code to start.'
const NOBODY = 'Nobody can approve this in this session. Continue without it.'

function launchArgs({ permission, resumeId, webSearch, addDirs }: OpenOptions, nativeId: string, enterprise: boolean) {
  const write = permission === 'write'
  const disallowed = [
    write && ATTENDED_TOOLS,
    write && OUTSIDE_TOOLS,
    write && webSearch !== true && 'WebSearch,WebFetch',
    enterprise && 'mcp__*',
  ].filter(Boolean)
  return [
    ...['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
    ...['--include-partial-messages', '--thinking-display', 'summarized', '--permission-prompt-tool', 'stdio'],
    ...['--permission-mode', write ? 'auto' : 'default'],
    // Keep project .claude/settings.json hooks from running in readonly sessions.
    ...(!write ? ['--tools', READONLY_TOOLS, '--setting-sources', 'user'] : []),
    ...(addDirs?.length ? addDirs.flatMap((dir) => ['--add-dir', dir]) : []),
    ...(enterprise ? [] : ['--strict-mcp-config']),
    ...(disallowed.length ? ['--disallowedTools', disallowed.join(',')] : []),
    ...(resumeId ? ['--resume', resumeId] : ['--session-id', nativeId]),
  ]
}

function errorKind(failure: Turn['failure'], result: Fields): ErrorKind {
  if (failure?.error === 'authentication_failed') return 'auth'
  if (failure?.error === 'model_not_found') return 'config'
  if (failure?.apiError === 'usage_limit_reached' || result.api_error === 'usage_limit_reached') return 'quota'
  const spent = [failure?.text ?? '', str(result.result)].some((text) => LIMIT_LINES.some((line) => line.test(text)))
  return failure?.error === 'rate_limit' && spent ? 'quota' : 'provider'
}

const isUnchecked = (d: unknown) => Object.entries(fields(d)).some((pair) => pair.includes('auto_mode_unchecked'))

function uncheckedNotice(t: Turn): string | undefined {
  const last = t.last
  if (last?.is_error !== true || last.subtype !== 'success') return undefined
  if (
    t.failure ||
    t.signIn ||
    t.refused ||
    t.cancelled ||
    t.lifecycleError ||
    last.api_error ||
    last.terminal_reason === 'api_error' ||
    str(last.terminal_reason).startsWith('aborted') ||
    LIMIT_LINES.some((line) => line.test(str(last.result)))
  )
    return undefined
  if (!list(last.permission_denials).some(isUnchecked)) return undefined
  const errors = list(last.errors).map(String)
  if (errors.length > 0 && !errors.every((e) => e.includes('auto_mode_unchecked'))) return undefined
  return `Claude's safety check could not review some actions: ${errors.join('; ') || 'auto_mode_unchecked'}`
}

function outcome(turn: Turn): TurnEnd {
  if (turn.signIn === 'auth') return failed('auth', 'The service kept refusing this account (HTTP 401).', SIGN_IN)
  if (turn.signIn === 'denied') return failed('provider', 'Claude was denied access (HTTP 403).')
  if (turn.refused) return failed('other', `Claude ${turn.refused} the input without running it.`)
  if (turn.lifecycleError)
    return failed('protocol', `Unexpected Claude command_lifecycle state "${turn.lifecycleError}".`)
  const last = turn.last
  if (!last)
    return turn.cancelled
      ? failed('other', 'The turn was aborted.')
      : failed('protocol', 'Claude went idle without a result.')
  if (str(last.terminal_reason).startsWith('aborted')) return failed('other', 'The turn was aborted.')
  const limit = RUN_LIMITS.get(str(last.subtype))
  if (limit) return failed('other', list(last.errors).map(String).join('; ') || limit[0], limit[1])
  const isError =
    last.is_error === true ||
    last.is_error === 'true' ||
    Boolean(last.api_error) ||
    last.terminal_reason === 'api_error'
  const errors = list(last.errors).map(String).join('; ')
  if (isError) {
    const unchecked = uncheckedNotice(turn)
    if (unchecked) return failed('provider', unchecked)
    const detail =
      str(last.result) || errors || str(last.api_error) || (last.terminal_reason === 'api_error' ? 'api_error' : '')
    // Claude CLI emits command_lifecycle "cancelled" after an API error result; keep the concrete error detail.
    if (detail || !turn.cancelled) return failed(errorKind(turn.failure, last), detail)
    return failed('other', 'The turn was aborted.')
  }
  if (turn.cancelled) return failed('other', 'The turn was aborted.')
  if (last.subtype === 'success') return { reason: 'done' }
  return failed(
    'protocol',
    str(last.result) || errors || `Unexpected Claude result subtype "${str(last.subtype) || 'missing'}".`,
  )
}

/** Tokens and cost of the whole tree since the conversation began, subagents included; every result restates them. */
type Totals = { cost: number; input: number; cached: number; written: number; written1h: number; output: number }
const NOTHING: Totals = { cost: 0, input: 0, cached: 0, written: 0, written1h: 0, output: 0 }

function totalsOf(result: Fields): Totals | undefined {
  const cost = num(result.total_cost_usd)
  if (cost === undefined || cost < 0) return undefined
  const models = Object.values(fields(result.modelUsage)).map(fields)
  const sum = (key: string) => models.reduce((total, each) => total + count(each[key]), 0)
  const cached = sum('cacheReadInputTokens')
  const written = sum('cacheCreationInputTokens')
  return {
    cost,
    input: sum('inputTokens') + cached + written,
    cached,
    written,
    written1h: sum('cacheCreationEphemeral1hInputTokens'),
    output: sum('outputTokens'),
  }
}

/** Claude prices a model it does not know at a guess. */
const isGuessed = (result: Fields) =>
  Object.values(fields(result.modelUsage)).some((each) => fields(each).costBasis === 'unknown')

const tokens = (t: Omit<Totals, 'cost'>): Usage => ({
  inputTokens: t.input,
  cachedInputTokens: t.cached,
  ...(t.written > 0 && { cacheWriteInputTokens: t.written }),
  ...(t.written1h > 0 && { cacheWrite1hInputTokens: t.written1h }),
  outputTokens: t.output,
})

function limitNotice(info: Fields): string | undefined {
  const { status, resetsAt } = info
  if (status !== 'allowed_warning' && status !== 'rejected') return undefined
  const name = str(info.rateLimitType).replaceAll('_', ' ')
  // Sent as a fraction, though its type does not promise the unit.
  const used = num(info.utilization)
  const what = status === 'rejected' ? 'has reached' : 'is close to'
  const at = typeof resetsAt === 'number' ? new Date(resetsAt * 1000) : undefined
  return [
    `Claude ${what} its ${name && `${name} `}usage limit`,
    status === 'allowed_warning' && used !== undefined && ` (${Math.round(used > 1 ? used : used * 100)}% used)`,
    status === 'rejected' && info.isUsingOverage === true && ' and now uses extra usage',
    at && Number.isFinite(at.getTime()) && `. It resets at ${at.toISOString()}`,
    '.',
  ]
    .filter(Boolean)
    .join('')
}

function open(command: Command, options: OpenOptions, sink: Sink): Session {
  const mode = options.permission === 'write' ? 'auto' : 'default'
  const nativeId = options.resumeId ?? randomUUID()
  const replies = new Map<string, (response: Fields) => void>()
  const tools = new Map<string, string>()
  const declined = new Set<string>()
  const seenFrameUuids = new Set<string>()
  let started: Promise<Cli>
  let frames: Frames
  let enterprise = false
  let ready = false
  let stopping = false
  let silent = false
  let idle = true
  let inited = false
  let turn: Turn | undefined
  let pending: object | undefined
  let held: Fields[] | undefined
  let model: string | undefined
  let requestedModel: string | undefined
  let effort: string | undefined
  let lastMode = mode
  let limitSeen = ''
  // A resumed conversation restores its earlier totals, so what this process spent is unknown until it has told one.
  let totals: Totals | undefined = options.resumeId ? undefined : NOTHING
  let startup: Fields | undefined
  let draft = ''
  let thinking = ''
  let lastId = 0
  let wound: (() => void) | undefined
  let closing: ReturnType<typeof shutDown> | undefined
  const handshakeTimer = setTimeout(() => disconnect(new AgentError('provider', TIMED_OUT)), HANDSHAKE_MS)

  launch()

  function launch() {
    const starting = startCli({
      command,
      args: launchArgs(options, nativeId, enterprise),
      cwd: options.cwd,
      env: claudeEnv({ CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' }),
    })
    started = starting
    starting.then(
      (cli) => {
        if (stopping) return
        const link = openFrames({
          input: cli.stdout,
          output: cli.stdin,
          maxFrameBytes: MAX_FRAME_BYTES,
          onFrame,
          onClose: (error) => {
            if (error instanceof ProtocolError) disconnect(new AgentError('protocol', error.message))
            else if (ready) disconnect(new AgentError('crashed', failureDetail(cli, error)))
          },
        })
        frames = link
        control({ subtype: 'initialize' }, initialized)
        void cli.drained.then(() => gone(cli, link))
      },
      (error: unknown) => {
        disconnect(
          error instanceof AgentError
            ? error
            : new AgentError('crashed', error instanceof Error ? error.message : String(error)),
        )
      },
    )
  }

  function gone(cli: Cli, link: Frames) {
    link.close()
    wound?.()
    if (!ready && !stopping && !silent) {
      const failure = startupFailure(cli)
      if (failure === 'relaunch') {
        enterprise = true
        return launch()
      }
      disconnect(failure)
    }
  }

  function failureDetail(cli: Cli, error?: Error): string {
    return [error?.message ?? 'The Claude Code connection closed.', cli.stderrTail().trim().slice(-800)]
      .filter(Boolean)
      .join('\n')
  }

  function startupFailure(cli: Cli): AgentError | 'relaunch' {
    const stderr = cli.stderrTail()
    const said = `${stderr}\n${list(startup?.errors).join('\n')}`
    const lost = /^No conversation found with session ID:/m.test(said) && options.resumeId
    if (startup?.startup_failure_reason === 'resume_target_not_found' || lost)
      return new AgentError('session_lost', `Claude Code has no conversation ${options.resumeId} to continue.`)
    if (!enterprise && stderr.includes(ENTERPRISE_MCP)) return 'relaunch'
    if (
      /^error: unknown option '--/m.test(stderr) ||
      /option '--permission-mode[^']*'\s+argument 'auto' is invalid/i.test(stderr)
    )
      return new AgentError('config', TOO_OLD)
    return new AgentError('crashed', failureDetail(cli))
  }

  function failOpenTools() {
    for (const [key, name] of tools) sink.event({ type: 'tool', key, name, status: 'failed' })
    tools.clear()
    declined.clear()
  }

  function disconnect(error: AgentError) {
    if (silent || stopping) return
    clearTimeout(handshakeTimer)
    publishDraft()
    failOpenTools()
    silent = true
    pending = undefined
    frames?.close()
    sink.closed(error)
  }

  function control(request: Fields, onReply?: (response: Fields) => void): string {
    const id = String(++lastId)
    if (onReply) replies.set(id, onReply)
    frames.write({ type: 'control_request', request_id: id, request })
    return id
  }

  function initialized(response: Fields) {
    if (stopping || silent) return
    if (response.subtype !== 'success')
      return disconnect(new AgentError('provider', `Claude Code did not start the session: ${str(response.error)}`))
    const reply = fields(response.response)
    const account = fields(reply.account)
    const reported = str(reply.current_permission_mode)
    if (isClaudeSignedOut(account))
      return disconnect(new AgentError('auth', `Claude Code is not signed in. ${SIGN_IN}`))
    if (!reported) return disconnect(new AgentError('config', TOO_OLD))
    if (reported !== mode)
      return disconnect(
        new AgentError('config', `Claude reported "${reported}" instead of "${mode}". ${CHECK_SETTINGS}`),
      )
    clearTimeout(handshakeTimer)
    ready = true
    if (options.title && !options.resumeId) {
      control({ subtype: 'rename_session', title: options.title, session_id: nativeId })
    }
    sink.ready({ nativeId, resumable: true })
  }

  function onFrame(frame: Fields): boolean {
    if (typeof frame.type !== 'string') return false
    if (held) held.push(frame)
    else handle(frame)
    return true
  }

  function handle(frame: Fields) {
    if (silent) return
    const { type } = frame
    if (
      type === 'system' &&
      frame.ambient === true &&
      (frame.subtype === 'task_started' || frame.subtype === 'task_progress' || frame.subtype === 'task_notification')
    )
      return
    if (type === 'stream_event' && !frame.parent_tool_use_id) return streamed(fields(frame.event))
    sink.progress({})
    if (type === 'control_response') {
      const res = fields(frame.response)
      const id = str(res.request_id)
      replies.get(id)?.(res)
      replies.delete(id)
      return
    }
    if (type === 'control_request') return requested(str(frame.request_id), fields(frame.request))
    if (frame.parent_tool_use_id) return
    if (type === 'assistant') return assistant(frame)
    if (type === 'user') return toolResults(fields(frame.message).content)
    if (type === 'result') return result(frame)
    if (type === 'rate_limit_event') return limited(fields(frame.rate_limit_info))
    if (type === 'command_lifecycle') return lifecycle(str(frame.command_uuid), str(frame.state))
    if (type === 'system') system(frame)
  }

  function streamed(event: Fields) {
    const delta = fields(event.delta)
    const active = ready && turn && !UNTAKEN.has(turn.state) ? turn : undefined
    if (active && delta.type === 'text_delta') {
      active.worked = true
      draft = (draft + str(delta.text)).slice(0, MAX_TEXT_CHARS + 1)
      if (draft.trim()) active.stepDelta = true
      return sink.progress({ preview: draft })
    }
    if (active && delta.type === 'thinking_delta' && delta.thinking) {
      active.worked = true
      thinking = (thinking + str(delta.thinking)).slice(-2000)
      return sink.progress({ thinking })
    }
    sink.progress({})
  }

  function publishDraft(target = turn) {
    if (draft.trim()) {
      if (target) target.replied = true
      sink.event({ type: 'text', text: draft })
    }
    draft = ''
  }

  function requested(id: string, request: Fields) {
    if (request.subtype !== 'can_use_tool') {
      const error = `This client does not support ${str(request.subtype)}.`
      return frames.write({ type: 'control_response', response: { subtype: 'error', request_id: id, error } })
    }
    const tool = str(request.tool_name)
    const key = str(request.tool_use_id)
    if (turn) declined.add(key)
    frames.write({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: id,
        response: { behavior: 'deny', message: NOBODY, toolUseID: request.tool_use_id },
      },
    })
    if (!turn) return
    const kind = tool === 'AskUserQuestion' ? 'question_skipped' : 'permission_denied'
    const text = [tool, str(request.decision_reason), str(request.description)].filter(Boolean).join(': ')
    sink.event({ type: 'notice', kind, text })
  }

  function assistant(frame: Fields) {
    if (!ready || !turn || UNTAKEN.has(turn.state)) return
    const fUuid = str(frame.uuid)
    if (fUuid) {
      if (seenFrameUuids.has(fUuid)) return
      seenFrameUuids.add(fUuid)
    }
    turn.worked = true
    const msg = fields(frame.message)
    const msgUsage = fields(msg.usage)
    if (
      nonNegInt(msgUsage.input_tokens) ||
      nonNegInt(msgUsage.cache_read_input_tokens) ||
      nonNegInt(msgUsage.cache_creation_input_tokens)
    ) {
      turn.contextTokens =
        count(msgUsage.input_tokens) +
        count(msgUsage.cache_read_input_tokens) +
        count(msgUsage.cache_creation_input_tokens) +
        count(msgUsage.output_tokens)
    }
    const content = list(msg.content).map(fields)
    if (frame.error) {
      draft = ''
      turn.failure = {
        error: str(frame.error),
        apiError: str(frame.api_error),
        text: content.map((block) => str(block.text)).join('\n'),
      }
      return
    }
    const texts: string[] = []
    const flushTexts = () => {
      if (!texts.length || !turn) return
      draft = ''
      turn.replied = true
      turn.stepReplied = true
      turn.stepDelta = false
      sink.event({ type: 'text', text: texts.join('\n\n') })
      texts.length = 0
    }
    for (const block of content) {
      if (block.type === 'text' && str(block.text).trim()) {
        texts.push(str(block.text))
      } else if (block.type === 'tool_use') {
        flushTexts()
        draft = ''
        turn.replied = false
        turn.stepReplied = false
        turn.stepDelta = false
        const key = str(block.id)
        const name = str(block.name)
        const input = fields(block.input)
        const detail = DETAIL_KEYS.map((k) => input[k]).find((v): v is string => typeof v === 'string')
        tools.set(key, name)
        sink.event({ type: 'tool', key, name, status: 'started', ...(detail !== undefined && { detail }) })
      }
    }
    flushTexts()
  }

  function toolResults(content: unknown) {
    if (!ready || !turn || UNTAKEN.has(turn.state)) return
    for (const block of list(content).map(fields)) {
      if (block.type !== 'tool_result') continue
      turn.worked = true
      const key = str(block.tool_use_id)
      const name = tools.get(key)
      if (name === undefined) continue
      tools.delete(key)
      const status = declined.has(key) || block.is_error === true ? 'failed' : 'completed'
      sink.event({ type: 'tool', key, name, status })
    }
  }

  function result(frame: Fields) {
    if (!ready) startup = frame.startup_failure_reason ? frame : (startup ?? frame)
    if (!ready || !turn || UNTAKEN.has(turn.state)) return
    const fUuid = str(frame.uuid)
    if (fUuid) {
      if (seenFrameUuids.has(fUuid)) return
      seenFrameUuids.add(fUuid)
    }
    turn.worked = true
    const hadPriorResult = turn.last !== undefined
    turn.last = frame
    if (str(frame.terminal_reason).startsWith('aborted')) {
      if (turn.replied) turn.abortedStep = true
      turn.replied = false
      draft = ''
    } else if (hadPriorResult && !turn.stepReplied && turn.stepDelta && str(frame.result).trim()) {
      turn.replied = false
    }
    turn.stepReplied = false
    turn.stepDelta = false
    if (object(frame.usage)) {
      const used = frame.usage
      const cached = count(used.cache_read_input_tokens)
      const written = count(used.cache_creation_input_tokens)
      const stepTotal = count(used.input_tokens) + cached + written + count(used.output_tokens)
      if (turn.contextTokens === undefined && stepTotal > 0) turn.contextTokens = stepTotal
      turn.usage = tokens({
        input: count(turn.usage?.inputTokens) + count(used.input_tokens) + cached + written,
        cached: count(turn.usage?.cachedInputTokens) + cached,
        written: count(turn.usage?.cacheWriteInputTokens) + written,
        written1h:
          count(turn.usage?.cacheWrite1hInputTokens) + count(fields(used.cache_creation).ephemeral_1h_input_tokens),
        output: count(turn.usage?.outputTokens) + count(used.output_tokens),
      })
    }
    if (object(frame.modelUsage) && turn.contextTokens !== undefined) {
      const entries = Object.entries(frame.modelUsage)
      const picked =
        (model ? entries.find(([key]) => key === model)?.[1] : undefined) ??
        entries.find(([, v]) => nonNegInt(fields(v).contextWindow) && (fields(v).contextWindow as number) > 0)?.[1]
      const size = fields(picked).contextWindow
      if (nonNegInt(size) && size > 0) turn.context = { used: turn.contextTokens, size }
    }
  }

  /** What the turn added to the totals, or its own main loop alone when there is nothing to compare them with. */
  function spent(ended: Turn): Usage | undefined {
    if (!ended.last) return ended.usage
    const before = totals
    const after = totalsOf(ended.last)
    // A crashed result may carry zeroes: taken as a start, they would charge all earlier turns to the next one.
    totals = after && (after.cost > 0 || before?.cost === 0) ? after : undefined
    if (!before || !after) return ended.usage
    const added = { ...after }
    for (const key of Object.keys(added) as (keyof Totals)[]) {
      added[key] -= before[key]
      if (added[key] < 0) return ended.usage
    }
    const usage = added.input + added.output > 0 ? tokens(added) : ended.usage
    if (!usage || isGuessed(ended.last)) return usage
    return { ...usage, costUsd: Math.round(added.cost * 1e9) / 1e9 }
  }

  function limited(info: Fields) {
    const text = limitNotice(info)
    // Claude repeats the event whenever the percentage moves.
    const seen = [info.status, info.rateLimitType, info.resetsAt].join()
    if (!text || seen === limitSeen) return
    limitSeen = seen
    sink.event({ type: 'notice', kind: 'warning', text })
  }

  function lifecycle(uuid: string, state: string) {
    if (!turn || turn.uuid !== uuid || !LIVE.has(turn.state)) return
    if (state === 'queued' && turn.state === 'started') return
    const before = turn.state
    turn.state = state
    if (LIVE.has(state)) return
    if (before !== 'started' && REFUSALS.has(state) && !stopping) turn.refused = state
    else if (before === 'started' && state === 'cancelled' && !stopping) turn.cancelled = true
    else if (state !== 'completed' && !stopping) turn.lifecycleError = state || 'missing'
    if (before !== 'started' && idle) turn.idled = true
    else if (state !== 'completed' && turn.sawIdle && idle) turn.idled = true
    checkEnd()
  }

  function system(frame: Fields) {
    const { subtype } = frame
    if (subtype === 'session_state_changed') {
      const wasIdle = idle
      idle = str(frame.state) === 'idle'
      if (!idle && turn) {
        turn.idled = false
        turn.sawIdle = false
      }
      if (idle && turn && !UNTAKEN.has(turn.state)) {
        turn.sawIdle = true
        if (!wasIdle || !LIVE.has(turn.state) || turn.last !== undefined || turn.worked) {
          turn.idled = true
          checkEnd()
        }
      }
    } else if (subtype === 'init') {
      const capabilities = list(frame.capabilities)
      if (!inited && !['msg_lifecycle_v1', 'interrupt_cancel_queued_v1'].every((c) => capabilities.includes(c)))
        return disconnect(new AgentError('config', TOO_OLD))
      inited = true
      const reported = str(frame.permissionMode)
      if (reported && reported !== mode && reported !== lastMode)
        sink.event({
          type: 'notice',
          kind: 'warning',
          text: `Claude runs this turn in "${reported}" instead of "${mode}".`,
        })
      if (reported) lastMode = reported
      if (str(frame.model) && frame.model !== model) {
        model = str(frame.model)
        requestedModel = undefined
        sink.settings({ model })
      }
    } else if (subtype === 'api_retry') {
      const status = frame.error_status
      if (turn && (status === 403 || (status === 401 && count(frame.attempt) >= 3))) {
        if (!turn.signIn) control({ subtype: 'interrupt', cancel_queued: true })
        turn.signIn = status === 401 ? 'auth' : (turn.signIn ?? 'denied')
        return
      }
      const why = str(frame.error) || String(status ?? 'API error')
      sink.event({
        type: 'notice',
        kind: 'provider_retry',
        text: `Claude is retrying (attempt ${count(frame.attempt)} of ${count(frame.max_retries)}): ${why}`,
      })
    } else if (subtype === 'model_refusal_fallback' && frame.scope !== 'local') {
      model = str(frame.fallback_model)
      requestedModel = undefined
      sink.event({
        type: 'notice',
        kind: 'warning',
        text: `Claude switched from ${str(frame.original_model)} to ${model}.`,
      })
      sink.settings({ model })
    } else if (subtype === 'model_refusal_no_fallback') {
      const text = str(frame.content) || `${str(frame.original_model) || 'Claude'} refused the request.`
      sink.event({ type: 'notice', kind: 'warning', text })
    } else if (subtype === 'informational') {
      // Claude itself shows level "info" only in its transcript view.
      const text = str(frame.content)
      if (text.trim() && (frame.level !== 'info' || frame.prevent_continuation === true))
        sink.event({ type: 'notice', kind: 'warning', text })
    } else if (subtype === 'session_writes_lost') {
      const lost = list(frame.lost).map(String)
      const gap = lost.includes('transcript') ? ' Resuming this session may miss part of the conversation.' : ''
      const text = `Claude could not save ${lost.join(' and ') || 'session files'} (${str(frame.error_code)}).${gap}`
      sink.event({ type: 'notice', kind: 'warning', text })
    } else if (subtype === 'compact_boundary') {
      sink.event({ type: 'notice', kind: 'compacted', text: 'Claude compacted the conversation context.' })
    } else if (subtype === 'task_started') {
      if (frame.ambient === true) return
      const desc = str(frame.description) || str(frame.task_type) || 'background task'
      sink.event({ type: 'notice', kind: 'subagent', text: `Subagent started: ${desc}` })
    } else if (subtype === 'task_notification') {
      if (frame.ambient === true) return
      const status = str(frame.status) || 'finished'
      const summary = str(frame.summary) || str(frame.description)
      sink.event({
        type: 'notice',
        kind: 'subagent',
        text: summary ? `Subagent ${status}: ${summary}` : `Subagent ${status}.`,
      })
    } else if (subtype === 'task_progress') {
      if (frame.ambient === true) return
      sink.progress({ active: true })
    }
  }

  function checkEnd() {
    if (!idle || !turn?.idled || LIVE.has(turn.state)) return
    const ended = turn
    turn = undefined
    thinking = ''
    const usage = spent(ended)
    if (usage) sink.usage(usage)
    if (ended.context) sink.context(ended.context)
    if (stopping) return wound?.()
    const notice = ended.replied ? uncheckedNotice(ended) : undefined
    let end: TurnEnd = notice ? { reason: 'done' } : outcome(ended)
    const fallback = str(ended.last?.result)
    if (end.reason === 'done' && !ended.replied && !fallback.trim() && ended.abortedStep)
      end = failed('other', 'The turn ended without a reply.')
    if (end.reason === 'done') {
      draft = ''
      failOpenTools()
      if (!ended.replied && fallback.trim()) {
        ended.replied = true
        sink.event({ type: 'text', text: fallback })
      }
    } else {
      publishDraft(ended)
      failOpenTools()
    }
    if (notice) sink.event({ type: 'notice', kind: 'permission_denied', text: notice })
    if (!stopping) sink.turnEnd(end)
  }

  function writePrompt(text: string) {
    const uuid = randomUUID()
    held = []
    const content = [{ type: 'text', text: text.startsWith('/') ? ` ${text}` : text }]
    const frame = { type: 'user', uuid, message: { role: 'user', content }, parent_tool_use_id: null, session_id: '' }
    frames.write(frame, () => {
      pending = undefined
      turn = { uuid, state: 'written', idled: false }
      sink.delivered()
      const early = held ?? []
      held = undefined
      for (const each of early) handle(each)
    })
  }

  async function shutDown() {
    const first = !stopping
    stopping = true
    pending = undefined
    clearTimeout(handshakeTimer)
    if (first && ready && !silent && (turn || held)) {
      control({ subtype: 'interrupt', cancel_queued: true })
      const grace = Promise.withResolvers<void>()
      const timer = setTimeout(grace.resolve, GRACE_MS)
      wound = grace.resolve
      await grace.promise
      clearTimeout(timer)
    }
    const cli = await started.catch(() => undefined)
    const closed = cli ? await cli.close() : ({ cleanup: 'confirmed' } as const)
    if (closed.cleanup === 'confirmed' || closed.root === 'exited') await cli?.drained
    if (!silent) {
      publishDraft()
      failOpenTools()
      silent = true
      frames?.close()
    }
    return closed
  }

  return {
    prompt(text, wanted = {}) {
      if (stopping || silent) return
      const mine = {}
      pending = mine
      const priorModel = model
      let modelSent = false
      let effortSent = false
      const steps: Fields[] = []
      if (wanted.model && wanted.model !== model && wanted.model !== requestedModel)
        steps.push({ subtype: 'set_model', model: wanted.model })
      if (wanted.effort && wanted.effort !== effort)
        steps.push({ subtype: 'apply_flag_settings', settings: { effortLevel: wanted.effort } })
      if (steps.length) steps.push({ subtype: 'get_settings' })
      const refuse = (kind: ErrorKind, reason: string, timedOut = false) => {
        const finishRefuse = (dirty: boolean, restored?: string) => {
          model = restored
          requestedModel = undefined
          effort = undefined
          pending = undefined
          if (silent) return
          sink.delivered()
          if (!stopping)
            sink.turnEnd({
              reason: 'error',
              kind,
              detail: `Prompt was not sent. ${reason}`,
              unsent: true,
              ...(dirty && { dirty: true }),
            })
        }
        if (!timedOut && modelSent && priorModel && !stopping && !silent) {
          let settled = false
          const done = (ok: boolean) => {
            if (settled) return
            settled = true
            clearTimeout(t)
            finishRefuse(!ok || effortSent, ok ? priorModel : undefined)
          }
          const t = setTimeout(() => {
            replies.delete(rbId)
            done(false)
          }, 2_000)
          t.unref()
          const rbId = control({ subtype: 'set_model', model: priorModel }, (r) => done(r.subtype === 'success'))
          return
        }
        finishRefuse(timedOut || modelSent || effortSent, timedOut ? undefined : priorModel)
      }
      const next = () => {
        const request = steps.shift()
        if (!request) return writePrompt(text)
        const timer = setTimeout(() => {
          replies.delete(id)
          if (pending === mine)
            refuse(
              'provider',
              `Claude did not answer ${str(request.subtype)} within ${CONTROL_MS / 1000} seconds.`,
              true,
            )
        }, CONTROL_MS).unref()
        const id = control(request, (response) => {
          clearTimeout(timer)
          if (pending !== mine) return
          if (response.subtype !== 'success') {
            const quota = request.subtype === 'set_model' && response.error_code === 'credits_required'
            return refuse(quota ? 'quota' : 'config', `Claude refused ${str(request.subtype)}: ${str(response.error)}`)
          }
          if (request.subtype === 'set_model') modelSent = true
          if (request.subtype === 'apply_flag_settings') effortSent = true
          if (request.subtype !== 'get_settings') return next()
          const applied = fields(fields(response.response).applied)
          const appliedModel = str(applied.model)
          const check = wanted.model ? (appliedModel ? matchModel(wanted.model, appliedModel) : 'mismatch') : 'ok'
          if (check === 'mismatch')
            return refuse('config', `Claude runs ${appliedModel || 'no model'} instead of ${wanted.model}.`)
          if (wanted.effort && applied.effort !== wanted.effort)
            return refuse('config', `Claude runs ${str(applied.effort)} instead of ${wanted.effort}.`)
          if (check === 'warn') {
            const text = `Claude reported model ${appliedModel} for requested ${wanted.model}.`
            sink.event({ type: 'notice', kind: 'warning', text })
          }
          if (wanted.model) requestedModel = wanted.model
          model = appliedModel || model
          effort = str(applied.effort) || effort
          sink.settings({ ...(model && { model }), ...(effort && { effort }) })
          if (pending === mine) next()
        })
      }
      next()
    },
    close() {
      closing ??= shutDown().finally(() => {
        closing = undefined
      })
      return closing
    },
  }
}

export const claude: { command: string; create(command: Command): Agent } = {
  command: 'claude',
  create: (command) => ({
    stallAfterSec: 600,
    tracksThreadTotal: false,
    open: (options, sink) => open(command, options, sink),
  }),
}

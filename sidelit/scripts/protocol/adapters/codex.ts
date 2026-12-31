// Drives a Codex app-server thread and translates its turns into ordered session facts.
import { count, type Fields, fields, list, nonNegInt, object, rows, str } from '../json.ts'
import { connect, farewell, type Peer, ProtocolError, RpcFailure, type RpcId } from '../rpc.ts'
import { type Command, startCli } from '../spawn.ts'
import {
  type Agent,
  AgentError,
  type Closed,
  type ContextFill,
  MAX_TEXT_CHARS,
  type OpenOptions,
  type Session,
  type Sink,
  type TurnEnd,
} from '../types.ts'

type HandshakePeer = Pick<Peer, 'call' | 'notify'>
type Usage = Parameters<Sink['usage']>[0]

const turnId = (p: Fields) => str(fields(p.turn).id) || str(p.turnId)
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))
const GRACE_MS = 5_000
const UNSUBSCRIBE_MS = 500
const CONTROL_MS = 30_000
const LOCK_RETRY_MS = [300, 800, 1_500] as const
const LOCK_ERROR = /\b(already has an active writer|is closing)\b/i
const MAX_MODEL_PAGES = 20
// A marketplace clone started for plugins can outlive a short probe, and some organizations refuse the "never" policy.
export const PROBE_ARGS = ['-c', 'approval_policy=on-request', '-c', 'features.plugins=false', 'app-server']
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export async function modelRows(peer: Pick<Peer, 'call'>): Promise<Fields[]> {
  const found: Fields[] = []
  let cursor = ''
  for (let page = 0; page < MAX_MODEL_PAGES; page++) {
    const reply = fields(await peer.call('model/list', { includeHidden: false, ...(cursor && { cursor }) }))
    found.push(...rows(reply.data))
    const next = str(reply.nextCursor)
    if (!next || next === cursor) break
    cursor = next
  }
  return found
}

export const effortsOf = (row: Fields): string[] =>
  rows(row.supportedReasoningEfforts)
    .map((each) => str(each.reasoningEffort))
    .filter(Boolean)

async function isolatedConfig(peer: HandshakePeer, cwd: string, webSearch: boolean, addDirs?: string[]) {
  let reply: Fields
  try {
    reply = fields(await peer.call('config/read', { cwd }))
  } catch (e) {
    throw new AgentError('config', `Could not read MCP configuration for isolation. ${message(e)}`)
  }
  const { config, origins } = reply
  if (!object(config) || !object(origins) || (config.mcp_servers !== undefined && !object(config.mcp_servers)))
    throw new AgentError('config', 'Codex did not report its MCP configuration and origins.')
  const overrides: Fields = { 'features.plugins': false, 'features.apps': false }
  if (!webSearch) overrides.web_search = 'disabled'
  if (process.platform === 'win32') overrides.allow_login_shell = false
  if (addDirs?.length) {
    const existing = list(fields(config.sandbox_workspace_write).writable_roots).filter(
      (d): d is string => typeof d === 'string' && d.length > 0,
    )
    overrides['sandbox_workspace_write.writable_roots'] = [...new Set([...existing, ...addDirs])]
  }
  for (const [name, server] of Object.entries(fields(config.mcp_servers))) {
    if (!/^[A-Za-z0-9_-]+$/.test(name) || !object(server))
      throw new AgentError('config', `Cannot isolate MCP server "${name}".`)
    const key = `mcp_servers.${name}.enabled`
    const layer = fields(fields(origins[key]).name).type
    if (
      server.enabled !== false &&
      (layer === 'legacyManagedConfigTomlFromFile' || layer === 'legacyManagedConfigTomlFromMdm')
    )
      throw new AgentError('config', `Managed configuration enables MCP server "${name}".`)
    overrides[key] = false
  }
  return overrides
}

async function resume(peer: HandshakePeer, threadId: string, params: Fields) {
  let unarchived = false
  let lockAttempt = 0
  for (;;) {
    try {
      return { opened: await peer.call('thread/resume', { ...params, threadId, excludeTurns: true }), forked: false }
    } catch (e) {
      if (!(e instanceof RpcFailure) || e.code !== -32600) throw e
      if (e.message.endsWith(`no rollout found for thread id ${threadId}`) || e.message === 'no rollout found')
        throw new AgentError('session_lost', e.message)
      if (/\bis archived\b/i.test(e.message) && !unarchived) {
        unarchived = true
        await peer.call('thread/unarchive', { threadId })
        continue
      }
      if (LOCK_ERROR.test(e.message)) {
        const delay = LOCK_RETRY_MS[lockAttempt++]
        if (delay !== undefined) {
          await wait(delay)
          continue
        }
        // Still held by an external writer (e.g. Codex Desktop): fork to keep full conversation context.
        const forked = await peer.call('thread/fork', { ...params, threadId, excludeTurns: true, threadSource: 'user' })
        return { opened: forked, forked: true }
      }
      throw e
    }
  }
}

async function handshake(peer: HandshakePeer, options: OpenOptions) {
  const init = fields(
    await peer.call('initialize', { clientInfo: options.client, capabilities: { experimentalApi: true } }),
  )
  const version = /^.+?[/ ](\d+)\.(\d+)\b/.exec(str(init.userAgent))
  if (!version || (Number(version[1]) === 0 && Number(version[2]) < 148))
    throw new AgentError('config', 'Update Codex CLI to version 0.148 or later.')
  peer.notify('initialized')
  if (options.checkSignIn) {
    try {
      const acct = fields(await peer.call('account/read', { refreshToken: false }))
      if (acct.requiresOpenaiAuth === true && acct.account === null)
        throw new AgentError('auth', 'Codex is not signed in. Run codex login in a terminal and sign in.')
    } catch (e) {
      if (!(e instanceof RpcFailure && e.code === -32601)) throw e
    }
  }

  const write = options.permission === 'write'
  const approvalPolicy = write ? 'on-request' : 'never'
  const sandbox = write ? 'workspace-write' : 'read-only'
  const reviewer = write ? 'auto_review' : 'user'
  const params = {
    cwd: options.cwd,
    approvalPolicy,
    sandbox,
    ...(write && { approvalsReviewer: reviewer }),
    config: await isolatedConfig(peer, options.cwd, options.webSearch === true, options.addDirs),
  }
  const instructions =
    'You are a headless sub-session. Report your findings in your reply.' +
    (write ? '' : ' This session is read-only. Do not attempt to write files or make changes.')
  const result = options.resumeId
    ? await resume(peer, options.resumeId, params)
    : {
        opened: await peer.call('thread/start', {
          ...params,
          threadSource: 'user',
          developerInstructions: instructions,
          // A sign-in check must not leave an empty thread in the person's history.
          ...(options.checkSignIn && { ephemeral: true }),
        }),
        forked: false,
      }
  const opened = fields(result.opened)
  const sandboxType = fields(opened.sandbox).type
  const checks = [
    ['approvalPolicy', approvalPolicy, opened.approvalPolicy],
    ['sandbox.type', sandbox, sandboxType === (write ? 'workspaceWrite' : 'readOnly') ? sandbox : sandboxType],
    [
      'approvalsReviewer',
      reviewer,
      !write && opened.approvalsReviewer === undefined ? 'user' : opened.approvalsReviewer,
    ],
  ]
  for (const [field, expected, reported] of checks) {
    if (expected !== reported) {
      if (process.platform === 'win32' && write && field === 'sandbox.type' && reported === 'readOnly')
        throw new AgentError(
          'config',
          'Codex reported sandbox.type="readOnly" for write on Windows. Set [windows] sandbox = "unelevated" (or "elevated") in ~/.codex/config.toml, or pass --permission readonly.',
        )
      throw new AgentError(
        'config',
        `Codex reported ${field}=${JSON.stringify(reported)} for ${options.permission}. Expected "${expected}".`,
      )
    }
  }
  const nativeId = str(fields(opened.thread).id) || str(opened.threadId)
  if (!nativeId || (options.resumeId && !result.forked && nativeId !== options.resumeId))
    throw new AgentError('protocol', 'Codex did not identify the requested thread.')
  return { opened, nativeId, forked: result.forked }
}

// Neither a reset nor another account brings these back, so they are not quota.
const EXHAUSTED = new Map([
  [
    'contextWindowExceeded',
    'The context window of this session is full. Continue in a fresh session with a shorter brief.',
  ],
  [
    'sessionBudgetExceeded',
    'The budget of this session is spent. Continue in a fresh session, or raise the Codex budget.',
  ],
])

function failure(raw: unknown): TurnEnd {
  const error = fields(raw)
  const info = error.codexErrorInfo ?? fields(error.data).codexErrorInfo
  const [variant, data] = Object.entries(fields(info))[0] ?? [str(info)]
  const detail = str(error.message) || str(raw) || variant || 'Codex reported a turn failure.'
  const exhausted = EXHAUSTED.get(variant)
  if (exhausted) return { reason: 'error', kind: 'other', detail, hint: exhausted }
  let kind: TurnEnd['kind'] = 'provider'
  if (variant === 'unauthorized' || fields(data).httpStatusCode === 401) kind = 'auth'
  else if (/^(usageLimit|rateLimit|\w+SpendLimit)Exceeded$/.test(variant)) kind = 'quota'
  else if (variant === 'modelNotFound') kind = 'config'
  return { reason: 'error', kind, detail }
}

function fileDetail(changes: unknown) {
  const files = list(changes).map(fields)
  return [
    ...files.map((f) =>
      [str(fields(f.kind).type), str(f.path), str(fields(f.kind).move_path)].filter(Boolean).join(' '),
    ),
    ...files.map((f) => str(f.diff)),
  ]
    .filter(Boolean)
    .join('\n')
}

type Turn = {
  id?: string
  // Incoming frames can beat the write callback that announces prompt delivery to the sink.
  beforeWrite?: (() => void)[]
  // Buffer turn notifications until turn/start's RPC reply confirms this turn's ID.
  beforeId?: (() => void)[]
  requested?: { model?: string; effort?: string }
  error?: TurnEnd
  usage?: Usage
  context?: ContextFill
  hasTotal?: boolean
}

function open(command: Command, options: OpenOptions, sink: Sink): Session {
  const started = startCli({ command, cwd: options.cwd, args: ['app-server'] })
  let peer: Peer
  let threadId: string
  let turn: Turn | undefined
  let stopping = false
  let silent = false
  let interrupted = false
  let grace: Promise<void> | undefined
  const interruptDone = Promise.withResolvers<void>()
  const items = new Map<string, { name: string; done: boolean; detail: string }>()
  let draft = ''
  let draftCommentary = false
  let thinking = ''
  let lastUsageTotal: { in: number; out: number } | undefined = options.priorUsage
    ? { in: options.priorUsage.inputTokens, out: options.priorUsage.outputTokens }
    : undefined
  let threadModel = ''
  let threadEffort = ''
  let rerouted = false
  let pendingTitle: string | undefined
  let titleTurnStarted = false
  let handshakeStep = 'starting Codex'
  let rejectHandshake: ((error: Error) => void) | undefined
  let startTimer: ReturnType<typeof setTimeout> | undefined
  const handshakeTimer = setTimeout(() => {
    const kind = handshakeStep === 'config/read' ? 'config' : 'provider'
    disconnect(new AgentError(kind, `Timed out waiting for ${handshakeStep}.`))
  }, 30_000)

  function publishText(text = draft, commentary = draftCommentary) {
    draft = ''
    draftCommentary = false
    if (text.trim()) sink.event({ type: 'text', text, ...(commentary && { commentary: true }) })
  }

  function failOpenTools() {
    for (const [key, item] of items)
      if (!item.done) sink.event({ type: 'tool', key, name: item.name, status: 'failed' })
    items.clear()
  }

  function disconnect(error: AgentError) {
    if (silent) return
    silent = true
    clearTimeout(handshakeTimer)
    clearTimeout(startTimer)
    startTimer = undefined
    rejectHandshake?.(error)
    publishText()
    failOpenTools()
    turn = undefined
    interruptDone.resolve()
    peer?.close()
    if (!stopping) sink.closed(error)
  }

  function settings(p: Fields, asked?: Turn['requested']) {
    const model = str(p.model)
    const effort = str(p.reasoningEffort) || str(p.effort)
    if (model) threadModel = model
    if (effort) threadEffort = effort
    if (model || effort) sink.settings({ ...(model && { model }), ...(effort && { effort }) })
    if ((model && asked?.model && model !== asked.model) || (effort && asked?.effort && effort !== asked.effort))
      sink.event({
        type: 'notice',
        kind: 'warning',
        text: `Codex reported different settings (model ${model}, effort ${effort}).`,
      })
  }

  function finish(current: Turn, end: TurnEnd) {
    if (turn !== current) return
    publishText()
    turn = undefined
    if (stopping) interruptDone.resolve()
    failOpenTools()
    if (current.usage)
      sink.usage(
        current.usage,
        current.hasTotal && lastUsageTotal
          ? { inputTokens: lastUsageTotal.in, outputTokens: lastUsageTotal.out }
          : undefined,
      )
    if (current.context) sink.context(current.context)
    if (!stopping) sink.turnEnd(end)
  }

  function retryTitle() {
    if (!pendingTitle || !titleTurnStarted || stopping || silent) return
    const name = pendingTitle
    pendingTitle = undefined
    peer.request('thread/name/set', { threadId, name }, { onReply: () => sink.progress({}) })
  }

  function identified(current: Turn, id: string) {
    current.id = id
    titleTurnStarted = true
    retryTitle()
    if (stopping && !interrupted) {
      interrupted = true
      peer.request('turn/interrupt', { threadId, turnId: id }, { onReply: () => sink.progress({}) })
    }
  }

  function itemNotification(method: string, p: Fields) {
    if (method === 'item/agentMessage/delta') {
      draft = (draft + str(p.delta)).slice(0, MAX_TEXT_CHARS + 1)
      sink.progress({ preview: draft })
      return
    }
    if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      thinking = (thinking + str(p.delta)).slice(-2000)
      sink.progress({ thinking })
      return
    }
    sink.progress({})
    if (method === 'item/autoApprovalReview/completed') {
      const review = fields(p.review)
      if (review.status !== 'denied') return
      const action = fields(p.action)
      const what =
        str(action.command) ||
        list(action.argv).map(str).join(' ') ||
        list(action.files).map(str).join(', ') ||
        str(action.target) ||
        str(action.toolName) ||
        str(action.type) ||
        'the action'
      sink.event({
        type: 'notice',
        kind: 'permission_denied',
        text: `Auto-review denied ${what}. ${str(review.rationale)}`,
      })
      return
    }
    if (method !== 'item/started' && method !== 'item/completed') return
    const item = fields(p.item)
    const key = str(item.id)
    const type = str(item.type)
    const done = method === 'item/completed'
    if (!type || type === 'reasoning' || type === 'userMessage') return
    if (type === 'agentMessage') {
      if (!done) {
        draftCommentary = str(item.phase) === 'commentary'
        return
      }
      publishText(
        str(item.text) ||
          str(item.message) ||
          list(item.content)
            .map((v) => str(fields(v).text))
            .filter(Boolean)
            .join('\n') ||
          draft,
        str(item.phase) ? str(item.phase) === 'commentary' : draftCommentary,
      )
      return
    }
    if (type === 'contextCompaction') {
      if (done) {
        lastUsageTotal = undefined
        sink.event({ type: 'notice', kind: 'compacted', text: 'Codex compacted the conversation context.' })
      }
      return
    }
    if (type === 'collabAgentToolCall') {
      const tool = str(item.tool) || 'agent'
      const status = str(item.status) || 'completed'
      const model = str(item.model)
      const text = done ? `Subagent ${tool} ${status}.` : `Subagent ${tool}${model ? ` (${model})` : ''} started.`
      sink.event({ type: 'notice', kind: 'subagent', text })
      return
    }
    if (type === 'subAgentActivity') {
      const priorActivity = items.get(key)
      if (!done || !priorActivity) {
        const kind = str(item.kind) || 'activity'
        const agentPath = str(item.agentPath)
        sink.event({
          type: 'notice',
          kind: 'subagent',
          text: `Subagent ${kind}${agentPath ? ` (${agentPath})` : ''}.`,
        })
      }
      if (key) items.set(key, { name: type, detail: '', done })
      return
    }
    const prior = items.get(key)
    if (!key || prior?.done || (prior && !done)) return
    const name = type === 'mcpToolCall' ? `mcp:${str(item.server)}/${str(item.tool)}` : type
    const detail =
      type === 'fileChange' ? fileDetail(item.changes) : str(item.command) || str(fields(item.parsedCmd).command)
    items.set(key, { name, detail: done ? '' : detail, done })
    if (done) {
      const status =
        ['failed', 'declined', 'cancelled'].includes(str(item.status)) || item.error ? 'failed' : 'completed'
      sink.event({
        type: 'tool',
        key,
        name,
        status,
        ...(typeof item.durationMs === 'number' && { ms: item.durationMs }),
      })
    } else {
      sink.event({ type: 'tool', key, name, status: 'started', detail })
    }
  }

  function notification(method: string, value: unknown) {
    if (turn?.beforeWrite) {
      turn.beforeWrite.push(() => notification(method, value))
      return
    }
    if (turn?.beforeId) {
      sink.progress({})
      turn.beforeId.push(() => notification(method, value))
      return
    }
    const p = fields(value)
    const current = turn
    const id = turnId(p)
    if (method === 'thread/settings/updated') {
      sink.progress({})
      if (threadId && p.threadId === threadId) settings(fields(p.threadSettings), current?.requested)
      return
    }
    if (method === 'thread/tokenUsage/updated') {
      sink.progress({})
      const usage = fields(p.tokenUsage)
      const total = fields(usage.total)
      if (!current) {
        if (p.threadId === threadId && nonNegInt(total.inputTokens)) {
          const next = { in: total.inputTokens, out: count(total.outputTokens) }
          if (!lastUsageTotal || next.in > lastUsageTotal.in || next.out > lastUsageTotal.out) lastUsageTotal = next
        }
        return
      }
      const last = fields(usage.last)
      const contextWindow =
        nonNegInt(usage.modelContextWindow) && usage.modelContextWindow > 0 ? usage.modelContextWindow : undefined
      if (!nonNegInt(last.inputTokens) || p.threadId !== threadId || (id && id !== current.id)) return
      if (contextWindow) {
        const ctxUsed = nonNegInt(last.totalTokens) ? last.totalTokens : last.inputTokens + count(last.outputTokens)
        current.context = { used: ctxUsed, size: contextWindow }
      }
      if (nonNegInt(total.inputTokens)) {
        const nextTotal = { in: total.inputTokens, out: count(total.outputTokens) }
        if (lastUsageTotal && nextTotal.in <= lastUsageTotal.in && nextTotal.out <= lastUsageTotal.out) return
        lastUsageTotal = nextTotal
        current.hasTotal = true
      } else {
        lastUsageTotal = lastUsageTotal
          ? {
              in: lastUsageTotal.in + count(last.inputTokens),
              out: lastUsageTotal.out + count(last.outputTokens),
            }
          : { in: count(last.inputTokens), out: count(last.outputTokens) }
      }
      const written = count(current.usage?.cacheWriteInputTokens) + count(last.cacheWriteInputTokens)
      current.usage = {
        inputTokens: count(current.usage?.inputTokens) + count(last.inputTokens),
        cachedInputTokens: count(current.usage?.cachedInputTokens) + count(last.cachedInputTokens),
        ...(written > 0 && { cacheWriteInputTokens: written }),
        outputTokens: count(current.usage?.outputTokens) + count(last.outputTokens),
      }
      return
    }
    if (method === 'thread/compacted') {
      sink.progress({})
      if (p.threadId === threadId) {
        lastUsageTotal = undefined
        sink.event({ type: 'notice', kind: 'compacted', text: 'Codex compacted the conversation context.' })
      }
      return
    }
    if (method === 'collabAgentToolCall' || method === 'subAgentActivity') {
      sink.progress({})
      if (!p.threadId || p.threadId === threadId) {
        const label = str(p.tool) || str(p.kind) || 'activity'
        const status = str(p.status)
        sink.event({
          type: 'notice',
          kind: 'subagent',
          text: `Subagent ${label}${status ? ` ${status}` : ''}.`,
        })
      }
      return
    }
    if (!current || p.threadId !== threadId || !id || id !== current.id) {
      sink.progress({})
      return
    }
    if (method.startsWith('item/')) return itemNotification(method, p)
    sink.progress({})
    if (method === 'turn/started') {
      identified(current, id)
      settings(fields(p.turn), current.requested)
    } else if (method === 'model/rerouted') {
      const to = str(p.toModel)
      const why = str(p.reason)
      const text = `Codex rerouted this turn from ${str(p.fromModel)} to ${to}${why && ` (${why})`}.`
      sink.event({ type: 'notice', kind: 'warning', text })
      if (to) {
        rerouted = true
        sink.settings({ model: to })
      }
    } else if (method === 'error') {
      const error = failure(p.error)
      if (p.willRetry === true) sink.event({ type: 'notice', kind: 'provider_retry', text: error.detail ?? '' })
      else current.error = error
    } else if (method === 'turn/completed') {
      const t = fields(p.turn)
      const status = str(t.status) || str(p.status)
      const error = t.error ?? p.error
      let end: TurnEnd
      if (error) end = failure(error)
      else if (current.error) end = current.error
      else if (status === 'failed') end = failure(undefined)
      else if (status === 'interrupted') end = { reason: 'error', kind: 'other', detail: 'The turn was interrupted.' }
      else if (status !== 'completed')
        end = { reason: 'error', kind: 'protocol', detail: `Unexpected Codex turn status "${status || 'missing'}".` }
      else end = { reason: 'done' }
      finish(current, end)
    }
  }

  function onRequest(id: RpcId, method: string, raw: unknown) {
    if (turn?.beforeWrite) {
      turn.beforeWrite.push(() => onRequest(id, method, raw))
      return
    }
    if (turn?.beforeId) {
      sink.progress({})
      turn.beforeId.push(() => onRequest(id, method, raw))
      return
    }
    sink.progress({})
    const p = fields(raw)
    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval': {
        const offered = list(p.availableDecisions).filter((d): d is string => typeof d === 'string')
        const decision = p.availableDecisions === undefined || offered.includes('decline') ? 'decline' : 'cancel'
        const detail = str(p.command) || fileDetail(p.changes) || items.get(str(p.itemId))?.detail || ''
        if (!p.threadId || p.threadId === threadId)
          sink.event({ type: 'notice', kind: 'permission_denied', text: `Denied ${method}. ${detail}`.trim() })
        return peer.respond(id, { decision })
      }
      case 'mcpServer/elicitation/request':
        sink.event({ type: 'notice', kind: 'permission_denied', text: `Denied MCP elicitation: ${str(p.message)}` })
        return peer.respond(id, { action: 'cancel', content: null, _meta: null })
      case 'item/tool/requestUserInput':
        sink.event({ type: 'notice', kind: 'question_skipped', text: 'Skipped a Codex question.' })
        return peer.respond(id, { answers: {} })
      case 'item/permissions/requestApproval':
        sink.event({ type: 'notice', kind: 'permission_denied', text: 'Denied additional Codex permissions.' })
        return peer.respond(id, { permissions: {}, scope: 'turn', strictAutoReview: true })
      case 'item/tool/call':
        return peer.respond(id, { contentItems: [], success: false })
      case 'applyPatchApproval':
      case 'execCommandApproval':
        sink.event({ type: 'notice', kind: 'permission_denied', text: `Denied legacy Codex approval ${method}.` })
        return peer.respond(id, { decision: 'abort' })
      default:
        return peer.fail(id, { code: -32000, message: `Unsupported Codex request "${method}".` })
    }
  }

  function call(method: string, params?: unknown) {
    if (silent || stopping) return Promise.reject(new Error('Codex handshake ended.'))
    const pending = Promise.withResolvers<unknown>()
    handshakeStep = method
    rejectHandshake = pending.reject
    peer.request(method, params, {
      onReply(reply) {
        rejectHandshake = undefined
        sink.progress({})
        if ('error' in reply) return pending.reject(new RpcFailure(reply.error))
        if (method === 'thread/start' || method === 'thread/resume' || method === 'thread/fork') {
          const result = fields(reply.result)
          const openedId = str(fields(result.thread).id) || str(result.threadId)
          if (openedId) threadId = openedId
          if (method === 'thread/fork') lastUsageTotal = undefined
        }
        pending.resolve(reply.result)
      },
    })
    return pending.promise
  }

  void started
    .then(async (cli) => {
      if (stopping || silent) return
      peer = connect({
        input: cli.stdout,
        output: cli.stdin,
        jsonrpc: false,
        maxFrameBytes: 128 * 1024 * 1024,
        onNotification: notification,
        onRequest,
        onClose(error) {
          const detail = [error?.message ?? 'Codex connection closed.', cli.stderrTail().trim().slice(-400)]
            .filter(Boolean)
            .join('\n')
          disconnect(new AgentError(error instanceof ProtocolError ? 'protocol' : 'crashed', detail))
        },
      })
      void cli.drained.then(() => peer.close())
      const { opened, nativeId, forked } = await handshake({ call, notify: peer.notify }, options)
      if (stopping || silent) return
      clearTimeout(handshakeTimer)
      threadId = nativeId
      const resumable = fields(opened.thread).ephemeral !== true
      if (options.title && resumable && (!options.resumeId || forked)) {
        // Fresh threads may not flush their rollout until turn/started; retry there if needed.
        peer.request(
          'thread/name/set',
          { threadId, name: options.title },
          {
            onReply(reply) {
              if ('error' in reply) {
                pendingTitle = options.title
                retryTitle()
              }
            },
          },
        )
      }
      settings(opened)
      sink.ready({ nativeId, resumable })
      if (forked) {
        sink.event({
          type: 'notice',
          kind: 'warning',
          text: 'Original thread was held by another writer; forked to a new thread with full context.',
        })
      }
    })
    .catch((e: unknown) => {
      const kind = e instanceof RpcFailure ? (failure(e).kind ?? 'provider') : 'crashed'
      disconnect(e instanceof AgentError ? e : new AgentError(kind, message(e)))
    })

  /** The default effort of a model that lacks the thread's current one, which Codex would otherwise keep using. */
  async function replacementEffort(model: string): Promise<string | undefined> {
    const row = (await modelRows(peer).catch(() => [])).find((each) => each.model === model || each.id === model)
    const efforts = row ? effortsOf(row) : []
    return efforts.length && !efforts.includes(threadEffort) ? str(row?.defaultReasoningEffort) : undefined
  }

  function startTurn(current: Turn, text: string, requested: Turn['requested']) {
    peer.request(
      'turn/start',
      { threadId, input: [{ type: 'text', text }], ...requested },
      {
        onWritten() {
          const early = current.beforeWrite
          current.beforeWrite = undefined
          for (const frame of early ?? []) frame()
        },
        onReply(reply) {
          clearTimeout(startTimer)
          startTimer = undefined
          sink.progress({})
          if (turn !== current) return
          if ('error' in reply) {
            current.beforeWrite = undefined
            current.beforeId = undefined
            if (!stopping) sink.delivered()
            return finish(current, { ...failure(reply.error), unsent: true })
          }
          const result = fields(reply.result)
          const id = turnId(result)
          if (!id) {
            current.beforeWrite = undefined
            current.beforeId = undefined
            return disconnect(new AgentError('protocol', 'Codex did not confirm the running turn ID.'))
          }
          current.beforeWrite = undefined
          identified(current, id)
          sink.delivered()
          settings(result, requested)
          const pending = current.beforeId
          current.beforeId = undefined
          for (const fn of pending ?? []) fn()
        },
      },
    )
  }

  let closing: Promise<Closed> | undefined
  async function close(): Promise<Closed> {
    stopping = true
    clearTimeout(handshakeTimer)
    clearTimeout(startTimer)
    startTimer = undefined
    if (!grace && turn) {
      const timeout = setTimeout(interruptDone.resolve, GRACE_MS)
      grace = interruptDone.promise.finally(() => clearTimeout(timeout))
      if (turn.id) identified(turn, turn.id)
    }
    if (grace) await grace
    // Release Codex's active writer lock cleanly before tearing down the app-server process.
    if (peer && threadId && !silent) await farewell(peer, 'thread/unsubscribe', { threadId }, UNSUBSCRIBE_MS)
    peer?.close()
    const cli = await started.catch(() => undefined)
    return cli ? cli.close() : { cleanup: 'confirmed' }
  }

  return {
    prompt(text, requested) {
      if (stopping || silent) return
      const current: Turn = { requested, beforeWrite: [], beforeId: [] }
      turn = current
      items.clear()
      draftCommentary = false
      thinking = ''
      clearTimeout(startTimer)
      startTimer = setTimeout(() => {
        startTimer = undefined
        if (turn !== current || stopping || silent) return
        current.beforeWrite = undefined
        current.beforeId = undefined
        disconnect(new AgentError('provider', 'Codex did not answer turn/start within 30 seconds.'))
      }, CONTROL_MS).unref()
      if (rerouted) {
        // The reroute was for one turn; the thread itself still has its own model.
        rerouted = false
        if (threadModel) sink.settings({ model: threadModel })
      }
      const { model, effort } = requested ?? {}
      if (!model || effort || !threadEffort || model === threadModel) return startTurn(current, text, requested)
      void replacementEffort(model).then((replacement) => {
        if (turn !== current || silent) return
        // Never sent: this only lets close() stop waiting for the turn.
        if (stopping) return finish(current, { reason: 'done' })
        startTurn(current, text, { model, ...(replacement && { effort: replacement }) })
      })
    },
    close() {
      closing ??= close().finally(() => {
        closing = undefined
      })
      return closing
    },
  }
}

export const codex: { command: string; create(command: Command): Agent } = {
  command: 'codex',
  create(command) {
    return { stallAfterSec: 600, tracksThreadTotal: true, open: (options, sink) => open(command, options, sink) }
  },
}

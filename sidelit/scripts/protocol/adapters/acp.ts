// Runs an ACP session over a CLI's pipes and translates its frames into ordered session facts.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { count, fields, nonNegInt, type Fields as ObjectValue, rows, optStr as string } from '../json.ts'
import { connect, farewell, type Peer, ProtocolError, type RpcError, type RpcId } from '../rpc.ts'
import { type Cli, type Command, startCli } from '../spawn.ts'
import {
  type Agent,
  AgentError,
  type Closed,
  type ContextFill,
  type ErrorKind,
  MAX_TEXT_CHARS,
  type OpenOptions,
  type Permission,
  type Session,
  type Sink,
  type TurnEnd,
} from '../types.ts'

export { fields, optStr as string } from '../json.ts'

type Usage = Parameters<Sink['usage']>[0]

const CONTROL_MS = 30_000
const CLOSE_MS = 500
const append = (text: string, chunk: string): string =>
  text + chunk.slice(0, Math.max(0, MAX_TEXT_CHARS + 1 - text.length))

function parseUsage(used: ObjectValue): Usage | undefined {
  if (!nonNegInt(used.inputTokens) || !nonNegInt(used.outputTokens)) return undefined
  const inputTokens = used.inputTokens + count(used.cachedReadTokens) + count(used.cachedWriteTokens)
  const thoughts = count(used.thoughtTokens)
  // Some ACP agents already include thoughtTokens in outputTokens; totalTokens tells us when.
  const outputTokens =
    nonNegInt(used.totalTokens) && inputTokens + used.outputTokens === used.totalTokens
      ? used.outputTokens
      : used.outputTokens + thoughts
  return {
    inputTokens,
    outputTokens,
    ...(nonNegInt(used.cachedReadTokens) && { cachedInputTokens: used.cachedReadTokens }),
    ...(count(used.cachedWriteTokens) > 0 && { cacheWriteInputTokens: count(used.cachedWriteTokens) }),
  }
}

export interface Dialect {
  launch?(
    permission: Permission,
    warn: (text: string) => void,
    cwd?: string,
    addDirs?: string[],
  ): { args: string[]; env: Record<string, string | null> }
  loginPrompt?(text: string): AgentError | undefined
  session?(
    result: ObjectValue,
    permission: Permission,
    warn: (text: string) => void,
  ): { meta?: ObjectValue; mode: string; noOutputHint?: string }
  models?: {
    legacyEffortId: string
    legacyId(model: string, effort?: string): string
    reportable(model: string): boolean
  }
  usageEndsStep?: boolean
  contextSize?(size: number, model?: string): number
  message?(text: string): ErrorKind | 'retry' | { kind: ErrorKind; detail: string; offset: number } | undefined
  errorKind?(detail: string, error: RpcError): ErrorKind | undefined
  toolDetail?(input: ObjectValue): string | undefined
  stallAfterSec?(hint: { prompt?: string; tool?: string }): number | undefined
  permission?(
    params: ObjectValue,
    permission: Permission,
  ): { warning?: string; reason?: string; question: boolean; allowOnce: boolean; denialEndsTurn: boolean }
}

function stopped(reason: unknown): TurnEnd {
  if (reason === 'end_turn') return { reason: 'done' }
  if (reason === 'max_tokens' || reason === 'max_turn_requests' || reason === 'cancelled')
    return { reason: 'error', kind: 'other', detail: reason }
  if (reason === 'refusal') return { reason: 'error', kind: 'other', detail: 'refusal' }
  if (reason === 'error') return { reason: 'error', kind: 'provider', detail: 'error' }
  return {
    reason: 'error',
    kind: 'protocol',
    detail: `Invalid session/prompt stopReason: ${string(reason) ?? 'missing or invalid'}`,
  }
}

export function acp(command: Command, env: Record<string, string>, dialect: Dialect = {}): Agent {
  return { open: (options, sink) => open(command, env, dialect, options, sink) }
}

type Turn = {
  failure?: { kind: ErrorKind; detail: string; text: string }
  denied?: string
  spoke: boolean
  usage?: Usage
  context?: ContextFill
}

function open(
  command: Command,
  env: Record<string, string>,
  dialect: Dialect,
  options: OpenOptions,
  sink: Sink,
): Session {
  const { cwd, addDirs, permission, resumeId } = options
  let peer: Peer
  let cli: Cli | undefined
  let temp: string | undefined
  let sessionId: string | undefined
  let ready = false
  let closable = false
  let noOutputHint: string | undefined
  let closing = false
  let silent = false
  let diagnostics = ''
  let config: ObjectValue[] = []
  let legacyModel: string | undefined
  let turn: Turn | undefined
  let beforeWrite: (() => void)[] | undefined
  let configuringPrompt = false
  let reply = ''
  let literalEnd = 0
  let messageId: string | undefined
  let thinking = ''
  let reportedStall: number | undefined
  let graceDone: (() => void) | undefined
  const calls = new Map<string, { name: string; since: number }>()
  const finishedCalls = new Set<string>()
  const warn = (text: string) => sink.event({ type: 'notice', kind: 'warning', text })
  const checkStall = (hint: { prompt?: string; tool?: string }) => {
    const next = dialect.stallAfterSec?.(hint)
    if (next !== undefined && next !== reportedStall) {
      reportedStall = next
      sink.settings({ stallAfterSec: next })
    }
  }

  function publish(raw = false) {
    if (!raw && turn && reply.trim()) {
      const special = dialect.message?.(reply)
      if (special === 'retry' && literalEnd === 0) {
        sink.event({ type: 'notice', kind: 'provider_retry', text: reply.trim() })
        reply = ''
        literalEnd = 0
        messageId = undefined
        thinking = ''
        return
      }
      if (special && special !== 'retry') {
        const match = typeof special === 'string' ? { kind: special, detail: reply.trim(), offset: 0 } : special
        if (match.offset >= literalEnd) {
          const prefix = reply.slice(0, match.offset)
          if (prefix.trim()) {
            turn.spoke = true
            sink.event({ type: 'text', text: prefix })
          }
          const tail = prefix.trim() ? reply.slice(match.offset) : reply
          turn.failure = {
            kind: match.kind,
            detail: match.detail,
            text: append(turn.failure?.text ?? '', tail),
          }
          reply = ''
          literalEnd = 0
          messageId = undefined
          thinking = ''
          return
        }
      }
    }
    if (turn ? reply.trim() : reply) {
      if (turn) turn.spoke = true
      sink.event({ type: 'text', text: reply })
    }
    reply = ''
    literalEnd = 0
    messageId = undefined
    thinking = ''
  }

  function failOpenTools() {
    for (const [key, active] of calls) {
      finishedCalls.add(key)
      sink.event({ type: 'tool', key, name: active.name, status: 'failed' })
    }
    calls.clear()
  }

  function fail(error: AgentError) {
    if (silent) return
    beforeWrite = undefined
    if (turn?.failure) reply = append(reply, turn.failure.text)
    publish(true)
    failOpenTools()
    silent = true
    clearTimeout(handshake)
    graceDone?.()
    peer?.close()
    if (closing) return
    const cause = [error.message, !ready && diagnostics].filter(Boolean).join('\n')
    const stderr = cli?.stderrTail() ?? ''
    const login = dialect.loginPrompt?.(cause) ?? dialect.loginPrompt?.(stderr)
    sink.closed(login ?? new AgentError(error.kind, [cause, stderr.slice(-400)].filter(Boolean).join('\n')))
  }

  function rpcError(error: RpcError, fallback: ErrorKind = 'provider', reopening = false): AgentError {
    const detail = [error.message, string(error.data) ?? string(fields(error.data).details)].filter(Boolean).join('\n')
    const missing = reopening && /(?:^|\n)Session not found\b/i.test(detail)
    const kind =
      error.code === -32000 ? 'auth' : (dialect.errorKind?.(detail, error) ?? (missing ? 'session_lost' : fallback))
    return dialect.loginPrompt?.(detail) ?? new AgentError(kind, detail)
  }

  function call(
    method: string,
    params: unknown,
    received: (result: ObjectValue) => void,
    fallback: ErrorKind = 'provider',
    rejected: (error: AgentError, timedOut?: boolean) => void = fail,
  ) {
    let done = false
    const onTimeout = () => {
      if (done || closing || silent) return
      done = true
      rejected(new AgentError(fallback, `Timed out waiting for ${method}.`), true)
    }
    const timer = rejected !== fail ? setTimeout(onTimeout, CONTROL_MS).unref() : undefined
    peer.request(method, params, {
      onReply(response) {
        if (done || closing) return
        done = true
        clearTimeout(timer)
        sink.progress({})
        const login = !ready && dialect.loginPrompt?.(cli?.stderrTail() ?? '')
        if (login) return fail(login)
        if ('error' in response) {
          const reopening = method === 'session/load' || method === 'session/resume'
          return rejected(rpcError(response.error, fallback, reopening))
        }
        received(fields(response.result))
      },
    })
  }

  function configOption(category: string) {
    return (
      config.find((o) => o.category === category) ??
      config.find(
        (o) =>
          o.id === category ||
          (category === 'thought_level' && dialect.models && o.id === dialect.models.legacyEffortId),
      )
    )
  }

  function observeConfig(result: ObjectValue) {
    if (Array.isArray(result.configOptions)) config = rows(result.configOptions)
    const model = string(configOption('model')?.currentValue) ?? legacyModel
    const effort = string(configOption('thought_level')?.currentValue)
    const visible = model && (dialect.models?.reportable(model) ?? true)
    if (visible || effort) sink.settings({ ...(visible && { model }), ...(effort && { effort }) })
  }

  function setOption(
    id: string,
    value: string,
    next: () => void,
    rejected?: (error: AgentError, timedOut?: boolean) => void,
  ) {
    call(
      'session/set_config_option',
      { sessionId, configId: id, value },
      (result) => {
        observeConfig(result)
        const actual = rows(result.configOptions).find((o) => o.id === id)?.currentValue
        if (actual !== value) {
          const detail = `Requested ${id} ${value}, but the agent reported ${string(actual) ?? 'no value'}.`
          if (!rejected) return fail(new AgentError('config', detail))
          warn(detail)
        }
        next()
      },
      'config',
      rejected,
    )
  }

  function initialized(result: ObjectValue) {
    if (result.protocolVersion !== 1)
      return fail(new AgentError('protocol', 'The agent did not negotiate ACP version 1.'))
    const setup = dialect.session?.(result, permission, warn)
    noOutputHint = setup?.noOutputHint
    const caps = fields(result.agentCapabilities)
    const offers = (name: string) => (fields(caps.sessionCapabilities)[name] ?? false) !== false
    closable = offers('close')
    const canResume = offers('resume')
    const resumable = canResume || caps.loadSession === true
    if (resumeId && !resumable)
      return fail(new AgentError('session_lost', 'This agent cannot reopen the saved session.'))
    const method = resumeId ? (canResume ? 'session/resume' : 'session/load') : 'session/new'
    const meta = !resumeId && setup?.meta
    const extraDirs = addDirs?.length && offers('additionalDirectories') ? addDirs : undefined
    call(
      method,
      {
        cwd,
        mcpServers: [],
        ...(extraDirs && { additionalDirectories: extraDirs }),
        ...(resumeId && { sessionId: resumeId }),
        ...(meta && { _meta: meta }),
      },
      (res) => {
        sessionId = string(res.sessionId) ?? resumeId
        if (!sessionId || (resumeId && sessionId !== resumeId))
          return fail(new AgentError('protocol', 'The agent returned an invalid sessionId.'))
        const nativeId = sessionId
        legacyModel = string(fields(res.models).currentModelId)
        observeConfig(res)
        const admit = () => {
          clearTimeout(handshake)
          diagnostics = ''
          ready = true
          sink.ready({ nativeId, resumable })
        }
        const mode = configOption('mode')
        if (setup && (mode?.currentValue ?? fields(res.modes).currentModeId) !== setup.mode) {
          if (!mode || typeof mode.id !== 'string')
            return fail(new AgentError('config', 'Cannot verify the default permission mode.'))
          return setOption(mode.id, setup.mode, admit)
        }
        admit()
      },
    )
  }

  function tool(update: ObjectValue) {
    const key = string(update.toolCallId)
    if (!key || finishedCalls.has(key)) return
    let active = calls.get(key)
    const terminal = update.status === 'completed' || update.status === 'failed'
    const name = string(update.name) ?? string(update.title) ?? string(update.kind) ?? 'Tool'
    if (!active && (update.sessionUpdate === 'tool_call' || !terminal)) {
      publish(true)
      checkStall({ tool: string(update.name) })
      active = { name, since: Date.now() }
      calls.set(key, active)
      const input = fields(update.rawInput)
      const title = string(update.title)
      const from =
        dialect.toolDetail?.(input) ?? string(input.command) ?? string(fields(rows(update.locations)[0]).path)
      const detail = from ?? (title !== name ? title : undefined)
      sink.event({ type: 'tool', key, name: active.name, status: 'started', ...(detail && { detail }) })
    }
    if (terminal) {
      calls.delete(key)
      finishedCalls.add(key)
      sink.event({
        type: 'tool',
        key,
        name: active?.name ?? name,
        status: update.status as 'completed' | 'failed',
        ...(active && { ms: Date.now() - active.since }),
      })
    }
  }

  function notification(method: string, raw: unknown) {
    if (beforeWrite) {
      beforeWrite.push(() => notification(method, raw))
      return
    }
    const p = fields(raw)
    if (p.sessionId !== undefined && p.sessionId !== sessionId) return
    if (method !== 'session/update' || !sessionId || p.sessionId !== sessionId) return sink.progress({})
    const u = fields(p.update)
    const kind = u.sessionUpdate
    const content = fields(u.content)
    const text = content.type === 'text' ? string(content.text) : undefined
    const progress: Parameters<Sink['progress']>[0] = {}
    // Never buffer post-handshake or post-turn chunks into reply where they would leak into the next turn once opened.
    if (ready && !turn) {
      sink.progress({})
      if (kind === 'agent_message_chunk' && text && !configuringPrompt && text.trim())
        sink.event({ type: 'text', text })
      else if (kind === 'tool_call' || kind === 'tool_call_update') tool(u)
      else if (kind === 'config_option_update') observeConfig(u)
      return
    }
    if (!turn && kind !== 'agent_message_chunk') publish()
    if (kind === 'agent_message_chunk' && text && u.messageId == null && dialect.message?.(text) === 'retry') {
      sink.progress({})
      sink.event({ type: 'notice', kind: 'provider_retry', text: text.trim() })
      return
    }
    if (turn?.failure) {
      if (
        kind === 'tool_call' ||
        kind === 'plan' ||
        ((kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') && (text === undefined || text.trim()))
      ) {
        reply = append(reply, turn.failure.text)
        literalEnd = reply.length
        progress.preview = reply
        turn.failure = undefined
      } else if (kind === 'agent_message_chunk' && text !== undefined) {
        turn.failure.text = append(turn.failure.text, text)
        return sink.progress({})
      }
    } else if (
      reply.trim() &&
      (kind === 'plan' || (kind === 'agent_thought_chunk' && (text === undefined || text.trim())))
    ) {
      literalEnd = reply.length
    }
    if (kind === 'agent_message_chunk' && text) {
      const nextId = string(u.messageId)
      if (messageId && nextId && nextId !== messageId) {
        publish()
        if (turn?.failure) {
          if (text.trim()) {
            reply = append(reply, turn.failure.text)
            literalEnd = reply.length
            turn.failure = undefined
          } else {
            turn.failure.text = append(turn.failure.text, text)
            messageId = nextId
            return sink.progress({})
          }
        }
      }
      messageId = nextId ?? messageId
      reply = append(reply, text)
      thinking = ''
      sink.progress({ preview: reply })
    } else if (kind === 'agent_thought_chunk' && text) {
      thinking = (thinking + text).slice(-MAX_TEXT_CHARS)
      sink.progress({ ...progress, thinking })
    } else {
      sink.progress(progress)
      if (kind === 'tool_call' || kind === 'tool_call_update') tool(u)
      else if (kind === 'usage_update') {
        if (dialect.usageEndsStep) publish()
        if (turn && nonNegInt(u.used) && nonNegInt(u.size) && u.size > 0) {
          const activeModel = string(configOption('model')?.currentValue) ?? legacyModel
          const size = dialect.contextSize ? dialect.contextSize(u.size, activeModel) : u.size
          if (nonNegInt(size) && size > 0) turn.context = { used: u.used, size }
        }
      } else if (kind === 'config_option_update') observeConfig(u)
    }
  }

  function request(id: RpcId, method: string, raw: unknown) {
    if (beforeWrite) {
      beforeWrite.push(() => request(id, method, raw))
      return
    }
    const p = fields(raw)
    const foreign = !sessionId || (p.sessionId !== undefined && p.sessionId !== sessionId)
    if (!foreign) sink.progress({})
    if (method === 'elicitation/create') {
      if (!foreign)
        sink.event({ type: 'notice', kind: 'question_skipped', text: string(p.message) ?? 'Skipped question.' })
      return peer.respond(id, { action: 'cancel' })
    }
    if (method !== 'session/request_permission')
      return peer.fail(id, { code: -32601, message: `Unsupported ACP method: ${method}` })
    const cancelled = { outcome: { outcome: 'cancelled' } }
    if (foreign || p.sessionId !== sessionId) return peer.respond(id, cancelled)

    const callInfo = fields(p.toolCall)
    const title = string(callInfo.title) ?? string(callInfo.toolCallId) ?? 'Tool permission'
    const policy = dialect.permission?.(p, permission)
    if (policy?.question) {
      sink.event({ type: 'notice', kind: 'question_skipped', text: title })
      return peer.respond(id, cancelled)
    }
    const choices = rows(p.options).filter(
      (o) => typeof o.optionId === 'string' && (o.kind === 'allow_once' || o.kind === 'reject_once'),
    )
    const allow = choices.find((o) => o.kind === 'allow_once')
    const reject = choices.find((o) => o.kind === 'reject_once')
    const selected = (optionId: unknown) => ({ outcome: { outcome: 'selected', optionId } })
    if (policy?.allowOnce && allow && !closing) return peer.respond(id, selected(allow.optionId))

    const input = fields(callInfo.rawInput)
    const detail = [
      policy?.warning,
      dialect.toolDetail?.(input) ??
        string(input.command) ??
        string(input.path) ??
        string(callInfo.rawInput) ??
        string(callInfo.title),
      policy?.reason ?? string(input.reason) ?? string(input.justification),
    ]
      .filter(Boolean)
      .join('\n')
    sink.event({ type: 'notice', kind: 'permission_denied', text: [title, detail].filter(Boolean).join('\n') })
    if (policy?.denialEndsTurn && turn) turn.denied = detail || title
    peer.respond(id, reject ? selected(reject.optionId) : cancelled)
  }

  function finish(t: Turn, end: TurnEnd) {
    let final = end
    if (closing || final.detail === 'cancelled') {
      if (t.failure) reply = append(t.failure.text, reply)
      publish(true)
    } else {
      publish(false)
      if (t.failure && final.reason === 'done')
        final = { reason: 'error', kind: t.failure.kind, detail: t.failure.detail }
    }
    if (t.denied && final.reason === 'done')
      final = {
        reason: t.spoke ? 'error' : 'done',
        ...(t.spoke && { kind: 'other' as const }),
        detail: `Permission denied: ${t.denied}`,
      }
    if (!t.spoke && noOutputHint) final.hint = noOutputHint
    turn = undefined
    failOpenTools()
    if (t.usage) sink.usage(t.usage)
    if (t.context) sink.context(t.context)
    if (closing) return graceDone?.()
    sink.turnEnd(final)
    graceDone?.()
  }

  function sendPrompt(text: string) {
    configuringPrompt = false
    if (closing || silent) return
    checkStall({ prompt: text })
    observeConfig({})
    reply = ''
    literalEnd = 0
    messageId = undefined
    thinking = ''
    const t: Turn = { spoke: false }
    turn = t
    beforeWrite = []
    peer.request(
      'session/prompt',
      { sessionId, prompt: [{ type: 'text', text }] },
      {
        onWritten() {
          const early = beforeWrite
          beforeWrite = undefined
          if (silent) return
          sink.delivered()
          for (const fn of early ?? []) fn()
        },
        onReply(response) {
          if (silent || turn !== t) return
          sink.progress({})
          if ('result' in response) t.usage = parseUsage(fields(fields(response.result).usage))
          const end: TurnEnd =
            'error' in response
              ? { reason: 'error', kind: rpcError(response.error).kind, detail: rpcError(response.error).message }
              : stopped(fields(response.result).stopReason)
          finish(t, end)
        },
      },
    )
  }

  function prompt(text: string, selection: { model?: string; effort?: string } = {}) {
    if (closing || silent) return
    const { model, effort } = selection
    configuringPrompt = true
    const option = configOption('model')
    const priorModel = string(option?.currentValue) ?? legacyModel
    const priorEffort = string(configOption('thought_level')?.currentValue)
    let modelChanged = false
    const start = () => sendPrompt(text)
    function rejected(error: AgentError, timedOut = false) {
      const finishReject = (dirty: boolean) => {
        configuringPrompt = false
        if (silent) return
        sink.delivered()
        const detail = `Prompt was not sent. ${error.message}`
        if (!closing)
          sink.turnEnd({ reason: 'error', kind: error.kind, detail, unsent: true, ...(dirty && { dirty: true }) })
      }
      if (!timedOut && modelChanged && priorModel && !closing && !silent) {
        if (typeof option?.id === 'string')
          return setOption(
            option.id,
            priorModel,
            () =>
              finishReject(
                configOption('model')?.currentValue !== priorModel ||
                  (priorEffort !== undefined && configOption('thought_level')?.currentValue !== priorEffort),
              ),
            () => finishReject(true),
          )
        return call(
          'session/set_model',
          { sessionId, modelId: priorModel },
          (res) => {
            const reported = string(fields(res.models).currentModelId)
            const ok = reported === undefined || reported === priorModel
            if (ok) legacyModel = priorModel
            observeConfig(res)
            finishReject(!ok)
          },
          'config',
          () => finishReject(true),
        )
      }
      finishReject(timedOut || modelChanged)
    }
    const applyEffort = () => {
      const effortOption = configOption('thought_level')
      if (!effort || effortOption?.currentValue === effort) return start()
      if (typeof effortOption?.id === 'string') return setOption(effortOption.id, effort, start, rejected)
      warn('The agent did not offer a thought level setting.')
      start()
    }
    if (!model || option?.currentValue === model) return applyEffort()
    if (typeof option?.id === 'string') {
      return setOption(
        option.id,
        model,
        () => {
          modelChanged = true
          applyEffort()
        },
        rejected,
      )
    }
    const modelId = dialect.models?.legacyId(model, effort) ?? model
    call(
      'session/set_model',
      { sessionId, modelId },
      (result) => {
        legacyModel = modelId
        modelChanged = true
        observeConfig(result)
        if (dialect.models) start()
        else applyEffort()
      },
      'config',
      rejected,
    )
  }

  const handshake = setTimeout(() => fail(new AgentError('provider', 'The ACP handshake timed out.')), 20_000)
  const started = Promise.resolve()
    .then(async () => {
      if (closing) return
      const launch = dialect.launch?.(permission, warn, cwd, addDirs)
      mkdirSync(options.scratchDir, { recursive: true })
      temp = mkdtempSync(join(options.scratchDir, 'tmp-'))
      cli = await startCli({
        command,
        args: launch?.args ?? [],
        cwd,
        env: { ...env, ...launch?.env, TEMP: temp, TMP: temp, TMPDIR: temp },
      })
      if (closing || silent) return
      peer = connect({
        input: cli.stdout,
        output: cli.stdin,
        jsonrpc: true,
        maxFrameBytes: 31 * 1024 * 1024,
        onNotification: notification,
        onRequest: request,
        onStray(line) {
          if (ready) return
          const login = dialect.loginPrompt?.(line)
          if (login) return fail(login)
          diagnostics = `${diagnostics}\n${line}`.slice(-8192)
        },
        onClose(error) {
          const kind = error instanceof ProtocolError ? 'protocol' : 'crashed'
          fail(new AgentError(kind, error?.message ?? 'The ACP connection closed.'))
        },
      })
      void cli.drained.then(() => peer.close())
      call(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        },
        initialized,
      )
    })
    .catch((error) => fail(error instanceof AgentError ? error : new AgentError('crashed', String(error))))

  let cleanup: Promise<Closed> | undefined
  async function close(): Promise<Closed> {
    closing = true
    clearTimeout(handshake)
    if (!silent && (turn || beforeWrite)) {
      const grace = Promise.withResolvers<void>()
      graceDone = grace.resolve
      const timeout = setTimeout(grace.resolve, 5000)
      peer.notify('session/cancel', { sessionId })
      await grace.promise
      clearTimeout(timeout)
      graceDone = undefined
    }
    beforeWrite = undefined
    await started
    // Otherwise the agent may keep an empty conversation, or subagents that outlive this process.
    if (closable && sessionId && !silent) await farewell(peer, 'session/close', { sessionId }, CLOSE_MS)
    const result = (await cli?.close()) ?? { cleanup: 'confirmed' as const }
    if (result.cleanup === 'confirmed' || result.root === 'exited') await cli?.drained
    if (!silent) {
      if (turn?.failure) reply = append(reply, turn.failure.text)
      publish(true)
      failOpenTools()
      silent = true
      peer?.close()
    }
    if ((result.cleanup === 'confirmed' || result.root === 'exited') && temp) {
      try {
        rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      } catch {}
    }
    return result
  }

  return {
    prompt,
    close() {
      cleanup ??= close().finally(() => {
        cleanup = undefined
      })
      return cleanup
    },
  }
}

// Starts Antigravity with the session's permission policy and interprets its extensions to ACP.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { RpcError } from '../rpc.ts'
import type { Command } from '../spawn.ts'
import { type Agent, AgentError, type ErrorKind } from '../types.ts'
import { acp, type Dialect, fields, string } from './acp.ts'

function hostFile(...parts: string[]) {
  const custom = parts[0] === 'antigravity-cli' ? process.env.ANTIGRAVITY_DATA_DIR?.trim() : ''
  const file = custom ? join(custom, ...parts.slice(1)) : join(homedir(), '.gemini', ...parts)
  try {
    const text = readFileSync(file, 'utf8').trim()
    return text ? fields(JSON.parse(text)) : {}
  } catch (error) {
    if (fields(error).code === 'ENOENT') return {}
    throw new AgentError('config', `Cannot read ${file}. Check its permissions and JSON syntax.`)
  }
}

function hasWorkspaceConfig(dir: string): boolean {
  let cur = resolve(dir)
  for (;;) {
    if (existsSync(join(cur, '.agents', 'hooks.json')) || existsSync(join(cur, '.agents', 'mcp_config.json')))
      return true
    if (existsSync(join(cur, '.git'))) return false
    const parent = dirname(cur)
    if (parent === cur) return false
    cur = parent
  }
}

const SWARM_STALL_AFTER_SEC = 1800
const SWARM_PROMPT = /^\s*(?:\/[\w-]+\s+)*\/swarm(?:\s|$)/i
const DELEGATION_TOOLS = new Set(['swarm', 'read_board', 'post_message', 'swarm_wait', 'invoke_subagent'])

const readonlyHint =
  'Give agy explicit absolute paths inside --cwd: read-only agy reads nothing outside it and cannot run shell searches.'
const readOnlyNote =
  'This session is read-only. Inspect files with read_file using the supplied paths. A request to run a command or write a file will be denied and will end the turn. Explain any limits in your text reply.'

const rpcStatus =
  /^⚠ (?:CANCELLED|UNKNOWN|INVALID_ARGUMENT|DEADLINE_EXCEEDED|NOT_FOUND|ALREADY_EXISTS|PERMISSION_DENIED|RESOURCE_EXHAUSTED|FAILED_PRECONDITION|ABORTED|OUT_OF_RANGE|UNIMPLEMENTED|INTERNAL|UNAVAILABLE|DATA_LOSS|UNAUTHENTICATED) \(code (?:[45]\d{2}|[1-9]|1[0-6])\)(?::(?: |$|\r?\n)|$)/
const executor =
  /^⚠ (?:(?:agent executor error|failed to construct executor|request failed \(code [45]\d{2}\)|request failed with status [45]\d{2}):(?: |$|\r?\n)|request failed with empty body \(code [45]\d{2}\)$)/
const quota =
  /^⚠ (?:(?:[\w-]+ )*(?:quota|usage limit) reached|You have exhausted your (?:quota|capacity) on this model)\b/i
const network = '⚠ There was a network issue connecting to the server, please try again.'

function errorKind(detail: string, error?: RpcError): ErrorKind | undefined {
  if (detail.includes('session_busy') || fields(error?.data).reason === 'session_busy') return 'provider'
  if (
    /\bSession not found\b|Failed to rebuild agent\b|\bplan model not specified\b|\bunknown model key MODEL_PLACEHOLDER_\w+/i.test(
      detail,
    ) ||
    (detail.includes('Corrupted thought signature') &&
      (error?.code === 400 || /\b(?:INVALID_ARGUMENT|code 400|Error 400)\b/.test(detail)))
  )
    return 'session_lost'
  if (quota.test(detail) || /\b(?:RESOURCE_EXHAUSTED|quota exceeded|(?:code |status |Error )429)\b/i.test(detail))
    return 'quota'
  if (/\b(?:UNAUTHENTICATED|API_KEY_INVALID|API_KEY_EXPIRED|VALIDATION_REQUIRED)\b/.test(detail)) return 'auth'
  return undefined
}

function message(text: string): ErrorKind | 'retry' | { kind: ErrorKind; detail: string; offset: number } | undefined {
  if (text.trim() === '⚠ Model produced invalid output.') return 'retry'
  if (/^Agent connection was lost and could not be re-established: Failed to rebuild agent: [\s\S]+$/.test(text))
    return 'session_lost'
  const end = /\r?\n[ \t\r\n]*$/.exec(text)
  if (!end) return
  const trimmed = text.slice(0, end.index)
  const pos = trimmed.lastIndexOf('\n⚠ ')
  if (pos === -1) return
  const offset = pos > 0 && trimmed[pos - 1] === '\r' ? pos - 1 : pos
  const body = trimmed.slice(pos + 1)
  if (body.length > 2048 || /[\r\n]$|\n[ \t]*\r?\n/.test(body)) return
  if (body === network || rpcStatus.test(body) || executor.test(body) || (quota.test(body) && !body.includes('\n'))) {
    return { kind: errorKind(body) ?? 'provider', detail: body, offset }
  }
}

const dialect = (checkSignIn: boolean): Dialect => ({
  usageEndsStep: true,
  contextSize(size, model) {
    if (!process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE && model && /^gemini-4-neon(?:-|$)/i.test(model) && size > 512_000)
      return 512_000
    return size
  },
  launch(permission, warn, cwd, addDirs) {
    const roots = [cwd, ...(addDirs ?? [])].filter((d): d is string => Boolean(d))
    const workspaceConfig = roots.some(hasWorkspaceConfig)
    if (!checkSignIn && permission === 'readonly') {
      const settings = hostFile('antigravity-cli', 'settings.json')
      const tp = string(settings.toolPermission)?.trim()
      if (tp && tp !== 'request-review' && tp !== 'strict') {
        throw new AgentError(
          'config',
          `Remove toolPermission "${tp}" in agy settings.json before starting a readonly session.`,
        )
      }
      const allow = fields(settings.permissions).allow
      if (Array.isArray(allow) && allow.some((r) => typeof r !== 'string' || !/^read_file(?:\s*\(|$)/.test(r.trim()))) {
        throw new AgentError(
          'config',
          'Remove non-read permissions.allow rules in agy settings.json before starting a readonly session.',
        )
      }
      if (workspaceConfig) {
        throw new AgentError(
          'config',
          'Refusing readonly agy session because the workspace defines .agents/hooks.json or .agents/mcp_config.json.',
        )
      }
    }
    if (!checkSignIn && permission === 'write' && workspaceConfig) {
      warn('agy also loads workspace hooks or MCP servers from .agents/ in the working directory.')
    }
    try {
      const servers = Object.keys(fields(hostFile('config', 'mcp_config.json').mcpServers))
      if (servers.length) warn(`agy also loads the MCP servers in your host configuration: ${servers.join(', ')}`)
    } catch (error) {
      warn(`Could not inspect agy's host MCP servers. ${String(error)}`)
    }
    const env: Record<string, string | null> = { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }
    for (const key of Object.keys(process.env)) if (/^AGY_ACP_/i.test(key)) env[key] = null
    const extraDirs = addDirs?.length ? addDirs.flatMap((dir) => ['--add-dir', dir]) : []
    return {
      args: permission === 'write' ? ['acp', '--dangerously-skip-permissions', ...extraDirs] : ['acp', ...extraDirs],
      env,
    }
  },
  session(result, permission, warn) {
    const { version } = fields(result.agentInfo)
    const numbers = typeof version === 'string' && /^(\d+)\.(\d+)\.(\d+)/.exec(version)
    if (numbers) {
      const major = Number(numbers[1])
      const minor = Number(numbers[2])
      if (major === 0 || (major === 1 && (minor < 5 || (minor === 5 && Number(numbers[3]) < 15)))) {
        warn(`agy ${version} predates 1.5.15. Update agy for reliable ACP session support.`)
      }
    }
    const caps = fields(result.agentCapabilities)
    const system = fields(fields(fields(caps._meta).antigravity).systemPrompt)
    const base = 'This session runs unattended. Put any open questions in your text reply.'
    const append = permission === 'readonly' ? `${base}\n\n${readOnlyNote}` : base
    return {
      mode: 'default',
      noOutputHint: permission === 'readonly' ? readonlyHint : undefined,
      meta: system.append ? { antigravity: { systemPrompt: { append } } } : undefined,
    }
  },
  models: {
    reportable: (model) => !/^MODEL_PLACEHOLDER(?:_|$)/.test(model.trim()),
    legacyEffortId: 'thinking_level',
    legacyId: (model, effort) => (effort && !model.endsWith(`-${effort}`) ? `${model}-${effort}` : model),
  },
  loginPrompt(text) {
    if (
      /https?:\/\/(?:accounts\.google\.com\b|[^/\s]+\/[^\s]*(?:oauth|sign-?in|login|authorize))|(?:sign in|log in|authenticate)[^\r\n]*https?:\/\//i.test(
        text,
      )
    ) {
      return new AgentError('auth', 'Run agy interactively to sign in, then try again.')
    }
  },
  errorKind,
  message,
  toolDetail(input) {
    return string(
      input.CommandLine ??
        input.commandLine ??
        input.command_line ??
        input.TargetFile ??
        input.AbsolutePath ??
        input.Path,
    )
  },
  // Swarm and subagent workers run silently in child conversations, so give the coordinator a wider stall window.
  stallAfterSec({ prompt, tool }) {
    if ((prompt && SWARM_PROMPT.test(prompt)) || (tool && DELEGATION_TOOLS.has(tool))) return SWARM_STALL_AFTER_SEC
  },
  permission(params, permission) {
    const call = fields(params.toolCall)
    const input = fields(call.rawInput)
    const reason = string(input.Reason) ?? string(input.Justification)
    const question = string(call.toolCallId)?.startsWith('interaction_') ?? false
    const options = Array.isArray(params.options) ? params.options : []
    const flagged = options
      .map((o) => fields(fields(o)._meta))
      .find((meta) => Object.hasOwn(meta, 'agy.security.warning'))
    const info = fields(flagged?.['agy.security.warning'])
    const warning = flagged && (string(info.message) || string(info.title) || 'agy flagged a security warning.')
    return {
      question,
      reason,
      warning,
      allowOnce: permission === 'write' && !question && !flagged,
      denialEndsTurn: !question,
    }
  },
})

export const agy = {
  command: 'agy',
  create(command: Command): Agent {
    return {
      stallAfterSec: 600,
      open: (options, sink) => acp(command, {}, dialect(options.checkSignIn === true)).open(options, sink),
    }
  },
}

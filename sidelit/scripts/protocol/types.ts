// The contract between the host layer and every vendor CLI adapter.

/** Single source of truth for the skill's protocol client version. */
export const VERSION = '0.6.4'

/** Maximum characters accepted for a single reply or thought buffer. */
export const MAX_TEXT_CHARS = 200_000

export type Permission = 'readonly' | 'write'

export type ErrorKind = 'auth' | 'quota' | 'provider' | 'session_lost' | 'protocol' | 'crashed' | 'config' | 'other'

export type NoticeKind =
  | 'permission_denied'
  | 'question_skipped'
  | 'provider_retry'
  | 'warning'
  | 'compacted'
  | 'subagent'

export interface Agent {
  /** Seconds without progress after which a running turn counts as stalled. */
  readonly stallAfterSec?: number
  /** Whether this adapter tracks cumulative thread token totals and needs priorUsage on resume (defaults to true). */
  readonly tracksThreadTotal?: boolean
  /** Starts the CLI and returns immediately; handshake ends in Sink.ready or Sink.closed. */
  open(options: OpenOptions, sink: Sink): Session
}

export interface OpenOptions {
  cwd: string
  /** Extra existing directories the agent may access alongside cwd (e.g. git worktrees, sibling repos). */
  addDirs?: string[]
  permission: Permission
  resumeId?: string
  /** Optional human-readable title synced to the vendor's native thread list when supported. */
  title?: string
  /** Per-session directory for temporary files the CLI must keep isolated. */
  scratchDir: string
  client: { name: string; version: string }
  webSearch?: boolean
  /** Verify authentication during handshake without enforcing prompt-turn policies. */
  checkSignIn?: boolean
  /** Cumulative token usage from prior completed turns, used to deduplicate resumed-session totals. */
  priorUsage?: { inputTokens: number; outputTokens: number }
}

export interface Session {
  /** Sends a prompt to open a new turn. Called only after ready and while idle. */
  prompt(text: string, options?: { model?: string; effort?: string }): void
  /** Ends any active turn and tears down the CLI process tree. Never rejects. */
  close(): Promise<Closed>
}

export type Closed =
  | { cleanup: 'confirmed' }
  | { cleanup: 'unconfirmed'; root: 'exited' }
  | { cleanup: 'unconfirmed'; root: 'alive'; rootPid: number }

/** Tokens and cost of one turn. inputTokens counts cache reads and cache writes too. */
export interface Usage {
  inputTokens: number
  outputTokens: number
  cachedInputTokens?: number
  /** Total cache-creation input tokens (included in inputTokens). */
  cacheWriteInputTokens?: number
  /** Subset of cacheWriteInputTokens billed at the 1h (2x) tier; remainder is 5m (1.25x). */
  cacheWrite1hInputTokens?: number
  /** CLI's own whole-tree USD cost delta for this turn (including subagents), when reliably known. */
  costUsd?: number
}

/** Live context window occupancy reported by the CLI for a turn. */
export interface ContextFill {
  used: number
  size: number
}

export interface Sink {
  ready(session: { nativeId: string; resumable: boolean }): void
  delivered(): void
  event(event: AgentEvent): void
  progress(progress: { thinking?: string; preview?: string; active?: true }): void
  settings(settings: { model?: string; effort?: string; stallAfterSec?: number }): void
  usage(usage: Usage, threadTotal?: { inputTokens: number; outputTokens: number }): void
  context(fill: ContextFill): void
  turnEnd(end: TurnEnd): void
  closed(error: AgentError): void
}

export type AgentEvent =
  | { type: 'text'; text: string; commentary?: true }
  | { type: 'tool'; key: string; name: string; status: 'started'; detail?: string }
  | { type: 'tool'; key: string; name: string; status: 'completed' | 'failed'; ms?: number }
  | { type: 'notice'; kind: NoticeKind; text: string }

export interface TurnEnd {
  reason: 'done' | 'error'
  kind?: ErrorKind
  detail?: string
  hint?: string
  unsent?: true
  dirty?: true
}

export interface QuotaWindow {
  label: string
  usedPercent?: number
  leftPercent?: number
  resetsAt?: string
  scope?: string
  severity?: string
  active?: true
  remaining?: number
}

export interface QuotaCredits {
  balance?: number
  unlimited?: boolean
  unit?: string
  used?: number
  limit?: number
  usedPercent?: number
  limitReached?: true
  resetsAt?: string
}

export interface QuotaSpendLimit {
  used?: number
  limit?: number
  unlimited?: boolean
  unit: string
  usedPercent?: number
  limitReached?: true
  resetsAt?: string
}

export interface QuotaReport {
  ok: boolean
  plan?: string
  workspace?: string
  windows?: QuotaWindow[]
  credits?: QuotaCredits
  spendLimit?: QuotaSpendLimit
  note?: string
  errorCode?: 'not_installed'
  error?: string
}

export interface FastAuthResult {
  status: 'ok' | 'unauthenticated' | 'fallback'
  authMethod?: string
  planTier?: string
  loginExpiresAt?: string
  warning?: string
  problem?: string
  fix?: string
}

export interface SandboxReadiness {
  status: 'ready' | 'notConfigured' | 'updateRequired'
  problem?: string
  fix?: string
}

export interface ModelInfo {
  id: string
  name?: string
  efforts?: string[]
  default?: true
  defaultEffort?: string
  /** Listed by the CLI outside its main picker, such as older models. */
  overflow?: true
  supportsFastMode?: true
  supportsAutoMode?: true
}

export interface ModelReport {
  ok: boolean
  models?: ModelInfo[]
  errorCode?: 'not_installed'
  error?: string
}

export class AgentError extends Error {
  readonly kind: ErrorKind
  constructor(kind: ErrorKind, message: string) {
    super(message)
    this.kind = kind
  }
}

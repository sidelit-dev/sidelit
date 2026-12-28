// The contract between the host layer and every vendor CLI adapter.

/** Single source of truth for the skill's protocol client version. */
export const VERSION = '0.5.0'

/** Maximum characters accepted for a single reply or thought buffer. */
export const MAX_TEXT_CHARS = 200_000

export type Permission = 'readonly' | 'write'

export type ErrorKind = 'auth' | 'quota' | 'provider' | 'session_lost' | 'protocol' | 'crashed' | 'config' | 'other'

export type NoticeKind = 'permission_denied' | 'question_skipped' | 'provider_retry' | 'warning'

export interface Agent {
  /** Seconds without progress after which a running turn counts as stalled. */
  readonly stallAfterSec?: number
  /** Starts the CLI and returns immediately; handshake ends in Sink.ready or Sink.closed. */
  open(options: OpenOptions, sink: Sink): Session
}

export interface OpenOptions {
  cwd: string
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

export type Usage = { inputTokens: number; cachedInputTokens?: number; outputTokens: number }

export interface Sink {
  ready(session: { nativeId: string; resumable: boolean }): void
  delivered(): void
  event(event: AgentEvent): void
  progress(progress: { thinking?: string; preview?: string }): void
  settings(settings: { model?: string; effort?: string; stallAfterSec?: number }): void
  usage(usage: Usage, threadTotal?: { inputTokens: number; outputTokens: number }): void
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
  usedPercent: number
  leftPercent: number
  resetsAt?: string
}

export interface QuotaCredits {
  balance?: number
  unlimited?: boolean
  unit?: string
}

export interface QuotaReport {
  ok: boolean
  plan?: string
  windows?: QuotaWindow[]
  credits?: QuotaCredits
  note?: string
  error?: string
}

export interface ModelInfo {
  id: string
  name?: string
  efforts?: string[]
  default?: true
  defaultEffort?: string
}

export interface ModelReport {
  ok: boolean
  models?: ModelInfo[]
  error?: string
}

export class AgentError extends Error {
  readonly kind: ErrorKind
  constructor(kind: ErrorKind, message: string) {
    super(message)
    this.kind = kind
  }
}

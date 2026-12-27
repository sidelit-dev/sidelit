// The protocol layer's single entry point: registered vendor adapters, CLI lookup, and contract types.
import { agy } from './adapters/agy.ts'
import { claude } from './adapters/claude.ts'
import { codex } from './adapters/codex.ts'
import { agyQuota, claudeQuota, codexQuota } from './adapters/quota.ts'

export const agents = { codex, agy, claude }
export const quotas = { codex: codexQuota, agy: agyQuota, claude: claudeQuota }

export { type Command, dropSessionMarkers, resolveCommand } from './spawn.ts'
export type {
  Agent,
  AgentEvent,
  Closed,
  ErrorKind,
  NoticeKind,
  OpenOptions,
  Permission,
  QuotaCredits,
  QuotaReport,
  QuotaWindow,
  Session,
  Sink,
  TurnEnd,
} from './types.ts'
export { AgentError, MAX_TEXT_CHARS, VERSION } from './types.ts'

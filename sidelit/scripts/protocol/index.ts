// The protocol layer's single entry point: registered vendor adapters, CLI lookup, and contract types.
import { agy } from './adapters/agy.ts'
import { claude } from './adapters/claude.ts'
import { codex } from './adapters/codex.ts'
import { agyModels, claudeModels, codexModels } from './adapters/models.ts'
import { agyDoctor, agyQuota, claudeDoctor, claudeQuota, codexDoctor, codexQuota } from './adapters/quota.ts'

export const agents = { codex, agy, claude }
export const quotas = { codex: codexQuota, agy: agyQuota, claude: claudeQuota }
export const models = { codex: codexModels, agy: agyModels, claude: claudeModels }
export const diagnostics = { codex: codexDoctor, agy: agyDoctor, claude: claudeDoctor }

/** Identifies which host coding CLI spawned this command from its own process env markers. */
export function detectCoordinatorAgent(env: NodeJS.ProcessEnv): 'codex' | 'claude' | 'agy' | null {
  if (env.CODEX_THREAD_ID) return 'codex'
  if (env.CLAUDE_CODE_SESSION_ID) return 'claude'
  if (env.ANTIGRAVITY_CONVERSATION_ID) return 'agy'
  if (env.ANTIGRAVITY_AGENT) return 'agy'
  if (env.CLAUDECODE) return 'claude'
  return null
}

export { type Command, dropSessionMarkers, resolveCommand } from './spawn.ts'
export type {
  Agent,
  AgentEvent,
  Closed,
  ContextFill,
  ErrorKind,
  FastAuthResult,
  ModelInfo,
  ModelReport,
  NoticeKind,
  OpenOptions,
  Permission,
  QuotaCredits,
  QuotaReport,
  QuotaWindow,
  SandboxReadiness,
  Session,
  Sink,
  TurnEnd,
  Usage,
} from './types.ts'
export { AgentError, MAX_TEXT_CHARS, VERSION } from './types.ts'

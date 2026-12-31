// The protocol layer's single entry point: registered vendor adapters, CLI lookup, and contract types.
import { agy } from './adapters/agy.ts'
import { claude } from './adapters/claude.ts'
import { codex } from './adapters/codex.ts'
import { agyModels, claudeModels, codexModels } from './adapters/models.ts'
import { agyDoctor, agyQuota, claudeDoctor, claudeQuota, codexDoctor, codexQuota } from './adapters/quota.ts'

export const vendors = {
  codex: { agent: codex, quota: codexQuota, models: codexModels, doctor: codexDoctor },
  agy: { agent: agy, quota: agyQuota, models: agyModels, doctor: agyDoctor },
  claude: { agent: claude, quota: claudeQuota, models: claudeModels, doctor: claudeDoctor },
} as const

export type VendorId = keyof typeof vendors
export const VENDOR_IDS = Object.freeze(Object.keys(vendors) as VendorId[])

type VendorField<K extends keyof (typeof vendors)[VendorId]> = {
  [V in VendorId]: (typeof vendors)[V][K]
}

function pickVendor<K extends keyof (typeof vendors)[VendorId]>(field: K): VendorField<K> {
  return Object.fromEntries(VENDOR_IDS.map((name) => [name, vendors[name][field]])) as VendorField<K>
}

export const agents = pickVendor('agent')
export const quotas = pickVendor('quota')
export const models = pickVendor('models')
export const diagnostics = pickVendor('doctor')

/** Identifies which host coding CLI spawned this command from its own process env markers. */
export function detectCoordinatorAgent(env: NodeJS.ProcessEnv): 'codex' | 'claude' | 'agy' | null {
  if (env.CODEX_THREAD_ID) return 'codex'
  if (env.CLAUDE_CODE_SESSION_ID) return 'claude'
  if (env.ANTIGRAVITY_CONVERSATION_ID) return 'agy'
  if (env.ANTIGRAVITY_AGENT) return 'agy'
  if (env.CLAUDECODE) return 'claude'
  return null
}

// Not CLAUDE_CODE_HOST_SESSION_ID: a subagent inside that coordinator owns its sub-sessions itself, on purpose.
export function detectCoordinatorOwner(env: NodeJS.ProcessEnv): string | null {
  return env.CODEX_THREAD_ID || env.CLAUDE_CODE_SESSION_ID || env.ANTIGRAVITY_CONVERSATION_ID || null
}

export function coordinatorReapsProcesses(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.ANTIGRAVITY_AGENT)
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

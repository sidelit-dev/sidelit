// Runs zero-token live quota and model probes across the requested (or all supported) agents in parallel.
import {
  agents,
  type Command,
  type ModelReport,
  models,
  type QuotaReport,
  quotas,
  resolveCommand,
} from '../protocol/index.ts'
import { AGENTS, normalizeAgent } from './config.ts'

export type AgentQuota = QuotaReport & { agent: string }
export type AgentModels = ModelReport & { agent: string }

type AgentName = keyof typeof agents

async function runProbes<R>(
  probes: Record<AgentName, (command: Command) => Promise<R>>,
  requested: string[],
): Promise<((R & { agent: string }) | { agent: string; ok: false; errorCode?: 'not_installed'; error: string })[]> {
  const names = (requested.length ? [...new Set(requested.map(normalizeAgent))] : AGENTS) as AgentName[]
  return Promise.all(
    names.map(async (name) => {
      try {
        const command = resolveCommand(agents[name].command)
        return { agent: name, ...(await probes[name](command)) }
      } catch (error) {
        const notInstalled = (error as { code?: unknown } | null)?.code === 'not_installed'
        return {
          agent: name,
          ok: false as const,
          ...(notInstalled && { errorCode: 'not_installed' as const }),
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }),
  )
}

export const checkQuota = (requested: string[] = []): Promise<AgentQuota[]> => runProbes(quotas, requested)
export const listModels = (requested: string[] = []): Promise<AgentModels[]> => runProbes(models, requested)

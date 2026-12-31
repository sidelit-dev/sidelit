// Runs zero-token live quota and model probes across the requested (or all supported) agents in parallel.
import {
  agents,
  type Command,
  type ModelReport,
  models,
  type QuotaReport,
  quotas,
  resolveCommand,
  type VendorId,
} from '../protocol/index.ts'
import { AGENTS } from './config.ts'

export type AgentQuota = QuotaReport & { agent: string }
export type AgentModels = ModelReport & { agent: string }

async function runProbes<R>(
  probes: Record<VendorId, (command: Command) => Promise<R>>,
  requested: readonly VendorId[],
): Promise<((R & { agent: string }) | { agent: string; ok: false; errorCode?: 'not_installed'; error: string })[]> {
  const names = requested.length ? [...new Set(requested)] : AGENTS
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

export const checkQuota = (requested: readonly VendorId[] = []): Promise<AgentQuota[]> => runProbes(quotas, requested)
export const listModels = (requested: readonly VendorId[] = []): Promise<AgentModels[]> => runProbes(models, requested)

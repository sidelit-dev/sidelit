// Runs zero-token live quota probes across the requested (or all supported) agents in parallel.
import { agents, type QuotaReport, quotas, resolveCommand } from '../protocol/index.ts'
import { AGENTS, normalizeAgent } from './config.ts'

export type AgentQuota = QuotaReport & { agent: string }

export async function checkQuota(requested: string[] = []): Promise<AgentQuota[]> {
  const names = (requested.length ? [...new Set(requested.map(normalizeAgent))] : AGENTS) as (keyof typeof agents)[]
  return Promise.all(
    names.map(async (name): Promise<AgentQuota> => {
      try {
        const command = resolveCommand(agents[name].command)
        return { agent: name, ...(await quotas[name](command)) }
      } catch (error) {
        return { agent: name, ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }),
  )
}

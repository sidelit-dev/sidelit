// Runs zero-token live model and effort probes across the requested (or all supported) agents in parallel.
import { agents, type ModelReport, models, resolveCommand } from '../protocol/index.ts'
import { AGENTS, normalizeAgent } from './config.ts'

export type AgentModels = ModelReport & { agent: string }

export async function listModels(requested: string[] = []): Promise<AgentModels[]> {
  const names = (requested.length ? [...new Set(requested.map(normalizeAgent))] : AGENTS) as (keyof typeof agents)[]
  return Promise.all(
    names.map(async (name): Promise<AgentModels> => {
      try {
        const command = resolveCommand(agents[name].command)
        return { agent: name, ...(await models[name](command)) }
      } catch (error) {
        return { agent: name, ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }),
  )
}

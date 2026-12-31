// What the coordinator's environment says about it, and the session markers a sub-session must not inherit.
import {
  coordinatorReapsProcesses,
  detectCoordinatorAgent,
  detectCoordinatorOwner,
  dropSessionMarkers,
} from '../protocol/index.ts'

/** Set for every sub-session's agent, so that one cannot start sub-sessions of its own. */
export const SUB_SESSION_ENV = 'SIDELIT_SESSION'

export function isSubSession(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env[SUB_SESSION_ENV])
}

// Keep the launching command attached while the worker runs when the coordinator reaps child processes
// or when an outer bridge like WSL needs a foreground client (SIDELIT_KEEP_ALIVE).
export function reapsLeftoverProcesses(env: NodeJS.ProcessEnv): boolean {
  return Boolean(coordinatorReapsProcesses(env) || env.SIDELIT_KEEP_ALIVE)
}

export function ownerOf(env: NodeJS.ProcessEnv): string | null {
  return detectCoordinatorOwner(env)
}

/** Identifies which host coordinator CLI spawned this command from its own process env markers. */
export function coordinatorOf(env: NodeJS.ProcessEnv): string | null {
  return detectCoordinatorAgent(env)
}

export function dropCoordinatorMarkers(env: NodeJS.ProcessEnv): void {
  dropSessionMarkers(env)
  // It names the agent running a command, and the sub-session's agent is another one.
  delete env.AI_AGENT
  delete env.SIDELIT_COMMAND
  delete env.SIDELIT_KEEP_ALIVE
}

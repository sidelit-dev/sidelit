// Optional user config (~/.sidelit/config.json), agent normalization, model/effort selection, and permissions.
import fs from 'node:fs'
import { join } from 'node:path'
import { type Permission, VENDOR_IDS, type VendorId } from '../protocol/index.ts'
import { homeDir } from './store.ts'

export { VERSION } from '../protocol/index.ts'
export const AGENTS: readonly VendorId[] = VENDOR_IDS

export interface UserConfig {
  permission?: Permission
  defaults?: Record<string, { model?: string; effort?: string }>
  aliases?: Record<string, string>
}

const TOP_KEYS = new Set(['permission', 'defaults', 'aliases'])
const DEFAULT_KEYS = new Set(['model', 'effort'])

const usage = (message: string) => Object.assign(new Error(message), { code: 'usage' })
const configError = (file: string, detail: string) =>
  Object.assign(new Error(`Invalid config ${file}: ${detail}`), { code: 'config' })
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const configPath = (): string => join(homeDir(), 'config.json')

const AGENT_ALIASES: Record<string, VendorId> = {
  antigravity: 'agy',
  'claude-code': 'claude',
}

export function normalizeAgent(raw: unknown): VendorId {
  const value = String(raw || '')
    .trim()
    .toLowerCase()
  const agent = Object.hasOwn(AGENT_ALIASES, value) ? (AGENT_ALIASES[value] as VendorId) : value
  if ((AGENTS as readonly string[]).includes(agent)) return agent as VendorId
  throw usage(`Unsupported agent "${raw}". Allowed agents: ${AGENTS.join(', ')}.`)
}

function nonEmptyString(file: string, label: string, value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw configError(file, `${label} must be a non-empty string.`)
  return value.trim()
}

export function loadConfig(): UserConfig {
  const file = configPath()
  let buf: Buffer
  try {
    buf = fs.readFileSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return {}
    throw configError(file, (error as Error).message)
  }
  if ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))
    throw configError(file, 'UTF-16 encoding is not supported; save config.json as UTF-8.')
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^\uFEFF/, '')
  } catch {
    throw Object.assign(new Error(`Invalid UTF-8 in ${file}. Save config.json as UTF-8.`), { code: 'config' })
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    throw configError(file, `invalid JSON (${(error as Error).message}).`)
  }
  if (!isObject(raw)) throw configError(file, 'root must be a JSON object.')
  for (const key of Object.keys(raw)) {
    if (!TOP_KEYS.has(key)) throw configError(file, `unknown key "${key}".`)
  }
  const out: UserConfig = {}
  if (raw.permission !== undefined) {
    if (typeof raw.permission !== 'string') throw configError(file, `permission must be "write" or "readonly".`)
    const permission = raw.permission.trim().toLowerCase()
    if (permission !== 'write' && permission !== 'readonly')
      throw configError(file, `permission must be "write" or "readonly".`)
    out.permission = permission
  }
  if (raw.defaults !== undefined) {
    if (!isObject(raw.defaults)) throw configError(file, 'defaults must be an object.')
    const defaults: Record<string, { model?: string; effort?: string }> = {}
    for (const [rawAgent, entry] of Object.entries(raw.defaults)) {
      let agent: string
      try {
        agent = normalizeAgent(rawAgent)
      } catch {
        throw configError(file, `unknown agent "${rawAgent}" in defaults.`)
      }
      if (Object.hasOwn(defaults, agent)) throw configError(file, `duplicate agent "${agent}" in defaults.`)
      if (!isObject(entry)) throw configError(file, `defaults.${rawAgent} must be an object.`)
      for (const key of Object.keys(entry)) {
        if (!DEFAULT_KEYS.has(key)) throw configError(file, `unknown key "${key}" in defaults.${rawAgent}.`)
      }
      const next: { model?: string; effort?: string } = {}
      if (entry.model !== undefined) next.model = nonEmptyString(file, `defaults.${rawAgent}.model`, entry.model)
      if (entry.effort !== undefined) next.effort = nonEmptyString(file, `defaults.${rawAgent}.effort`, entry.effort)
      defaults[agent] = next
    }
    out.defaults = defaults
  }
  if (raw.aliases !== undefined) {
    if (!isObject(raw.aliases)) throw configError(file, 'aliases must be an object.')
    const aliases: Record<string, string> = {}
    for (const [rawKey, rawValue] of Object.entries(raw.aliases)) {
      const key = nonEmptyString(file, 'aliases key', rawKey).toLowerCase()
      if (Object.hasOwn(aliases, key)) throw configError(file, `duplicate alias "${key}" in aliases.`)
      Object.defineProperty(aliases, key, {
        value: nonEmptyString(file, `aliases.${rawKey}`, rawValue),
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
    out.aliases = aliases
  }
  return out
}

function expandAlias(model: string, aliases?: Record<string, string>): string {
  if (!aliases) return model
  const needle = model.toLowerCase()
  if (Object.hasOwn(aliases, needle)) return aliases[needle] as string
  return model
}

/** Resolves explicit flags over user config defaults; omits keys to defer to the vendor CLI's native defaults. */
export function resolveSelection(
  agent: string,
  model?: string,
  effort?: string,
  config: UserConfig = loadConfig(),
): { model?: string; effort?: string } {
  if (model !== undefined && !model.trim()) throw usage('--model must not be empty.')
  if (effort !== undefined && !effort.trim()) throw usage('--effort must not be empty.')
  const chosenModel = model?.trim() || config.defaults?.[agent]?.model?.trim() || undefined
  const resolvedModel = chosenModel ? expandAlias(chosenModel, config.aliases) : undefined
  const resolvedEffort =
    effort?.trim().toLowerCase() || config.defaults?.[agent]?.effort?.trim().toLowerCase() || undefined
  return { model: resolvedModel, effort: resolvedEffort }
}

/** Validates an explicit permission flag without reading config, or falls back to user config then write. */
export function resolvePermission(raw?: string, config?: UserConfig): Permission {
  if (raw !== undefined) {
    const value = raw.trim().toLowerCase()
    if (value === 'readonly' || value === 'write') return value
    throw usage(`Unsupported permission "${raw}". Use write (default) or readonly.`)
  }
  return (config ?? loadConfig()).permission ?? 'write'
}

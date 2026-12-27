// Shared Claude Code environment scrubbing, enterprise MCP detection, and sign-in check.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { type Fields, fields, list } from '../json.ts'

export const ENTERPRISE_MCP = 'You cannot use --strict-mcp-config when an enterprise MCP config is present'

export function claudeEnv(extra?: Record<string, string | null>): Record<string, string | null> {
  const key = process.env.ANTHROPIC_API_KEY?.trim().slice(-20)
  let refused = false
  if (key) {
    try {
      const cfg = fields(
        JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR || homedir(), '.claude.json'), 'utf8')),
      )
      const answers = fields(cfg.customApiKeyResponses)
      refused = list(answers.rejected).includes(key) && !list(answers.approved).includes(key)
    } catch {}
  }
  return { ...extra, ...(refused && { ANTHROPIC_API_KEY: null }) }
}

export function isClaudeSignedOut(account: Fields): boolean {
  const { apiProvider, tokenSource, apiKeySource = 'none' } = account
  const base = process.env.ANTHROPIC_BASE_URL
  const official = !base || (URL.canParse(base) && new URL(base).hostname === 'api.anthropic.com')
  return official && apiProvider === 'firstParty' && tokenSource === 'none' && apiKeySource === 'none'
}

// Zero-token live model and per-model effort discovery for Codex, Antigravity, and Claude Code.
import { tmpdir } from 'node:os'
import { openFrames, ProtocolError } from '../frames.ts'
import { type Fields, fields, list, str } from '../json.ts'
import { connect, farewell } from '../rpc.ts'
import { type Cli, type Command, startCli } from '../spawn.ts'
import { type ModelInfo, type ModelReport, VERSION } from '../types.ts'
import { claudeEnv, ENTERPRISE_MCP, isClaudeSignedOut } from './claude-auth.ts'
import { effortsOf, modelRows, PROBE_ARGS } from './codex.ts'

const PROBE_MS = 15_000
const AGY_PROBE_MS = 20_000
const DRAIN_MS = 500
const CLOSE_MS = 500
const MAX_FRAME_BYTES = 16 * 1024 * 1024
const PLACEHOLDER_MODEL = /^MODEL_PLACEHOLDER(?:_|$)/

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e))

async function drainStderr(proc: Cli, error?: Error): Promise<string> {
  if (!(error instanceof ProtocolError)) {
    proc.stdin.end()
    await Promise.race([proc.drained, new Promise((resolve) => setTimeout(resolve, DRAIN_MS).unref())])
  }
  return proc.stderrTail().trim()
}

export async function codexModels(command: Command): Promise<ModelReport> {
  let cli: Cli | undefined
  try {
    const proc = await startCli({ command, args: PROBE_ARGS, cwd: tmpdir() })
    cli = proc
    return await new Promise<ModelReport>((resolve) => {
      let done = false
      const finish = (report: ModelReport) => {
        if (done) return
        done = true
        clearTimeout(timer)
        peer.close()
        resolve(report)
      }
      const timer = setTimeout(() => finish({ ok: false, error: 'Timed out reading Codex models.' }), PROBE_MS)
      const peer = connect({
        input: proc.stdout,
        output: proc.stdin,
        jsonrpc: false,
        maxFrameBytes: MAX_FRAME_BYTES,
        onNotification: () => {},
        onRequest: (id) => peer.fail(id, { code: -32000, message: 'Unsupported during model probe.' }),
        onClose: (error) => {
          if (done) return
          void drainStderr(proc, error).then((stderr) => {
            if (done) return
            const detail = [error?.message ?? 'Codex connection closed.', stderr.slice(-400)].filter(Boolean).join('\n')
            finish({ ok: false, error: detail })
          })
        },
      })
      void (async () => {
        try {
          await peer.call('initialize', {
            clientInfo: { name: 'sidelit', version: VERSION },
            capabilities: { experimentalApi: true },
          })
          peer.notify('initialized')
          const models: ModelInfo[] = []
          for (const item of await modelRows(peer)) {
            if (item.hidden === true) continue
            const id = str(item.model) || str(item.id)
            if (!id) continue
            const name = str(item.displayName)
            const efforts = effortsOf(item)
            const defaultEffort = str(item.defaultReasoningEffort)
            models.push({
              id,
              ...(name && { name }),
              ...(efforts.length > 0 && { efforts }),
              ...(item.isDefault === true && { default: true }),
              ...(defaultEffort && { defaultEffort }),
            })
          }
          finish({ ok: true, models })
        } catch (error) {
          finish({ ok: false, error: msg(error) })
        }
      })()
    })
  } catch (error) {
    return { ok: false, error: msg(error) }
  } finally {
    await cli?.close()
  }
}

export async function agyModels(command: Command): Promise<ModelReport> {
  let cli: Cli | undefined
  try {
    const env: Record<string, string | null> = { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }
    for (const key of Object.keys(process.env)) if (/^AGY_ACP_/i.test(key)) env[key] = null
    const proc = await startCli({ command, args: ['acp'], cwd: tmpdir(), env })
    cli = proc
    return await new Promise<ModelReport>((resolve) => {
      let done = false
      const finish = (report: ModelReport) => {
        if (done) return
        done = true
        clearTimeout(timer)
        peer.close()
        resolve(report)
      }
      const timer = setTimeout(
        () => finish({ ok: false, error: 'Timed out reading Antigravity models.' }),
        AGY_PROBE_MS,
      )
      const peer = connect({
        input: proc.stdout,
        output: proc.stdin,
        jsonrpc: true,
        maxFrameBytes: MAX_FRAME_BYTES,
        onNotification: () => {},
        onRequest: (id) => peer.fail(id, { code: -32000, message: 'Unsupported during model probe.' }),
        onClose: (error) => {
          if (done) return
          void drainStderr(proc, error).then((stderr) => {
            if (done) return
            const detail = [error?.message ?? 'Antigravity connection closed.', stderr.slice(-400)]
              .filter(Boolean)
              .join('\n')
            finish({ ok: false, error: detail })
          })
        },
      })
      void (async () => {
        try {
          await peer.call('initialize', {
            protocolVersion: 1,
            clientInfo: { name: 'sidelit', version: VERSION },
            clientCapabilities: {},
          })
          const session = fields(await peer.call('session/new', { cwd: tmpdir(), mcpServers: [] }))
          const sessionId = str(session.sessionId)
          if (sessionId) await farewell(peer, 'session/close', { sessionId }, CLOSE_MS)
          const options = list(session.configOptions).map(fields)
          const modelOpt = options.find((o) => o.category === 'model' || o.id === 'model')
          const effortOpt = options.find(
            (o) => o.category === 'thought_level' || o.id === 'thought_level' || o.id === 'thinking_level',
          )
          const currentModel = str(modelOpt?.currentValue)
          const currentEffort = str(effortOpt?.currentValue)
          const effortOrder = list(effortOpt?.options)
            .map((o) => str(fields(o).value))
            .filter(Boolean)
          const availableIds = list(fields(session.models).availableModels)
            .map((m) => str(fields(m).modelId))
            .filter((id) => Boolean(id) && !PLACEHOLDER_MODEL.test(id.trim()))

          const modelOptions = list(modelOpt?.options).map(fields)
          const baseIds = new Set(modelOptions.map((item) => str(item.value)).filter(Boolean))
          const models: ModelInfo[] = []
          const seen = new Set<string>()
          for (const item of modelOptions) {
            const id = str(item.value)
            if (!id || seen.has(id) || PLACEHOLDER_MODEL.test(id.trim())) continue
            seen.add(id)
            const name = str(item.name)
            const prefix = `${id}-`
            const found = availableIds
              .filter((full) => !baseIds.has(full) && full.startsWith(prefix))
              .map((full) => full.slice(prefix.length))
              .filter(Boolean)
            const ordered = [
              ...effortOrder.filter((e) => found.includes(e)),
              ...found.filter((e) => !effortOrder.includes(e)),
            ]
            const efforts = [...new Set(ordered)]
            // The CLI reports only the effort of the model it has selected.
            const defaultEffort = id === currentModel && efforts.includes(currentEffort) ? currentEffort : undefined
            models.push({
              id,
              ...(name && { name }),
              ...(efforts.length > 0 && { efforts }),
              ...(id === currentModel && { default: true }),
              ...(defaultEffort && { defaultEffort }),
            })
          }
          finish({ ok: true, models })
        } catch (error) {
          finish({ ok: false, error: msg(error) })
        }
      })()
    })
  } catch (error) {
    return { ok: false, error: msg(error) }
  } finally {
    await cli?.close()
  }
}

function parseClaudeModels(rawModels: unknown[]): ModelInfo[] {
  let defaultResolved = ''
  for (const entry of rawModels) {
    const item = fields(entry)
    if (str(item.value) === 'default') {
      defaultResolved = str(item.resolvedModel)
      break
    }
  }
  const models: ModelInfo[] = []
  const seen = new Set<string>()
  for (const entry of rawModels) {
    const item = fields(entry)
    const value = str(item.value)
    if (!value || value === 'default') continue
    const id = str(item.resolvedModel) || value
    if (!id || seen.has(id)) continue
    seen.add(id)
    const name = str(item.displayName)
    const efforts = item.supportsEffort === false ? [] : list(item.supportedEffortLevels).map(str).filter(Boolean)
    models.push({
      id,
      ...(name && { name }),
      ...(efforts.length > 0 && { efforts }),
      ...(id === defaultResolved && { default: true }),
      ...(item.overflow === true && { overflow: true }),
      ...(item.supportsFastMode === true && { supportsFastMode: true }),
      ...(item.supportsAutoMode === true && { supportsAutoMode: true }),
    })
  }
  return models
}

/** The effort in the settings is that of the model they select, and says nothing of the others. */
function withAppliedEffort(models: ModelInfo[], settings: Fields): ModelInfo[] {
  const { model, effort } = fields(settings.applied)
  const defaultEffort = str(effort)
  return models.map((each) =>
    each.id === model && each.efforts?.includes(defaultEffort) ? { ...each, defaultEffort } : each,
  )
}

async function probeClaudeOnce(command: Command, enterprise: boolean): Promise<ModelReport | 'relaunch'> {
  let cli: Cli | undefined
  try {
    const args = [
      ...['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
      ...['--setting-sources', 'user', '--permission-mode', 'plan', '--no-session-persistence'],
      ...(enterprise ? ['--disallowedTools', 'mcp__*'] : ['--strict-mcp-config']),
    ]
    const proc = await startCli({ command, args, cwd: tmpdir(), env: claudeEnv() })
    cli = proc
    return await new Promise<ModelReport | 'relaunch'>((resolve) => {
      let done = false
      const finish = (report: ModelReport | 'relaunch') => {
        if (done) return
        done = true
        clearTimeout(timer)
        frames.close()
        resolve(report)
      }
      let models: ModelInfo[] | undefined
      // An older CLI may never answer get_settings; its models are still good.
      const failed = (error: string) => finish(models ? { ok: true, models } : { ok: false, error })
      const timer = setTimeout(() => failed('Timed out reading Claude Code models.'), PROBE_MS)
      const frames = openFrames({
        input: proc.stdout,
        output: proc.stdin,
        maxFrameBytes: MAX_FRAME_BYTES,
        onFrame: (frame: Fields) => {
          if (frame.type !== 'control_response') return true
          const resp = fields(frame.response)
          if (models) {
            if (resp.request_id !== 'models-settings') return true
            finish({ ok: true, models: withAppliedEffort(models, fields(resp.response)) })
            return false
          }
          if (resp.subtype === 'error') {
            finish({ ok: false, error: str(resp.error) || 'Claude Code rejected initialize.' })
            return false
          }
          const inner = fields(resp.response)
          if (isClaudeSignedOut(fields(inner.account))) {
            finish({ ok: false, error: 'Claude Code is not signed in. Run claude login in a terminal.' })
            return false
          }
          models = parseClaudeModels(list(inner.models))
          frames.write({
            type: 'control_request',
            request_id: 'models-settings',
            request: { subtype: 'get_settings' },
          })
          return true
        },
        onClose: (error) => {
          if (done) return
          void drainStderr(proc, error).then((stderr) => {
            if (done) return
            if (!enterprise && stderr.includes(ENTERPRISE_MCP)) return finish('relaunch')
            const detail = [error?.message ?? 'Claude Code connection closed.', stderr.slice(-400)]
              .filter(Boolean)
              .join('\n')
            failed(detail)
          })
        },
      })
      frames.write({ type: 'control_request', request_id: 'models-init', request: { subtype: 'initialize' } })
    })
  } catch (error) {
    return { ok: false, error: msg(error) }
  } finally {
    await cli?.close()
  }
}

export async function claudeModels(command: Command): Promise<ModelReport> {
  const first = await probeClaudeOnce(command, false)
  if (first !== 'relaunch') return first
  const second = await probeClaudeOnce(command, true)
  return second === 'relaunch' ? { ok: false, error: 'Could not start Claude Code for model discovery.' } : second
}

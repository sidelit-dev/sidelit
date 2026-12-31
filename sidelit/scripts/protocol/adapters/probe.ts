// Shared one-shot RPC and line-framed probe lifecycle for vendor quota, model, and doctor checks.
import { tmpdir } from 'node:os'
import { type Frames, openFrames, ProtocolError } from '../frames.ts'
import { connect, type Peer } from '../rpc.ts'
import { type Cli, type Command, startCli } from '../spawn.ts'

const DRAIN_MS = 500
const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024

export const errMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export async function drainStderr(proc: Cli, error?: Error): Promise<string> {
  if (!(error instanceof ProtocolError)) {
    proc.stdin.end()
    await Promise.race([proc.drained, new Promise((resolve) => setTimeout(resolve, DRAIN_MS).unref())])
  }
  return proc.stderrTail().trim()
}

export function closeDetail(fallback: string, error: Error | undefined, stderr: string): string {
  return [error?.message ?? fallback, stderr.slice(-400)].filter(Boolean).join('\n')
}

interface ProbeBase<T> {
  command: Command
  args: readonly string[]
  env?: Record<string, string | null>
  timeoutMs: number
  maxFrameBytes?: number
  onTimeout: () => T
  onClose?: (error: Error | undefined, stderr: string) => T
  onError: (error: unknown) => T
}

export interface RpcProbeOptions<T> extends ProbeBase<T> {
  jsonrpc: boolean
  unsupportedMessage: string
  run: (peer: Peer, finish: (result: T) => void) => void | Promise<void>
}

export interface FrameProbeOptions<T> extends ProbeBase<T> {
  onFrame: (frame: Record<string, unknown>, frames: Frames, finish: (result: T) => void) => boolean
  start: (frames: Frames) => void
}

async function runProbe<T>(
  options: ProbeBase<T>,
  attach: (
    proc: Cli,
    finish: (result: T) => void,
    handleClose: (error?: Error) => void,
  ) => { close(): void; kick?: () => void | Promise<void> },
): Promise<T> {
  let cli: Cli | undefined
  try {
    const proc = await startCli({ command: options.command, args: options.args, cwd: tmpdir(), env: options.env })
    cli = proc
    return await new Promise<T>((resolve) => {
      let done = false
      let closing = false
      let transport: { close(): void } | undefined
      const finish = (result: T) => {
        if (done) return
        done = true
        clearTimeout(timer)
        transport?.close()
        resolve(result)
      }
      const timer = setTimeout(() => finish(options.onTimeout()), options.timeoutMs)
      const handleClose = (error?: Error) => {
        if (done || closing) return
        closing = true
        if (!options.onClose) return finish(options.onTimeout())
        const onClose = options.onClose
        void drainStderr(proc, error).then((stderr) => {
          if (!done) finish(onClose(error, stderr))
        })
      }
      const attached = attach(proc, finish, handleClose)
      transport = attached
      if (!done && attached.kick) {
        try {
          const pending = attached.kick()
          if (pending) {
            void pending.catch((error) => {
              if (!done && !closing) finish(options.onError(error))
            })
          }
        } catch (error) {
          if (!done && !closing) finish(options.onError(error))
        }
      }
    })
  } catch (error) {
    return options.onError(error)
  } finally {
    await cli?.close()
  }
}

export function runRpcProbe<T>(options: RpcProbeOptions<T>): Promise<T> {
  return runProbe(options, (proc, finish, onClose) => {
    const peer = connect({
      input: proc.stdout,
      output: proc.stdin,
      jsonrpc: options.jsonrpc,
      maxFrameBytes: options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES,
      onNotification: () => {},
      onRequest: (id) => peer.fail(id, { code: -32000, message: options.unsupportedMessage }),
      onClose,
    })
    return { close: () => peer.close(), kick: () => options.run(peer, finish) }
  })
}

export function runFrameProbe<T>(options: FrameProbeOptions<T>): Promise<T> {
  return runProbe(options, (proc, finish, onClose) => {
    const frames = openFrames({
      input: proc.stdout,
      output: proc.stdin,
      maxFrameBytes: options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES,
      onFrame: (frame) => options.onFrame(frame, frames, finish),
      onClose,
    })
    return { close: () => frames.close(), kick: () => options.start(frames) }
  })
}

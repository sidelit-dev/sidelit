// JSON-RPC over a CLI's pipes, on the lines of frames.ts: matching replies to requests, settling everything when the
// connection goes.
import type { Readable, Writable } from 'node:stream'
import { openFrames, ProtocolError } from './frames.ts'

/** Kept exactly as the other side sent it. */
export type RpcId = string | number

export interface RpcError {
  code: number
  message: string
  data?: unknown
}

export type Reply = { result: unknown } | { error: RpcError }

/** Every handler here and in request() runs synchronously, one at a time, in wire order. */
export interface PeerOptions {
  /** The CLI's stdout. */
  input: Readable
  /** The CLI's stdin. */
  output: Writable
  /** Whether frames carry `jsonrpc: "2.0"`. */
  jsonrpc: boolean
  /** A longer incoming line ends the connection with ProtocolError. Bytes are counted as they arrive, not once the line is whole. */
  maxFrameBytes: number
  onNotification(method: string, params: unknown): void
  /** Answer with respond() or fail(). */
  onRequest(id: RpcId, method: string, params: unknown): void
  /** A line that is not a frame, such as text printed before the handshake. */
  onStray?(line: string): void
  /**
   * Once, however the connection ends: the input ended, a write failed, a line was too long, close(). Nothing runs
   * after it.
   */
  onClose(error?: Error): void
}

/** Writing never throws: a frame that cannot be written ends the connection. */
export interface Peer {
  /**
   * `onWritten` runs when the pipe has taken the frame, always before `onReply`. When the connection ends first,
   * whichever has not run never does.
   */
  request(method: string, params: unknown, handlers: { onWritten?(): void; onReply(reply: Reply): void }): void
  /**
   * A request as a promise, for handshake steps. Its continuation runs after later frames of the same chunk were
   * handled, so where the reply changes what those frames mean, use request(). Rejects with RpcFailure, or with the
   * error that ended the connection.
   */
  call(method: string, params?: unknown): Promise<unknown>
  notify(method: string, params?: unknown): void
  respond(id: RpcId, result: unknown): void
  fail(id: RpcId, error: RpcError): void
  /** Stops reading and ends the connection. For a process that is gone while something still holds its pipes. */
  close(error?: Error): void
}

/** The other side answered a call() with an error. */
export class RpcFailure extends Error {
  readonly code: number
  readonly data: unknown
  constructor(error: RpcError) {
    super(error.message)
    this.code = error.code
    this.data = error.data
  }
}

export { ProtocolError }

/** A last request before teardown: waits for its answer, its failure, or `ms`, whichever comes first. */
export async function farewell(peer: Peer, method: string, params: unknown, ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  const timer = setTimeout(resolve, ms)
  peer.call(method, params).then(
    () => resolve(),
    () => resolve(),
  )
  await promise
  clearTimeout(timer)
}

type Pending = {
  handlers: Parameters<Peer['request']>[2]
  written?: true
  reject?(error: Error): void
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isId(value: unknown): value is RpcId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))
}

function isRpcError(value: unknown): value is RpcError {
  return isObject(value) && Number.isFinite(value.code) && typeof value.message === 'string'
}

export function connect(options: PeerOptions): Peer {
  const { jsonrpc, maxFrameBytes } = options
  const pending = new Map<RpcId, Pending>()
  let nextId = 1
  let closed: Error | undefined
  let given: Error | undefined
  const frames = openFrames({
    input: options.input,
    output: options.output,
    maxFrameBytes,
    onFrame: deliver,
    onStray: (line) => options.onStray?.(line),
    onClose(cause) {
      // Translate generic frame-layer errors into RPC-specific wording for callers.
      const own = cause !== given
      let error = cause
      if (own && cause instanceof ProtocolError)
        error = new ProtocolError(
          cause.message.startsWith('Line exceeds ') ? `RPC line exceeds ${maxFrameBytes} bytes` : cause.message,
        )
      else if (own && cause?.message === 'Output closed') error = new Error('RPC output closed')
      closed = error ?? new Error('RPC peer closed')
      for (const entry of pending.values()) entry.reject?.(closed)
      pending.clear()
      options.onClose(error)
    },
  })
  function markWritten(entry: Pending): void {
    if (entry.written) return
    entry.written = true
    entry.handlers.onWritten?.()
  }
  function write(frame: object, written?: () => void): void {
    frames.write(jsonrpc ? { jsonrpc: '2.0', ...frame } : frame, written)
  }
  function request(method: string, params: unknown, entry: Pending) {
    if (closed) return entry.reject?.(closed)
    const id = nextId++
    pending.set(id, entry)
    write({ id, method, params }, () => markWritten(entry))
  }
  function deliver(frame: Record<string, unknown>): boolean {
    if ('jsonrpc' in frame && frame.jsonrpc !== '2.0') return false
    const { id, method, params, result, error } = frame
    if ('method' in frame) {
      if (typeof method !== 'string' || 'result' in frame || 'error' in frame) return false
      if (isId(id)) options.onRequest(id, method, params)
      else if (!('id' in frame)) options.onNotification(method, params)
      else return false
      return true
    }
    if (!isId(id)) return false
    let reply: Reply
    if ('result' in frame && !('error' in frame)) reply = { result }
    else if (!('result' in frame) && isRpcError(error)) reply = { error }
    else return false

    const entry = pending.get(id)
    if (entry) {
      pending.delete(id)
      markWritten(entry)
      if (!closed) entry.handlers.onReply(reply)
    }
    return true
  }

  return {
    request(method, params, handlers) {
      request(method, params, { handlers })
    },
    call(method, params) {
      return new Promise((resolve, reject) => {
        request(method, params, {
          handlers: {
            onReply(reply) {
              if ('error' in reply) reject(new RpcFailure(reply.error))
              else resolve(reply.result)
            },
          },
          reject,
        })
      })
    },
    notify: (method, params) => write({ method, params }),
    respond: (id, result) => write({ id, result: result ?? null }),
    fail: (id, error) => write({ id, error }),
    close(error) {
      if (!frames.closed) given = error
      frames.close(error)
    },
  }
}

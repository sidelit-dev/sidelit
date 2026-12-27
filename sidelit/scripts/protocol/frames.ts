// One JSON object per line over a CLI's pipes: bounded lines, writes that report when the pipe took them, and
// an end that comes exactly once however the connection goes.
import type { Readable, Writable } from 'node:stream'

/** The stream stopped being the protocol: an oversized line or invalid UTF-8 frame. */
export class ProtocolError extends Error {}

const utf8 = new TextDecoder('utf-8', { fatal: true })

export interface FramesOptions {
  /** The CLI's stdout. */
  input: Readable
  /** The CLI's stdin. */
  output: Writable
  /** A longer incoming line ends the connection with ProtocolError. Bytes are counted as they arrive. */
  maxFrameBytes: number
  /** A line that parsed as a JSON object. Return false when it is not a frame of the protocol: it becomes stray. */
  onFrame(frame: Record<string, unknown>): boolean
  /** A line that is not a frame, cut to its first 1024 characters. */
  onStray?(line: string): void
  /** Once, however the connection ends: input ended, output closed, a write failed, a line was too long, close(). */
  onClose(error?: Error): void
}

export interface Frames {
  /** Writes one object as a line. `written` runs once the pipe took it; a failed write ends the connection. */
  write(frame: object, written?: () => void): void
  /** Stops reading and ends the connection. */
  close(error?: Error): void
  readonly closed: boolean
}

/** The line's JSON object; undefined for anything else. */
function parse(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line)
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>
  } catch {}
}

// One function for every connection, so a stream that outlives its connection keeps nothing of it alive.
function ignoreLateError(): void {}

export function openFrames(options: FramesOptions): Frames {
  const { input, output, maxFrameBytes } = options
  let closed = false
  let parts: Buffer[] = []
  let bytes = 0

  function close(error?: Error): void {
    if (closed) return
    closed = true
    input.off('data', onData).off('end', onInputEnd).off('close', onInputEnd)
    output.off('finish', onOutputEnd).off('close', onOutputEnd)
    // Node can emit a stream error after the write callback already reported it.
    for (const stream of [input, output]) stream.off('error', close).on('error', ignoreLateError)
    input.pause()
    parts = []
    options.onClose(error)
  }

  const onInputEnd = () => close()
  const onOutputEnd = () => close(new Error('Output closed'))

  function onData(data: Buffer | string) {
    const chunk = typeof data === 'string' ? Buffer.from(data) : data
    let start = 0
    while (!closed && start < chunk.length) {
      const newline = chunk.indexOf(0x0a, start)
      const end = newline < 0 ? chunk.length : newline
      bytes += end - start
      if (bytes > maxFrameBytes) return close(new ProtocolError(`Line exceeds ${maxFrameBytes} bytes`))
      const part = chunk.subarray(start, end)
      if (newline < 0) {
        // A short suffix should not keep the whole chunk alive while waiting for its newline.
        parts.push(Buffer.from(part))
        return
      }
      const record = parts.length ? Buffer.concat([...parts, part], bytes) : part
      parts = []
      bytes = 0
      start = newline + 1
      const length = record.at(-1) === 0x0d ? record.length - 1 : record.length
      const slice = record.subarray(0, length)
      let frame: Record<string, unknown> | undefined
      try {
        frame = parse(utf8.decode(slice))
      } catch {
        if (parse(slice.toString('utf8'))) return close(new ProtocolError('Invalid UTF-8 in protocol frame.'))
      }
      if (frame && options.onFrame(frame)) continue
      // A character takes at most four bytes; decoding no more keeps the rest of a long line from staying alive.
      options.onStray?.(record.toString('utf8', 0, Math.min(length, 4096)).slice(0, 1024))
    }
  }

  output.on('error', close).once('finish', onOutputEnd).once('close', onOutputEnd)
  input.on('error', close).once('end', onInputEnd).once('close', onInputEnd).on('data', onData)
  if (input.destroyed || input.readableEnded || !output.writable) {
    queueMicrotask(() => close(input.errored ?? output.errored ?? undefined))
  }

  return {
    write(frame, written) {
      if (closed) return
      output.write(`${JSON.stringify(frame)}\n`, (error) => {
        if (error) close(error)
        else if (!closed) written?.()
      })
    },
    close,
    get closed() {
      return closed
    },
  }
}

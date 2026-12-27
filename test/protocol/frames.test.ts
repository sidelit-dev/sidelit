// Line framing over a CLI's pipes: whole JSON objects per line, strays, bounded lines, written callbacks, one end.
import assert from 'node:assert/strict'
import { PassThrough, Writable } from 'node:stream'
import { test } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { type FramesOptions, openFrames, ProtocolError } from '../../sidelit/scripts/protocol/frames.ts'

// A connection that never ends would otherwise hold the whole run.
const bounded = { timeout: 5_000 }

type Seen = ['frame', Record<string, unknown>] | ['stray', string] | ['close', Error | undefined]

const line = (frame: object) => `${JSON.stringify(frame)}\n`

/**
 * Frames over the CLI's end of two in-memory pipes. `seen` is every handler call, in order. The CLI's stdin takes a
 * line only when take() is called; a PassThrough would decide that by itself.
 */
function open(options: Partial<FramesOptions> = {}) {
  const seen: Seen[] = []
  const closed = Promise.withResolvers<Error | undefined>()
  const input = new PassThrough()
  let written = ''
  let held: (error?: Error) => void = () => {}
  const output = new Writable({
    write(chunk, _encoding, done) {
      written += chunk
      held = done
    },
  })
  const frames = openFrames({
    input,
    output,
    maxFrameBytes: 1_000_000,
    onFrame(frame) {
      seen.push(['frame', frame])
      return true
    },
    onStray: (text) => void seen.push(['stray', text]),
    onClose(error) {
      seen.push(['close', error])
      closed.resolve(error)
    },
    ...options,
  })
  return {
    frames,
    input,
    output,
    seen,
    closed: closed.promise,
    written: () => written,
    take: (error?: Error) => held(error),
  }
}
type Cli = ReturnType<typeof open>

test('an object split across chunks reaches onFrame once, whole, after its newline', bounded, async () => {
  const cli = open()
  const frame = { method: 'text', params: { text: 'naïve café € 🚀' } }
  // One byte per chunk cuts through every multi-byte character.
  for (const byte of Buffer.from(JSON.stringify(frame))) {
    cli.input.write(Buffer.of(byte))
    await turn()
  }
  assert.deepEqual(cli.seen, [])
  cli.input.write('\n')
  await turn()
  assert.deepEqual(cli.seen, [['frame', frame]])
})

test('a line may end in \\r\\n', bounded, async () => {
  const cli = open()
  // A frame would parse with its \r as well; a stray line shows where the line ends.
  cli.input.write('Loading plugins...\r')
  await turn()
  cli.input.write(`\n${JSON.stringify({ method: 'ready' })}\r\n`)
  await turn()
  assert.deepEqual(cli.seen, [
    ['stray', 'Loading plugins...'],
    ['frame', { method: 'ready' }],
  ])
})

test('a line that is not a JSON object goes to onStray and reading goes on', bounded, async () => {
  const cli = open()
  const strays = ['Loading plugins...', '{"method":', '42', 'null', '"text"', '["a"]']
  cli.input.write(strays.map((text) => `${text}\n`).join('') + line({ method: 'ready' }))
  await turn()
  assert.deepEqual(cli.seen, [...strays.map((text) => ['stray', text]), ['frame', { method: 'ready' }]])
})

test('a line onFrame rejects goes to onStray, cut to its first 1024 characters', bounded, async () => {
  const cli = open({ onFrame: (frame) => frame.method === 'ours' })
  const theirs = JSON.stringify({ method: 'theirs', text: 'é'.repeat(2_000) })
  cli.input.write(`${theirs}\n${line({ method: 'ours' })}`)
  await turn()
  assert.deepEqual(cli.seen, [['stray', theirs.slice(0, 1024)]])
})

test('a stray line of several megabytes is reported cut to its first 1024 characters', bounded, async () => {
  const cli = open({ maxFrameBytes: 16 * 2 ** 20 })
  // Two bytes each: cut by bytes, the report would be half as long.
  const stray = `Loading ${'é'.repeat(3_000_000)}`
  cli.input.end(`${stray}\n`)
  await cli.closed
  assert.deepEqual(
    cli.seen.map(([what]) => what),
    ['stray', 'close'],
  )
  assert.deepEqual(cli.seen[0], ['stray', stray.slice(0, 1024)])
})

test('a line past maxFrameBytes ends the connection with ProtocolError before its newline', bounded, async () => {
  const cli = open({ maxFrameBytes: 100 })
  // Three bytes each: 40 of them are within the limit as characters and past it as bytes.
  cli.input.write('€'.repeat(20))
  await turn()
  assert.equal(cli.seen.length, 0)
  cli.input.write('€'.repeat(20))
  assert.ok((await cli.closed) instanceof ProtocolError)
  assert.equal(cli.seen.map(([what]) => what).join(), 'close')
  assert.equal(cli.frames.closed, true)
})

const endings: Record<string, (cli: Cli) => unknown> = {
  'the input ends': (cli) => cli.input.end(),
  'the input fails': (cli) => cli.input.destroy(new Error('EIO')),
  'the output closes': (cli) => cli.output.destroy(),
  'a write fails': async (cli) => {
    cli.frames.write({ method: 'initialized' })
    await turn()
    cli.take(new Error('EPIPE'))
  },
  'a line is too long': (cli) => cli.input.write('x'.repeat(100)),
  'the caller closes it': (cli) => cli.frames.close(),
}
for (const [how, end] of Object.entries(endings)) {
  test(`when ${how}, onClose runs once and nothing is delivered after it`, bounded, async () => {
    const cli = open({ maxFrameBytes: 100 })
    cli.input.write('{"partial":')
    await turn()
    await end(cli)
    await cli.closed
    // What the pipes of a dying CLI still do afterwards is neither delivered nor thrown, and the end is not repeated.
    if (cli.input.writable) cli.input.write(`true}\n${line({ method: 'late' })}late words\n`)
    cli.input.destroy(new Error('late'))
    cli.output.destroy(new Error('late'))
    cli.frames.close()
    await turn()
    assert.equal(cli.seen.map(([what]) => what).join(), 'close')
  })
}

test('when onFrame closes it, nothing behind that line in the same chunk is delivered', bounded, async () => {
  const cli = open({
    onFrame(frame) {
      cli.seen.push(['frame', frame])
      cli.frames.close()
      return true
    },
  })
  cli.input.write(`${line({ method: 'stop' })}${line({ method: 'late' })}late words\n`)
  await cli.closed
  await turn()
  assert.equal(cli.seen.map(([what]) => what).join(), 'frame,close')
})

test("write's callback runs once the pipe took the line, and a write after the end does nothing", bounded, async () => {
  const cli = open()
  const frame = { id: 1, method: 'initialize', params: { text: 'naïve' } }
  const calls: string[] = []
  cli.frames.write(frame, () => calls.push('written'))
  await turn()
  assert.equal(cli.written(), line(frame))
  assert.equal(calls.length, 0, 'the line was handed over, not yet taken')
  cli.take()
  await turn()
  assert.deepEqual(calls, ['written'])
  cli.frames.close()
  await cli.closed
  cli.frames.write({ id: 2, method: 'late' }, () => calls.push('late'))
  await turn()
  assert.deepEqual(calls, ['written'])
  assert.equal(cli.written(), line(frame))
})

test(
  'a JSON object line containing an invalid UTF-8 byte closes with ProtocolError without delivering a corrupted frame',
  bounded,
  async () => {
    const cli = open()
    cli.input.write(
      Buffer.concat([Buffer.from('{"method":"text","params":{"text":"bad '), Buffer.of(0xff), Buffer.from('"}}\n')]),
    )
    await turn()
    assert.equal(cli.frames.closed, true)
    const error = await cli.closed
    assert.ok(error instanceof ProtocolError, `expected ProtocolError, got ${String(error)}`)
    assert.deepEqual(
      cli.seen.map(([what]) => what),
      ['close'],
    )
  },
)

test(
  'a non-JSON stray line containing invalid UTF-8 bytes still invokes onStray without closing the stream',
  bounded,
  async () => {
    const cli = open()
    cli.input.write(Buffer.concat([Buffer.from('banner '), Buffer.of(0xff, 0xfe), Buffer.from(' noise\n')]))
    cli.input.write(line({ method: 'ready' }))
    await turn()
    assert.equal(cli.frames.closed, false)
    assert.equal(cli.seen.length, 2)
    assert.equal(cli.seen[0]?.[0], 'stray')
    assert.deepEqual(cli.seen[1], ['frame', { method: 'ready' }])
  },
)

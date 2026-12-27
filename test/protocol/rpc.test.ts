// JSON-RPC framing, request/reply correlation, server requests, and connection shutdown.
import assert from 'node:assert/strict'
import { PassThrough, Writable } from 'node:stream'
import { test } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { connect, type PeerOptions, ProtocolError, type Reply, RpcFailure } from '../../sidelit/scripts/protocol/rpc.ts'

type Frame = Record<string, unknown>

const line = (frame: Frame) => `${JSON.stringify(frame)}\n`

/**
 * A peer and the CLI's end of its pipes. `seen` is everything the peer reported, in order, and `payloads` what came
 * with each. With `hold` the pipe takes a frame only when take() is called; a PassThrough would decide that by itself.
 */
function open({ hold = false, ...options }: Partial<PeerOptions> & { hold?: boolean } = {}) {
  const seen: string[] = []
  const payloads: unknown[] = []
  const report = (what: string, payload?: unknown) => {
    seen.push(what)
    payloads.push(payload)
  }
  const closed = Promise.withResolvers<Error | undefined>()
  const input = new PassThrough()
  let written = ''
  let take = () => {}
  const output = new Writable({
    write(chunk, _encoding, done) {
      written += chunk
      if (hold) take = done
      else done()
    },
  })
  const peer = connect({
    input,
    output,
    jsonrpc: false,
    maxFrameBytes: 1_000_000,
    onNotification: (method, params) => report(method, params),
    onRequest: (id, method, params) => report(`request ${method}`, { id, params }),
    onStray: (text) => report('stray', text),
    onClose(error) {
      report('close')
      closed.resolve(error)
    },
    ...options,
  })
  // Only whole lines count as sent.
  const sent = (): Frame[] =>
    written
      .split('\n')
      .slice(0, -1)
      .map((text) => JSON.parse(text))
  return {
    peer,
    input,
    output,
    seen,
    payloads,
    sent,
    closed: closed.promise,
    take: () => take(),
    idOf: (method: string) => sent().find((frame) => frame.method === method)?.id,
    request(method: string) {
      const onWritten = () => report(`written ${method}`)
      const onReply = (reply: Reply) => report(`reply ${method}`, 'result' in reply ? reply.result : reply.error)
      peer.request(method, {}, { onWritten, onReply })
    },
    /** All frames in one chunk. */
    async arrive(...frames: Frame[]) {
      input.write(frames.map(line).join(''))
      await turn()
    },
  }
}

test('frames of one chunk are handled in wire order, before any promise continuation', async () => {
  const cli = open()
  const called = cli.peer.call('initialize').then((result) => cli.seen.push(`called ${result}`))
  cli.request('prompt')
  await turn()
  await cli.arrive(
    { id: cli.idOf('prompt'), result: 'second' },
    { method: 'early', params: {} },
    { id: cli.idOf('initialize'), result: 'first' },
    { id: 'r1', method: 'approve', params: {} },
    { method: 'late', params: {} },
  )
  await called
  assert.deepEqual(cli.seen, ['written prompt', 'reply prompt', 'early', 'request approve', 'late', 'called first'])
  assert.equal(cli.payloads[1], 'second')
})

test('onWritten runs when the pipe takes the frame, not when it is handed over', async () => {
  const cli = open({ hold: true })
  cli.request('prompt')
  await turn()
  assert.deepEqual(cli.seen, [])
  cli.take()
  assert.deepEqual(cli.seen, ['written prompt'])
})

test('a reply that overtakes the write callback still comes after onWritten, which runs once', async () => {
  const cli = open({ hold: true })
  cli.request('prompt')
  await turn()
  await cli.arrive({ id: cli.idOf('prompt'), result: {} })
  cli.take()
  await turn()
  assert.deepEqual(cli.seen, ['written prompt', 'reply prompt'])
})

test('a frame survives arriving one byte at a time, multi-byte characters included', async () => {
  const cli = open()
  const params = { text: 'naïve café € 🚀' }
  for (const byte of Buffer.from(line({ method: 'text', params }))) {
    cli.input.write(Buffer.of(byte))
    await turn()
  }
  assert.deepEqual(cli.payloads, [params])
})

test('a line ends at \\n or \\r\\n and at no other separator', async () => {
  const cli = open()
  const params = { text: 'one\u2028two' }
  cli.input.write(line({ method: 'a', params }).replace('\n', '\r\n') + line({ method: 'b', params }))
  await turn()
  assert.deepEqual(cli.seen, ['a', 'b'])
  assert.deepEqual(cli.payloads, [params, params])
})

test('a line that outgrows maxFrameBytes ends the connection without waiting for its end', async () => {
  const cli = open({ maxFrameBytes: 100 })
  // Three bytes each: 40 of them are within the limit as characters and past it as bytes.
  cli.input.write('€'.repeat(20))
  await turn()
  assert.deepEqual(cli.seen, [])
  cli.input.write('€'.repeat(20))
  assert.ok((await cli.closed) instanceof ProtocolError)
})

test('maxFrameBytes is per line: a burst of short frames passes, a long one among them ends it', async () => {
  const cli = open({ maxFrameBytes: 100 })
  const short = { method: 'short', params: {} }
  await cli.arrive(short, short, short, short)
  assert.deepEqual(cli.seen.splice(0), ['short', 'short', 'short', 'short'])
  await cli.arrive(short, { method: 'long', params: { text: 'x'.repeat(100) } }, short)
  assert.ok((await cli.closed) instanceof ProtocolError)
  assert.deepEqual(cli.seen, ['short', 'close'])
})

test('a JSON frame containing invalid UTF-8 closes with an Invalid UTF-8 ProtocolError', async () => {
  const cli = open()
  cli.input.write(
    Buffer.concat([Buffer.from('{"method":"text","params":{"data":"'), Buffer.from([0xff]), Buffer.from('"}}\n')]),
  )
  const error = await cli.closed
  assert.ok(error instanceof ProtocolError, `expected ProtocolError, got ${error}`)
  assert.match(error.message, /Invalid UTF-8/)
  assert.doesNotMatch(error.message, /RPC line exceeds/)
  assert.deepEqual(cli.seen, ['close'])
})

for (const jsonrpc of [true, false]) {
  test(`with jsonrpc: ${jsonrpc} all frames ${jsonrpc ? 'carry' : 'omit'} the version, and both kinds are read`, async () => {
    const cli = open({ jsonrpc })
    const error = { code: -32601, message: 'no such method' }
    cli.peer.notify('initialized', { a: 1 })
    cli.peer.call('prompt', { b: 2 })
    cli.peer.respond('r1', { c: 3 })
    cli.peer.fail('r2', error)
    await turn()
    const version = jsonrpc ? { jsonrpc: '2.0' } : {}
    assert.deepEqual(cli.sent(), [
      { ...version, method: 'initialized', params: { a: 1 } },
      { ...version, id: cli.idOf('prompt'), method: 'prompt', params: { b: 2 } },
      { ...version, id: 'r1', result: { c: 3 } },
      { ...version, id: 'r2', error },
    ])
    await cli.arrive({ jsonrpc: '2.0', method: 'with', params: {} }, { method: 'without', params: {} })
    assert.deepEqual(cli.seen, ['with', 'without'])
  })
}

test('an incoming request is answered under its id exactly as it came, string or number', async () => {
  const cli = open()
  const ids = [0, 7, '7']
  const params = { tool: 'shell' }
  await cli.arrive(...ids.map((id) => ({ id, method: 'approve', params })))
  const asked = ids.map((id) => ({ id, params }))
  assert.deepEqual(cli.payloads, asked)
  for (const id of ids) cli.peer.respond(id, null)
  await turn()
  const answered = ids.map((id) => ({ id, result: null }))
  assert.deepEqual(cli.sent(), answered)
})

test('an incoming request that uses the id of one of ours is not taken for its reply', async () => {
  const cli = open()
  cli.request('prompt')
  await turn()
  const id = cli.idOf('prompt')
  await cli.arrive({ id, method: 'approve', params: {} }, { id, result: {} })
  assert.deepEqual(cli.seen, ['written prompt', 'request approve', 'reply prompt'])
})

test('an error answer is a reply to request() and an RpcFailure from call()', async () => {
  const cli = open()
  const error = { code: -32000, message: 'over quota', data: { retry: false } }
  const rejected = assert.rejects(cli.peer.call('initialize'), (failure) => {
    assert.ok(failure instanceof RpcFailure)
    assert.deepEqual({ code: failure.code, message: failure.message, data: failure.data }, error)
    return true
  })
  cli.request('prompt')
  await turn()
  await cli.arrive({ id: cli.idOf('initialize'), error }, { id: cli.idOf('prompt'), error })
  await rejected
  assert.deepEqual(cli.payloads.at(-1), error)
})

test('a reply nobody is waiting for is ignored', async () => {
  const cli = open()
  cli.request('prompt')
  await turn()
  const reply = { id: cli.idOf('prompt'), result: {} }
  await cli.arrive({ id: 'nobody', result: {} }, reply, reply, { method: 'next', params: {} })
  assert.deepEqual(cli.seen, ['written prompt', 'reply prompt', 'next'])
})

test('a line that is not a frame goes to onStray and the connection goes on', async () => {
  const cli = open()
  const strays = ['Loading plugins...', '{"method":', '42', 'null', '["a"]', '{"level":"info"}', '{"method":5}']
  cli.input.write(`${strays.join('\n')}\n${line({ method: 'ready', params: {} })}`)
  await turn()
  assert.deepEqual(cli.payloads.slice(0, -1), strays)
  assert.deepEqual(cli.seen, [...strays.map(() => 'stray'), 'ready'])
})

test('a very long stray line is cut before it is reported', async () => {
  const cli = open({ maxFrameBytes: 2_000_000 })
  cli.input.write(`${'x'.repeat(1_000_000)}\n`)
  await turn()
  assert.deepEqual(cli.seen, ['stray'])
  assert.ok(String(cli.payloads[0]).length < 100_000)
})

const endings: Record<string, (cli: ReturnType<typeof open>) => void> = {
  'the input ends': (cli) => cli.input.end(),
  'the input fails': (cli) => cli.input.destroy(new Error('EIO')),
  'the output fails': (cli) => cli.output.destroy(new Error('EPIPE')),
  'a line is too long': (cli) => cli.input.write('x'.repeat(101)),
  'the caller closes it': (cli) => cli.peer.close(),
}
for (const [how, end] of Object.entries(endings)) {
  test(`when ${how}, calls reject, requests are dropped and onClose runs once`, async () => {
    const cli = open({ hold: true, maxFrameBytes: 100 })
    cli.request('prompt')
    const rejected = assert.rejects(cli.peer.call('initialize'), Error)
    await turn()
    end(cli)
    await rejected
    await cli.closed
    // What the pipes of a dying CLI still do afterwards must neither be reported nor crash the service.
    cli.take()
    cli.input.destroy(new Error('late'))
    cli.output.destroy(new Error('late'))
    cli.peer.close()
    await turn()
    assert.deepEqual(cli.seen, ['close'])
  })
}

test('close(error) gives that error to onClose and to pending calls', async () => {
  const cli = open()
  const gone = new Error('the process is gone')
  const rejected = assert.rejects(cli.peer.call('initialize'), (error) => error === gone)
  cli.peer.close(gone)
  await rejected
  assert.equal(await cli.closed, gone)
})

test('close(error) hands on that very error, even a ProtocolError or one called "Output closed"', async () => {
  for (const given of [new ProtocolError('RPC line exceeds 100 bytes'), new Error('Output closed')]) {
    const cli = open()
    const rejected = assert.rejects(cli.peer.call('initialize'), (error) => error === given)
    cli.peer.close(given)
    await rejected
    assert.equal(await cli.closed, given, given.message)
  }
})

test('onStray is looked up at each stray line, so replacing it after connect takes effect', async () => {
  const strays: string[] = []
  const input = new PassThrough()
  const options: PeerOptions = {
    input,
    output: new Writable({ write: (_chunk, _encoding, done) => done() }),
    jsonrpc: false,
    maxFrameBytes: 1_000_000,
    onNotification: () => {},
    onRequest: () => {},
    onStray: (text) => void strays.push(`first ${text}`),
    onClose: () => {},
  }
  const peer = connect(options)
  input.write('one\n')
  await turn()
  options.onStray = (text) => void strays.push(`second ${text}`)
  input.write('two\n')
  await turn()
  assert.deepEqual(strays, ['first one', 'second two'])
  peer.close()
})

test('what the CLI wrote before its output ended is delivered before onClose', async () => {
  const cli = open()
  cli.input.end(line({ method: 'last', params: {} }))
  await cli.closed
  assert.deepEqual(cli.seen, ['last', 'close'])
})

test('close() from a handler stops the frames behind it in the same chunk', async () => {
  const methods: string[] = []
  const cli = open({
    onNotification(method) {
      methods.push(method)
      cli.peer.close()
    },
  })
  await cli.arrive({ method: 'first', params: {} }, { method: 'second', params: {} })
  await cli.closed
  assert.deepEqual(methods, ['first'])
})

test('after the end nothing is delivered, writes do nothing and call() rejects', async () => {
  const cli = open()
  cli.peer.close()
  await cli.closed
  await cli.arrive({ method: 'late', params: {} }, { id: 'r1', method: 'approve', params: {} })
  cli.peer.notify('initialized', {})
  cli.request('prompt')
  cli.peer.respond('r1', {})
  cli.peer.fail('r1', { code: 1, message: 'no' })
  await assert.rejects(cli.peer.call('initialize'), Error)
  await turn()
  assert.deepEqual(cli.seen, ['close'])
  assert.deepEqual(cli.sent(), [])
})

test('a write that fails ends the connection, but not from inside the write call', async () => {
  const failing = new Writable({ write: (_chunk, _encoding, done) => done(new Error('EPIPE')) })
  const gone = new Writable().destroy()
  for (const output of [failing, gone]) {
    const cli = open({ output })
    cli.request('prompt')
    assert.deepEqual(cli.seen, [])
    await cli.closed
    assert.deepEqual(cli.seen, ['close'])
  }
})

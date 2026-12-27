// Loopback HTTP control channel between CLI and worker, plus worker liveness probing.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createServer as createHttpServer, request } from 'node:http'
import { type AddressInfo, createServer, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import {
  ControlError,
  type Controls,
  call,
  portRefused,
  type SendBody,
  type SendReply,
  serve,
  workerAlive,
} from '../../sidelit/scripts/host/control.ts'
import type { Meta } from '../../sidelit/scripts/host/store.ts'
import { deadPid } from '../helpers/cli.ts'

const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'sidelit-control-')))
process.env.SIDELIT_HOME = home
after(() => rm(home, { recursive: true, force: true }))

const sendBody: SendBody = { text: 'Review the diff.' }

test('requests without the matching Bearer token get 401 with code error and never reach controls', async (t) => {
  const { controls, calls } = stub()
  const server = await serve(controls)
  t.after(() => server.close())

  for (const authorization of [undefined, `Bearer ${'0'.repeat(32)}`, server.token, `Bearer ${server.token}x`]) {
    const { status, text } = await postSend(server.port, authorization)
    assert.equal(status, 401, String(authorization))
    assert.equal(JSON.parse(text).error?.code, 'error', String(authorization))
  }
  const stranger = meta({ port: server.port, token: randomBytes(16).toString('hex') })
  await assert.rejects(call(stranger, 'stop', {}), refused('error'))
  assert.deepEqual(calls, [])

  const reply = await call<SendReply>(meta({ port: server.port, token: server.token }), 'send', sendBody)
  assert.deepEqual(reply, { turn: 1 })
  assert.deepEqual(calls, [['send', sendBody]], 'with the right token the request succeeds')
})

test('POST /send rejects non-string model or effort with 400 usage without invoking controls.send', async (t) => {
  const { controls, calls } = stub()
  const server = await serve(controls)
  t.after(() => server.close())

  for (const body of [
    { text: 'Review.', model: 123 },
    { text: 'Review.', model: { name: 'gpt' } },
    { text: 'Review.', effort: 42 },
    { text: 'Review.', effort: { level: 'high' } },
  ]) {
    const { status, text } = await postControl(server.port, '/send', `Bearer ${server.token}`, body)
    assert.equal(status, 400, JSON.stringify(body))
    assert.equal(JSON.parse(text).error?.code, 'usage', JSON.stringify(body))
  }
  assert.deepEqual(calls, [])
})

test('POST /send rejects truncated JSON or empty body with 400 usage without invoking controls.send', async (t) => {
  const { controls, calls } = stub()
  const server = await serve(controls)
  t.after(() => server.close())

  for (const rawBody of ['{"text":', '']) {
    const { status, text } = await postRaw(server.port, '/send', `Bearer ${server.token}`, rawBody)
    assert.equal(status, 400, JSON.stringify(rawBody))
    assert.equal(JSON.parse(text).error?.code, 'usage', JSON.stringify(rawBody))
  }
  assert.deepEqual(calls, [])
})

test('POST /stop rejects non-integer ifIdleTurn with 400 usage without invoking controls.stop, and forwards valid values', async (t) => {
  const { controls, calls } = stub()
  const server = await serve(controls)
  t.after(() => server.close())

  for (const body of [{ ifIdleTurn: '0' }, { ifIdleTurn: 1.5 }, { ifIdleTurn: null }, { ifIdleTurn: true }]) {
    const { status, text } = await postControl(server.port, '/stop', `Bearer ${server.token}`, body)
    assert.equal(status, 400, JSON.stringify(body))
    assert.equal(JSON.parse(text).error?.code, 'usage', JSON.stringify(body))
  }
  assert.deepEqual(calls, [])

  const stopAny = await postControl(server.port, '/stop', `Bearer ${server.token}`, {})
  assert.equal(stopAny.status, 200)
  const stopTurn = await postControl(server.port, '/stop', `Bearer ${server.token}`, { ifIdleTurn: 1 })
  assert.equal(stopTurn.status, 200)
  assert.deepEqual(calls, [
    ['stop', undefined],
    ['stop', 1],
  ])
})

test('coded errors from controls preserve their code and message; uncoded errors become error', async (t) => {
  const busy = Object.assign(new Error('The session is running.'), { code: 'busy' })
  const { controls } = stub({
    send: () => Promise.reject(busy),
    stop: () => Promise.reject(new Error('Something broke.')),
  })
  const server = await serve(controls)
  t.after(() => server.close())
  const worker = meta({ port: server.port, token: server.token })

  await assert.rejects(call<SendReply>(worker, 'send', sendBody), refused('busy', busy.message))
  await assert.rejects(call(worker, 'stop', {}), refused('error', 'Something broke.'))
})

test('pre-connect refusal fails as unreachable and caches workerAlive as false', async (t) => {
  const server = await serve(stub().controls)
  const target = meta({ workerPid: process.pid, port: server.port, token: server.token })
  assert.equal(await workerAlive(target), true, 'warm cache while listening')

  server.close()
  await delayClose(server.port)
  t.after(() => server.close())

  await assert.rejects(call(target, 'send', sendBody), refused('unreachable'))
  assert.equal(await workerAlive(target), false, 'pre-connect refusal must cache workerAlive as false')
})

test('post-connect socket drop fails as error with unknown delivery without poisoning workerAlive', async (t) => {
  const server = createHttpServer((req) => {
    req.resume()
    req.on('end', () => req.socket.destroy())
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const { port } = server.address() as AddressInfo
  const target = meta({ workerPid: process.pid, port, token: randomBytes(16).toString('hex') })

  await assert.rejects(call(target, 'send', sendBody), refused('error', /delivery is unknown/i))
  assert.equal(await workerAlive(target), true, 'post-connect drop must not poison workerAlive')
  assert.equal(await workerAlive(target, true), true, 'fresh probe sees port still accepting connections')
})

test('workerAlive(meta, true) bypasses a cached result to reflect immediate port closure and reopening', async (t) => {
  const closingServer = createServer()
  closingServer.listen(0, '127.0.0.1')
  await once(closingServer, 'listening')
  const { port: closingPort } = closingServer.address() as AddressInfo
  const closingMeta = meta({ workerPid: process.pid, port: closingPort, token: randomBytes(16).toString('hex') })

  assert.equal(await workerAlive(closingMeta), true)
  closingServer.close()
  await once(closingServer, 'close')
  assert.equal(await workerAlive(closingMeta), true, 'cached probe still reports true within cache window')
  assert.equal(await workerAlive(closingMeta, true), false, 'fresh probe reflects immediate port closure')

  const reopenPort = await freePort()
  const reopenMeta = meta({ workerPid: process.pid, port: reopenPort, token: randomBytes(16).toString('hex') })
  assert.equal(await workerAlive(reopenMeta), false)

  const reopenedServer = createServer()
  reopenedServer.listen(reopenPort, '127.0.0.1')
  await once(reopenedServer, 'listening')
  t.after(async () => {
    reopenedServer.close()
    await once(reopenedServer, 'close')
  })

  assert.equal(await workerAlive(reopenMeta), false, 'cached probe still reports false within cache window')
  assert.equal(await workerAlive(reopenMeta, true), true, 'fresh probe reflects immediate port reopening')
})

test('a call that gets no response before timeoutMs rejects promptly as error without poisoning workerAlive', async (t) => {
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    server.close()
    await once(server, 'close')
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const silent = meta({ port: address.port, token: randomBytes(16).toString('hex') })

  const startedAt = performance.now()
  await assert.rejects(call(silent, 'send', sendBody, 150), refused('error'))
  const elapsed = performance.now() - startedAt
  assert.ok(elapsed < 2_000, `expected prompt timeout, took ${elapsed} ms`)
  assert.equal(await workerAlive(silent), true, 'timeout must not poison workerAlive to false')
})

test('workerAlive checks pid and port when running or idle, and allows a starting grace window without a pid', async (t) => {
  const server = await serve(stub().controls)
  t.after(() => server.close())
  const listening = { port: server.port, token: server.token }
  const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString()
  const starting = { status: 'starting', workerPid: null, port: null, token: null } as const

  assert.equal(await workerAlive(meta({ workerPid: deadPid(), ...listening })), false, 'a dead pid')
  const silent = { port: await freePort(), token: server.token }
  assert.equal(await workerAlive(meta({ workerPid: process.pid, ...silent })), false, 'a port that does not answer')
  assert.equal(
    await workerAlive(meta({ status: 'idle', workerPid: process.pid, ...silent })),
    false,
    'idle worker with a closed port',
  )
  assert.equal(await workerAlive(meta({ workerPid: process.pid, ...listening })), true, 'a live pid that listens')
  assert.equal(
    await workerAlive(meta({ status: 'idle', workerPid: process.pid, ...listening })),
    true,
    'idle worker with a live pid that listens',
  )
  assert.equal(await workerAlive(meta({ ...starting, updatedAt: ago(5) })), true, 'starting, 5 s ago')
  assert.equal(await workerAlive(meta({ ...starting, updatedAt: ago(80) })), false, 'starting, 80 s ago')
})

test('portRefused returns true for a closed loopback port and false for a listening loopback server', async (t) => {
  const server = await serve(stub().controls)
  t.after(() => server.close())
  const closed = await freePort()

  assert.equal(await portRefused(closed), true, 'closed loopback port')
  assert.equal(await portRefused(server.port), false, 'listening loopback server')
})

test('workerAlive treats a live pid whose port probe times out as alive rather than dead', async (t) => {
  t.mock.method(Socket.prototype, 'connect', function (this: Socket) {
    queueMicrotask(() => this.emit('timeout'))
    return this
  })
  const slow = meta({ workerPid: process.pid, port: 43_210, token: randomBytes(16).toString('hex') })
  assert.equal(await workerAlive(slow, true), true)
})

// ── Helpers ─────────────────────────────────────────────────────────────────

function stub(overrides: Partial<Controls> = {}) {
  const calls: unknown[][] = []
  const controls: Controls = {
    send: async (body) => {
      calls.push(['send', body])
      return { turn: 1 }
    },
    stop: async (ifIdleTurn) => {
      calls.push(['stop', ifIdleTurn])
    },
    ...overrides,
  }
  return { controls, calls }
}

function meta(fields: Partial<Meta>): Meta {
  const now = new Date().toISOString()
  return {
    v: 4,
    id: `test-${randomBytes(4).toString('hex')}`,
    agent: 'test',
    cwd: home,
    title: null,
    owner: null,
    nativeId: 'thread-1',
    model: 'model-1',
    effort: 'high',
    permission: 'readonly',
    status: 'running',
    turn: 1,
    lastTurn: { n: 1, startedAt: now, tools: 0 },
    stallAfterSec: null,
    cleanup: null,
    leftoverPid: null,
    createdAt: now,
    updatedAt: now,
    workerPid: process.pid,
    port: null,
    token: null,
    ...fields,
  }
}

function refused(code: string, message?: string | RegExp) {
  return (error: unknown) => {
    assert.ok(error instanceof ControlError, `not a ControlError: ${error}`)
    assert.equal(error.code, code)
    if (typeof message === 'string') assert.equal(error.message, message)
    else if (message) assert.match(error.message, message)
    return true
  }
}

async function delayClose(port: number): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!(await portRefused(port))) {
    if (Date.now() > deadline) assert.fail(`Port ${port} stayed open after server.close().`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function postRaw(port: number, path: string, authorization: string | undefined, rawBody: string) {
  const headers = { 'content-type': 'application/json', ...(authorization && { authorization }) }
  const options = { host: '127.0.0.1', port, path, method: 'POST', headers, agent: false }
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const sent = request(options, (response) => {
      let text = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => {
        text += chunk
      })
      response.on('end', () => resolve({ status: response.statusCode ?? 0, text }))
    })
    sent.on('error', reject)
    sent.end(rawBody)
  })
}

const postControl = (port: number, path: string, authorization?: string, body: unknown = {}) =>
  postRaw(port, path, authorization, JSON.stringify(body))

const postSend = (port: number, authorization?: string, body: unknown = sendBody) =>
  postControl(port, '/send', authorization, body)

async function freePort(): Promise<number> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  server.close()
  await once(server, 'close')
  return address.port
}

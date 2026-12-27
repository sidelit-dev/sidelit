// Loopback HTTP control channel between CLI and a session worker, plus worker liveness probing.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request, type ServerResponse } from 'node:http'
import { type AddressInfo, connect } from 'node:net'
import { json } from 'node:stream/consumers'
import { isPidAlive, type Meta } from './store.ts'

export type SendBody = { text: string; model?: string; effort?: string }
export type SendReply = { turn: number; unsent?: { kind?: string; detail?: string; dirty?: true } }
export interface Controls {
  send(body: SendBody): Promise<SendReply>
  stop(ifIdleTurn?: number): Promise<void>
}

export class ControlError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

const LOOPBACK = '127.0.0.1'
const CALL_MS = 100_000
const PROBE_MS = 1_000
const probes = new Map<string, { pid: number | null; port: number | null; at: number; alive: boolean }>()

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const validSend = (b: unknown): b is SendBody =>
  isObject(b) &&
  typeof b.text === 'string' &&
  (b.model === undefined || typeof b.model === 'string') &&
  (b.effort === undefined || typeof b.effort === 'string')
const validStop = (b: unknown): b is { ifIdleTurn?: number } =>
  isObject(b) && (b.ifIdleTurn === undefined || (typeof b.ifIdleTurn === 'number' && Number.isInteger(b.ifIdleTurn)))
const reply = (res: ServerResponse, status: number, body: unknown) =>
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))

export async function serve(controls: Controls): Promise<{ port: number; token: string; close(): void }> {
  const token = randomBytes(16).toString('hex')
  const expected = Buffer.from(`Bearer ${token}`)
  const server = createServer(async (req, res) => {
    const given = Buffer.from(req.headers.authorization ?? '')
    if (given.length !== expected.length || !timingSafeEqual(given, expected))
      return reply(res, 401, { error: { code: 'error', message: 'Control token mismatch.' } })
    let body: unknown
    try {
      body = await json(req)
    } catch {
      return reply(res, 400, { error: { code: 'usage', message: 'Invalid JSON request body.' } })
    }
    try {
      const route = `${req.method} ${req.url}`
      if (route === 'POST /send' && validSend(body)) {
        return reply(res, 200, await controls.send(body))
      }
      if (route === 'POST /stop' && validStop(body)) {
        await controls.stop(body.ifIdleTurn)
        return reply(res, 200, {})
      }
      reply(res, 400, { error: { code: 'usage', message: `Unsupported route ${route}.` } })
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code
      const message = err instanceof Error ? err.message : String(err)
      reply(res, typeof code === 'string' ? 409 : 500, {
        error: { code: typeof code === 'string' ? code : 'error', message },
      })
    }
  })
  await once(server.listen(0, LOOPBACK), 'listening')
  return { port: (server.address() as AddressInfo).port, token, close: () => server.close() }
}

function post(
  meta: Meta,
  route: string,
  body: unknown,
  timeoutMs: number,
): Promise<{ status?: number; data: unknown }> {
  const { port, token } = meta
  return new Promise((resolve, reject) => {
    const unreachable = (err: Error) => {
      probes.set(meta.id, { pid: meta.workerPid, port, at: Date.now(), alive: false })
      reject(new ControlError('unreachable', `The worker did not answer (${err.message}). Read the session.`))
    }
    const lost = (err: Error) => {
      probes.delete(meta.id)
      reject(
        new ControlError(
          'error',
          `Lost connection to the worker during ${route} (${err.message}); delivery is unknown. Read the session before retrying.`,
        ),
      )
    }
    if (port === null || token === null) return unreachable(new Error('no worker recorded'))
    let timedOut = false
    let connected = false
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
    const req = request(`http://${LOOPBACK}:${port}/${route}`, { method: 'POST', agent: false, headers })
    req.on('socket', (sock) =>
      sock.once('connect', () => {
        connected = true
      }),
    )
    const timer = setTimeout(() => {
      timedOut = true
      probes.delete(meta.id)
      req.destroy()
      reject(
        new ControlError('error', `The worker did not finish ${route} within ${timeoutMs / 1000}s. Read the session.`),
      )
    }, timeoutMs).unref()
    const clear = () => clearTimeout(timer)
    req.on('response', (res) =>
      json(res).then(
        (data) => {
          clear()
          resolve({ status: res.statusCode, data })
        },
        (err) => {
          clear()
          if (!timedOut) lost(err)
        },
      ),
    )
    req.on('error', (err) => {
      clear()
      if (!timedOut) (connected ? lost : unreachable)(err)
    })
    req.end(JSON.stringify(body))
  })
}

export async function call<T>(meta: Meta, route: 'send' | 'stop', body: unknown, timeoutMs = CALL_MS): Promise<T> {
  const { status, data } = await post(meta, route, body, timeoutMs)
  if (status === 200) {
    if (route === 'stop') probes.delete(meta.id)
    return data as T
  }
  const error = isObject(data) && isObject(data.error) ? data.error : {}
  const message = typeof error.message === 'string' ? error.message : `HTTP ${status} from the worker.`
  throw new ControlError(typeof error.code === 'string' ? error.code : 'error', message)
}

function probePort(port: number): Promise<'open' | 'refused' | 'other'> {
  return new Promise((resolve) => {
    const socket = connect({ host: LOOPBACK, port, timeout: PROBE_MS })
    const finish = (state: 'open' | 'refused' | 'other') => {
      socket.removeAllListeners()
      socket.on('error', () => {})
      socket.destroy()
      resolve(state)
    }
    socket.once('connect', () => finish('open'))
    socket.once('timeout', () => finish('other'))
    socket.once('error', (err: NodeJS.ErrnoException) => finish(err.code === 'ECONNREFUSED' ? 'refused' : 'other'))
  })
}

export const portRefused = async (port: number): Promise<boolean> => (await probePort(port)) === 'refused'

export async function workerAlive(meta: Meta, fresh = false): Promise<boolean> {
  const { id, workerPid: pid, port } = meta
  if (pid === null) return meta.status === 'starting' && Date.now() - Date.parse(meta.updatedAt) < 75_000
  if (port === null || !isPidAlive(pid)) return false
  if (!fresh) {
    const seen = probes.get(id)
    if (seen?.pid === pid && seen.port === port && Date.now() - seen.at < 10_000) return seen.alive
  }
  const state = await probePort(port)
  if (state === 'other') {
    probes.delete(id)
    return true
  }
  const alive = state === 'open'
  probes.set(id, { pid, port, at: Date.now(), alive })
  return alive
}

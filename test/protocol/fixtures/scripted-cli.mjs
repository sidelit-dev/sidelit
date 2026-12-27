// A stand-in for any vendor's CLI that speaks JSON lines. It knows no protocol: its first argument is a JSON file that
// says what to expect and what to write. The other arguments are only reported.
//
//   log      file that gets one JSON line for { args, cwd, env }, then one for every frame received
//   env      names of the variables to report. Never all of them: they hold the keys of whoever runs the tests.
//   jsonrpc  puts `jsonrpc: "2.0"` on every frame it writes
//   version  what it prints when it is started with --version
//   rules    [{ on, as, write, exit }], each used once: a frame goes to the first one left whose `on` it contains
//
// `write` is a list. An array of frames goes out in one chunk; a string among them is a line that is no frame, and
// { fill: n } a line of n bytes. A number is a pause in ms, without which two chunks may still arrive as one.
// "$id" stands for the id of the frame the rule took, "$name" for that of the rule with `as: name`: its `id`, else its
// `request_id`, else its `uuid`.
// A request that no rule expects is refused, so that the CLI under test does not wait for it: a JSON-RPC one by its
// method and id, a `control_request` by its request_id.
import { appendFileSync, readFileSync } from 'node:fs'
import { setTimeout as pause } from 'node:timers/promises'

const [scriptFile, ...args] = process.argv.slice(2)
const script = JSON.parse(readFileSync(scriptFile, 'utf8'))
const ids = new Map()

// What a failed test forgets must not stay on the machine. Not process.exit(): that hangs while a write is blocked.
setTimeout(() => process.kill(process.pid), 30_000)

const print = (text) => new Promise((done) => process.stdout.write(text, done))
const log = (entry) => appendFileSync(script.log, `${JSON.stringify(entry)}\n`)

const contains = (frame, part) =>
  typeof part === 'object' && part !== null
    ? typeof frame === 'object' && frame !== null && Object.keys(part).every((key) => contains(frame[key], part[key]))
    : frame === part

async function play({ write = [], exit }, id) {
  const line = (item) => {
    if (typeof item === 'string') return `${item}\n`
    if (item.fill) return `${'x'.repeat(item.fill)}\n`
    const frame = script.jsonrpc ? { jsonrpc: '2.0', ...item } : item
    return `${JSON.stringify(frame, (_, value) => (value === '$id' ? id : (ids.get(value) ?? value)))}\n`
  }
  for (const step of write) await (typeof step === 'number' ? pause(step) : print(step.map(line).join('')))
  if (exit !== undefined) process.exit(exit)
}

function receive(text) {
  const frame = JSON.parse(text)
  log(frame)
  const id = frame.id ?? frame.request_id ?? frame.uuid
  const index = script.rules.findIndex((rule) => contains(frame, rule.on))
  if (index >= 0) {
    const [rule] = script.rules.splice(index, 1)
    if (rule.as) ids.set(`$${rule.as}`, id)
    void play(rule, id)
  } else if (frame.method && 'id' in frame) {
    void play({ write: [[{ id: '$id', error: { code: -32601, message: 'Method not found' } }]] }, frame.id)
  } else if (frame.type === 'control_request') {
    const refusal = { type: 'control_response', response: { subtype: 'error', request_id: '$id', error: 'unexpected' } }
    void play({ write: [[refusal]] }, id)
  }
}

if (script.version && args.includes('--version')) {
  await print(`${script.version}\n`)
  process.exit(0)
}
log({ args, cwd: process.cwd(), env: Object.fromEntries(script.env.map((name) => [name, process.env[name]])) })

let rest = ''
process.stdin.setEncoding('utf8')
process.stdin.on('end', () => process.exit(0))
process.stdin.on('data', (chunk) => {
  const lines = (rest + chunk).split('\n')
  rest = lines.pop()
  lines.forEach(receive)
})

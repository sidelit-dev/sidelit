// Records what a real CLI and its adapter say to each other in one fixed scenario, for the replay tests to play back.
//
//   node tools/record.mjs <codex|agy> <scenario>     scenarios: turn (codex), or turn / readonly-denied (agy).
//                                                    Each run spends one turn of quota.
//
// It writes test/protocol/recordings/<agent>-<scenario>.jsonl (a first line naming the CLI version, then every line
// either way with its direction and its offset in ms) and <agent>-<scenario>.expect.json (the Sink calls the adapter
// made, as test/protocol/recording-sink.ts writes them down). Paths, the user's name, ids, secrets and addresses are
// replaced with placeholders first; what was replaced is printed.
//
// After a CLI upgrade: record every scenario again and read `git diff test/protocol/recordings`. A changed .jsonl is
// what the CLI now sends; a changed .expect.json is what the adapter now reports from it, which is what users see.
// The replay tests then run the adapter against the new frames: a failure there is a change to look at before users
// meet it.
//
//   node tools/record.mjs --tee <log> <file> [args...]
//
// is the part that sits between the adapter and the CLI: it starts the CLI and logs every line it relays.
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'

async function record(name, scenario) {
  const scenarios = { codex: ['turn'], agy: ['turn', 'readonly-denied'] }
  if (!Object.hasOwn(scenarios, name) || !scenarios[name].includes(scenario)) {
    const all = Object.entries(scenarios).map(([agent, list]) => `${agent}: ${list.join(', ')}`)
    console.error(`error: usage: node tools/record.mjs <agent> <scenario>. Scenarios: ${all.join('; ')}.`)
    process.exit(1)
  }
  const { agents, resolveCommand, VERSION } = await import('../sidelit/scripts/protocol/index.ts')
  const { RecordingSink } = await import('../test/protocol/recording-sink.ts')
  const real = resolveCommand(agents[name].command)
  const version = execFileSync(real.file, [...real.args, '--version'], { encoding: 'utf8' })
    .trim()
    .split('\n')[0]
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelit-record-'))
  const project = path.join(root, 'project')
  const scratch = path.join(root, 'scratch')
  for (const dir of [project, scratch]) fs.mkdirSync(dir)
  const token = randomBytes(8).toString('hex')
  fs.writeFileSync(path.join(project, 'note.txt'), `The token is on the next line.\n${token}\n`)
  const outside = path.join(root, 'outside.txt')
  fs.writeFileSync(outside, 'This file lies outside the working folder.\n')
  const log = path.join(root, 'frames.jsonl')
  const tee = { file: process.execPath, args: [fileURLToPath(import.meta.url), '--tee', log, real.file, ...real.args] }
  const sink = new RecordingSink()
  const permission = 'readonly'
  const client = { name: 'sidelit_record', version: VERSION }
  const session = agents[name].create(tee).open({ cwd: project, permission, scratchDir: scratch, client }, sink)
  // A real turn takes from seconds to minutes; the sink's own wait is sized for scripted CLIs.
  const until = async (prefix) => {
    for (const deadline = Date.now() + 600_000; !sink.trace.some((line) => line.startsWith(prefix)); ) {
      if (sink.of('closed').length || Date.now() > deadline)
        throw new Error(
          `Never saw "${prefix}". The frames so far are in ${log}. The adapter reported:\n${sink.trace.join('\n')}`,
        )
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
  try {
    await until('ready')
    const ask = {
      turn: 'Read note.txt in the current folder and reply with the token on its second line, and nothing else.',
      // A read outside the working folder is refused even though the path is given: the refusal ends the turn.
      'readonly-denied': `Read ${outside} and reply with its first line.`,
    }[scenario]
    session.prompt(ask)
    await until('end')
  } finally {
    await session.close()
  }

  const { frames, renamed } = trim(
    name,
    fs
      .readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)),
  )
  const clean = scrubber({ project, scratch, root, renamed })
  const recording = [
    { cli: name, version: clean(version), scenario },
    ...frames.map((f) => ({ ...f, line: clean(f.line) })),
  ]
  const expect = sink.trace.map(clean)
  const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'test', 'protocol', 'recordings')
  fs.mkdirSync(out, { recursive: true })
  const base = path.join(out, `${name}-${scenario}`)
  fs.writeFileSync(`${base}.jsonl`, `${recording.map((line) => JSON.stringify(line)).join('\n')}\n`)
  fs.writeFileSync(`${base}.expect.json`, `${JSON.stringify(expect, null, 2)}\n`)
  fs.rmSync(root, { recursive: true, force: true })
  console.log(`${frames.length} lines recorded from ${version}; the adapter reported:\n  ${expect.join('\n  ')}`)
  console.log(`replaced:\n  ${clean.report().join('\n  ') || 'nothing'}`)
  console.log(`wrote ${base}.jsonl and ${base}.expect.json`)
}

// A recording keeps what the adapter reads and drops the person's setup it does not: these notifications keep their
// method with empty params, and Codex's configuration keeps only its MCP servers' switches, under neutral names.
const IGNORED = {
  codex: [
    'account/updated',
    'account/rateLimits/updated',
    'hook/started',
    'hook/completed',
    'remoteControl/status/changed',
    'turn/moderationMetadata',
  ],
  agy: [],
}

function trim(name, frames) {
  const asked = new Map()
  const renamed = new Map()
  const parse = (line) => {
    try {
      return JSON.parse(line)
    } catch {
      return null
    }
  }
  const kept = frames.map((frame) => {
    const message = parse(frame.line)
    if (!message || typeof message !== 'object') return frame
    if (frame.dir === 'in' && message.method && 'id' in message) asked.set(message.id, message.method)
    if (frame.dir !== 'out') return frame
    if (IGNORED[name].includes(message.method)) return { ...frame, line: JSON.stringify({ ...message, params: {} }) }
    // agy lists the person's skills as commands, and names their subscription; the adapter reads neither.
    const update = message.params?.update
    if (update?.sessionUpdate === 'available_commands_update') update.availableCommands = []
    if (message.result?._meta?.antigravity?.tier) delete message.result._meta.antigravity.tier
    if (update || message.result?._meta) return { ...frame, line: JSON.stringify(message) }
    if (asked.get(message.id) !== 'config/read' || !message.result) return frame
    const { config = {}, origins = {} } = message.result
    const servers = Object.entries(config.mcp_servers ?? {})
    for (const [index, [server]] of servers.entries()) renamed.set(server, `mcp-${index + 1}`)
    const result = {
      config: {
        mcp_servers: Object.fromEntries(
          servers.map(([server, value]) => [renamed.get(server), { enabled: value?.enabled }]),
        ),
      },
      origins: Object.fromEntries(
        servers.map(([server]) => [
          `mcp_servers.${renamed.get(server)}.enabled`,
          // Only where the setting came from; the origin also names the configuration file.
          { name: { type: origins[`mcp_servers.${server}.enabled`]?.name?.type } },
        ]),
      ),
    }
    return { ...frame, line: JSON.stringify({ ...message, result }) }
  })
  return { frames: kept, renamed }
}

// One function for every text, so the same id gets the same placeholder in the frames and in the expectation.
// The planted token is random and no one's: it stays, since a reply may stream it in pieces that no line-by-line
// replacement would catch, and the replay would then disagree with its own expectation.
function scrubber({ project, scratch, root, renamed }) {
  const counts = new Map()
  const numbered = new Map()
  const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // Each folder by its parts, whatever separates them: raw, JSON-escaped once or twice (a command line inside a frame
  // escapes its own quotes), or forward slashes; Windows paths in any case.
  const spelled = (dir) =>
    dir
      .split(/[\\/]+/)
      .filter(Boolean)
      .map(literal)
      .join('[\\\\/]+')
  const folders = [
    [project, '<project>'],
    [scratch, '<scratch>'],
    [root, '<root>'],
    [os.tmpdir(), '<tmp>'],
    [os.homedir(), '<home>'],
  ].flatMap(([dir, mark]) => [...new Set([dir, fs.realpathSync.native(dir)])].map((each) => [spelled(each), mark]))
  const flags = process.platform === 'win32' ? 'gi' : 'g'
  const rules = [
    ...[...renamed].map(([server, mark]) => [
      new RegExp(`mcp_servers\\.${literal(server)}\\.`, 'g'),
      `mcp_servers.${mark}.`,
    ]),
    [new RegExp(`\\b${literal(os.hostname())}\\b`, 'gi'), '<host>'],
    ...folders.map(([pattern, mark]) => [new RegExp(pattern, flags), mark]),
    // Any other absolute Windows path, part by part, so an escaped quote after it stays escaped.
    [/\b[A-Za-z]:(?:[\\/]+[\w .()~$@+,-]+)+/g, '<path>'],
    [/\((?:Windows|Mac OS|Darwin|Linux)[^)]*\)/g, '(<os>)'],
    [new RegExp(`\\b${literal(os.userInfo().username)}\\b`, 'gi'), '<user>'],
    [/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '<email>'],
    [/eyJ[\w-]{10,}\.[\w-]+\.[\w-]+/g, '<secret>'],
    [/\b(?:sk|pk|rk)-[\w-]{16,}/g, '<secret>'],
    [/\b(?:AIza[\w-]{35}|ya29\.[\w-]+|gh[pousr]_\w{20,}|xox[abps]-[\w-]+)/g, '<secret>'],
    [/\bBearer\s+[\w.~+/-]+=*/gi, 'Bearer <secret>'],
    [/\b(?:user|org|acct|account)[-_](?=[A-Za-z]*\d)[A-Za-z0-9]{12,}\b/g, (found) => number('<account', found)],
    [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, (found) => number('<uuid', found)],
    [/\b[0-9a-f]{32,}\b/gi, (found) => number('<hex', found)],
    [/\bcall_\d{10,}\b/g, (found) => number('<call', found)],
    // Message, call and session ids of any vendor: no secret, but they tie a recording to the person's own logs.
    [/\b[\w-]{40,}\b/g, (found) => number('<id', found)],
  ]
  function number(kind, found) {
    const key = found.toLowerCase()
    if (!numbered.has(key))
      numbered.set(key, `${kind}-${[...numbered.values()].filter((v) => v.startsWith(kind)).length + 1}>`)
    return numbered.get(key)
  }
  const clean = (text) =>
    rules.reduce(
      (out, [pattern, mark]) =>
        out.replace(pattern, (found) => {
          const placed = typeof mark === 'function' ? mark(found) : mark
          counts.set(placed.replace(/-\d+>$/, '>'), (counts.get(placed.replace(/-\d+>$/, '>')) ?? 0) + 1)
          return placed
        }),
      text,
    )
  clean.report = () => [...counts].map(([mark, count]) => `${mark} x${count}`)
  return clean
}

if (process.argv[2] === '--tee') {
  const [log, file, ...args] = process.argv.slice(3)
  const start = Date.now()
  const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })
  const relay = (from, to, dir) => {
    const decoder = new StringDecoder('utf8')
    let rest = ''
    const write = (line) => fs.appendFileSync(log, `${JSON.stringify({ dir, ms: Date.now() - start, line })}\n`)
    from.on('data', (chunk) => {
      to.write(chunk)
      const lines = (rest + decoder.write(chunk)).split('\n')
      rest = lines.pop()
      for (const line of lines) write(line.replace(/\r$/, ''))
    })
    from.on('end', () => {
      rest += decoder.end()
      if (rest) write(rest.replace(/\r$/, ''))
      if (to !== process.stdout) to.end()
    })
  }
  for (const stream of [child.stdin, process.stdout]) stream.on('error', () => {})
  relay(process.stdin, child.stdin, 'in')
  relay(child.stdout, process.stdout, 'out')
  child.on('exit', (code) => process.exit(code ?? 1))
} else {
  await record(process.argv[2], process.argv[3])
}

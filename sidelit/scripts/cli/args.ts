// Command-line argument parsing, usage specifications, prompt reading, and integer validation for sidelit.mjs.
import fs from 'node:fs'
import { AGENTS } from '../host/config.ts'
import { fail } from './output.ts'

export type Args = {
  name: string
  values: Record<string, string>
  multi?: Record<string, string[]>
  flags: Set<string>
  args: string[]
  topic?: string
}

export const PROMPT = '--prompt <text>, --prompt-file <path> or --prompt - (stdin)'
export const USAGE: Record<string, string> = {
  start: `start --agent <${AGENTS.join('|')}> [--permission write|readonly] [--model <m>] [--effort <e>] [--cwd <dir>] [--add-dir <dir>]... [--title <t>] [--resume <nativeId>] <prompt>`,
  send: 'send <id> [--model <m>] [--effort <e>] <prompt>',
  wait: 'wait [<id>...] [--any] [--timeout <seconds>]',
  read: 'read <id> [--full] [--events [--since <seq>]] | read <id>... --turns',
  stop: 'stop <id>...',
  list: 'list [--all] [--limit <n>]',
  quota: 'quota [<agent>...]',
  models: 'models [<agent>...]',
  doctor: 'doctor',
  clean: 'clean [--days <n>] [--dry-run]',
  version: 'version',
  help: 'help',
}
const ANY = Number.POSITIVE_INFINITY
const SPEC: Record<string, [options: string, min: number, max: number]> = {
  start: ['agent= model= effort= permission= cwd= add-dir+ title= resume= prompt= prompt-file=', 0, 0],
  send: ['model= effort= prompt= prompt-file=', 1, 1],
  wait: ['timeout= any', 0, ANY],
  read: ['since= full events turns', 1, ANY],
  stop: ['', 1, ANY],
  list: ['limit= all', 0, 0],
  quota: ['', 0, ANY],
  models: ['', 0, ANY],
  doctor: ['', 0, 0],
  clean: ['days= dry-run', 0, 0],
  version: ['', 0, 0],
  help: ['', 0, 0],
}

export function parse(argv: string[]): Args {
  let idx = 0
  const flags = new Set<string>()
  while (argv[idx] === '--json') {
    flags.add('json')
    idx++
  }
  const [rawName = '', ...rest] = argv.slice(idx)
  const name =
    rawName === '--help' || rawName === '-h'
      ? 'help'
      : rawName === '--version' || rawName === '-v'
        ? 'version'
        : rawName
  const spec = Object.hasOwn(SPEC, name) ? SPEC[name] : undefined
  const [list, min, max] = spec ?? fail('usage', rawName ? `There is no command "${rawName}".` : 'Name a command.')
  const options = list.split(' ')
  const values: Record<string, string> = {}
  const multi: Record<string, string[]> = {}
  const args: string[] = []
  let wantHelp = false
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i] as string
    const eq = token.indexOf('=')
    const key = token.slice(2, eq === -1 ? undefined : eq)
    if (token === '-h' || token === '--help') {
      if (name !== 'help') wantHelp = true
    } else if (!token.startsWith('--')) args.push(token)
    else if (key && (options.includes(`${key}=`) || options.includes(`${key}+`))) {
      const value = eq === -1 ? rest[++i] : token.slice(eq + 1)
      if (!value || (eq === -1 && value.startsWith('--'))) fail('usage', `--${key} needs a value.`)
      if (options.includes(`${key}+`)) {
        const list = multi[key] ?? []
        list.push(value)
        multi[key] = list
      } else values[key] = value
    } else if (key === 'json' || (key && options.includes(key))) {
      if (eq !== -1) fail('usage', `--${key} takes no value.`)
      flags.add(key)
    } else fail('usage', `"${name}" has no option --${key}. Usage: sidelit.mjs ${USAGE[name]}`)
  }
  if (wantHelp) return { name: 'help', values: {}, flags, args: [], topic: name }
  const wrong = args.length < min ? 'Missing' : args.length > max ? 'Unexpected' : ''
  if (wrong) fail('usage', `${wrong} arguments. Usage: sidelit.mjs ${USAGE[name]}`)
  return { name, values, ...(Object.keys(multi).length && { multi }), flags, args }
}

export function readPrompt({ values }: Args): string {
  const { prompt, 'prompt-file': file } = values
  if ((prompt === undefined) === (file === undefined)) fail('usage', `Give the prompt with exactly one of ${PROMPT}.`)
  let text: string
  if (file !== undefined || prompt === '-') {
    let buf: Buffer
    try {
      buf = fs.readFileSync(file ?? 0)
    } catch (err) {
      fail('usage', `Could not read the prompt: ${(err as Error).message}.`)
    }
    if ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))
      fail('usage', 'Could not read the prompt: UTF-16 encoding is not supported; use UTF-8.')
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^\uFEFF/, '')
    } catch {
      fail('usage', 'Could not read the prompt: invalid UTF-8 encoding.')
    }
  } else {
    text = String(prompt).replace(/^\uFEFF/, '')
  }
  if (!text.trim()) fail('usage', 'The prompt is empty.')
  return text
}

export function int(raw: string | undefined, name: string, min: number, max = ANY): number | undefined {
  const n = raw === undefined ? undefined : raw.trim() === '' ? Number.NaN : Number(raw)
  if (n !== undefined && !(Number.isInteger(n) && n >= min && n <= max))
    fail('usage', `--${name} takes a whole number from ${min}${max < ANY ? ` to ${max}` : ' up'}.`)
  return n
}

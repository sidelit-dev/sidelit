#!/usr/bin/env node
// Forwards sidelit.mjs commands from Windows into a named WSL distro with clean Linux PATH and self-routing next: hints.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'

const SELF = fileURLToPath(new URL(import.meta.url)).replaceAll('\\', '/')
const QUOTED_SELF = SELF.includes('$') && !SELF.includes("'") ? `'${SELF}'` : `"${SELF}"`
const SIDELIT = fileURLToPath(new URL('./sidelit.mjs', import.meta.url))
const WSL = process.env.SIDELIT_WSL_BIN || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe')

// Strip Windows /mnt/* PATH entries to prevent cross-OS shim crossover, keep Linux Node >= 24.3 (falling back to highest NVM semver), then exec sidelit.mjs.
const BOOTSTRAP = [
  'clean=""',
  'set -f; IFS=:',
  'for d in $PATH; do case "$d" in /mnt/*|"") ;; *) if [ -n "$clean" ]; then clean="$clean:$d"; else clean="$d"; fi ;; esac; done',
  'unset IFS; set +f',
  'export PATH="$HOME/.local/bin:$clean"',
  'if ! node -e \'const [M,m=0]=process.versions.node.split(".").map(Number);process.exit(M>24||(M===24&&m>=3)?0:1)\' >/dev/null 2>&1; then',
  '  best=$(for b in "$HOME"/.nvm/versions/node/v*/bin; do [ -x "$b/node" ] && printf "%s\\n" "$b"; done | sort -V | tail -n 1)',
  '  [ -n "$best" ] && export PATH="$best:$PATH"',
  'fi',
  'p=$(wslpath -u "$1") || exit 1; c="$2"; shift 2',
  'if [ -n "$c" ]; then',
  '  case "$c" in /*) d="$c" ;; \\\\\\\\*) d="" ;; *) d=$(wslpath -u "$c" 2>/dev/null) || d="" ;; esac',
  '  if [ -z "$d" ] || ! cd "$d" 2>/dev/null; then',
  '    exec node -e \'const [c,...a]=process.argv.slice(1),m="--cwd "+c+" is not an existing directory in WSL.",n=(process.env.SIDELIT_COMMAND||"sidelit")+" help";if(a.includes("--json"))process.stdout.write(JSON.stringify({ok:false,error:{code:"usage",message:m,next:n}})+"\\n");else{process.stdout.write("next: "+n+"\\n");process.stderr.write("error: usage: "+m+"\\n")}process.exit(1)\' -- "$c" "$@"',
  '  fi',
  'fi',
  'args=(); skip=0',
  'while [ $# -gt 0 ]; do',
  '  a="$1"; shift',
  '  if [ "$skip" -eq 1 ]; then args+=("$a"); skip=0; continue; fi',
  '  case "$a" in',
  '    --add-dir)',
  '      if [ $# -gt 0 ]; then',
  '        v="$1"; shift',
  '        case "$v" in /*) ad="$v" ;; \\\\\\\\*) ad="$v" ;; *) ad=$(wslpath -u "$v" 2>/dev/null) || ad="$v" ;; esac',
  '        args+=(--add-dir "$ad")',
  '      else',
  '        args+=("$a")',
  '      fi ;;',
  '    --add-dir=*)',
  `      v="\${a#--add-dir=}"`,
  '      case "$v" in /*) ad="$v" ;; \\\\\\\\*) ad="$v" ;; *) ad=$(wslpath -u "$v" 2>/dev/null) || ad="$v" ;; esac',
  '      args+=("--add-dir=$ad") ;;',
  '    --agent|--model|--effort|--permission|--cwd|--title|--resume|--prompt|--prompt-file|--timeout|--since|--limit|--days)',
  '      args+=("$a"); skip=1 ;;',
  '    *) args+=("$a") ;;',
  '  esac',
  'done',
  `exec node "$p" "\${args[@]}"`,
].join('\n')

function fail(message, json) {
  const next = `node ${QUOTED_SELF} <distro> help`
  if (json) process.stdout.write(`${JSON.stringify({ ok: false, error: { code: 'usage', message, next } })}\n`)
  else {
    process.stdout.write(`next: ${next}\n`)
    process.stderr.write(`error: usage: ${message}\n`)
  }
  process.exit(1)
}

const HELP_FLAGS = new Set(['--help', '-h'])
const FORWARD_FLAGS = new Set(['--help', '-h', '--version', '-v'])
const raw = process.argv.slice(2)
const json = raw.includes('--json')
if (raw.some((t) => HELP_FLAGS.has(t)) && raw.every((t) => HELP_FLAGS.has(t) || t === '--json')) {
  const usage = '<distro> <command> [args...]'
  const next = `node ${QUOTED_SELF} <distro> help`
  const text = json
    ? JSON.stringify({ ok: true, result: { usage: [usage], next } })
    : `node ${QUOTED_SELF} ${usage}\nnext: ${next}`
  process.stdout.write(`${text}\n`)
  process.exit(0)
}
if (process.platform !== 'win32' && !process.env.SIDELIT_WSL_BIN)
  fail('wsl.mjs runs on Windows to forward commands into a WSL distribution.', json)

const [distro = '', ...rest] = raw
const firstCmd = rest.find((t) => t !== '--json')
const okFirst =
  firstCmd !== undefined &&
  (!rest[0].startsWith('-') || rest[0] === '--json' || FORWARD_FLAGS.has(rest[0])) &&
  (!firstCmd.startsWith('-') || FORWARD_FLAGS.has(firstCmd))
if (!distro || distro.startsWith('-') || !okFirst) fail(`Usage: node ${QUOTED_SELF} <distro> <command> [args...]`, json)

let cd
let promptFile
let promptBytes
let hasPrompt = false
let hasPromptFile = false
let subHelp = false
const VALUE_FLAGS = new Set([
  '--agent',
  '--model',
  '--effort',
  '--permission',
  '--cwd',
  '--add-dir',
  '--title',
  '--resume',
  '--prompt',
  '--prompt-file',
  '--timeout',
  '--since',
  '--limit',
  '--days',
])
const forwarded = []
for (let i = 0; i < rest.length; i++) {
  const token = rest[i]
  const eq = token.indexOf('=')
  const flag = eq === -1 ? token : token.slice(0, eq)
  if (HELP_FLAGS.has(token)) {
    subHelp = true
    forwarded.push(token)
    continue
  }
  if (flag === '--prompt') {
    hasPrompt = true
    if (hasPromptFile) fail('Give the prompt with only one of --prompt or --prompt-file.', json)
  }
  if (flag === '--cwd' || flag === '--add-dir' || flag === '--prompt-file') {
    const value = eq === -1 ? rest[++i] : token.slice(eq + 1)
    if (!value || (eq === -1 && value.startsWith('--'))) fail(`${flag} needs a value.`, json)
    if (flag === '--cwd') cd = !path.win32.isAbsolute(value) && !value.startsWith('/') ? path.resolve(value) : value
    else if (flag === '--add-dir') {
      const dir = !path.win32.isAbsolute(value) && !value.startsWith('/') ? path.resolve(value) : value
      forwarded.push('--add-dir', dir)
    } else {
      if (hasPrompt || hasPromptFile) fail('Give the prompt with only one of --prompt or --prompt-file.', json)
      hasPromptFile = true
      promptFile = value
      forwarded.push('--prompt', '-')
    }
    continue
  }
  forwarded.push(token)
  if (eq === -1 && VALUE_FLAGS.has(flag) && i + 1 < rest.length && !rest[i + 1].startsWith('--')) {
    forwarded.push(rest[++i])
  }
}
if (!subHelp && promptFile !== undefined) {
  try {
    promptBytes = fs.readFileSync(promptFile)
  } catch (err) {
    fail(`Could not read ${promptFile}: ${err instanceof Error ? err.message : String(err)}`, json)
  }
}
const wslArgs = [
  '-d',
  distro,
  '--exec',
  'bash',
  '-lc',
  BOOTSTRAP,
  'sidelit',
  SIDELIT,
  subHelp ? '' : (cd ?? ''),
  ...forwarded,
]
// Without these the Linux side cannot tell which conversation owns the session it starts.
const COORDINATOR_MARKERS = [
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_AGENT',
  'CODEX_THREAD_ID',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDECODE',
]
const wslEnv = [
  'SIDELIT_COMMAND/u',
  'SIDELIT_KEEP_ALIVE/u',
  ...['SIDELIT_SESSION', ...COORDINATOR_MARKERS].filter((name) => process.env[name]).map((name) => `${name}/u`),
].join(':')
const distroArg = /^[^\s"'`$&|;<>()]+$/.test(distro)
  ? distro
  : /[$`]/.test(distro) && !/['\r\n]/.test(distro)
    ? `'${distro}'`
    : JSON.stringify(distro)
const env = {
  ...process.env,
  SIDELIT_COMMAND: `node ${QUOTED_SELF} ${distroArg}`,
  SIDELIT_KEEP_ALIVE: '1',
  WSLENV: wslEnv,
}

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

function parseJsonLine(text) {
  if (!text.startsWith('{') || text.includes('\n')) return undefined
  try {
    const parsed = JSON.parse(text)
    return isPlainObject(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

const child = spawn(WSL, wslArgs, {
  stdio: [promptBytes !== undefined ? 'pipe' : 'inherit', json ? 'pipe' : 'inherit', json ? 'pipe' : 'inherit'],
  windowsHide: true,
  env,
})
child.on('error', (err) => fail(`Could not launch WSL (${WSL}): ${err.message}`, json))
if (promptBytes !== undefined && child.stdin) {
  child.stdin.on('error', () => {})
  child.stdin.end(promptBytes)
}
if (!json) {
  child.on('close', (code, signal) => {
    process.exit(code ?? (signal ? 1 : 0))
  })
} else {
  const outChunks = []
  const errChunks = []
  const outDec = new StringDecoder('utf8')
  const errDec = new StringDecoder('utf8')
  let outBuf = ''
  let errBuf = ''
  let emitted = false
  const flushErr = () => {
    for (let nl = errBuf.indexOf('\n'); nl !== -1; nl = errBuf.indexOf('\n')) {
      const line = errBuf.slice(0, nl).trim()
      errBuf = errBuf.slice(nl + 1)
      if (parseJsonLine(line)?.keepalive === true) process.stderr.write(`${line}\n`)
    }
  }
  const emitJsonLine = (rawLine) => {
    const first = rawLine.trim()
    const parsed = parseJsonLine(first)
    const valid =
      (parsed?.ok === true && isPlainObject(parsed.result) && typeof parsed.result.next === 'string') ||
      (parsed?.ok === false &&
        isPlainObject(parsed.error) &&
        typeof parsed.error.code === 'string' &&
        typeof parsed.error.message === 'string' &&
        typeof parsed.error.next === 'string')
    if (!valid) return false
    emitted = true
    process.stdout.write(`${first}\n`)
    return true
  }
  child.stdout?.on('data', (chunk) => {
    outChunks.push(chunk)
    if (emitted) return
    outBuf += outDec.write(chunk)
    for (let nl = outBuf.indexOf('\n'); nl !== -1; nl = outBuf.indexOf('\n')) {
      const first = outBuf.slice(0, nl)
      outBuf = outBuf.slice(nl + 1)
      if (emitJsonLine(first)) break
    }
  })
  child.stderr?.on('data', (chunk) => {
    errChunks.push(chunk)
    errBuf += errDec.write(chunk)
    flushErr()
  })
  child.on('close', (code, signal) => {
    errBuf += errDec.end()
    flushErr()
    const tailErr = errBuf.trim()
    if (tailErr && parseJsonLine(tailErr)?.keepalive === true) process.stderr.write(`${tailErr}\n`)
    if (emitted) process.exit(code ?? (signal ? 1 : 0))
    outBuf += outDec.end()
    for (const line of outBuf.split('\n')) {
      if (emitJsonLine(line)) process.exit(code ?? (signal ? 1 : 0))
    }
    const decode = (chunks) => {
      const buf = Buffer.concat(chunks)
      return (buf.includes(0) ? buf.toString('utf16le') : buf.toString('utf8'))
        .replaceAll('\0', '')
        .replace(/\p{Cc}+/gu, ' ')
        .trim()
    }
    const cleaned = [decode(outChunks), decode(errChunks)].filter(Boolean).join(' ')
    const message = cleaned || `WSL exited with ${signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`}.`
    const error = { code: 'config', message, next: `${env.SIDELIT_COMMAND} help` }
    process.stdout.write(`${JSON.stringify({ ok: false, error })}\n`)
    process.exit(1)
  })
}

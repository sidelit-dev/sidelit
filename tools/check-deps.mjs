// Fails when a file in the skill is unregistered, imports disallowed modules, names a vendor outside allowed places,
// or lacks a header comment.
import fs from 'node:fs'
import path from 'node:path'

const ROOT = 'sidelit/scripts'

const ADAPTER = ['protocol/types', 'protocol/json', 'protocol/rpc', 'protocol/spawn']
const VENDORS = [
  'protocol/adapters/codex',
  'protocol/adapters/agy',
  'protocol/adapters/claude',
  'protocol/adapters/quota',
  'protocol/adapters/models',
]
const READS = ['host/store', 'host/control']

const ALLOWED = {
  'protocol/types': [],
  'protocol/json': [],
  'protocol/frames': [],
  'protocol/rpc': ['protocol/frames'],
  'protocol/spawn': ['protocol/types'],
  'protocol/adapters/codex': ADAPTER,
  'protocol/adapters/acp': ADAPTER,
  'protocol/adapters/agy': [...ADAPTER, 'protocol/adapters/acp'],
  'protocol/adapters/claude-auth': ['protocol/json'],
  'protocol/adapters/claude': [
    'protocol/types',
    'protocol/json',
    'protocol/frames',
    'protocol/spawn',
    'protocol/adapters/claude-auth',
  ],
  'protocol/adapters/probe': ['protocol/types', 'protocol/frames', 'protocol/rpc', 'protocol/spawn'],
  'protocol/adapters/quota': [
    'protocol/types',
    'protocol/json',
    'protocol/spawn',
    'protocol/adapters/claude-auth',
    'protocol/adapters/codex',
    'protocol/adapters/probe',
  ],
  'protocol/adapters/models': [
    'protocol/types',
    'protocol/json',
    'protocol/rpc',
    'protocol/spawn',
    'protocol/adapters/claude-auth',
    'protocol/adapters/codex',
    'protocol/adapters/probe',
  ],
  'protocol/index': ['protocol/types', 'protocol/spawn', ...VENDORS],
  'host/store': ['protocol/index'],
  'host/view': ['host/store'],
  'host/config': ['protocol/index', 'host/store'],
  'host/coordinator': ['protocol/index'],
  'host/control': ['host/store'],
  'host/session': ['protocol/index', 'host/store', 'host/control'],
  'host/worker': ['protocol/index', 'host/session', 'host/control', 'host/store', 'host/coordinator'],
  'host/doctor': ['protocol/index', 'host/store', 'host/config'],
  'host/clean': ['host/store', 'host/control'],
  'host/probes': ['protocol/index', 'host/config'],
  'cli/args': ['cli/output', 'host/config'],
  'cli/launch': ['host/store'],
  'cli/output': ['host/store', 'host/view'],
  'cli/watch': ['cli/output', ...READS, 'host/view'],
  'cli/main': [
    'cli/args',
    'cli/launch',
    'cli/output',
    'cli/watch',
    ...READS,
    'host/clean',
    'host/config',
    'host/coordinator',
    'host/doctor',
    'host/probes',
    'host/view',
  ],
  'sidelit.mjs': ['cli/main'],
  'wsl.mjs': [],
}

const DYNAMIC_ONLY = { 'cli/main': ['host/clean', 'host/doctor', 'host/probes'] }
const ASSETS = new Set(['package.json'])
// protocol/spawn sanitizes parent vendor env markers for spawned CLIs; wsl.mjs is a standalone zero-import bridge forwarding WSLENV markers.
const MAY_NAME_VENDORS = new Set(['protocol/index', 'protocol/spawn', 'host/config', 'wsl.mjs'])
const VENDOR = /(?:^|[^a-z0-9])(codex|agy|antigravity|claude|gemini)(?:$|[^a-z0-9])/i
const CREATE_REQUIRE = /\bcreateRequire\b/
const IMPORT = /(?:^|[^.\w$])(?:from|import)\s*(\(?)\s*(['"])([^'"\n]+)\2/g
const DYNAMIC_NON_LITERAL = /(?:^|[^.\w$])import\s*\((?!\s*['"][^'"\n]+['"]\s*\))/
const IMPORT_PREFIX = /(?:^|[^.\w$])(?:from|import)\s*\(?\s*$/
const REGEX_BEFORE =
  /(?:[=(,:!&|?{};~^%<>]|^|\b(?:return|throw|case|in|of|typeof|void|delete|else|do|yield|await))\s*$/m
const REGEX_BODY = /\/(?![/*])(?:\\.|\[(?:\\.|[^\]\n])*\]|[^/\\\n])+\//y

// Scans JS/TS tokens tracking multiline template literals so /* ... */ inside strings or backticks cannot hide code.
function scan(source, stripStr, start = 0, stopAtBrace = false) {
  let out = ''
  let i = start
  let depth = 0
  while (i < source.length) {
    const ch = source[i]
    if (stopAtBrace) {
      if (ch === '{') depth++
      else if (ch === '}') {
        if (depth === 0) return { out, next: i + 1 }
        depth--
      }
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2
      while (i < source.length && source[i] !== '\n') i++
      out += ' '
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      let multiline = false
      i += 2
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') multiline = true
        i++
      }
      if (i < source.length) i += 2
      out += multiline ? '\n' : ' '
      continue
    }
    if (ch === "'" || ch === '"') {
      const begin = i++
      while (i < source.length && source[i] !== ch && source[i] !== '\n') i += source[i] === '\\' ? 2 : 1
      if (i < source.length && source[i] === ch) i++
      out += !stripStr || IMPORT_PREFIX.test(out) ? source.slice(begin, i) : '""'
      continue
    }
    if (ch === '`') {
      out += '`'
      i++
      while (i < source.length && source[i] !== '`') {
        if (source[i] === '\\') {
          if (!stripStr) out += source.slice(i, i + 2)
          i += 2
        } else if (source[i] === '$' && source[i + 1] === '{') {
          const inner = scan(source, stripStr, i + 2, true)
          out += `\${${inner.out}}`
          i = inner.next
        } else {
          if (!stripStr) out += source[i]
          i++
        }
      }
      if (i < source.length && source[i] === '`') i++
      out += '`'
      continue
    }
    if (ch === '/' && REGEX_BEFORE.test(out)) {
      REGEX_BODY.lastIndex = i
      const match = REGEX_BODY.exec(source)
      if (match) {
        out += stripStr ? '/ /' : match[0]
        i = REGEX_BODY.lastIndex
        continue
      }
    }
    out += ch
    i++
  }
  return stopAtBrace ? { out, next: i } : out
}

const problems = []
for (const entry of fs.readdirSync(ROOT, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile()) continue
  const file = path.relative(ROOT, path.join(entry.parentPath, entry.name)).replaceAll(path.sep, '/')
  if (ASSETS.has(file)) continue
  const name = file.replace(/\.ts$/, '')
  const allowed = /\.(ts|mjs)$/.test(file) && Object.hasOwn(ALLOWED, name) ? ALLOWED[name] : undefined
  if (!allowed) {
    problems.push(`${file}: not a known file; register it in tools/check-deps.mjs`)
    continue
  }
  const source = fs.readFileSync(path.join(ROOT, file), 'utf8')
  const code = scan(source, false)
  const importCode = scan(source, true)
  if (CREATE_REQUIRE.test(code)) problems.push(`${name} uses createRequire; use static or literal ESM imports`)
  if (DYNAMIC_NON_LITERAL.test(importCode)) problems.push(`${name} uses a non-literal import(); pass a string literal`)
  for (const [, call, , target] of importCode.matchAll(IMPORT)) {
    if (target.startsWith('node:')) continue
    if (!target.startsWith('.')) {
      problems.push(`${name} imports ${target}; only node: built-ins are allowed`)
      continue
    }
    const imported = path.posix.join(path.posix.dirname(name), target).replace(/\.ts$/, '')
    if (!allowed.includes(imported)) problems.push(`${name} imports ${imported}`)
    else if (!call && DYNAMIC_ONLY[name]?.includes(imported))
      problems.push(`${name} may load ${imported} only with import()`)
  }
  const lines = source.split('\n')
  const header = lines[lines[0].startsWith('#!') ? 1 : 0] ?? ''
  if (!header.startsWith('//')) problems.push(`${file}: start with a // header comment`)
  if (name.startsWith('protocol/adapters/') || MAY_NAME_VENDORS.has(name)) continue
  const hit = code.match(VENDOR)
  if (hit) problems.push(`${name} names a vendor ("${hit[0]}"); vendor details belong in protocol/adapters/`)
}

for (const problem of problems) console.error(problem)
process.exit(problems.length ? 1 : 0)

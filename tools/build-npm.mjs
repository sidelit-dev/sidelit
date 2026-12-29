// Compiles sidelit/scripts TypeScript into dist/scripts JavaScript for npm/npx execution under node_modules.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

fs.rmSync('dist', { recursive: true, force: true })

const tsc = path.resolve('node_modules', 'typescript', 'bin', 'tsc')
execFileSync(process.execPath, [tsc, '-p', 'tsconfig.npm.json'], { stdio: 'inherit' })

const entry = fs.readFileSync('sidelit/scripts/sidelit.mjs', 'utf8')
if (!entry.includes("'./cli/main.ts'")) throw new Error('Expected ./cli/main.ts import in sidelit/scripts/sidelit.mjs')
fs.writeFileSync('dist/scripts/sidelit.mjs', entry.replace("'./cli/main.ts'", "'./cli/main.js'"), { mode: 0o755 })
fs.copyFileSync('sidelit/scripts/wsl.mjs', 'dist/scripts/wsl.mjs')
fs.copyFileSync('sidelit/scripts/package.json', 'dist/scripts/package.json')

// Stands in for the codex CLI on a test's PATH: plays the script.json beside it on the protocol tests' scripted CLI.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const script = join(import.meta.dirname, 'script.json')
// The npm shim can only name a script beside it, so this file runs as a copy outside the repository; the script says
// where the scripted CLI is.
const { player } = JSON.parse(readFileSync(script, 'utf8'))
process.argv.splice(2, 0, script)
await import(pathToFileURL(player).href)

// A stand-in for a vendor's CLI. Its first argument is its script, as JSON; the others are only reported.
//
//   report      file that gets its arguments, cwd and the names of its variables, with the value only of those a test
//               sets: the others hold the keys of whoever runs it. Deleting it ends every process of this script.
//   grandchild  log file: starts a child that inherits stdout and stderr, and writes its pid there on every beat
//   stdout      how many numbered lines to print; `stderr` is the same for the other stream
//   exit        exits with this code once all of the above is done
//   ignoreStdin never reads stdin. Otherwise it exits at the end of stdin, as the real ones do.
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, renameSync, writeFile, writeFileSync } from 'node:fs'

const script = JSON.parse(process.argv[2])

// What a failed test forgets must not stay on the machine. Not process.exit(): that hangs while a write is blocked.
const end = () => process.kill(process.pid)
setTimeout(end, 30_000)

// Not a synchronous write: blocked on a pipe nobody reads, it would keep the timer above from firing.
const print = (fd, count) => {
  const lines = Array.from({ length: count }, (_, i) => `line ${i + 1}\n`)
  return new Promise((done) => writeFile(fd, lines.join(''), done))
}

if (script.beat) {
  setInterval(() => appendFileSync(script.beat, `${process.pid}\n`), 50)
} else {
  if (!script.ignoreStdin) process.stdin.on('end', () => process.exit(0)).resume()

  const ours = /^(app_test_.*|claude_code_(test|max_output_tokens))$/i
  const env = Object.entries(process.env).map(([name, value]) => [name, ours.test(name) ? value : ''])
  const report = { args: process.argv.slice(3), cwd: process.cwd(), env: Object.fromEntries(env) }
  writeFileSync(`${script.report}.part`, JSON.stringify(report))
  renameSync(`${script.report}.part`, script.report)

  if (script.grandchild) {
    const beat = JSON.stringify({ report: script.report, beat: script.grandchild })
    // Node takes the children it did not detach down with it; those a real CLI leaves behind live on.
    spawn(process.execPath, [import.meta.filename, beat], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] })
  }
  if (script.stdout) await print(1, script.stdout)
  if (script.stderr) await print(2, script.stderr)
  if (script.exit !== undefined) process.exit(script.exit)
}

setInterval(() => {
  if (!existsSync(script.report)) end()
}, 50)

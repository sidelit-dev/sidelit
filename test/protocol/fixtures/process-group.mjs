// A CLI whose child stays in its process group and ignores SIGTERM. The child prints its pid once it ignores it.
import { spawn } from 'node:child_process'

// What a failed test forgets must not stay on the machine. SIGKILL, since the child takes no other.
setTimeout(() => process.kill(process.pid, 'SIGKILL'), 30_000)

if (process.argv[2] === 'child') {
  process.on('SIGTERM', () => {})
  process.stdout.write(`${process.pid}\n`)
} else {
  // Not detached, so it stays in this process's group, as most of what a real CLI starts does.
  spawn(process.execPath, [import.meta.filename, 'child'], { stdio: ['ignore', 'inherit', 'inherit'] })
}

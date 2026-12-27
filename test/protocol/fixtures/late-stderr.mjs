// A CLI that exits at once, leaving behind a child that holds its stderr and writes its argument there 300 ms later.
import { spawn } from 'node:child_process'
import { writeSync } from 'node:fs'

const [marker, child] = process.argv.slice(2)
if (child) {
  setTimeout(() => writeSync(2, `${marker}\n`), 300)
} else {
  // Node takes the children it did not detach down with it; those a real CLI leaves behind live on.
  spawn(process.execPath, [import.meta.filename, marker, 'child'], {
    detached: true,
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  process.exit(0)
}

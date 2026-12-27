#!/usr/bin/env node
// Command-line entry: refuses an unsupported Node, then runs the command line.
process.stdout.on('error', (err) => {
  if (err?.code === 'EPIPE') process.exit(0)
  throw err
})
const [major, minor = 0] = process.versions.node.split('.').map(Number)
if (major < 24 || (major === 24 && minor < 3)) {
  if (process.argv.includes('--json')) {
    const error = {
      code: 'config',
      message: `sidelit requires Node.js 24.3+ (found ${process.version}).`,
      next: 'Upgrade Node.js to 24.3 or newer',
    }
    process.stdout.write(`${JSON.stringify({ ok: false, error })}\n`)
  } else {
    console.error(
      `error: node_version: sidelit needs Node.js 24.3 or later; this is ${process.version}. Install Node 24.3+ and run the command again.`,
    )
  }
  process.exitCode = 1
} else {
  const { main } = await import('./cli/main.ts')
  await main(process.argv.slice(2))
}

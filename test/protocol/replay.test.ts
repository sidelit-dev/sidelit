// Plays what real CLIs said in tools/record.mjs's scenarios back to their adapters, which must report what they did then.
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { Sink } from '../../sidelit/scripts/protocol/index.ts'
import { type Frame, open, type Rule } from './recording-sink.ts'

const opts = { timeout: 30_000 }
const recordings = join(import.meta.dirname, 'recordings')
const scenarios: Record<string, string> = {
  turn: 'turn',
  'readonly-denied': 'read-only refusal',
}
const expectedUsage: Record<string, Parameters<Sink['usage']>[0][]> = {
  'agy-turn.jsonl': [{ inputTokens: 21_294, cachedInputTokens: 8_321, outputTokens: 248 }],
  'agy-readonly-denied.jsonl': [{ inputTokens: 10_540, cachedInputTokens: 0, outputTokens: 255 }],
}

// agy reads its settings from the home directory, which must not be that of whoever runs the tests.
const home = mkdtempSync(join(tmpdir(), 'sidelit-replay-home-'))
process.env.HOME = home
process.env.USERPROFILE = home
after(() => rmSync(home, { recursive: true, force: true }))
const { agents } = await import('../../sidelit/scripts/protocol/index.ts')

// Paths, the client's name and timestamps differ between the recorded run and the replay; these do not.
const identity = ({ id, method }: Frame): Frame => (method ? { method, ...(id !== undefined && { id }) } : { id })

/**
 * The CLI answers each frame the adapter wrote with the lines it printed after it, up to the next frame. They go out
 * as the strings recorded, not re-encoded: key order, escapes and all are the CLI's own.
 */
function script(lines: { dir: 'in' | 'out'; line: string }[]): Rule[] {
  const answers: { on: Frame; lines: string[] }[] = []
  const early: string[] = []
  for (const { dir, line } of lines) {
    if (dir === 'in') answers.push({ on: identity(JSON.parse(line)), lines: [] })
    else (answers.at(-1)?.lines ?? early).push(line)
  }
  // The scripted CLI writes only in answer to a frame.
  answers[0]?.lines.unshift(...early)
  return answers.map(({ on, lines }) => ({ on, write: [lines] }))
}

for (const file of readdirSync(recordings).filter((name) => name.endsWith('.jsonl'))) {
  const [{ cli, version, scenario }, ...lines] = readFileSync(join(recordings, file), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  const expected = JSON.parse(readFileSync(join(recordings, file.replace(/\.jsonl$/, '.expect.json')), 'utf8'))
  const release = version.startsWith(cli) ? version : `${cli} ${version}`

  test(`the ${cli} adapter still reads a recorded ${scenarios[scenario]} of ${release}`, opts, async (t) => {
    const { sink, session, close } = open(
      t,
      agents[cli as keyof typeof agents].create,
      { rules: script(lines) },
      {
        permission: 'readonly',
        client: { name: 'sidelit_record', version: '0.1.0' },
      },
    )
    await sink.until('ready')
    session.prompt('The recorded prompt.')
    await sink.until('end')
    await close()
    assert.deepEqual(sink.trace, expected)
    if (expectedUsage[file]) assert.deepEqual(sink.of('usage'), expectedUsage[file])
  })
}

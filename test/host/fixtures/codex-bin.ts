// Fills a directory for the front of a test's PATH with a stand-in for the codex CLI: an npm shim, a copy of
// fake-codex.mjs and the script it plays, which answers the handshake of `codex app-server` and one turn.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Permission } from '../../../sidelit/scripts/protocol/index.ts'

/** The conversation id the fake CLI hands out. */
export const THREAD = 'thread-1'

/** Word for word what npm 11 writes for a package's script, here the copy of fake-codex.mjs beside it. */
const npmShim = [
  '@ECHO off',
  'GOTO start',
  ':find_dp0',
  'SET dp0=%~dp0',
  'EXIT /b',
  ':start',
  'SETLOCAL',
  'CALL :find_dp0',
  '',
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ') ELSE (',
  '  SET "_prog=node"',
  '  SET PATHEXT=%PATHEXT:;.JS;=;%',
  ')',
  '',
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\fake-codex.mjs" %*',
  '',
].join('\r\n')

export interface FakeCodexOptions {
  /** The agent's reply to the one prompt it expects. */
  reply?: string
  /** Permission settings reported back on thread/start and thread/resume (defaults to readonly). */
  permission?: Permission
  /** How long it takes to answer `initialize`, so that a test can watch the session while it starts. */
  initializeAfterMs?: number
  /** How long to delay completing the turn after starting it. */
  replyAfterMs?: number
}

export interface FakeCodex {
  /** How the CLI was started, once it was: its arguments, its directory and SIDELIT_SESSION. */
  launch(): { args: string[]; cwd: string; env: Record<string, string | undefined> } | undefined
}

const shQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

export function installFakeCodex(
  bin: string,
  { reply = 'Done.', permission = 'readonly', initializeAfterMs = 0, replyAfterMs = 0 }: FakeCodexOptions = {},
): FakeCodex {
  mkdirSync(bin, { recursive: true })
  const log = join(bin, 'log.jsonl')
  const script = join(bin, 'fake-codex.mjs')
  writeFileSync(join(bin, 'codex.cmd'), npmShim)
  copyFileSync(join(import.meta.dirname, 'fake-codex.mjs'), script)
  writeFileSync(join(bin, 'codex'), `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(script)} "$@"\n`)
  chmodSync(join(bin, 'codex'), 0o755)

  const answer = (result: unknown) => ({ id: '$id', result })
  const note = (method: string, params: object) => ({ method, params: { threadId: THREAD, ...params } })
  const turn = (status: string) => ({ turn: { id: 'turn-1', status, error: null } })
  const write = permission === 'write'
  const opened = answer({
    thread: { id: THREAD },
    model: 'gpt-test',
    reasoningEffort: 'high',
    approvalPolicy: write ? 'on-request' : 'never',
    sandbox: { type: write ? 'workspaceWrite' : 'readOnly' },
    approvalsReviewer: write ? 'auto_review' : 'user',
  })
  const rules = [
    { on: { method: 'initialize' }, write: [initializeAfterMs, [answer({ userAgent: 'sidelit-test/0.173.0' })]] },
    { on: { method: 'config/read' }, write: [[answer({ config: {}, origins: {} })]] },
    { on: { method: 'thread/start' }, write: [[opened]] },
    { on: { method: 'thread/resume' }, write: [[opened]] },
    { on: { method: 'thread/name/set' }, write: [[answer({})]] },
    {
      on: { method: 'turn/start' },
      write:
        replyAfterMs > 0
          ? [
              [answer(turn('inProgress')), note('turn/started', turn('inProgress'))],
              replyAfterMs,
              [
                note('item/completed', { turnId: 'turn-1', item: { type: 'agentMessage', id: 'msg-1', text: reply } }),
                note('turn/completed', turn('completed')),
              ],
            ]
          : [
              [
                answer(turn('inProgress')),
                note('turn/started', turn('inProgress')),
                note('item/completed', { turnId: 'turn-1', item: { type: 'agentMessage', id: 'msg-1', text: reply } }),
                note('turn/completed', turn('completed')),
              ],
            ],
    },
    { on: { method: 'turn/interrupt' }, write: [[answer({}), note('turn/completed', turn('interrupted'))]] },
    { on: { method: 'thread/unsubscribe' }, write: [[answer({})]] },
  ]
  const player = join(import.meta.dirname, '..', '..', 'protocol', 'fixtures', 'scripted-cli.mjs')
  writeFileSync(join(bin, 'script.json'), JSON.stringify({ player, log, env: ['SIDELIT_SESSION'], rules }))

  return {
    launch() {
      if (!existsSync(log)) return undefined
      // The last line may still be in the middle of being written.
      const [first] = readFileSync(log, 'utf8').split('\n').slice(0, -1)
      return first === undefined ? undefined : JSON.parse(first)
    },
  }
}

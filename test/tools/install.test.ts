// The install script: copying the skill into skills folders, keeping one backup, sparing a git checkout, uninstalling.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { type TestContext, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const ROOT = join(import.meta.dirname, '..', '..')
const SKILL = join(ROOT, 'sidelit')
const INSTALL = join(ROOT, 'tools', 'install.mjs')
const timeout = { timeout: 60_000 }

const NOT_INHERITED = new Set([
  'HOME',
  'USERPROFILE',
  'CLAUDE_CONFIG_DIR',
  'SIDELIT_HOME',
  'SIDELIT_SESSION',
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_THREAD_ID',
  'ANTIGRAVITY_AGENT',
  'ANTIGRAVITY_CONVERSATION_ID',
  'AI_AGENT',
])
const inherited = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !NOT_INHERITED.has(name.toUpperCase())),
)

test('install into an empty skills folder copies the skill there as real files, and nowhere else', timeout, (t) => {
  const { run, dir, user } = rig(t)
  const skills = join(dir, 'skills')
  for (const folder of [skills, join(user, '.claude', 'skills'), join(user, '.agents', 'skills')])
    mkdirSync(folder, { recursive: true })

  const result = run(['--to', skills])
  const [row] = done(result, 1)
  assert.ok(samePath(value(row, 'folder'), skills), `folder=${row.get('folder')}`)
  assert.equal(row.get('action'), 'installed')
  assert.equal(row.has('backup'), false, 'a backup of nothing')
  assert.equal(
    slashes(result.out.at(-1) ?? ''),
    slashes(`next: node "${join(skills, 'sidelit')}/scripts/sidelit.mjs" help`),
  )
  const installed = join(skills, 'sidelit')
  assert.ok(lstatSync(installed).isDirectory() && !lstatSync(installed).isSymbolicLink(), 'the skill is not a folder')
  for (const file of ['SKILL.md', join('scripts', 'sidelit.mjs')]) {
    const stat = lstatSync(join(installed, file))
    assert.ok(stat.isFile() && !stat.isSymbolicLink(), `${file} is not a real file`)
    assert.equal(readFileSync(join(installed, file), 'utf8'), readFileSync(join(SKILL, file), 'utf8'), file)
  }
  assert.deepEqual(readdirSync(join(user, '.claude', 'skills')), [])
  assert.deepEqual(readdirSync(join(user, '.agents', 'skills')), [])
})

test('each upgrade keeps the copy it replaced as the one backup beside the skill', timeout, (t) => {
  const { run, dir } = rig(t)
  const skills = join(dir, 'skills')
  mkdirSync(skills)
  const installed = join(skills, 'sidelit')
  done(run(['--to', skills]), 1)

  for (const marker of ['first.txt', 'second.txt']) {
    writeFileSync(join(installed, marker), marker)
    const [row] = done(run(['--to', skills]), 1)
    assert.equal(row.get('action'), 'upgraded')
    const backup = value(row, 'backup')
    assert.ok(samePath(dirname(backup), skills), `backup=${backup}`)
    assert.match(basename(backup), /^sidelit\.old-/)
    assert.equal(readFileSync(join(backup, marker), 'utf8'), marker, 'the backup is not the replaced copy')
    assert.equal(existsSync(join(installed, marker)), false, 'the new copy still holds the old one')
    assert.ok(existsSync(join(installed, 'SKILL.md')))
    assert.deepEqual(backups(skills), [basename(backup)])
  }
})

test('a backup the installer keeps is not a skill: its SKILL.md is renamed SKILL.md.old', timeout, (t) => {
  const { run, dir } = rig(t)
  const skills = join(dir, 'skills')
  mkdirSync(skills)
  const installed = join(skills, 'sidelit')
  done(run(['--to', skills]), 1)
  writeFileSync(join(installed, 'SKILL.md'), 'the replaced copy')
  writeFileSync(join(installed, 'mine.txt'), 'mine')
  const { 'SKILL.md': skill, ...rest } = tree(installed)

  const [row] = done(run(['--to', skills]), 1)
  assert.equal(row.get('action'), 'upgraded')
  assert.deepEqual(tree(value(row, 'backup')), { ...rest, 'SKILL.md.old': skill })
})

test('an upgrade leaves alone entries beside the skill that the installer did not make', timeout, (t) => {
  const { run, dir } = rig(t)
  const skills = join(dir, 'skills')
  mkdirSync(skills)
  done(run(['--to', skills]), 1)
  const mine = ['sidelit.old-notes', 'sidelit.new']
  for (const name of mine) {
    mkdirSync(join(skills, name))
    writeFileSync(join(skills, name, 'mine.txt'), name)
  }
  const left = () => mine.map((name) => (existsSync(join(skills, name)) ? tree(join(skills, name)) : 'gone'))

  for (const upgrade of [1, 2]) {
    const [row] = done(run(['--to', skills]), 1)
    assert.equal(row.get('action'), 'upgraded')
    assert.deepEqual(left(), [{ 'mine.txt': mine[0] }, { 'mine.txt': mine[1] }], `after upgrade ${upgrade}`)
  }
})

test('repeated upgrades never prune a pre-existing regular file named like a timestamped backup', timeout, (t) => {
  const { run, dir } = rig(t)
  const skills = join(dir, 'skills')
  mkdirSync(skills)
  done(run(['--to', skills]), 1)
  const userFile = join(skills, 'sidelit.old-2024-05-01T12-00-00-000Z')
  writeFileSync(userFile, 'do not prune regular file')

  for (const upgrade of [1, 2]) {
    const [row] = done(run(['--to', skills]), 1)
    assert.equal(row.get('action'), 'upgraded')
    assert.equal(
      existsSync(userFile) && readFileSync(userFile, 'utf8'),
      'do not prune regular file',
      `after upgrade ${upgrade}`,
    )
  }
})

test('the backup holding a replaced git checkout survives every later upgrade', timeout, (t) => {
  const { run, dir } = rig(t)
  const skills = join(dir, 'skills')
  const checkout = join(skills, 'sidelit')
  mkdirSync(join(checkout, '.git'), { recursive: true })
  writeFileSync(join(checkout, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(checkout, 'SKILL.md'), 'the checkout')

  const [replaced] = done(run(['--to', skills, '--replace-git']), 1)
  const head = join(value(replaced, 'backup'), '.git', 'HEAD')
  for (const upgrade of [1, 2]) {
    done(run(['--to', skills]), 1)
    assert.equal(existsSync(head) && readFileSync(head, 'utf8'), 'ref: refs/heads/main\n', `after upgrade ${upgrade}`)
  }
})

test('a skills folder given twice is installed once, with one backup', timeout, (t) => {
  const { run, dir } = rig(t)
  const skills = join(dir, 'skills')
  mkdirSync(skills)
  done(run(['--to', skills]), 1)
  writeFileSync(join(skills, 'sidelit', 'mine.txt'), 'the replaced copy')

  const [row] = done(run(['--to', skills, '--to', skills]), 1)
  assert.equal(row.get('action'), 'upgraded')
  assert.deepEqual(backups(skills), [basename(value(row, 'backup'))])
  assert.equal(readFileSync(join(value(row, 'backup'), 'mine.txt'), 'utf8'), 'the replaced copy')
})

test('a sidelit folder without SKILL.md is refused and left as it was', timeout, (t) => {
  const { run, dir } = rig(t)
  const skills = join(dir, 'skills')
  mkdirSync(join(skills, 'sidelit'), { recursive: true })
  writeFileSync(join(skills, 'sidelit', 'notes.txt'), 'not the skill')
  const before = tree(skills)

  const refused = run(['--to', skills])
  assert.equal(refused.code, 1, `exit ${refused.code}\nstdout:\n${refused.stdout}\nstderr:\n${refused.stderr}`)
  assert.match(refused.err.at(-1) ?? '', /^error: usage: \S/, `stderr:\n${refused.stderr}`)
  assert.deepEqual(tree(skills), before)
})

test('the repository root is refused as a skills folder, so the source stays in place', timeout, (t) => {
  // A copy of the repository: if the refusal were missing, the real source would be the one moved away.
  const { run, dir } = rig(t)
  const repo = join(dir, 'repo')
  cpSync(SKILL, join(repo, 'sidelit'), { recursive: true })
  cpSync(INSTALL, join(repo, 'tools', 'install.mjs'))
  const before = tree(repo)

  for (const args of [
    ['--to', '.'],
    ['--to', '.', '--uninstall'],
  ]) {
    const refused = run(args, repo)
    const shown = `${args.join(' ')}: exit ${refused.code}\nstdout:\n${refused.stdout}\nstderr:\n${refused.stderr}`
    assert.equal(refused.code, 1, shown)
    assert.match(refused.err.at(-1) ?? '', /^error: \S/, shown)
    assert.deepEqual(tree(repo), before, shown)
  }
})

test('a skill folder holding a git checkout is refused unless --replace-git is given', timeout, (t) => {
  const { run, dir } = rig(t)
  const skills = join(dir, 'skills')
  const checkout = join(skills, 'sidelit')
  mkdirSync(join(checkout, '.git'), { recursive: true })
  writeFileSync(join(checkout, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(checkout, 'SKILL.md'), 'the checkout')
  const before = tree(skills)

  const refused = run(['--to', skills])
  assert.equal(refused.code, 1, `exit ${refused.code}\nstdout:\n${refused.stdout}\nstderr:\n${refused.stderr}`)
  const last = refused.err.at(-1) ?? ''
  assert.match(last, /^error: usage: \S/, `stderr:\n${refused.stderr}`)
  assert.ok(mentions(last, skills), `the error does not name ${skills}: ${last}`)
  assert.match(last, /--replace-git\b/)
  assert.deepEqual(tree(skills), before)

  const [row] = done(run(['--to', skills, '--replace-git']), 1)
  assert.equal(readFileSync(join(checkout, 'SKILL.md'), 'utf8'), readFileSync(join(SKILL, 'SKILL.md'), 'utf8'))
  assert.equal(existsSync(join(checkout, '.git')), false)
  assert.equal(readFileSync(join(value(row, 'backup'), '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/main\n')
})

test('--uninstall moves the skill to a backup and leaves the rest of the skills folder alone', timeout, (t) => {
  const { run, dir } = rig(t)
  const skills = join(dir, 'skills')
  cpSync(SKILL, join(skills, 'sidelit'), { recursive: true })
  mkdirSync(join(skills, 'other-skill'))
  writeFileSync(join(skills, 'other-skill', 'SKILL.md'), 'another skill')
  writeFileSync(join(skills, 'notes.txt'), 'notes')
  const others = () => Object.entries(tree(skills)).filter(([name]) => !name.startsWith('sidelit'))
  const before = others()

  const result = run(['--to', skills, '--uninstall'])
  const [row] = done(result, 1)
  assert.equal(result.out.at(-1), 'next: none')
  assert.ok(samePath(value(row, 'folder'), skills), `folder=${row.get('folder')}`)
  assert.equal(row.get('action'), 'uninstalled')
  const backup = value(row, 'backup')
  assert.ok(samePath(dirname(backup), skills), `backup=${backup}`)
  assert.equal(readFileSync(join(backup, 'SKILL.md.old'), 'utf8'), readFileSync(join(SKILL, 'SKILL.md'), 'utf8'))
  assert.equal(existsSync(join(backup, 'SKILL.md')), false, 'the backup would load as a second skill')
  assert.equal(existsSync(join(skills, 'sidelit')), false)
  assert.deepEqual(readdirSync(skills).toSorted(), [basename(backup), 'notes.txt', 'other-skill'].toSorted())
  assert.deepEqual(others(), before)
})

test('without --to the skill goes into the home skills folders that exist, here only .agents/skills', timeout, (t) => {
  const { run, user } = rig(t)
  const skills = join(user, '.agents', 'skills')
  mkdirSync(skills, { recursive: true })

  const [row] = done(run([]), 1)
  assert.ok(samePath(value(row, 'folder'), skills), `folder=${row.get('folder')}`)
  assert.equal(row.get('action'), 'installed')
  assert.ok(existsSync(join(skills, 'sidelit', 'SKILL.md')))
  assert.equal(existsSync(join(user, '.claude')), false, 'install created .claude')
})

test(
  'a symlinked or junctioned home skills folder is deduplicated to one upgrade and preserves the backup',
  timeout,
  (t) => {
    const { run, user } = rig(t)
    const agentsSkills = join(user, '.agents', 'skills')
    const claudeDir = join(user, '.claude')
    mkdirSync(agentsSkills, { recursive: true })
    mkdirSync(claudeDir, { recursive: true })
    linkDir(agentsSkills, join(claudeDir, 'skills'))

    done(run(['--to', agentsSkills]), 1)
    writeFileSync(join(agentsSkills, 'sidelit', 'mine.txt'), 'the real previous copy')

    const [row] = done(run([]), 1)
    assert.equal(row.get('action'), 'upgraded')
    const backup = value(row, 'backup')
    assert.deepEqual(backups(agentsSkills), [basename(backup)])
    assert.equal(readFileSync(join(backup, 'mine.txt'), 'utf8'), 'the real previous copy')
    assert.equal(existsSync(join(agentsSkills, 'sidelit', 'mine.txt')), false)
    assert.ok(existsSync(join(agentsSkills, 'sidelit', 'SKILL.md')))
  },
)

test(
  'installing or uninstalling over a symlinked or dangling sidelit entry replaces or removes only the link',
  timeout,
  (t) => {
    const { run, dir } = rig(t)

    // Install over a valid symlink/junction pointing to an external sidelit folder.
    const externalInstall = join(dir, 'external-install')
    cpSync(SKILL, externalInstall, { recursive: true })
    writeFileSync(join(externalInstall, 'SKILL.md'), 'external skill')
    writeFileSync(join(externalInstall, 'keep.txt'), 'untouched')
    const externalInstallBefore = tree(externalInstall)

    const skillsLive = join(dir, 'skills-live-link')
    mkdirSync(skillsLive)
    const linkedInstall = join(skillsLive, 'sidelit')
    linkDir(externalInstall, linkedInstall)

    done(run(['--to', skillsLive]), 1)
    assert.ok(lstatSync(linkedInstall).isDirectory() && !lstatSync(linkedInstall).isSymbolicLink())
    assert.equal(readFileSync(join(linkedInstall, 'SKILL.md'), 'utf8'), readFileSync(join(SKILL, 'SKILL.md'), 'utf8'))
    assert.deepEqual(tree(externalInstall), externalInstallBefore)

    // Install over a dangling symlink/junction whose target was deleted.
    const goneTarget = join(dir, 'gone-target')
    mkdirSync(goneTarget)
    const skillsDangling = join(dir, 'skills-dangling-link')
    mkdirSync(skillsDangling)
    const danglingLink = join(skillsDangling, 'sidelit')
    linkDir(goneTarget, danglingLink)
    rmSync(goneTarget, { recursive: true, force: true })

    done(run(['--to', skillsDangling]), 1)
    assert.ok(lstatSync(danglingLink).isDirectory() && !lstatSync(danglingLink).isSymbolicLink())
    assert.equal(readFileSync(join(danglingLink, 'SKILL.md'), 'utf8'), readFileSync(join(SKILL, 'SKILL.md'), 'utf8'))

    // --uninstall removes only the link without touching the external target.
    const externalUninstall = join(dir, 'external-uninstall')
    cpSync(SKILL, externalUninstall, { recursive: true })
    writeFileSync(join(externalUninstall, 'SKILL.md'), 'external skill')
    writeFileSync(join(externalUninstall, 'keep.txt'), 'untouched')
    const externalUninstallBefore = tree(externalUninstall)

    const skillsUninstall = join(dir, 'skills-uninstall-link')
    mkdirSync(skillsUninstall)
    const linkedUninstall = join(skillsUninstall, 'sidelit')
    linkDir(externalUninstall, linkedUninstall)

    const [removed] = done(run(['--to', skillsUninstall, '--uninstall']), 1)
    assert.equal(removed.get('action'), 'uninstalled')
    assert.throws(() => lstatSync(linkedUninstall))
    assert.deepEqual(tree(externalUninstall), externalUninstallBefore)
  },
)

test('installing into a folder whose path contains $ single-quotes the next hint', timeout, (t) => {
  const { run, dir } = rig(t)
  const skills = join(dir, 'work$dir', 'skills')
  mkdirSync(skills, { recursive: true })

  const result = run(['--to', skills])
  done(result, 1)
  assert.equal(
    slashes(result.out.at(-1) ?? ''),
    slashes(`next: node '${join(skills, 'sidelit')}/scripts/sidelit.mjs' help`),
  )
})

test('--help and -h print usage and options without creating or modifying files', timeout, (t) => {
  const { run, dir } = rig(t)
  const before = tree(dir)

  for (const flag of ['--help', '-h']) {
    const result = run([flag])
    assert.equal(result.code, 0, `${flag} exit ${result.code}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
    assert.equal(result.stderr, '', `${flag} wrote to stderr:\n${result.stderr}`)
    assert.ok(result.stdout.includes('Usage: node tools/install.mjs'), `${flag} missing usage:\n${result.stdout}`)
    for (const option of ['--to', '--uninstall', '--replace-git', '--help']) {
      assert.match(result.stdout, new RegExp(`${option}\\b[^\\n]*\\S`), `${flag} missing ${option}:\n${result.stdout}`)
    }
    assert.deepEqual(tree(dir), before, `${flag} modified files on disk`)
  }
})

test(
  'injected renameSync failures in setAside and putBack roll the installed skill directory back intact',
  timeout,
  async (t) => {
    const { dir, user } = rig(t)
    const env = { ...inherited, HOME: user, USERPROFILE: user, SIDELIT_HOME: join(dir, 'sidelit-home') }
    const runPreloaded = (preload: string, args: string[]) =>
      spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, INSTALL, ...args], {
        cwd: ROOT,
        env,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 45_000,
      })

    const disarmPreload = join(dir, 'fail-disarm.mjs')
    writeFileSync(
      disarmPreload,
      [
        "import fs from 'node:fs'",
        "import { syncBuiltinESMExports } from 'node:module'",
        "import path from 'node:path'",
        'const realRenameSync = fs.renameSync',
        'fs.renameSync = function patchedRenameSync(from, to) {',
        "  if (path.basename(String(from)) === 'SKILL.md' && path.basename(String(to)) === 'SKILL.md.old') {",
        "    throw Object.assign(new Error('EACCES: injected disarm failure, rename ' + String(from) + ' -> ' + String(to)), { code: 'EACCES' })",
        '  }',
        '  return realRenameSync.call(this, from, to)',
        '}',
        'syncBuiltinESMExports()',
      ].join('\n'),
    )

    for (const [label, makeArgs] of [
      ['upgrade-setAside', (skills: string) => ['--to', skills]],
      ['uninstall-setAside', (skills: string) => ['--uninstall', '--to', skills]],
    ] as const) {
      await t.test(label, () => {
        const skills = join(dir, `skills-${label}`)
        const installed = join(skills, 'sidelit')
        mkdirSync(installed, { recursive: true })
        writeFileSync(join(installed, 'SKILL.md'), 'original skill')
        writeFileSync(join(installed, 'keep.txt'), 'original payload')
        const before = tree(skills)

        const failed = runPreloaded(disarmPreload, makeArgs(skills))
        const shown = `${label}: exit ${failed.status}\nstdout:\n${failed.stdout}\nstderr:\n${failed.stderr}`
        assert.ok(typeof failed.status === 'number' && failed.status !== 0, shown)
        assert.doesNotMatch(failed.stderr, /SKILL\.md\.old already exists/, shown)
        assert.match(failed.stderr, /injected disarm failure/, shown)
        assert.ok(existsSync(join(installed, 'SKILL.md')), `${label}: skill was not rolled back\n${shown}`)
        assert.equal(readFileSync(join(installed, 'SKILL.md'), 'utf8'), 'original skill', shown)
        assert.equal(existsSync(join(installed, 'SKILL.md.old')), false, shown)
        assert.deepEqual(
          readdirSync(skills).filter((name) => name.includes('.new-') || name.includes('.old-')),
          [],
          `${label}: staging or backup folder left behind\n${shown}`,
        )
        assert.deepEqual(tree(skills), before, shown)
      })
    }

    await t.test('upgrade-putBack', () => {
      const skills = join(dir, 'skills-upgrade-putBack')
      const installed = join(skills, 'sidelit')
      mkdirSync(installed, { recursive: true })
      writeFileSync(join(installed, 'SKILL.md'), 'original skill')
      writeFileSync(join(installed, 'keep.txt'), 'original payload')
      const before = tree(skills)

      const swapPreload = join(dir, 'fail-dir-swap.mjs')
      writeFileSync(
        swapPreload,
        [
          "import fs from 'node:fs'",
          "import { syncBuiltinESMExports } from 'node:module'",
          "import path from 'node:path'",
          `const targetSkill = path.resolve(${JSON.stringify(installed)}).toLowerCase()`,
          'const realRenameSync = fs.renameSync',
          'fs.renameSync = function patchedRenameSync(from, to) {',
          "  if (path.resolve(String(to)).toLowerCase() === targetSkill && path.basename(String(from)).startsWith('sidelit.new-')) {",
          "    throw Object.assign(new Error('EBUSY: injected swap failure, rename ' + String(from) + ' -> ' + String(to)), { code: 'EBUSY' })",
          '  }',
          '  return realRenameSync.call(this, from, to)',
          '}',
          'syncBuiltinESMExports()',
        ].join('\n'),
      )

      const failed = runPreloaded(swapPreload, ['--to', skills])
      const shown = `upgrade-putBack: exit ${failed.status}\nstdout:\n${failed.stdout}\nstderr:\n${failed.stderr}`
      assert.ok(typeof failed.status === 'number' && failed.status !== 0, shown)
      assert.doesNotMatch(failed.stderr, /SKILL\.md\.old already exists/, shown)
      assert.match(failed.stderr, /injected swap failure/, shown)
      assert.ok(existsSync(join(installed, 'SKILL.md')), `putBack did not restore SKILL.md\n${shown}`)
      assert.equal(readFileSync(join(installed, 'SKILL.md'), 'utf8'), 'original skill', shown)
      assert.equal(existsSync(join(installed, 'SKILL.md.old')), false, shown)
      assert.deepEqual(
        readdirSync(skills).filter((name) => name.includes('.new-') || name.includes('.old-')),
        [],
        `staging or backup folder left behind\n${shown}`,
      )
      assert.deepEqual(tree(skills), before, shown)
    })
  },
)

test(
  'a pre-existing regular file SKILL.md.old blocks upgrade and --uninstall without overwriting either file',
  timeout,
  async (t) => {
    const { run, dir } = rig(t)

    for (const [label, makeArgs] of [
      ['upgrade', (skills: string) => ['--to', skills]],
      ['uninstall', (skills: string) => ['--uninstall', '--to', skills]],
    ] as const) {
      await t.test(label, () => {
        const skills = join(dir, `skills-file-${label}`)
        const installed = join(skills, 'sidelit')
        mkdirSync(installed, { recursive: true })
        writeFileSync(join(installed, 'SKILL.md'), 'current skill')
        writeFileSync(join(installed, 'SKILL.md.old'), 'precious backup')
        const before = tree(skills)

        const failed = run(makeArgs(skills))
        const shown = `${label}: exit ${failed.code}\nstdout:\n${failed.stdout}\nstderr:\n${failed.stderr}`
        assert.ok(typeof failed.code === 'number' && failed.code !== 0, shown)
        assert.equal(readFileSync(join(installed, 'SKILL.md'), 'utf8'), 'current skill', shown)
        assert.equal(readFileSync(join(installed, 'SKILL.md.old'), 'utf8'), 'precious backup', shown)
        assert.deepEqual(tree(skills), before, shown)
      })
    }
  },
)

test(
  'multi-target preflight rejects when a later target already has SKILL.md.old without mutating earlier targets',
  timeout,
  async (t) => {
    const { run, dir } = rig(t)

    for (const [label, makeArgs] of [
      ['upgrade', (s1: string, s2: string) => ['--to', s1, '--to', s2]],
      ['uninstall', (s1: string, s2: string) => ['--uninstall', '--to', s1, '--to', s2]],
    ] as const) {
      await t.test(label, () => {
        const skills1 = join(dir, `multi-${label}-1`)
        const skills2 = join(dir, `multi-${label}-2`)
        mkdirSync(join(skills1, 'sidelit'), { recursive: true })
        writeFileSync(join(skills1, 'sidelit', 'SKILL.md'), 'target 1 skill')
        mkdirSync(join(skills2, 'sidelit'), { recursive: true })
        writeFileSync(join(skills2, 'sidelit', 'SKILL.md'), 'target 2 skill')
        writeFileSync(join(skills2, 'sidelit', 'SKILL.md.old'), 'existing backup')

        const before1 = tree(skills1)
        const before2 = tree(skills2)

        const failed = run(makeArgs(skills1, skills2))
        const shown = `${label}: exit ${failed.code}\nstdout:\n${failed.stdout}\nstderr:\n${failed.stderr}`
        assert.ok(typeof failed.code === 'number' && failed.code !== 0, shown)
        assert.deepEqual(tree(skills1), before1, `${label}: target 1 must remain unchanged\n${shown}`)
        assert.deepEqual(tree(skills2), before2, `${label}: target 2 must remain unchanged\n${shown}`)
      })
    }
  },
)

test(
  'upgrading a symlink or junction skill keeps the original link intact when the final swap renameSync fails',
  timeout,
  (t) => {
    const { dir, user } = rig(t)
    const external = join(dir, 'external-skill')
    cpSync(SKILL, external, { recursive: true })
    writeFileSync(join(external, 'SKILL.md'), 'external skill')
    writeFileSync(join(external, 'keep.txt'), 'untouched')
    const externalBefore = tree(external)

    const skills = join(dir, 'skills-link-ebusy')
    mkdirSync(skills)
    const skill = join(skills, 'sidelit')
    linkDir(external, skill)

    const preload = join(dir, 'fail-swap.mjs')
    writeFileSync(
      preload,
      [
        "import fs from 'node:fs'",
        "import { syncBuiltinESMExports } from 'node:module'",
        "import path from 'node:path'",
        `const targetSkill = path.resolve(${JSON.stringify(skill)})`,
        'const realRenameSync = fs.renameSync',
        'fs.renameSync = function patchedRenameSync(from, to) {',
        "  if (path.resolve(String(to)) === targetSkill && path.basename(String(from)).startsWith('sidelit.new-')) {",
        "    throw Object.assign(new Error('EBUSY: resource busy or locked, rename ' + String(from) + ' -> ' + String(to)), { code: 'EBUSY' })",
        '  }',
        '  return realRenameSync.call(this, from, to)',
        '}',
        'syncBuiltinESMExports()',
      ].join('\n'),
    )

    const env = { ...inherited, HOME: user, USERPROFILE: user, SIDELIT_HOME: join(dir, 'sidelit-home') }
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, INSTALL, '--to', skills], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 45_000,
    })
    const shown = `exit ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`
    assert.ok(typeof result.status === 'number' && result.status !== 0, shown)
    const afterStat = lstatSync(skill, { throwIfNoEntry: false })
    assert.ok(afterStat?.isSymbolicLink(), `expected original symlink/junction intact at ${skill}\n${shown}`)
    assert.ok(samePath(realpathSync.native(skill), realpathSync.native(external)), shown)
    assert.equal(readFileSync(join(skill, 'SKILL.md'), 'utf8'), 'external skill', shown)
    assert.deepEqual(tree(external), externalBefore, shown)
    assert.deepEqual(
      readdirSync(skills).filter((name) => name.includes('.new-') || name.includes('.old-')),
      [],
      `unexpected leftover staging/backup entries:\n${shown}`,
    )
  },
)

test(
  'when swap rename fails and rmSync on the fresh staging dir also throws EBUSY, the previous install is still restored intact',
  timeout,
  (t) => {
    const { dir, user } = rig(t)
    const skills = join(dir, 'skills-swap-rm-ebusy')
    const installed = join(skills, 'sidelit')
    mkdirSync(installed, { recursive: true })
    writeFileSync(join(installed, 'SKILL.md'), 'original skill')
    writeFileSync(join(installed, 'keep.txt'), 'original payload')
    const beforeInstalled = tree(installed)

    const preload = join(dir, 'fail-swap-and-rm.mjs')
    writeFileSync(
      preload,
      [
        "import fs from 'node:fs'",
        "import { syncBuiltinESMExports } from 'node:module'",
        "import path from 'node:path'",
        `const targetSkill = path.resolve(${JSON.stringify(installed)}).toLowerCase()`,
        'const realRenameSync = fs.renameSync',
        'fs.renameSync = function patchedRenameSync(from, to) {',
        "  if (path.resolve(String(to)).toLowerCase() === targetSkill && path.basename(String(from)).startsWith('sidelit.new-')) {",
        "    throw Object.assign(new Error('EBUSY: injected swap failure, rename ' + String(from) + ' -> ' + String(to)), { code: 'EBUSY' })",
        '  }',
        '  return realRenameSync.call(this, from, to)',
        '}',
        'const realRmSync = fs.rmSync',
        'fs.rmSync = function patchedRmSync(target, opts) {',
        "  if (path.basename(String(target)).startsWith('sidelit.new-')) {",
        "    throw Object.assign(new Error('EBUSY: injected rmSync failure, rm ' + String(target)), { code: 'EBUSY' })",
        '  }',
        '  return realRmSync.call(this, target, opts)',
        '}',
        'syncBuiltinESMExports()',
      ].join('\n'),
    )

    const env = { ...inherited, HOME: user, USERPROFILE: user, SIDELIT_HOME: join(dir, 'sidelit-home') }
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, INSTALL, '--to', skills], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 45_000,
    })
    const shown = `exit ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`
    assert.ok(typeof result.status === 'number' && result.status !== 0, shown)
    assert.ok(existsSync(join(installed, 'SKILL.md')), `previous install SKILL.md was not restored\n${shown}`)
    assert.equal(existsSync(join(installed, 'SKILL.md.old')), false, shown)
    assert.deepEqual(tree(installed), beforeInstalled, shown)
    assert.deepEqual(backups(skills), [], `backup folder was not put back\n${shown}`)
  },
)

test(
  'multi-target --to with a valid directory and a regular file fails in preflight with exit 1 leaving the valid target untouched',
  timeout,
  (t) => {
    const { run, dir } = rig(t)
    const validDir = join(dir, 'valid-skills')
    const installed = join(validDir, 'sidelit')
    mkdirSync(installed, { recursive: true })
    writeFileSync(join(installed, 'SKILL.md'), 'existing skill')
    writeFileSync(join(installed, 'keep.txt'), 'untouched payload')
    const beforeValid = tree(validDir)

    const regularFile = join(dir, 'not-a-dir')
    writeFileSync(regularFile, 'regular file')

    const failed = run(['--to', validDir, '--to', regularFile])
    const shown = `exit ${failed.code}\nstdout:\n${failed.stdout}\nstderr:\n${failed.stderr}`
    assert.equal(failed.code, 1, shown)
    assert.match(failed.err.at(-1) ?? '', /^error: \S/, shown)
    assert.deepEqual(tree(validDir), beforeValid, `validDir/sidelit must remain untouched\n${shown}`)
    assert.equal(readFileSync(regularFile, 'utf8'), 'regular file', shown)
  },
)

test(
  'a directory named SKILL.md inside sidelit is refused in preflight untouched, and prune preserves backups whose SKILL.md.old is a directory',
  timeout,
  (t) => {
    const { run, dir } = rig(t)

    // Preflight must reject a sidelit folder whose SKILL.md entry is a directory, leaving user files intact.
    const skillsDirSkill = join(dir, 'skills-dir-skill-md')
    const skillMdDir = join(skillsDirSkill, 'sidelit', 'SKILL.md')
    mkdirSync(skillMdDir, { recursive: true })
    writeFileSync(join(skillMdDir, 'notes.txt'), 'precious user notes')
    const before = tree(skillsDirSkill)

    for (const args of [
      ['--to', skillsDirSkill],
      ['--to', skillsDirSkill, '--uninstall'],
    ]) {
      const refused = run(args)
      const shown = `${args.join(' ')}: exit ${refused.code}\nstdout:\n${refused.stdout}\nstderr:\n${refused.stderr}`
      assert.equal(refused.code, 1, shown)
      assert.match(refused.err.at(-1) ?? '', /^error: usage: \S/, shown)
      assert.deepEqual(tree(skillsDirSkill), before, shown)
      assert.equal(readFileSync(join(skillMdDir, 'notes.txt'), 'utf8'), 'precious user notes', shown)
    }

    // prune() must not delete a timestamped backup directory whose SKILL.md.old is a directory rather than a file.
    const skillsPrune = join(dir, 'skills-prune-dir-old')
    mkdirSync(skillsPrune)
    done(run(['--to', skillsPrune]), 1)
    const userBackup = join(skillsPrune, 'sidelit.old-2024-05-01T12-00-00-000Z')
    mkdirSync(join(userBackup, 'SKILL.md.old'), { recursive: true })
    writeFileSync(join(userBackup, 'SKILL.md.old', 'notes.txt'), 'keep this directory')
    const backupBefore = tree(userBackup)

    for (const upgrade of [1, 2]) {
      const [row] = done(run(['--to', skillsPrune]), 1)
      assert.equal(row.get('action'), 'upgraded')
      assert.equal(existsSync(userBackup), true, `backup deleted on upgrade ${upgrade}`)
      assert.deepEqual(tree(userBackup), backupBefore, `backup mutated on upgrade ${upgrade}`)
    }
  },
)

test(
  'overlapping multi-target --to folders and targets inside the repository source fail in preflight untouched',
  timeout,
  (t) => {
    const { run, dir } = rig(t)

    // Overlapping targets: <root>/sidelit and <root>.
    const root = join(dir, 'overlap-root')
    mkdirSync(join(root, 'sidelit'), { recursive: true })
    writeFileSync(join(root, 'sidelit', 'SKILL.md'), 'existing skill')
    writeFileSync(join(root, 'sidelit', 'keep.txt'), 'do not touch')
    const rootBefore = tree(root)

    for (const args of [
      ['--to', join(root, 'sidelit'), '--to', root],
      ['--to', root, '--to', join(root, 'sidelit')],
    ]) {
      const refused = run(args)
      const shown = `${args.join(' ')}: exit ${refused.code}\nstdout:\n${refused.stdout}\nstderr:\n${refused.stderr}`
      assert.equal(refused.code, 1, shown)
      assert.match(refused.err.at(-1) ?? '', /^error: usage: \S/, shown)
      assert.deepEqual(tree(root), rootBefore, shown)
    }

    // Targets inside the repository's own sidelit/ source tree.
    const repo = join(dir, 'repo-copy')
    cpSync(SKILL, join(repo, 'sidelit'), { recursive: true })
    cpSync(INSTALL, join(repo, 'tools', 'install.mjs'))
    const repoBefore = tree(repo)

    for (const target of ['sidelit', join('sidelit', 'scripts')]) {
      const refused = run(['--to', target], repo)
      const shown = `--to ${target}: exit ${refused.code}\nstdout:\n${refused.stdout}\nstderr:\n${refused.stderr}`
      assert.equal(refused.code, 1, shown)
      assert.match(refused.err.at(-1) ?? '', /^error: usage: \S/, shown)
      assert.deepEqual(tree(repo), repoBefore, shown)
    }
  },
)

test(
  '--to targeting node_modules or a subdirectory under node_modules fails in preflight with exit 1 leaving targets untouched',
  timeout,
  (t) => {
    const { run, dir } = rig(t)
    const validSkills = join(dir, 'valid-skills')
    mkdirSync(validSkills)
    const nodeModules = join(dir, 'node_modules')
    const nested = join(nodeModules, 'sub')
    mkdirSync(nested, { recursive: true })
    writeFileSync(join(nodeModules, 'pkg.txt'), 'keep')
    writeFileSync(join(nested, 'keep.txt'), 'untouched')

    const validBefore = tree(validSkills)
    const nmBefore = tree(nodeModules)

    for (const args of [
      ['--to', nodeModules],
      ['--to', nested],
      ['--to', validSkills, '--to', nodeModules],
      ['--to', validSkills, '--to', nested],
    ]) {
      const refused = run(args)
      const shown = `${args.join(' ')}: exit ${refused.code}\nstdout:\n${refused.stdout}\nstderr:\n${refused.stderr}`
      assert.equal(refused.code, 1, shown)
      assert.match(refused.err.at(-1) ?? '', /^error: \S/, shown)
      assert.match(refused.stderr, /node_modules/i, shown)
      assert.deepEqual(tree(validSkills), validBefore, shown)
      assert.deepEqual(tree(nodeModules), nmBefore, shown)
    }
  },
)

test('--to without a following folder value exits 1 with stderr mentioning --to needs a folder', timeout, (t) => {
  const { run } = rig(t)
  for (const args of [['--to'], ['--to', '--uninstall']]) {
    const failed = run(args)
    const shown = `${args.join(' ')}: exit ${failed.code}\nstdout:\n${failed.stdout}\nstderr:\n${failed.stderr}`
    assert.equal(failed.code, 1, shown)
    assert.match(failed.stderr, /--to needs a folder/, shown)
  }
})

test(
  'installing and upgrading into a non-ASCII directory path succeeds with valid SKILL.md and zero mojibake siblings',
  timeout,
  (t) => {
    const { run, dir } = rig(t)
    const userDir = join(dir, '用户')
    const skillsParent = join(userDir, '技能-测试')
    const skills = join(skillsParent, 'skills')
    mkdirSync(skills, { recursive: true })

    const [installedRow] = done(run(['--to', skills]), 1)
    assert.equal(installedRow.get('action'), 'installed')
    assert.ok(samePath(value(installedRow, 'folder'), skills), `folder=${installedRow.get('folder')}`)
    assert.equal(
      readFileSync(join(skills, 'sidelit', 'SKILL.md'), 'utf8'),
      readFileSync(join(SKILL, 'SKILL.md'), 'utf8'),
    )
    assert.deepEqual(readdirSync(userDir), ['技能-测试'])
    assert.deepEqual(readdirSync(skillsParent), ['skills'])
    assert.deepEqual(readdirSync(skills), ['sidelit'])

    writeFileSync(join(skills, 'sidelit', 'marker.txt'), 'first-copy')
    const [upgradedRow] = done(run(['--to', skills]), 1)
    assert.equal(upgradedRow.get('action'), 'upgraded')
    assert.ok(samePath(value(upgradedRow, 'folder'), skills), `folder=${upgradedRow.get('folder')}`)
    const backup = value(upgradedRow, 'backup')
    assert.equal(
      readFileSync(join(skills, 'sidelit', 'SKILL.md'), 'utf8'),
      readFileSync(join(SKILL, 'SKILL.md'), 'utf8'),
    )
    assert.equal(readFileSync(join(backup, 'marker.txt'), 'utf8'), 'first-copy')
    assert.deepEqual(readdirSync(userDir), ['技能-测试'])
    assert.deepEqual(readdirSync(skillsParent), ['skills'])
    assert.deepEqual(readdirSync(skills).toSorted(), [basename(backup), 'sidelit'].toSorted())
  },
)

test(
  'concurrent upgrade pausing before prune and --uninstall never mutually destroy user backups',
  timeout,
  async (t) => {
    const { run, dir, user } = rig(t)
    const skills = join(dir, 'skills-concurrent')
    mkdirSync(skills)
    done(run(['--to', skills]), 1)
    writeFileSync(join(skills, 'sidelit', 'v1.txt'), 'v1-data')

    const installed = join(skills, 'sidelit')
    const pauseMarker = join(dir, 'a-before-prune')
    const releaseMarker = join(dir, 'release-a')
    const preload = join(dir, 'pause-before-prune.mjs')
    writeFileSync(
      preload,
      [
        "import fs from 'node:fs'",
        "import { syncBuiltinESMExports } from 'node:module'",
        "import path from 'node:path'",
        `const targetSkill = path.resolve(${JSON.stringify(installed)}).toLowerCase()`,
        `const pauseMarker = ${JSON.stringify(pauseMarker)}`,
        `const releaseMarker = ${JSON.stringify(releaseMarker)}`,
        'const realRenameSync = fs.renameSync',
        'const sleepBuf = new Int32Array(new SharedArrayBuffer(4))',
        'fs.renameSync = function patchedRenameSync(from, to) {',
        '  const result = realRenameSync.call(this, from, to)',
        "  if (path.resolve(String(to)).toLowerCase() === targetSkill && path.basename(String(from)).startsWith('sidelit.new-')) {",
        "    fs.writeFileSync(pauseMarker, 'paused')",
        '    const deadline = Date.now() + 15_000',
        '    while (!fs.existsSync(releaseMarker) && Date.now() < deadline) Atomics.wait(sleepBuf, 0, 0, 20)',
        '  }',
        '  return result',
        '}',
        'syncBuiltinESMExports()',
      ].join('\n'),
    )

    const env = { ...inherited, HOME: user, USERPROFILE: user, SIDELIT_HOME: join(dir, 'sidelit-home') }
    const spawnInstall = (args: string[], extraNodeArgs: string[] = []) => {
      const child = spawn(process.execPath, [...extraNodeArgs, INSTALL, ...args], {
        cwd: ROOT,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      let stdout = ''
      let stderr = ''
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk
      })
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk
      })
      let exited = false
      const donePromise = new Promise<Run>((resolveRun, rejectRun) => {
        child.on('error', rejectRun)
        child.on('close', (code) => {
          exited = true
          resolveRun({ code, stdout, stderr, out: lines(stdout), err: lines(stderr) })
        })
      })
      return { child, done: donePromise, isExited: () => exited }
    }

    const procA = spawnInstall(['--to', skills], ['--import', pathToFileURL(preload).href])
    t.after(() => {
      try {
        writeFileSync(releaseMarker, 'release')
      } catch {}
      procA.child.kill()
    })

    for (const deadline = Date.now() + 15_000; !existsSync(pauseMarker); await delay(20)) {
      if (procA.isExited() || Date.now() > deadline) {
        const resA = await procA.done
        assert.fail(
          `Process A did not pause before prune: exit ${resA.code}\nstdout:\n${resA.stdout}\nstderr:\n${resA.stderr}`,
        )
      }
    }

    writeFileSync(join(installed, 'v2.txt'), 'v2-data')
    const procB = spawnInstall(['--uninstall', '--to', skills])
    t.after(() => procB.child.kill())

    // Wait for Process B to either finish (snapshot/fail-fast lock) or wait on Process A's lock, then release Process A.
    for (const deadline = Date.now() + 2_000; !procB.isExited() && Date.now() < deadline; await delay(20)) {}
    writeFileSync(releaseMarker, 'release')

    const [resA, resB] = await Promise.all([procA.done, procB.done])
    const shown =
      `A exit=${resA.code}\nA stdout:\n${resA.stdout}\nA stderr:\n${resA.stderr}\n` +
      `B exit=${resB.code}\nB stdout:\n${resB.stdout}\nB stderr:\n${resB.stderr}`
    assert.equal(resA.code, 0, shown)

    const remaining = backups(skills)
    assert.ok(remaining.length >= 1, `all backups were destroyed!\n${shown}`)
    assert.deepEqual(
      readdirSync(skills).filter((name) => name.includes('.new-')),
      [],
      `leftover staging dir:\n${shown}`,
    )

    if (resB.code === 0) {
      assert.equal(existsSync(installed), false, shown)
      const [rowB] = done(resB, 1)
      const backupB = value(rowB, 'backup')
      assert.ok(existsSync(backupB), `Process B backup ${backupB} was pruned by Process A\n${shown}`)
      assert.equal(readFileSync(join(backupB, 'v2.txt'), 'utf8'), 'v2-data', shown)
      assert.ok(existsSync(join(backupB, 'SKILL.md.old')), shown)
    } else {
      assert.equal(resB.code, 1, shown)
      const [rowA] = done(resA, 1)
      const backupA = value(rowA, 'backup')
      assert.ok(existsSync(backupA), `Process A backup ${backupA} disappeared\n${shown}`)
      assert.equal(readFileSync(join(backupA, 'v1.txt'), 'utf8'), 'v1-data', shown)
      assert.equal(readFileSync(join(installed, 'v2.txt'), 'utf8'), 'v2-data', shown)
    }
  },
)

test(
  'an injected fs failure prints a clean error line on stderr without a raw Node stack trace and exits 1',
  timeout,
  (t) => {
    const { dir, user } = rig(t)
    const skills = join(dir, 'skills-fs-fail')
    mkdirSync(skills)
    const targetSkill = join(skills, 'sidelit')

    const preload = join(dir, 'fail-fs.mjs')
    writeFileSync(
      preload,
      [
        "import fs from 'node:fs'",
        "import { syncBuiltinESMExports } from 'node:module'",
        "import path from 'node:path'",
        `const skillsRoot = path.resolve(${JSON.stringify(skills)}).toLowerCase()`,
        `const targetSkill = path.resolve(${JSON.stringify(targetSkill)}).toLowerCase()`,
        "const fail = () => Object.assign(new Error('EACCES: injected fs failure'), { code: 'EACCES' })",
        'const insideSkills = (p) => path.resolve(String(p)).toLowerCase().startsWith(skillsRoot)',
        'const realCpSync = fs.cpSync',
        'fs.cpSync = function patchedCpSync(src, dest, opts) {',
        '  if (insideSkills(dest)) throw fail()',
        '  return realCpSync.call(this, src, dest, opts)',
        '}',
        'const realCopyFileSync = fs.copyFileSync',
        'fs.copyFileSync = function patchedCopyFileSync(src, dest, mode) {',
        '  if (insideSkills(dest)) throw fail()',
        '  return realCopyFileSync.call(this, src, dest, mode)',
        '}',
        'const realRenameSync = fs.renameSync',
        'fs.renameSync = function patchedRenameSync(from, to) {',
        '  if (path.resolve(String(to)).toLowerCase() === targetSkill) throw fail()',
        '  return realRenameSync.call(this, from, to)',
        '}',
        'syncBuiltinESMExports()',
      ].join('\n'),
    )

    const env = { ...inherited, HOME: user, USERPROFILE: user, SIDELIT_HOME: join(dir, 'sidelit-home') }
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, INSTALL, '--to', skills], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 45_000,
    })
    const shown = `exit ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`
    assert.equal(result.status, 1, shown)
    assert.match(result.stderr, /^error: \S/m, shown)
    assert.match(result.stderr, /injected fs failure/, shown)
    assert.doesNotMatch(result.stderr, /^\s+at\s+/m, shown)
    assert.doesNotMatch(result.stderr, /^Error:/m, shown)
  },
)

test(
  '--status --json is strictly read-only, honors CLAUDE_CONFIG_DIR, and classifies absent, installed, linked, and blocked targets',
  timeout,
  (t) => {
    const { run, dir, user } = rig(t)
    const customClaude = join(dir, 'custom-claude-config')
    const defaultAgents = join(user, '.agents', 'skills')

    // 1. Missing default targets: --status --json must not create folders, locks, or files.
    const emptyStatus = parseStatusJson(run(['--status', '--json'], ROOT, { CLAUDE_CONFIG_DIR: customClaude }))
    assert.equal(emptyStatus.ok, true)
    assert.match(emptyStatus.result.bundledVersion, /^\d+\.\d+\.\d+/)
    assert.equal(emptyStatus.result.targets.length, 2)
    assert.ok(samePath(emptyStatus.result.targets[0]?.folder ?? '', join(customClaude, 'skills')))
    assert.ok(samePath(emptyStatus.result.targets[1]?.folder ?? '', defaultAgents))
    for (const target of emptyStatus.result.targets) {
      assert.equal(target.state, 'absent')
      assert.match(target.stamp, /^[0-9a-f]{16}$/)
      assert.equal(target.installedVersion, undefined)
      assert.equal(target.reason, undefined)
    }
    assert.equal(existsSync(customClaude), false, '--status must not create CLAUDE_CONFIG_DIR')
    assert.equal(existsSync(join(user, '.agents')), false, '--status must not create ~/.agents')

    // 2. Installed, linked, and every blocked condition via explicit --to targets.
    const installedDir = join(dir, 't-installed')
    mkdirSync(join(installedDir, 'sidelit'), { recursive: true })
    writeFileSync(join(installedDir, 'sidelit', 'SKILL.md'), '---\nname: sidelit\nmetadata:\n  version: 0.6.1\n---\n')

    const linkedTarget = join(dir, 'external-skill')
    mkdirSync(linkedTarget, { recursive: true })
    writeFileSync(join(linkedTarget, 'SKILL.md'), '---\nname: sidelit\nversion: 0.6.2\n---\n')
    const linkedDir = join(dir, 't-linked')
    mkdirSync(linkedDir, { recursive: true })
    linkDir(linkedTarget, join(linkedDir, 'sidelit'))

    const gitDir = join(dir, 't-git')
    mkdirSync(join(gitDir, 'sidelit', '.git'), { recursive: true })
    writeFileSync(join(gitDir, 'sidelit', 'SKILL.md'), '---\nname: sidelit\n---\n')

    const missingSkillDir = join(dir, 't-missing-skill')
    mkdirSync(join(missingSkillDir, 'sidelit'), { recursive: true })

    const fileDestDir = join(dir, 't-dest-file')
    mkdirSync(fileDestDir, { recursive: true })
    writeFileSync(join(fileDestDir, 'sidelit'), 'not a directory')

    const folderFile = join(dir, 't-folder-file')
    writeFileSync(folderFile, 'not a folder')

    const backupMarkerDir = join(dir, 't-backup-marker')
    mkdirSync(join(backupMarkerDir, 'sidelit'), { recursive: true })
    writeFileSync(join(backupMarkerDir, 'sidelit', 'SKILL.md'), '---\nname: sidelit\n---\n')
    writeFileSync(join(backupMarkerDir, 'sidelit', 'SKILL.md.old'), 'existing backup')

    const allDirs = [installedDir, linkedDir, gitDir, missingSkillDir, fileDestDir, folderFile, backupMarkerDir]
    const status = parseStatusJson(run(['--status', '--json', ...allDirs.flatMap((folder) => ['--to', folder])]))
    assert.equal(status.ok, true)
    const byFolder = (folder: string): StatusTarget => {
      const found = status.result.targets.find((entry) => samePath(entry.folder, folder))
      assert.ok(found, `missing target ${folder}`)
      return found
    }

    const installed = byFolder(installedDir)
    assert.equal(installed.state, 'installed')
    assert.equal(installed.installedVersion, '0.6.1')
    assert.match(installed.stamp, /^[0-9a-f]{16}$/)

    const linked = byFolder(linkedDir)
    assert.equal(linked.state, 'linked')
    assert.equal(linked.installedVersion, '0.6.2')
    assert.match(linked.stamp, /^[0-9a-f]{16}$/)

    const blockedGit = byFolder(gitDir)
    assert.equal(blockedGit.state, 'blocked')
    assert.equal(blockedGit.reason, 'git_checkout')

    const blockedMissing = byFolder(missingSkillDir)
    assert.equal(blockedMissing.state, 'blocked')
    assert.equal(blockedMissing.reason, 'missing_skill_md')

    const blockedDestFile = byFolder(fileDestDir)
    assert.equal(blockedDestFile.state, 'blocked')
    assert.ok(typeof blockedDestFile.reason === 'string' && blockedDestFile.reason.length > 0)

    const blockedFolderFile = byFolder(folderFile)
    assert.equal(blockedFolderFile.state, 'blocked')
    assert.ok(typeof blockedFolderFile.reason === 'string' && blockedFolderFile.reason.length > 0)

    const blockedMarker = byFolder(backupMarkerDir)
    assert.equal(blockedMarker.state, 'blocked')
    assert.equal(blockedMarker.reason, 'backup_marker_conflict')

    // Zero lock files created by read-only --status.
    for (const folder of [installedDir, linkedDir, gitDir, missingSkillDir, fileDestDir, backupMarkerDir]) {
      assert.equal(existsSync(join(folder, '.sidelit-install.lock')), false)
    }
  },
)

test(
  '--expect-stamp with --json guards absent-to-created and installed-to-modified drift while allowing matching mutations',
  timeout,
  (t) => {
    const { run, dir } = rig(t)

    // 1. Stale stamp on a non-existent folder fails with conflict without creating the folder.
    const missingSkills = join(dir, 'never-created-skills')
    const badStampRes = run(['--to', missingSkills, '--expect-stamp', '0000000000000000', '--json'])
    const badStampJson = parseErrorJson(badStampRes)
    assert.equal(badStampJson.ok, false)
    assert.equal(badStampJson.error.code, 'conflict')
    assert.equal(existsSync(missingSkills), false, 'conflict on absent folder must not create folder')

    // 2. Absent -> created drift before install aborts untouched with conflict.
    const driftAbsent = join(dir, 'drift-absent')
    const absentStatus = parseStatusJson(run(['--status', '--json', '--to', driftAbsent]))
    const absentStamp = absentStatus.result.targets[0]?.stamp ?? assert.fail('missing stamp')
    mkdirSync(join(driftAbsent, 'sidelit'), { recursive: true })
    writeFileSync(join(driftAbsent, 'sidelit', 'SKILL.md'), '---\nname: sidelit\nversion: 0.1.0\n---\n')
    const beforeDriftAbsent = tree(driftAbsent)

    const absentConflictJson = parseErrorJson(run(['--to', driftAbsent, '--expect-stamp', absentStamp, '--json']))
    assert.equal(absentConflictJson.ok, false)
    assert.equal(absentConflictJson.error.code, 'conflict')
    assert.deepEqual(tree(driftAbsent), beforeDriftAbsent, 'absent->created conflict must leave target untouched')

    // 3. Matching stamp installs cleanly; installed -> modified drift aborts untouched with conflict.
    const skills = join(dir, 'stamped-lifecycle')
    const initialStamp =
      parseStatusJson(run(['--status', '--json', '--to', skills])).result.targets[0]?.stamp ??
      assert.fail('missing initial stamp')
    const installedJson = parseActionJson(run(['--to', skills, '--expect-stamp', initialStamp, '--json']))
    assert.equal(installedJson.ok, true)
    assert.equal(installedJson.result.results[0]?.action, 'installed')
    const installedStamp = installedJson.result.results[0]?.stamp ?? assert.fail('missing installed stamp')
    assert.notEqual(installedStamp, initialStamp)

    // Mutate SKILL.md so stamp drifts, then attempt upgrade and uninstall with the stale stamp.
    writeFileSync(join(skills, 'sidelit', 'SKILL.md'), '---\nname: sidelit\nmetadata:\n  version: 0.9.9\n---\nmodified')
    const beforeModified = tree(skills)
    for (const args of [
      ['--to', skills, '--expect-stamp', installedStamp, '--json'],
      ['--uninstall', '--to', skills, '--expect-stamp', installedStamp, '--json'],
    ]) {
      const conflictJson = parseErrorJson(run(args))
      assert.equal(conflictJson.ok, false)
      assert.equal(conflictJson.error.code, 'conflict')
      assert.deepEqual(tree(skills), beforeModified)
    }

    // 4. --expect-stamp without a single --to fails with usage code.
    assert.equal(parseErrorJson(run(['--expect-stamp', installedStamp, '--json'])).error.code, 'usage')
  },
)

test(
  'install, upgrade, and --uninstall with --json return single-line envelopes, fresh stamps, and preserve backups',
  timeout,
  (t) => {
    const { run, dir } = rig(t)
    const skills = join(dir, 'json-lifecycle')
    mkdirSync(skills, { recursive: true })

    // Install
    const installRun = run(['--to', skills, '--json'])
    const installJson = parseActionJson(installRun)
    assert.equal(installRun.out.length, 1, `expected single-line JSON stdout:\n${installRun.stdout}`)
    assert.equal(installJson.ok, true)
    assert.match(installJson.result.bundledVersion, /^\d+\.\d+\.\d+/)
    assert.equal(installJson.result.results.length, 1)
    const inst = installJson.result.results[0] ?? assert.fail('missing install result')
    assert.ok(samePath(inst.folder, skills))
    assert.ok(samePath(inst.path, join(skills, 'sidelit')))
    assert.equal(inst.action, 'installed')
    assert.equal(inst.backup, undefined)
    assert.match(inst.stamp, /^[0-9a-f]{16}$/)

    // Upgrade (with matching --expect-stamp after marker edit) preserves backup and updates stamp
    writeFileSync(join(skills, 'sidelit', 'custom-marker.txt'), 'before-upgrade')
    const preUpgradeStamp =
      parseStatusJson(run(['--status', '--json', '--to', skills])).result.targets[0]?.stamp ??
      assert.fail('missing pre-upgrade stamp')
    const upgradeRun = run(['--to', skills, '--expect-stamp', preUpgradeStamp, '--json'])
    const upgradeJson = parseActionJson(upgradeRun)
    assert.equal(upgradeRun.out.length, 1)
    const upg = upgradeJson.result.results[0] ?? assert.fail('missing upgrade result')
    assert.equal(upg.action, 'upgraded')
    assert.ok(typeof upg.backup === 'string' && existsSync(join(upg.backup, 'custom-marker.txt')))
    assert.ok(existsSync(join(upg.backup, 'SKILL.md.old')))
    assert.match(upg.stamp, /^[0-9a-f]{16}$/)

    // Uninstall (with matching --expect-stamp) moves skill to backup and updates stamp to absent stamp
    writeFileSync(join(skills, 'sidelit', 'before-uninstall.txt'), 'kept-in-backup')
    const preUninstallStamp =
      parseStatusJson(run(['--status', '--json', '--to', skills])).result.targets[0]?.stamp ??
      assert.fail('missing pre-uninstall stamp')
    const uninstallRun = run(['--uninstall', '--to', skills, '--expect-stamp', preUninstallStamp, '--json'])
    const uninstallJson = parseActionJson(uninstallRun)
    assert.equal(uninstallRun.out.length, 1)
    const uninst = uninstallJson.result.results[0] ?? assert.fail('missing uninstall result')
    assert.equal(uninst.action, 'uninstalled')
    assert.ok(typeof uninst.backup === 'string' && existsSync(join(uninst.backup, 'before-uninstall.txt')))
    assert.equal(existsSync(join(skills, 'sidelit')), false)
    assert.match(uninst.stamp, /^[0-9a-f]{16}$/)
    assert.notEqual(uninst.stamp, upg.stamp)

    // Subsequent status matches post-uninstall stamp and reports absent
    const afterStatus = parseStatusJson(run(['--status', '--json', '--to', skills]))
    assert.equal(afterStatus.result.targets[0]?.state, 'absent')
    assert.equal(afterStatus.result.targets[0]?.stamp, uninst.stamp)
  },
)

test(
  'default install and --uninstall without --to honor CLAUDE_CONFIG_DIR when ~/.claude/skills and ~/.agents/skills do not exist',
  timeout,
  (t) => {
    const { run, dir, user } = rig(t)
    const customClaude = join(dir, 'custom-claude-config')
    const customSkills = join(customClaude, 'skills')
    mkdirSync(customSkills, { recursive: true })
    const extraEnv = { CLAUDE_CONFIG_DIR: customClaude }

    assert.equal(existsSync(join(user, '.claude', 'skills')), false)
    assert.equal(existsSync(join(user, '.agents', 'skills')), false)

    // 1. --status --json reports <CLAUDE_CONFIG_DIR>/skills as absent.
    const beforeStatus = parseStatusJson(run(['--status', '--json'], ROOT, extraEnv))
    assert.equal(beforeStatus.ok, true)
    const beforeTarget = beforeStatus.result.targets.find((entry) => samePath(entry.folder, customSkills))
    assert.ok(beforeTarget, `missing ${customSkills} in ${JSON.stringify(beforeStatus.result.targets)}`)
    assert.equal(beforeTarget.state, 'absent')

    // 2. Default install (without --to) installs sidelit into <CLAUDE_CONFIG_DIR>/skills/sidelit.
    const installJson = parseActionJson(run(['--json'], ROOT, extraEnv))
    assert.equal(installJson.ok, true)
    assert.equal(installJson.result.results.length, 1)
    const installed = installJson.result.results[0] ?? assert.fail('missing install result')
    assert.ok(samePath(installed.folder, customSkills), `folder=${installed.folder}`)
    assert.ok(samePath(installed.path, join(customSkills, 'sidelit')), `path=${installed.path}`)
    assert.equal(installed.action, 'installed')
    assert.ok(existsSync(join(customSkills, 'sidelit', 'SKILL.md')))
    assert.equal(existsSync(join(user, '.claude')), false, 'install must not create ~/.claude')
    assert.equal(existsSync(join(user, '.agents')), false, 'install must not create ~/.agents')

    // 3. Subsequent --status --json reports <CLAUDE_CONFIG_DIR>/skills as installed.
    const afterInstallStatus = parseStatusJson(run(['--status', '--json'], ROOT, extraEnv))
    const installedTarget = afterInstallStatus.result.targets.find((entry) => samePath(entry.folder, customSkills))
    assert.ok(installedTarget, `missing ${customSkills} after install`)
    assert.equal(installedTarget.state, 'installed')
    assert.equal(installedTarget.installedVersion, installJson.result.bundledVersion)

    // 4. Default --uninstall (without --to) removes <CLAUDE_CONFIG_DIR>/skills/sidelit into a backup.
    const uninstallJson = parseActionJson(run(['--uninstall', '--json'], ROOT, extraEnv))
    assert.equal(uninstallJson.ok, true)
    assert.equal(uninstallJson.result.results.length, 1)
    const uninstalled = uninstallJson.result.results[0] ?? assert.fail('missing uninstall result')
    assert.ok(samePath(uninstalled.folder, customSkills), `folder=${uninstalled.folder}`)
    assert.equal(uninstalled.action, 'uninstalled')
    assert.ok(typeof uninstalled.backup === 'string' && existsSync(join(uninstalled.backup, 'SKILL.md.old')))
    assert.equal(existsSync(join(customSkills, 'sidelit')), false)

    const afterUninstallStatus = parseStatusJson(run(['--status', '--json'], ROOT, extraEnv))
    const absentTarget = afterUninstallStatus.result.targets.find((entry) => samePath(entry.folder, customSkills))
    assert.ok(absentTarget, `missing ${customSkills} after uninstall`)
    assert.equal(absentTarget.state, 'absent')
  },
)

// ── Helpers ─────────────────────────────────────────────────────────────────

type Row = Map<string, string>

interface Run {
  code: number | null
  stdout: string
  stderr: string
  out: string[]
  err: string[]
}

/**
 * A temporary folder, with an empty home in it that HOME and USERPROFILE point to for the script. `run` starts the
 * install script that lies in `repo`, from there.
 */
function rig(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'sidelit-install-script-')))
  const user = join(dir, 'user')
  mkdirSync(user)
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }))
  const env = { ...inherited, HOME: user, USERPROFILE: user, SIDELIT_HOME: join(dir, 'sidelit-home') }

  function run(args: string[], repo = ROOT, extraEnv: Record<string, string> = {}): Run {
    const result = spawnSync(process.execPath, [join(repo, 'tools', 'install.mjs'), ...args], {
      cwd: repo,
      env: { ...env, ...extraEnv },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 45_000,
    })
    const { status: code, stdout, stderr } = result
    return { code, stdout, stderr, out: lines(stdout), err: lines(stderr) }
  }
  return { run, dir, user }
}

interface StatusTarget {
  folder: string
  path: string
  state: 'absent' | 'installed' | 'linked' | 'blocked'
  installedVersion?: string
  stamp: string
  reason?: string
}

interface ActionResult {
  folder: string
  path: string
  action: 'installed' | 'upgraded' | 'uninstalled' | 'absent'
  backup?: string
  stamp: string
}

function parseSingleJson(run: Run, expectedCode: number): unknown {
  const shown = `exit ${run.code}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`
  assert.equal(run.code, expectedCode, shown)
  assert.equal(run.out.length, 1, `expected single-line JSON:\n${shown}`)
  return JSON.parse(run.out[0] ?? '')
}

function parseStatusJson(run: Run): { ok: true; result: { bundledVersion: string; targets: StatusTarget[] } } {
  return parseSingleJson(run, 0) as { ok: true; result: { bundledVersion: string; targets: StatusTarget[] } }
}

function parseActionJson(run: Run): { ok: true; result: { bundledVersion: string; results: ActionResult[] } } {
  return parseSingleJson(run, 0) as { ok: true; result: { bundledVersion: string; results: ActionResult[] } }
}

function parseErrorJson(run: Run): { ok: false; error: { code: string; message: string } } {
  return parseSingleJson(run, 1) as { ok: false; error: { code: string; message: string } }
}

/** A run that worked on `count` folders: exit 0, one field line per folder, then next. Returns the folder lines. */
function done(run: Run, count: number): [Row, ...Row[]] {
  assert.equal(run.code, 0, `exit ${run.code}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`)
  assert.equal(run.out.length, count + 1, `not ${count} folder lines and next:\n${run.stdout}`)
  assert.match(run.out.at(-1) ?? '', /^next: /, `stdout does not end with next:\n${run.stdout}`)
  return run.out.slice(0, -1).map(fields) as [Row, ...Row[]]
}

function backups(skills: string): string[] {
  return readdirSync(skills).filter((name) => name.startsWith('sidelit.old-'))
}

/** Every file and folder below `root` with its contents. */
function tree(root: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(root, { recursive: true, encoding: 'utf8' }).map((name) => {
      const path = join(root, name)
      return [name, lstatSync(path).isFile() ? readFileSync(path, 'utf8') : 'directory']
    }),
  )
}

function linkDir(target: string, link: string): void {
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
}

function samePath(a: string, b: string): boolean {
  return resolve(a).toLowerCase() === resolve(b).toLowerCase()
}

const slashes = (text: string) => text.replaceAll('\\', '/')

/** Whether `text` names `path`, as it is, with forward slashes or JSON-escaped. */
function mentions(text: string, path: string): boolean {
  return [path, slashes(path), JSON.stringify(path).slice(1, -1)].some((form) => text.includes(form))
}

function lines(text: string): string[] {
  return text === '' ? [] : text.replace(/\r?\n$/, '').split(/\r?\n/)
}

/** The fields of a field line in their order, each value as written. */
function fields(text: string): Row {
  const found: Row = new Map()
  const pair = /([A-Za-z][\w.]*)=("(?:[^"\\]|\\.)*"|[^\s"]+)(?: |$)/y
  while (pair.lastIndex < text.length) {
    const match = pair.exec(text) ?? assert.fail(`Not a field line: ${text}`)
    found.set(match[1] as string, match[2] as string)
  }
  return found
}

/** A field's value, unquoted when the line had to quote it. */
function value(row: Row, name: string): string {
  const raw = row.get(name) ?? assert.fail(`no ${name} in ${[...row].map(([k, v]) => `${k}=${v}`).join(' ')}`)
  return raw.startsWith('"') ? JSON.parse(raw) : raw
}

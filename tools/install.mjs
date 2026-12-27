// Installs, upgrades and removes the skill in the person's skills folders, as real copies with one backup.
// node tools/install.mjs [--to <skills folder>]... [--uninstall] [--replace-git]
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const SOURCE = fileURLToPath(new URL('../sidelit/', import.meta.url))
const NAME = 'sidelit'
const LOCK_NAME = '.sidelit-install.lock'
const LOCK_TOKEN = /^(\d+)-[0-9a-f]{12}$/
const LOCK_WAIT_MS = 5_000
const USAGE = 'Usage: node tools/install.mjs [--to <skills folder>]... [--uninstall] [--replace-git]'
const HELP = `${USAGE}

Installs, upgrades, or removes sidelit as real file copies, keeping one backup of any replaced copy.
Without --to, installs into ~/.claude/skills and ~/.agents/skills (whichever exist).

Options:
  --to <dir>     Install into or uninstall from <dir>/sidelit (repeatable)
  --uninstall    Move the installed sidelit folder aside into a backup
  --replace-git  Replace or uninstall a sidelit folder containing a .git checkout
  -h, --help     Show this help and exit`

function fail(message) {
  throw new Error(`usage: ${message}`)
}

const field = (value) => (/[\s"]/.test(value) ? JSON.stringify(value) : value)
const key = (dir) => (process.platform === 'win32' ? dir.toLowerCase() : dir)

function canonical(dir) {
  let probe = path.resolve(dir)
  const tail = []
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe)
    if (parent === probe) break
    tail.unshift(path.basename(probe))
    probe = parent
  }
  const base = fs.existsSync(probe) ? fs.realpathSync(probe) : probe
  return tail.length ? path.join(base, ...tail) : base
}

const isRegularFile = (p) => {
  try {
    return fs.lstatSync(p, { throwIfNoEntry: false })?.isFile() === true
  } catch (error) {
    if (error?.code === 'ENOTDIR') return false
    throw error
  }
}
const isFileFollowingLinks = (p) => {
  try {
    return fs.statSync(p, { throwIfNoEntry: false })?.isFile() === true
  } catch (error) {
    if (error?.code === 'ENOTDIR') return false
    throw error
  }
}
function contains(parent, child) {
  const rel = path.relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}
function overlaps(a, b) {
  const na = key(path.resolve(a))
  const nb = key(path.resolve(b))
  return na === nb || contains(na, nb) || contains(nb, na)
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function readLockDir(dir) {
  try {
    return fs.readdirSync(dir)
  } catch (error) {
    return error?.code === 'ENOENT' ? 'missing' : null
  }
}

function reclaimInstallLock(lockDir) {
  const lstat = fs.lstatSync(lockDir, { throwIfNoEntry: false })
  if (!lstat) return true
  if (!lstat.isDirectory()) return false
  const entries = readLockDir(lockDir)
  if (entries === 'missing') return true
  if (!Array.isArray(entries)) return false
  if (entries.length === 0) {
    if (Date.now() - lstat.mtimeMs <= 2_000) return false
    try {
      fs.rmdirSync(lockDir)
      return true
    } catch (error) {
      return error?.code === 'ENOENT'
    }
  }
  const busy = entries.some((entry) => {
    const match = LOCK_TOKEN.exec(entry)
    return !match || isPidAlive(Number(match[1]))
  })
  if (busy) return false
  for (const entry of entries) {
    try {
      fs.unlinkSync(path.join(lockDir, entry))
    } catch (error) {
      if (error?.code !== 'ENOENT') return false
    }
  }
  try {
    fs.rmdirSync(lockDir)
  } catch {}
  return true
}

async function claimInstallLock(folder) {
  const lockDir = path.join(folder, LOCK_NAME)
  const tokenName = `${process.pid}-${randomBytes(6).toString('hex')}`
  const tokenFile = path.join(lockDir, tokenName)
  const deadline = Date.now() + LOCK_WAIT_MS
  let transientPerm = 0
  for (;;) {
    try {
      fs.mkdirSync(lockDir)
    } catch (error) {
      const code = error?.code
      // Windows NTFS returns EPERM/EACCES briefly while a concurrent rmdir on the same path is pending delete.
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
        if (fs.existsSync(lockDir)) {
          transientPerm = 0
          if (reclaimInstallLock(lockDir)) continue
        } else if (++transientPerm <= 6) {
          await sleep(25 * transientPerm)
          continue
        } else {
          throw error
        }
      } else if (code !== 'EEXIST') {
        throw error
      } else if (reclaimInstallLock(lockDir)) {
        continue
      }
      if (Date.now() >= deadline) throw new Error(`Another sidelit install is running in ${folder}.`)
      await sleep(50)
      continue
    }
    try {
      fs.writeFileSync(tokenFile, '', { flag: 'wx' })
    } catch (error) {
      try {
        fs.rmdirSync(lockDir)
      } catch {}
      if (error?.code === 'ENOENT' && Date.now() < deadline) continue
      throw error
    }
    const seen = readLockDir(lockDir)
    if (!Array.isArray(seen) || !seen.includes(tokenName) || seen.some((e) => e !== tokenName && LOCK_TOKEN.test(e))) {
      try {
        fs.unlinkSync(tokenFile)
      } catch {}
      if (Date.now() >= deadline) throw new Error(`Another sidelit install is running in ${folder}.`)
      await sleep(50)
      continue
    }
    return () => {
      try {
        fs.unlinkSync(tokenFile)
      } catch {}
      try {
        fs.rmdirSync(lockDir)
      } catch {}
    }
  }
}

function validateSkill(skill, replaceGit) {
  const stat = fs.lstatSync(skill, { throwIfNoEntry: false })
  if (!stat) return { existed: false, isLink: false }
  if (stat.isSymbolicLink()) {
    if (fs.existsSync(skill) && !isFileFollowingLinks(path.join(skill, 'SKILL.md'))) {
      fail(`${skill} is not an installed skill: it holds no SKILL.md. Move it away first, or name another folder.`)
    }
    return { existed: true, isLink: true }
  }
  if (!isRegularFile(path.join(skill, 'SKILL.md'))) {
    fail(`${skill} is not an installed skill: it holds no SKILL.md. Move it away first, or name another folder.`)
  }
  if (fs.lstatSync(path.join(skill, 'SKILL.md.old'), { throwIfNoEntry: false })) {
    fail(`Cannot back up ${skill}: SKILL.md.old already exists. Move or remove it first.`)
  }
  if (fs.existsSync(path.join(skill, '.git')) && !replaceGit) {
    fail(`${skill} is a git repository, and replacing it is your decision. Pass --replace-git to replace it anyway.`)
  }
  return { existed: true, isLink: false }
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-')
const BACKUP = new RegExp(`^${NAME}\\.old-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z$`)

async function nextBackup(folder) {
  for (;;) {
    const candidate = path.join(folder, `${NAME}.old-${stamp()}`)
    if (!fs.lstatSync(candidate, { throwIfNoEntry: false })) return candidate
    await sleep(2)
  }
}

function listBackups(folder) {
  const names = []
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    const other = path.join(folder, entry.name)
    if (
      entry.isSymbolicLink() ||
      !entry.isDirectory() ||
      !BACKUP.test(entry.name) ||
      !isRegularFile(path.join(other, 'SKILL.md.old')) ||
      fs.existsSync(path.join(other, '.git'))
    )
      continue
    names.push(entry.name)
  }
  return names
}

// Older backups this installer made go once a newer one exists. Only entries snapshotted before this run are eligible.
// One holding a git checkout is the person's history and stays until they remove it. A backup that cannot be removed is
// reported, not fatal: the install itself is done.
function prune(folder, keep, priorBackups) {
  for (const name of priorBackups) {
    const other = path.join(folder, name)
    if (key(other) === key(keep)) continue
    const stat = fs.lstatSync(other, { throwIfNoEntry: false })
    if (
      !stat ||
      stat.isSymbolicLink() ||
      !stat.isDirectory() ||
      !isRegularFile(path.join(other, 'SKILL.md.old')) ||
      fs.existsSync(path.join(other, '.git'))
    )
      continue
    try {
      fs.rmSync(other, { recursive: true, force: true })
    } catch (error) {
      console.error(
        `warning: could not remove the older backup ${other}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
}

// A backup sits beside the skill, where the agents look for skills: without its SKILL.md it is none, so they do not load
// the old copy as a second sidelit. Renaming SKILL.md.old back restores it.
function setAside(skill, backup) {
  if (fs.lstatSync(path.join(skill, 'SKILL.md.old'), { throwIfNoEntry: false }))
    throw new Error(`Cannot back up ${skill}: SKILL.md.old already exists.`)
  fs.renameSync(skill, backup)
  try {
    fs.renameSync(path.join(backup, 'SKILL.md'), path.join(backup, 'SKILL.md.old'))
  } catch (error) {
    try {
      fs.renameSync(backup, skill)
    } catch {}
    throw error
  }
}
function putBack(backup, skill) {
  fs.renameSync(path.join(backup, 'SKILL.md.old'), path.join(backup, 'SKILL.md'))
  fs.renameSync(backup, skill)
}

const printLine = (line) =>
  console.log(
    Object.entries(line)
      .map(([name, value]) => `${name}=${field(value)}`)
      .join(' '),
  )

async function main() {
  const options = { to: [], uninstall: false, replaceGit: false }
  const argv = process.argv.slice(2)
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      console.log(HELP)
      process.exit(0)
    } else if (arg === '--uninstall') options.uninstall = true
    else if (arg === '--replace-git') options.replaceGit = true
    else if (arg === '--to') {
      if (!argv[i + 1] || argv[i + 1].startsWith('--')) fail(`--to needs a folder. ${USAGE}`)
      options.to.push(path.resolve(argv[++i]))
    } else fail(`"${arg}" is not an option here. ${USAGE}`)
  }

  // Both agents' homes when the person names none; Codex and agy read ~/.agents, Claude Code ~/.claude. A folder named
  // twice (or reached through a symlink/junction) is one target: a second pass would drop the real backup.
  const named = options.to.length
    ? options.to
    : ['.claude', '.agents'].map((dir) => path.join(os.homedir(), dir, 'skills')).filter((dir) => fs.existsSync(dir))
  const targets = [...new Map(named.map((dir) => [key(canonical(dir)), path.resolve(dir)])).values()]
  if (!targets.length) fail(`Neither ~/.claude/skills nor ~/.agents/skills exists. Pass --to <skills folder>. ${USAGE}`)

  // Every target is checked before any is changed: a refusal leaves all of them as they were.
  const src = canonical(SOURCE)
  const targetPaths = []
  for (const folder of targets) {
    for (let probe = folder; ; ) {
      let probeStat
      try {
        probeStat = fs.statSync(probe, { throwIfNoEntry: false })
      } catch (error) {
        if (error?.code !== 'ENOTDIR') throw error
      }
      if (probeStat) {
        if (!probeStat.isDirectory()) fail(`${folder} cannot be used: ${probe} is not a directory.`)
        break
      }
      try {
        if (fs.lstatSync(probe, { throwIfNoEntry: false })) {
          fail(`${folder} cannot be used: ${probe} is not a directory.`)
        }
      } catch (error) {
        if (error?.code !== 'ENOTDIR') throw error
      }
      const parent = path.dirname(probe)
      if (parent === probe) break
      probe = parent
    }
    const folderCanon = canonical(folder)
    const skillCanon = path.join(folderCanon, NAME)
    if (
      folderCanon.split(path.sep).some((s) => s.toLowerCase() === 'node_modules') ||
      skillCanon.split(path.sep).some((s) => s.toLowerCase() === 'node_modules')
    ) {
      fail(
        `${folder} is under node_modules, where Node 24 cannot run stripped TypeScript. Name a different skills folder with --to.`,
      )
    }
    if (overlaps(skillCanon, src) || contains(key(path.resolve(src)), key(path.resolve(folderCanon)))) {
      fail(`${folder} overlaps this repository's own source. Name a different skills folder with --to.`)
    }
    targetPaths.push({ folder, folderCanon, skillCanon })
    validateSkill(path.join(folder, NAME), options.replaceGit)
  }
  for (let i = 0; i < targetPaths.length; i++) {
    for (let j = i + 1; j < targetPaths.length; j++) {
      const a = targetPaths[i]
      const b = targetPaths[j]
      if (overlaps(a.skillCanon, b.folderCanon) || overlaps(b.skillCanon, a.folderCanon)) {
        fail(`Target folders overlap: ${a.folder} and ${b.folder}. Pass non-overlapping folders with --to.`)
      }
    }
  }

  for (const folder of targets) {
    if (options.uninstall && !fs.existsSync(folder)) {
      printLine({ folder, action: 'absent' })
      continue
    }
    if (!options.uninstall) fs.mkdirSync(folder, { recursive: true })
    const release = await claimInstallLock(folder)
    try {
      const skill = path.join(folder, NAME)
      const { existed, isLink } = validateSkill(skill, options.replaceGit)
      const priorBackups = listBackups(folder)
      if (options.uninstall) {
        if (!existed) {
          printLine({ folder, action: 'absent' })
          continue
        }
        if (isLink) {
          fs.unlinkSync(skill)
          printLine({ folder, action: 'uninstalled' })
          continue
        }
        const backup = await nextBackup(folder)
        setAside(skill, backup)
        prune(folder, backup, priorBackups)
        printLine({ folder, action: 'uninstalled', backup })
        continue
      }
      // Copy into a staging folder of this run's own, then swap: a failed copy leaves the installed skill as it was, and
      // a folder someone else left is never touched. Real files, never links: agy does not follow them.
      // Async fs.promises.cp avoids Node 24's Windows CP936 cpSync native crash on non-ASCII paths.
      const fresh = path.join(folder, `${NAME}.new-${stamp()}-${process.pid}`)
      try {
        await fs.promises.cp(SOURCE, fresh, { recursive: true, dereference: true })
      } catch (error) {
        try {
          fs.rmSync(fresh, { recursive: true, force: true })
        } catch {}
        throw error
      }
      let moved = false
      let movedLink = false
      const oldLink = isLink ? `${skill}.oldlink-${stamp()}-${process.pid}` : null
      const backedUp = existed && !isLink
      const backup = backedUp ? await nextBackup(folder) : ''
      try {
        if (oldLink) {
          fs.renameSync(skill, oldLink)
          movedLink = true
        } else if (existed) {
          setAside(skill, backup)
          moved = true
        }
        fs.renameSync(fresh, skill)
      } catch (error) {
        // Restore the old copy or link before removing staging so a cleanup failure cannot strand the install.
        try {
          if (movedLink && oldLink) fs.renameSync(oldLink, skill)
          if (moved) putBack(backup, skill)
        } catch (restoreError) {
          console.error(
            `warning: could not restore ${skill}: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`,
          )
        }
        try {
          fs.rmSync(fresh, { recursive: true, force: true })
        } catch (cleanupError) {
          console.error(
            `warning: could not remove staging directory ${fresh}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
          )
        }
        throw error
      }
      if (movedLink && oldLink) fs.unlinkSync(oldLink)
      if (backedUp) prune(folder, backup, priorBackups)
      printLine({ folder, action: existed ? 'upgraded' : 'installed', ...(backedUp && { backup }) })
    } finally {
      release()
    }
  }

  const check = path.join(targets[0], NAME, 'scripts', 'sidelit.mjs').replaceAll('\\', '/')
  const quotedCheck = check.includes('$') && !check.includes("'") ? `'${check}'` : `"${check}"`
  console.log(options.uninstall ? 'next: none' : `next: node ${quotedCheck} help`)
}

main().catch((err) => {
  console.error(`error: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { atomicCopy, atomicCopyTree } from './fsutil.js'
import { wrnError } from './errors.js'

export function getSessionsDir() {
  return path.join(process.env.WRN_HOME || path.join(os.homedir(), '.rabbit-warren'), 'sessions')
}

// Session names become directory names next to the `current` file
export function validateSessionName(name) {
  if (
    typeof name !== 'string' ||
    !name ||
    name === 'current' ||
    name.startsWith('.') ||
    /[/\\<>:"|?*\x00-\x1f]/.test(name)
  ) {
    throw wrnError(
      'INVALID_SESSION_NAME',
      `Invalid session name ${JSON.stringify(name)}: use letters, digits, - _ or . ` +
        '(not starting with a dot, no path separators, and not "current")'
    )
  }
  return name
}

export function validateRepoSlug(slug) {
  if (typeof slug !== 'string' || !slug || slug.startsWith('.') || /[/\\\x00]/.test(slug)) {
    throw wrnError('INVALID_REPO', `Invalid repo id ${JSON.stringify(slug)}`)
  }
  return slug
}

function sessionDir(name) {
  return path.join(getSessionsDir(), validateSessionName(name))
}

export function getSessionStashDir(sessionName, repoSlug) {
  return path.join(sessionDir(sessionName), validateRepoSlug(repoSlug))
}

export function getExtrasDir(sessionName) {
  return path.join(sessionDir(sessionName), '__extras__')
}

export function activeSession() {
  const currentFile = path.join(getSessionsDir(), 'current')
  if (!fs.existsSync(currentFile)) return null
  return fs.readFileSync(currentFile, 'utf8').trim() || null
}

export function setActiveSession(name) {
  validateSessionName(name)
  const sessionsDir = getSessionsDir()
  fs.mkdirSync(sessionsDir, { recursive: true })
  const session = readSession(name) || { name, timestamp: null, repos: {}, extras: [] }
  session.timestamp = Date.now()
  writeSession(session)
  fs.writeFileSync(path.join(sessionsDir, 'current'), name)
}

export function clearActiveSession() {
  const currentFile = path.join(getSessionsDir(), 'current')
  if (fs.existsSync(currentFile)) fs.unlinkSync(currentFile)
}

export function readSession(name) {
  const file = path.join(sessionDir(name), 'session.json')
  if (!fs.existsSync(file)) return null
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

export function writeSession(session) {
  const dir = sessionDir(session.name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify(session, null, 2))
}

export function registerRepo(sessionName, repoSlug, repoPath) {
  let session = readSession(sessionName)
  if (!session) session = { name: sessionName, timestamp: Date.now(), repos: {}, extras: [] }
  session.repos[repoSlug] = { repoSlug, repoPath }
  writeSession(session)
}

export function removeRepo(sessionName, repoSlug) {
  const session = readSession(sessionName)
  if (!session) return
  delete session.repos[repoSlug]
  writeSession(session)
}

export function listSessions() {
  const sessionsDir = getSessionsDir()
  if (!fs.existsSync(sessionsDir)) return []
  return fs
    .readdirSync(sessionsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'current')
    .map((e) => {
      try {
        return readSession(e.name)
      } catch {
        return { name: e.name, timestamp: 0, repos: {}, extras: [] }
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.timestamp - a.timestamp)
}

export function mostRecentSession() {
  return listSessions()[0] || null
}

export function deleteSession(name) {
  const dir = sessionDir(name)
  fs.rmSync(dir, { recursive: true, force: true })
}

// extras: arbitrary files/folders tracked beyond git repos

export function addExtra(sessionName, absPath) {
  const stat = fs.statSync(absPath)
  let session = readSession(sessionName)
  if (!session) session = { name: sessionName, timestamp: Date.now(), repos: {}, extras: [] }
  if (!session.extras) session.extras = []
  const isDir = stat.isDirectory()
  if (!session.extras.find((e) => e.originalPath === absPath)) {
    session.extras.push({ originalPath: absPath, isDir })
  }
  writeSession(session)
}

export function removeExtra(sessionName, absPath) {
  const session = readSession(sessionName)
  if (!session || !session.extras) return
  session.extras = session.extras.filter((e) => e.originalPath !== absPath)
  writeSession(session)
  const hash = createHash('sha1').update(absPath).digest('hex').slice(0, 8)
  fs.rmSync(path.join(getExtrasDir(sessionName), hash), { recursive: true, force: true })
}

export function captureExtra(sessionName, absPath) {
  const stat = fs.statSync(absPath)
  const isDir = stat.isDirectory()
  const hash = createHash('sha1').update(absPath).digest('hex').slice(0, 8)
  const extraDir = path.join(getExtrasDir(sessionName), hash)
  // Written beside the previous copy and swapped in: a failed copy keeps it
  const tmp = `${extraDir}.new-${process.pid}`
  fs.rmSync(tmp, { recursive: true, force: true })
  try {
    fs.mkdirSync(tmp, { recursive: true })
    fs.writeFileSync(path.join(tmp, 'meta.json'), JSON.stringify({ originalPath: absPath, isDir }))
    if (isDir) {
      fs.cpSync(absPath, path.join(tmp, 'data'), { recursive: true, verbatimSymlinks: true })
    } else {
      fs.copyFileSync(absPath, path.join(tmp, 'data'))
    }
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true })
    throw err
  }
  fs.rmSync(extraDir, { recursive: true, force: true })
  fs.renameSync(tmp, extraDir)
}

// Re-copy every extra from disk, so a stash/swap/export holds its current
// content and not whatever it was when first tracked. Returns errors (a
// missing extra is skipped: its last copy stays).
export function captureExtras(sessionName) {
  const session = readSession(sessionName)
  const errors = []
  for (const { originalPath } of (session && session.extras) || []) {
    if (!fs.existsSync(originalPath)) continue
    try {
      captureExtra(sessionName, originalPath)
    } catch (err) {
      errors.push(`${originalPath}: ${err.message}`)
    }
  }
  return errors
}

export function restoreExtras(sessionName, { keep = false } = {}) {
  const extrasDir = getExtrasDir(sessionName)
  if (!fs.existsSync(extrasDir)) return
  // Only extras the session lists, whatever else the directory holds
  const listed = new Set(((readSession(sessionName) || {}).extras || []).map((e) => e.originalPath))
  const entries = fs
    .readdirSync(extrasDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.includes('.new-'))
    .filter((e) => {
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(extrasDir, e.name, 'meta.json'), 'utf8'))
        return listed.has(meta.originalPath)
      } catch {
        return false
      }
    })
  // Copy everything before deleting anything, so a failure part-way loses nothing
  for (const entry of entries) {
    const extraDir = path.join(extrasDir, entry.name)
    const meta = JSON.parse(fs.readFileSync(path.join(extraDir, 'meta.json'), 'utf8'))
    if (meta.isDir) atomicCopyTree(path.join(extraDir, 'data'), meta.originalPath)
    else atomicCopy(path.join(extraDir, 'data'), meta.originalPath)
  }
  if (keep) return
  for (const entry of entries) {
    fs.rmSync(path.join(extrasDir, entry.name), { recursive: true, force: true })
  }
}

// The slug a checkout is registered under in a session. After `apply --into`
// a snapshot can live under another checkout's slug; stashing again must
// update that entry, not add a second one that pop would restore stale.
export function repoSlugFor(sessionName, repoRoot, makeSlug) {
  const session = readSession(sessionName)
  const found = session && Object.values(session.repos).find((r) => r.repoPath === repoRoot)
  return found ? found.repoSlug : makeSlug(repoRoot)
}

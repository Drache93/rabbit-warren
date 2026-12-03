import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  getRepoRoot,
  currentBranch,
  capturePatch,
  applyPatch,
  inspectPatch,
  countChangedFiles,
  captureUntracked,
  cleanWorkingDirectory,
  isWorkingDirClean,
  checkoutBranch,
  rootCommit,
  rootCommits,
  hasCommit,
  headCommit,
  findRepoRoot
} from './git.js'
import {
  captureLinks,
  restoreLinks,
  captureModified,
  copyModifiedFiles,
  restoreModifiedFiles,
  walkFiles,
  SKIP_PKG_DIRS,
  baselinedChanges,
  moduleDiff,
  applyModuleDiff,
  restoreCollisions
} from './modules.js'
import { makeRepoSlug, readMeta, deleteStash } from './storage.js'
import {
  getSessionsDir,
  getSessionStashDir,
  readSession,
  writeSession,
  mostRecentSession,
  restoreExtras,
  validateSessionName,
  validateRepoSlug
} from './sessions.js'
import { captureVersions } from './lockfile.js'
import { wrnError } from './errors.js'
import { atomicCopy, safeJoin } from './fsutil.js'

function findLockfile(repoRoot) {
  for (const name of ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml']) {
    const p = path.join(repoRoot, name)
    if (fs.existsSync(p)) return p
  }
  return null
}

// Copies a file or symlink (dangling ones included). Anything that can't be
// copied aborts the stash: the working dir is cleaned afterwards, so a skipped
// file would be lost.
function copyEntry(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  const st = fs.lstatSync(src)
  if (st.isSymbolicLink()) {
    fs.rmSync(dest, { force: true })
    fs.symlinkSync(fs.readlinkSync(src), dest)
  } else {
    atomicCopy(src, dest)
  }
}

function copyUntrackedFiles(files, repoRoot, destDir) {
  for (const relPath of files) {
    copyEntry(path.join(repoRoot, relPath), path.join(destDir, relPath))
  }
}

// Files and symlinks under dir, relative to it
export function walkEntries(dir, base = dir) {
  const out = []
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkEntries(full, base))
    else out.push(path.relative(base, full))
  }
  return out
}

function restoreUntrackedFiles(srcDir, repoRoot) {
  for (const relPath of walkEntries(srcDir)) {
    copyEntry(path.join(srcDir, relPath), safeJoin(repoRoot, relPath))
  }
}

// Recursively collect all transitively linked dep paths (deduped by resolved path)
function collectDeepDeps(links, visited = new Set()) {
  const deps = []
  for (const { target } of links) {
    if (visited.has(target)) continue
    visited.add(target)
    const nmPath = path.join(target, 'node_modules')
    if (!fs.existsSync(nmPath)) continue
    const depLinks = captureLinks(nmPath)
    deps.push({ depPath: target, depSlug: makeRepoSlug(target), links: depLinks })
    deps.push(...collectDeepDeps(depLinks, visited))
  }
  return deps
}

export function capture(
  stashName,
  cwd = process.cwd(),
  stashDir,
  session = null,
  { clean = true, deep = false, parked = clean } = {}
) {
  const repoRoot = getRepoRoot(cwd)
  const branch = currentBranch(repoRoot)
  const slug = makeRepoSlug(repoRoot)
  const nodeModulesPath = path.join(repoRoot, 'node_modules')
  const lockfilePath = findLockfile(repoRoot)

  const name = stashName || `${branch.replace(/\//g, '-')}-${Date.now()}`
  const dir = stashDir || getSessionStashDir(session || 'default', slug)

  if (fs.existsSync(dir)) {
    throw new Error(`Stash "${name}" already exists`)
  }

  const patch = capturePatch(repoRoot)
  const untracked = captureUntracked(repoRoot)
  const links = captureLinks(nodeModulesPath)
  // Edited node_modules files: as a diff when `wrn track` saved the original
  // for the installed version, otherwise whole
  const whole = new Map(captureModified(nodeModulesPath).map((m) => [m.file, m]))
  const diffs = []
  for (const c of baselinedChanges(repoRoot)) {
    if (c.diffable) {
      whole.delete(c.file)
      diffs.push({
        file: c.file,
        patch: moduleDiff(c.base, path.join(nodeModulesPath, c.file), c.file)
      })
    } else if (!whole.has(c.file)) {
      whole.set(c.file, { package: null, file: c.file })
    }
  }
  const modified = [...whole.values()]
  const versions = captureVersions(nodeModulesPath)

  const meta = {
    name,
    branch,
    timestamp: Date.now(),
    repoPath: repoRoot,
    repoSlug: slug,
    // Used to recognise other clones/worktrees of the same repo on restore
    rootCommit: rootCommit(repoRoot),
    base: headCommit(repoRoot),
    session,
    // parked: the changes now live only in this snapshot (the working dir was
    // cleaned). Overwriting a parked snapshot loses work, so recapture() refuses.
    // A snapshot of a clean repo holds nothing to lose.
    parked:
      parked &&
      (patch.length > 0 || untracked.length > 0 || modified.length > 0 || diffs.length > 0),
    stats: {
      files: countChangedFiles(patch),
      untracked: untracked.length,
      links: links.length,
      modified: modified.length,
      diffed: diffs.length,
      modules: versions.length
    }
  }

  fs.mkdirSync(path.join(dir, 'node_modules', 'modified'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'untracked'), { recursive: true })

  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2))
  fs.writeFileSync(path.join(dir, 'git.patch'), patch)
  fs.writeFileSync(path.join(dir, 'node_modules', 'links.json'), JSON.stringify(links, null, 2))
  fs.writeFileSync(path.join(dir, 'modules.json'), JSON.stringify(versions, null, 2))

  if (lockfilePath) {
    fs.copyFileSync(lockfilePath, path.join(dir, path.basename(lockfilePath)))
  }

  if (untracked.length > 0) {
    copyUntrackedFiles(untracked, repoRoot, path.join(dir, 'untracked'))
  }

  if (modified.length > 0) {
    copyModifiedFiles(modified, nodeModulesPath, path.join(dir, 'node_modules', 'modified'))
  }
  if (diffs.length > 0) {
    const diffDir = path.join(dir, 'node_modules', 'diffs')
    fs.mkdirSync(diffDir, { recursive: true })
    const index = diffs.map((d, i) => {
      fs.writeFileSync(path.join(diffDir, `${i}.patch`), d.patch)
      return { file: d.file, patch: `${i}.patch` }
    })
    fs.writeFileSync(path.join(dir, 'node_modules', 'diffs.json'), JSON.stringify(index, null, 2))
  }

  if (deep && links.length > 0) {
    const deepDeps = collectDeepDeps(links)
    if (deepDeps.length > 0) {
      const deepDir = path.join(dir, 'deep')
      fs.mkdirSync(deepDir, { recursive: true })
      const deepMeta = []
      for (const { depPath, depSlug, links: depLinks } of deepDeps) {
        const depDir = path.join(deepDir, depSlug)
        fs.mkdirSync(path.join(depDir, 'modified'), { recursive: true })
        const depNm = path.join(depPath, 'node_modules')
        const depModified = captureModified(depNm)
        fs.writeFileSync(path.join(depDir, 'links.json'), JSON.stringify(depLinks, null, 2))
        if (depModified.length > 0) {
          copyModifiedFiles(depModified, depNm, path.join(depDir, 'modified'))
        }
        deepMeta.push({ depPath, depSlug })
      }
      fs.writeFileSync(path.join(deepDir, 'meta.json'), JSON.stringify(deepMeta, null, 2))
      meta.stats.deepDeps = deepDeps.length
      fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2))
    }
  }

  // Diffed files count as edits too: cleaning must reinstall them
  const edited = [...modified, ...diffs]
  if (clean) cleanWorkingDirectory(repoRoot, links, edited)

  return { name, meta, dir, slug, repoRoot, links, modified: edited }
}

export function restore(
  _stashName,
  cwd = process.cwd(),
  stashDir,
  { keep = false, stay = false } = {}
) {
  const repoRoot = getRepoRoot(cwd)
  const nodeModulesPath = path.join(repoRoot, 'node_modules')

  if (!stashDir) throw new Error('stashDir is required')
  if (!fs.existsSync(stashDir)) throw wrnError('SNAPSHOT_NOT_FOUND', 'Snapshot not found')

  const meta = readMeta(stashDir)
  const dir = stashDir

  if (!isWorkingDirClean(repoRoot)) {
    throw wrnError('DIRTY', 'Working directory is not clean. Run `wrn stash` or `git stash` first.')
  }

  // node_modules isn't covered by git status: refuse before touching anything
  // if the restore would overwrite edits made there since the stash
  const savedLinks = JSON.parse(
    fs.readFileSync(path.join(dir, 'node_modules', 'links.json'), 'utf8')
  )
  const collisions = restoreCollisions(
    path.join(dir, 'node_modules', 'modified'),
    savedLinks,
    nodeModulesPath
  )
  const deepPath = path.join(dir, 'deep')
  const deepMeta = fs.existsSync(deepPath)
    ? JSON.parse(fs.readFileSync(path.join(deepPath, 'meta.json'), 'utf8'))
    : []
  // --deep paths must be packages this snapshot links to (directly or via an
  // earlier dep), never an arbitrary directory
  const allowedDeps = new Set(savedLinks.map((l) => l.target))
  for (const { depPath, depSlug } of deepMeta) {
    if (!allowedDeps.has(depPath) || !/^[\w.-]+$/.test(String(depSlug))) {
      throw wrnError(
        'UNSAFE_PATH',
        `Refusing linked dep ${JSON.stringify(depPath)}: not linked here`
      )
    }
    const depLinksFile = path.join(deepPath, depSlug, 'links.json')
    if (fs.existsSync(depLinksFile)) {
      for (const l of JSON.parse(fs.readFileSync(depLinksFile, 'utf8'))) allowedDeps.add(l.target)
    }
  }
  for (const { depPath, depSlug } of deepMeta) {
    const depDir = path.join(deepPath, depSlug)
    const linksFile = path.join(depDir, 'links.json')
    const depLinks = fs.existsSync(linksFile) ? JSON.parse(fs.readFileSync(linksFile, 'utf8')) : []
    const depNm = path.join(depPath, 'node_modules')
    for (const f of restoreCollisions(path.join(depDir, 'modified'), depLinks, depNm)) {
      collisions.push(path.join(depNm, f))
    }
  }
  if (collisions.length) {
    throw wrnError(
      'NODE_MODULES_EDITED',
      'These node_modules files were edited since the stash and the restore would overwrite them: ' +
        collisions.map((f) => (path.isAbsolute(f) ? f : 'node_modules/' + f)).join(', ') +
        '. Save or undo those edits (e.g. reinstall the package), then retry.'
    )
  }
  // Untracked files present now; a rollback removes only what the restore added
  const untrackedBefore = untrackedSet(repoRoot)
  // ...and the restore must not overwrite any of them (possible with
  // `untracked: false`, or an ignored file of the same name)
  const clash = walkEntries(path.join(dir, 'untracked')).filter((f) => {
    try {
      fs.lstatSync(path.join(repoRoot, f))
      return true
    } catch {
      return false
    }
  })
  if (clash.length) {
    throw wrnError(
      'UNTRACKED_EXISTS',
      `These files would be overwritten by the restore: ${clash.join(', ')}. Move them away first.`
    )
  }

  const currentBranchName = currentBranch(repoRoot)
  const switched = !stay && meta.branch !== currentBranchName
  if (switched) checkoutBranch(meta.branch, repoRoot, meta.base)

  let threeWay
  let conflicts
  try {
    const patch = fs.readFileSync(path.join(dir, 'git.patch'))
    ;({ threeWay, conflicts } = applyPatch(patch, repoRoot))

    restoreUntrackedFiles(path.join(dir, 'untracked'), repoRoot)

    const links = JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', 'links.json'), 'utf8'))
    if (links.length > 0) {
      restoreLinks(links, nodeModulesPath, { from: meta.repoPath, to: repoRoot, root: repoRoot })
    }

    restoreModifiedFiles(path.join(dir, 'node_modules', 'modified'), nodeModulesPath, repoRoot)
    conflicts = [...conflicts, ...restoreModuleDiffs(dir, nodeModulesPath)]

    {
      for (const { depPath, depSlug } of deepMeta) {
        const depDir = path.join(deepPath, depSlug)
        const depNm = path.join(depPath, 'node_modules')
        const linksFile = path.join(depDir, 'links.json')
        if (fs.existsSync(linksFile)) {
          const depLinks = JSON.parse(fs.readFileSync(linksFile, 'utf8'))
          if (depLinks.length > 0) restoreLinks(depLinks, depNm, { root: depPath })
        }
        restoreModifiedFiles(path.join(depDir, 'modified'), depNm, depPath)
      }
    }
  } catch (err) {
    // The checkout was clean before, so put it back that way; the snapshot is
    // untouched and the restore can be retried
    rollback(repoRoot, switched && currentBranchName, untrackedBefore)
    throw wrnError(
      err.code || 'RESTORE_FAILED',
      `Restore failed and the git working directory was rolled back (node_modules may be ` +
        `partly restored; reinstall to reset it): ${err.message}`
    )
  }

  if (conflicts.length) {
    // The working dir holds a half-merged version: the snapshot is the only clean
    // copy of the work, so it stays parked and a later stash can't replace it.
  } else if (keep) {
    // The working dir now holds this state again, so recapturing over it is safe
    meta.parked = false
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2))
  } else {
    deleteStash(dir)
  }

  return {
    name: meta.name,
    meta,
    switched,
    threeWay,
    conflicts,
    path: repoRoot,
    // Where the work landed (differs from meta.branch with --stay)
    branch: currentBranch(repoRoot)
  }
}

// Is `root` a checkout of the repo this snapshot came from? Its base commit
// being present is the strongest evidence; otherwise compare root commits
// across all refs (shallow clones may lack the base but share the boundary).
function sameRepo(root, meta) {
  if (!meta.base && !meta.rootCommit) return root === meta.repoPath
  if (hasCommit(root, meta.base)) return true
  return !!meta.rootCommit && rootCommits(root).includes(meta.rootCommit)
}

function intoRoot(into) {
  const abs = path.resolve(into)
  if (!fs.existsSync(abs)) throw wrnError('PATH_NOT_FOUND', `${into} does not exist`)
  const root = findRepoRoot(abs)
  if (!root) throw wrnError('NOT_A_REPO', `${into} is not inside a git repository`)
  return root
}

// Applies stored node_modules diffs to the installed files. Returns the files
// whose diff no longer fits (left untouched), as conflicts.
function restoreModuleDiffs(dir, nodeModulesPath) {
  const indexFile = path.join(dir, 'node_modules', 'diffs.json')
  if (!fs.existsSync(indexFile)) return []
  const failed = []
  for (const { file, patch } of JSON.parse(fs.readFileSync(indexFile, 'utf8'))) {
    const diff = fs.readFileSync(path.join(dir, 'node_modules', 'diffs', patch))
    if (!applyModuleDiff(diff, nodeModulesPath, file)) failed.push(`node_modules/${file}`)
  }
  return failed
}

function untrackedSet(repoRoot) {
  const res = spawnSync('git', ['ls-files', '-z', '--others', '--exclude-standard'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024 * 1024
  })
  return new Set((res.stdout || '').split('\0').filter(Boolean))
}

// Never `git clean`: with `untracked: false` (or files that appeared mid-way)
// untracked files the user had must survive a failed restore
function rollback(repoRoot, branch, untrackedBefore) {
  spawnSync('git', ['reset', '--hard', '-q'], { cwd: repoRoot })
  for (const f of untrackedSet(repoRoot)) {
    if (!untrackedBefore.has(f)) fs.rmSync(path.join(repoRoot, f), { force: true })
  }
  if (branch) spawnSync('git', ['checkout', '-q', branch], { cwd: repoRoot })
}

// Where to restore a repo: its original checkout if that still is one, else
// (or with `into`) another checkout of the same repo. This is what lets a
// session stashed in a since-removed worktree come back in any other worktree.
export function resolveTarget(repo, stashDir, { into = null, cwd = process.cwd() } = {}) {
  const meta = readMeta(stashDir)
  if (into) {
    const root = intoRoot(into)
    if (sameRepo(root, meta)) return root
  }
  for (const candidate of [repo.repoPath, cwd]) {
    const root = fs.existsSync(candidate) ? findRepoRoot(candidate) : null
    if (root && sameRepo(root, meta)) return root
  }
  throw wrnError(
    'CHECKOUT_GONE',
    `Original checkout ${repo.repoPath} is gone. ` +
      'Run from another checkout of this repo, or pass --into <path>.'
  )
}

// Restore every repo in a session. Without `keep`, a repo's snapshot is only
// removed once it restored successfully, and the session itself is only
// removed when nothing is left in it. Failed repos stay parked and retryable.
export function restoreSession(name, { keep = false, into = null, stay = false, cwd } = {}) {
  const session = readSession(name)
  if (!session) throw wrnError('SESSION_NOT_FOUND', `Session "${name}" not found`)

  if (into) {
    const root = intoRoot(into)
    const matches = Object.values(session.repos).some((repo) => {
      try {
        return sameRepo(root, readMeta(getSessionStashDir(name, repo.repoSlug)))
      } catch {
        return false
      }
    })
    if (!matches) {
      throw wrnError('NOT_A_CHECKOUT', `${into} is not a checkout of any repo in session "${name}"`)
    }
  }

  const results = []
  for (const repo of Object.values(session.repos)) {
    const stashDir = getSessionStashDir(name, repo.repoSlug)
    try {
      const target = resolveTarget(repo, stashDir, { into, cwd })
      const { branch, switched, threeWay, conflicts } = restore(null, target, stashDir, {
        keep,
        stay
      })
      const moved = target !== repo.repoPath
      results.push({
        ...repo,
        ok: true,
        path: target,
        moved,
        branch,
        switched,
        threeWay,
        conflicts
      })
      if (!keep && !conflicts.length) delete session.repos[repo.repoSlug]
      else if (moved) session.repos[repo.repoSlug] = { ...repo, repoPath: target }
    } catch (err) {
      results.push({ ...repo, ok: false, error: err.message, code: err.code || 'ERROR' })
    }
  }

  // Extra files: on failure keep them in the session so the pop can be retried
  let extrasError = null
  try {
    restoreExtras(name, { keep })
    if (!keep) session.extras = []
  } catch (err) {
    extrasError = err.message
  }

  const failed = results.filter((r) => !r.ok)
  const conflicted = results.filter((r) => r.ok && r.conflicts.length)
  let removed = false
  if (!keep && Object.keys(session.repos).length === 0 && !extrasError) {
    fs.rmSync(path.join(getSessionsDir(), name), { recursive: true, force: true })
    removed = true
  } else {
    writeSession(session)
  }

  return {
    name,
    results,
    failed: failed.length + (extrasError ? 1 : 0),
    conflicted: conflicted.length,
    removed,
    ...(extrasError && { extrasError })
  }
}

export function isParked(stashDir) {
  if (!fs.existsSync(stashDir)) return false
  try {
    // Snapshots from before the flag existed are treated as parked to be safe
    return readMeta(stashDir).parked !== false
  } catch {
    return true
  }
}

// Capture into stashDir, replacing an existing snapshot only when that cannot
// lose work. The new snapshot is written next to the old one and swapped in,
// so a failed capture leaves the previous snapshot intact.
export function recapture(
  stashName,
  cwd,
  stashDir,
  session,
  { clean, deep, force = false, onSaved = null } = {}
) {
  // First, so a snapshot put back from an interrupted swap is checked too
  removeLeftovers(stashDir)
  if (isParked(stashDir) && !force) {
    throw wrnError(
      'PARKED',
      `Session "${session}" already holds parked changes for this repo that are not in the ` +
        'working directory (stashed and not restored, or restored with conflicts). Restore them ' +
        'first (wrn pop / wrn apply), drop them (wrn drop --repo), or pass --force to discard them.'
    )
  }
  const tmpDir = `${stashDir}.new-${Date.now()}`
  const oldDir = `${stashDir}.old-${Date.now()}`
  let res
  try {
    // Written in full before anything is cleaned or replaced
    res = capture(stashName, cwd, tmpDir, session, { clean: false, parked: clean, deep })
  } catch (err) {
    deleteStash(tmpDir)
    throw err
  }
  // Never a moment without a complete snapshot on disk
  if (fs.existsSync(stashDir)) fs.renameSync(stashDir, oldDir)
  fs.renameSync(tmpDir, stashDir)
  deleteStash(oldDir)
  // e.g. register the repo in the session: must happen even if cleaning fails,
  // or the snapshot is on disk but unreachable
  if (onSaved) onSaved(res)

  if (clean) {
    try {
      cleanWorkingDirectory(res.repoRoot, res.links, res.modified)
    } catch (err) {
      throw wrnError(
        'CLEAN_FAILED',
        `Stash saved, but cleaning the working directory failed: ${err.message.trim()}\n` +
          'Your changes are safe in the session. Finish cleaning by hand (e.g. `npm i`).'
      )
    }
  }
  return { ...res, dir: stashDir }
}

// Temp dirs from a recapture that was interrupted (Ctrl-C, crash). A `.old-`
// dir means the swap was cut short: if the snapshot itself is missing, put it back.
function removeLeftovers(stashDir) {
  const parent = path.dirname(stashDir)
  const base = path.basename(stashDir)
  let names
  try {
    names = fs.readdirSync(parent)
  } catch {
    return
  }
  for (const n of names) {
    if (n.startsWith(base + '.old-') && !fs.existsSync(stashDir)) {
      fs.renameSync(path.join(parent, n), stashDir)
    } else if (n.startsWith(base + '.new-') || n.startsWith(base + '.old-')) {
      deleteStash(path.join(parent, n))
    }
  }
}

export function inspect(stashDir) {
  if (!fs.existsSync(stashDir)) throw new Error('Snapshot not found')
  const meta = readMeta(stashDir)

  const stashed = { branch: meta.branch, changes: [], untracked: [], modules: [], links: [] }

  const patch = fs.readFileSync(path.join(stashDir, 'git.patch'), 'utf8')
  if (patch.trim()) stashed.changes = inspectPatch(patch)

  stashed.links = JSON.parse(
    fs.readFileSync(path.join(stashDir, 'node_modules', 'links.json'), 'utf8')
  )
  stashed.untracked = walkEntries(path.join(stashDir, 'untracked'))
  stashed.modules = walkFiles(
    path.join(stashDir, 'node_modules', 'modified'),
    path.join(stashDir, 'node_modules', 'modified'),
    SKIP_PKG_DIRS
  )
  // Tracked edits stored as diffs
  const diffsIndex = path.join(stashDir, 'node_modules', 'diffs.json')
  stashed.diffs = fs.existsSync(diffsIndex)
    ? JSON.parse(fs.readFileSync(diffsIndex, 'utf8')).map((d) => d.file)
    : []

  return { meta, stashed }
}

export function exportSession(sessionName, outputPath) {
  const sessionsDir = getSessionsDir()
  let name

  if (sessionName) {
    name = validateSessionName(sessionName)
    if (!fs.existsSync(path.join(sessionsDir, name))) throw new Error(`Session "${name}" not found`)
  } else {
    const session = mostRecentSession()
    if (!session) throw new Error('No sessions found')
    name = session.name
  }

  const out = outputPath || path.join(process.cwd(), `${name}.wrn.tar.gz`)
  execFileSync('tar', ['-czf', out, '-C', sessionsDir, '--', name])
  return { name, outputPath: out }
}

// Imports an exported session. Extra files from the archive are dropped
// unless withExtras: they name absolute paths on this machine (e.g. a crafted
// export could overwrite ~/.bashrc on the next pop). Returns the session and
// the extras that were left out.
// The only symlinks a snapshot holds are the repo's own untracked symlinks,
// and those never sit where a restore would later write through them
// (node_modules, .git). Anything else in an archive is refused.
function validateArchive(dir) {
  const walk = (abs, rel) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? rel + '/' + e.name : e.name
      const parts = r.split('/')
      const inUntracked = parts.length > 2 && parts[1] === 'untracked'
      if (inUntracked && ['node_modules', '.git'].includes(parts[2])) {
        throw new Error(`Invalid session archive: untracked file under ${parts[2]}: ${r}`)
      }
      if (e.isSymbolicLink()) {
        if (!inUntracked) throw new Error(`Invalid session archive: unexpected symlink ${r}`)
      } else if (e.isDirectory()) {
        walk(path.join(abs, e.name), r)
      } else if (!e.isFile()) {
        throw new Error(`Invalid session archive: unexpected entry ${r}`)
      }
    }
  }
  walk(dir, '')
}

export function importSession(tarPath, { withExtras = false } = {}) {
  const sessionsDir = getSessionsDir()
  // Next to the sessions, not in /tmp: rename can't cross filesystems
  fs.mkdirSync(sessionsDir, { recursive: true })
  const tempDir = fs.mkdtempSync(path.join(sessionsDir, '.import-'))
  let sessionName
  let skippedExtras = []
  try {
    execFileSync('tar', ['-xzf', tarPath, '-C', tempDir])
    const extracted = fs.readdirSync(tempDir)
    if (extracted.length !== 1) throw new Error(`${tarPath} is not a wrn export`)
    sessionName = validateSessionName(extracted[0])
    const destDir = path.join(sessionsDir, sessionName)
    if (fs.existsSync(destDir)) throw new Error(`Session "${sessionName}" already exists locally`)
    const imported = path.join(tempDir, sessionName)
    const session = JSON.parse(fs.readFileSync(path.join(imported, 'session.json'), 'utf8'))
    if (session.name !== sessionName) throw new Error('Invalid session archive')
    for (const [key, r] of Object.entries(session.repos || {})) {
      validateRepoSlug(key)
      if (!r || r.repoSlug !== key) throw new Error('Invalid session archive: repo id mismatch')
    }
    validateArchive(imported)
    if (!withExtras) {
      // Files outside the repos: extras and linked deps (--deep) name absolute
      // paths, from another machine
      skippedExtras = (session.extras || []).map((e) => e.originalPath)
      session.extras = []
      fs.rmSync(path.join(imported, '__extras__'), { recursive: true, force: true })
      // Every directory, not just the listed repos
      for (const slug of fs.readdirSync(imported)) {
        const deep = path.join(imported, slug, 'deep')
        if (fs.existsSync(deep)) {
          skippedExtras.push(`${slug}: linked deps (--deep)`)
          fs.rmSync(deep, { recursive: true, force: true })
        }
      }
      fs.writeFileSync(path.join(imported, 'session.json'), JSON.stringify(session, null, 2))
    }
    fs.mkdirSync(sessionsDir, { recursive: true })
    fs.renameSync(path.join(tempDir, sessionName), destDir)
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
  return { session: readSession(sessionName), skippedExtras }
}

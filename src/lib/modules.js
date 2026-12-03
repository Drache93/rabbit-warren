import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { makeRepoSlug as slugFor } from './storage.js'
import { atomicCopy, safeJoin, validPackageName, assertInside } from './fsutil.js'
import { wrnError } from './errors.js'

const SKIP_DIRS = new Set(['.git', '.cache', 'node_modules'])
// Inside packages, bin/ and nested node_modules hold real files too, and a stash
// that reinstalls node_modules wipes them, so they must be captured.
const SKIP_PKG_DIRS = new Set(['.git', '.cache'])
const SKIP_EXTS = new Set(['.node'])

export { SKIP_PKG_DIRS }

export function walkFiles(dir, base, skipDirs = SKIP_DIRS) {
  const results = []
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return results
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue
      results.push(...walkFiles(full, base, skipDirs))
    } else if (entry.isFile()) {
      if (SKIP_EXTS.has(path.extname(entry.name))) continue
      results.push(path.relative(base, full))
    }
  }
  return results
}

export function captureLinks(nodeModulesPath) {
  if (!fs.existsSync(nodeModulesPath)) return []
  const links = []

  const scan = (dir, prefix = '') => {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const pkgName = prefix ? `${prefix}/${entry.name}` : entry.name
      const fullPath = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        const rawTarget = fs.readlinkSync(fullPath)
        const target = path.resolve(path.dirname(fullPath), rawTarget)
        // Relative links (workspaces, pnpm) stay relative, so a restore into
        // another checkout points into that checkout
        links.push({
          package: pkgName,
          target,
          ...(!path.isAbsolute(rawTarget) && { raw: rawTarget })
        })
      } else if (entry.isDirectory() && entry.name.startsWith('@') && !prefix) {
        scan(fullPath, entry.name)
      }
    }
  }

  scan(nodeModulesPath)
  return links
}

// `from`/`to`: the checkout the snapshot came from and the one being restored
// into; absolute targets inside the old checkout are moved over
export function restoreLinks(links, nodeModulesPath, { from = null, to = null, root } = {}) {
  for (const link of links) {
    if (!validPackageName(link.package)) {
      throw wrnError('UNSAFE_PATH', `Refusing invalid package name ${JSON.stringify(link.package)}`)
    }
  }
  for (const { package: pkg, target: abs, raw } of links) {
    let target = raw && !path.isAbsolute(raw) ? raw : abs
    if (!raw && from && to && from !== to) {
      const rel = path.relative(from, abs)
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) target = path.join(to, rel)
    }
    const linkPath = path.join(nodeModulesPath, pkg)
    assertInside(root || path.dirname(nodeModulesPath), linkPath)
    try {
      fs.rmSync(linkPath, { recursive: true, force: true })
    } catch {}
    fs.mkdirSync(path.dirname(linkPath), { recursive: true })
    fs.symlinkSync(target, linkPath)
  }
}

export function captureModified(nodeModulesPath) {
  if (!fs.existsSync(nodeModulesPath)) return []

  const modified = []
  const installTime = installTimes()

  const entries = fs.readdirSync(nodeModulesPath, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    if (!entry.isDirectory()) continue

    const pkgDir = path.join(nodeModulesPath, entry.name)
    const files = walkFiles(pkgDir, nodeModulesPath, SKIP_PKG_DIRS)
    for (const relPath of files) {
      const fullPath = path.join(nodeModulesPath, relPath)
      if (!isModified(fullPath, installTime)) continue

      modified.push({ package: pkgDir, file: relPath })
    }
  }

  return modified
}

export function copyModifiedFiles(relPaths, nodeModulesPath, destDir) {
  for (const { file: relPath } of relPaths) {
    const src = path.join(nodeModulesPath, relPath)
    const dest = path.join(destDir, relPath)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.copyFileSync(src, dest)
  }
}

// root: what every write must stay inside (default: the project that owns
// this node_modules)
export function restoreModifiedFiles(
  srcDir,
  nodeModulesPath,
  root = path.dirname(nodeModulesPath)
) {
  if (!fs.existsSync(srcDir)) return
  const files = walkFiles(srcDir, srcDir, SKIP_PKG_DIRS)
  for (const relPath of files) {
    const src = path.join(srcDir, relPath)
    atomicCopy(src, safeJoin(nodeModulesPath, relPath, root))
  }
}

// Edited since install? Installed files keep an old mtime (from the tarball,
// or from when the package manager's store wrote them), while any save, in
// place or write-then-rename, sets mtime to now. The package's install time
// is the oldest ctime among the files at its top level: installing (copying,
// extracting, hardlinking) sets ctime, and an editor's rename-save only moves
// the ctime of the file it replaced. Not ctime vs birthtime: hardlinking from
// pnpm's store moves ctime, and some filesystems have no birthtime.
function isModified(file, installTime) {
  try {
    const stat = fs.statSync(file)
    const installed = installTime(file)
    if (installed === null) {
      // Not inside a package: fall back to "changed since created"
      return stat.birthtimeMs > 0 && stat.nlink === 1 && stat.ctimeMs > stat.birthtimeMs + 2000
    }
    return stat.mtimeMs > installed + 1000
  } catch {
    return false
  }
}

// Install time of the package a file belongs to (cached per package dir)
function installTimes() {
  const cache = new Map()
  const pkgDir = (dir) => {
    while (path.basename(dir) !== 'node_modules' && dir !== path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, 'package.json'))) return dir
      dir = path.dirname(dir)
    }
    return null
  }
  return (file) => {
    const dir = pkgDir(path.dirname(file))
    if (!dir) return null
    if (!cache.has(dir)) {
      // Every file of the package (not its nested node_modules): an edit only
      // moves the edited file's ctime, so unless every file was edited the
      // oldest one dates the install
      let min = Infinity
      for (const rel of walkFiles(dir, dir)) {
        try {
          min = Math.min(min, fs.statSync(path.join(dir, rel)).ctimeMs)
        } catch {}
      }
      cache.set(dir, min === Infinity ? null : min)
    }
    return cache.get(dir)
  }
}

// node_modules files a restore would overwrite that were edited since (after
// the stash): restoring would silently discard that newer work
export function restoreCollisions(snapshotModifiedDir, links, nodeModulesPath) {
  const edited = captureModified(nodeModulesPath).map((m) => m.file)
  if (!edited.length) return []
  const out = []
  const saved = fs.existsSync(snapshotModifiedDir)
    ? walkFiles(snapshotModifiedDir, snapshotModifiedDir, SKIP_PKG_DIRS)
    : []
  const editedSet = new Set(edited)
  for (const rel of saved) {
    if (!editedSet.has(rel)) continue
    const a = fs.readFileSync(path.join(snapshotModifiedDir, rel))
    if (!a.equals(fs.readFileSync(path.join(nodeModulesPath, rel)))) out.push(rel)
  }
  for (const { package: pkg } of links) {
    const prefix = pkg + path.sep
    for (const rel of edited) if (rel.startsWith(prefix)) out.push(rel)
  }
  return [...new Set(out)]
}

// ---------------------------------------------------------------------------
// Baselines: the original of a node_modules file, saved by `wrn track <file>`
// before editing it. A stash then stores only the diff against the baseline,
// and a restore applies that diff to whatever version is installed, instead
// of copying a whole stale file over an upgraded package. Nothing is ever
// fetched: without a matching baseline the whole file is stored, as before.

function wrnHome() {
  return process.env.WRN_HOME || path.join(os.homedir(), '.rabbit-warren')
}

function baselineDir(repoRoot) {
  return path.join(wrnHome(), 'baselines', slugFor(repoRoot))
}

// name@version of the package a node_modules file belongs to
export function packageVersion(file) {
  let dir = path.dirname(file)
  while (path.basename(dir) !== 'node_modules' && dir !== path.dirname(dir)) {
    const pj = path.join(dir, 'package.json')
    if (fs.existsSync(pj)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pj, 'utf8'))
        return `${pkg.name || ''}@${pkg.version || ''}`
      } catch {
        return null
      }
    }
    dir = path.dirname(dir)
  }
  return null
}

export function trackModuleFile(repoRoot, file) {
  const nm = path.join(repoRoot, 'node_modules')
  const rel = path.relative(nm, file)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`${file} is not inside ${nm}`)
  }
  if (!fs.statSync(file).isFile()) throw new Error(`${file} is not a file`)
  const dir = baselineDir(repoRoot)
  const index = readBaselineIndex(repoRoot)
  const version = packageVersion(file)
  // Keep the earliest original, unless the package changed since
  if (index[rel] && index[rel].version === version) return { file: rel, already: true }
  fs.mkdirSync(path.dirname(path.join(dir, 'files', rel)), { recursive: true })
  fs.copyFileSync(file, path.join(dir, 'files', rel))
  index[rel] = { version, saved: Date.now() }
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify(index, null, 2))
  return { file: rel, version, already: false }
}

function forgetBaseline(repoRoot, rel) {
  const index = readBaselineIndex(repoRoot)
  delete index[rel]
  fs.writeFileSync(path.join(baselineDir(repoRoot), 'index.json'), JSON.stringify(index, null, 2))
  fs.rmSync(path.join(baselineDir(repoRoot), 'files', rel), { force: true })
}

function readBaselineIndex(repoRoot) {
  try {
    return JSON.parse(fs.readFileSync(path.join(baselineDir(repoRoot), 'index.json'), 'utf8'))
  } catch {
    return {}
  }
}

// Baselined files that differ from their original, and whether each can be
// stored as a diff (same package version) or must be stored whole
export function baselinedChanges(repoRoot) {
  const nm = path.join(repoRoot, 'node_modules')
  const out = []
  for (const [rel, rec] of Object.entries(readBaselineIndex(repoRoot))) {
    const file = path.join(nm, rel)
    const base = path.join(baselineDir(repoRoot), 'files', rel)
    if (!fs.existsSync(file) || !fs.existsSync(base)) continue
    if (fs.readFileSync(file).equals(fs.readFileSync(base))) continue
    if (rec.version !== packageVersion(file)) {
      // Saved for another version of the package: an upgrade, not an edit.
      // A real edit is still caught by the timestamp check.
      forgetBaseline(repoRoot, rel)
      continue
    }
    out.push({ file: rel, base, diffable: true })
  }
  return out
}

// Unified diff of base -> current for one node_modules file, with a/ b/
// paths relative to node_modules
export function moduleDiff(base, current, rel) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wrn-diff-'))
  try {
    for (const [side, src] of [
      ['old', base],
      ['new', current]
    ]) {
      fs.mkdirSync(path.dirname(path.join(tmp, side, rel)), { recursive: true })
      fs.copyFileSync(src, path.join(tmp, side, rel))
    }
    const res = spawnSync(
      'git',
      [
        'diff',
        '--no-index',
        '--binary',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        'old',
        'new'
      ],
      { cwd: tmp, maxBuffer: 256 * 1024 * 1024 }
    )
    if (res.status !== 1) throw new Error(`could not diff ${rel}: ${res.stderr}`)
    // Only the header names the temp dirs; the content must stay untouched
    const lines = res.stdout.toString('latin1').split('\n')
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i]
      if (l.startsWith('@@') || l.startsWith('GIT binary patch')) break
      if (/^(diff --git |--- |\+\+\+ )/.test(l)) {
        lines[i] = l.replace(/(^|\s)a\/old\//g, '$1a/').replace(/(^|\s)b\/new\//g, '$1b/')
      }
    }
    return Buffer.from(lines.join('\n'), 'latin1')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

// Applies a stored diff to the installed file. Returns false (file untouched)
// when it doesn't fit the installed version.
export function applyModuleDiff(patch, nodeModulesPath, rel) {
  const file = safeJoin(nodeModulesPath, rel, path.dirname(nodeModulesPath))
  if (!fs.existsSync(file)) return false
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wrn-apply-'))
  try {
    fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true })
    fs.copyFileSync(file, path.join(tmp, rel))
    // Already there (e.g. restoring a snapshot whose edits were never cleaned)
    const present = spawnSync('git', ['apply', '--binary', '--reverse', '--check', '-'], {
      cwd: tmp,
      input: patch
    })
    if (present.status === 0) return true
    // Exact context first, then allow the surrounding lines to have moved on
    // (e.g. an upgrade changed a nearby line) as long as the nearest one matches
    let res = spawnSync('git', ['apply', '--binary', '-'], { cwd: tmp, input: patch })
    if (res.status !== 0) {
      res = spawnSync('git', ['apply', '--binary', '-C1', '-'], { cwd: tmp, input: patch })
    }
    if (res.status !== 0) return false
    atomicCopy(path.join(tmp, rel), file)
    return true
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

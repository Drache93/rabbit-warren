import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { makeRepoSlug as slugFor } from './storage.js'
import { atomicCopy } from './fsutil.js'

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
        links.push({ package: pkgName, target })
      } else if (entry.isDirectory() && entry.name.startsWith('@') && !prefix) {
        scan(fullPath, entry.name)
      }
    }
  }

  scan(nodeModulesPath)
  return links
}

export function restoreLinks(links, nodeModulesPath) {
  for (const { package: pkg, target } of links) {
    const linkPath = path.join(nodeModulesPath, pkg)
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

export function restoreModifiedFiles(srcDir, nodeModulesPath) {
  if (!fs.existsSync(srcDir)) return
  const files = walkFiles(srcDir, srcDir, SKIP_PKG_DIRS)
  for (const relPath of files) {
    const src = path.join(srcDir, relPath)
    atomicCopy(src, path.join(nodeModulesPath, relPath))
  }
}

// Edited since install? Two signals, since editors save in two ways:
// - in place: the inode's ctime moves past its birth (2s grace for the install)
// - write-then-rename: a new inode, so ctime ~ birth; but its mtime is after
//   the package was installed, while installed files keep the old mtime from
//   the tarball/store. The install time is the package.json's ctime.
function isModified(file, installTime) {
  try {
    const stat = fs.statSync(file)
    if (stat.ctimeMs > stat.birthtimeMs + 2000) return true
    const installed = installTime(file)
    return installed !== null && stat.mtimeMs > installed + 1000
  } catch {
    return false
  }
}

// ctime of the package.json of the package a file belongs to (cached per dir)
function installTimes() {
  const cache = new Map()
  const lookup = (dir) => {
    if (cache.has(dir)) return cache.get(dir)
    let t = null
    if (path.basename(dir) !== 'node_modules' && dir !== path.dirname(dir)) {
      try {
        t = fs.statSync(path.join(dir, 'package.json')).ctimeMs
      } catch {
        t = lookup(path.dirname(dir))
      }
    }
    cache.set(dir, t)
    return t
  }
  return (file) => (path.basename(file) === 'package.json' ? null : lookup(path.dirname(file)))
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
    out.push({ file: rel, base, diffable: rec.version === packageVersion(file) })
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
    return Buffer.from(
      res.stdout.toString('latin1').split('a/old/').join('a/').split('b/new/').join('b/'),
      'latin1'
    )
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

// Applies a stored diff to the installed file. Returns false (file untouched)
// when it doesn't fit the installed version.
export function applyModuleDiff(patch, nodeModulesPath, rel) {
  const file = path.join(nodeModulesPath, rel)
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

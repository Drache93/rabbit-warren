import fs from 'node:fs'
import path from 'node:path'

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

  const entries = fs.readdirSync(nodeModulesPath, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    if (!entry.isDirectory()) continue

    const pkgDir = path.join(nodeModulesPath, entry.name)
    const files = walkFiles(pkgDir, nodeModulesPath, SKIP_PKG_DIRS)
    for (const relPath of files) {
      const fullPath = path.join(nodeModulesPath, relPath)
      if (!isModified(fullPath)) continue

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
    const dest = path.join(nodeModulesPath, relPath)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.copyFileSync(src, dest)
  }
}

function isModified(path) {
  try {
    const stat = fs.statSync(path)
    return stat.ctimeMs > stat.birthtimeMs + 2000 // grace period for fs write
  } catch (err) {
    return false
  }
}

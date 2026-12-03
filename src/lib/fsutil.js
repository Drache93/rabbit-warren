import fs from 'node:fs'
import path from 'node:path'
import { wrnError } from './errors.js'

const inside = (child, parent) => {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

// base/rel for a path read from a snapshot (which may come from an imported
// archive): rel must be relative without `..`, and must not lead out of base
// through a symlink that already exists (e.g. one the restore just created).
export function safeJoin(base, rel) {
  if (
    typeof rel !== 'string' ||
    !rel ||
    path.isAbsolute(rel) ||
    rel.split(/[\\/]/).some((s) => s === '..') ||
    rel.includes('\0')
  ) {
    throw wrnError('UNSAFE_PATH', `Refusing unsafe path in snapshot: ${JSON.stringify(rel)}`)
  }
  const dest = path.join(base, rel)
  if (!fs.existsSync(base)) return dest
  let dir = path.dirname(dest)
  while (!fs.existsSync(dir) && dir !== path.dirname(dir)) dir = path.dirname(dir)
  if (!inside(fs.realpathSync(dir), fs.realpathSync(base))) {
    throw wrnError('UNSAFE_PATH', `Refusing to write ${rel}: it leads outside ${base}`)
  }
  return dest
}

// A node_modules package name: `name` or `@scope/name`
export function validPackageName(pkg) {
  if (typeof pkg !== 'string') return false
  const parts = pkg.split('/')
  if (parts.length > 2 || (parts.length === 2 && !parts[0].startsWith('@'))) return false
  return parts.every((s) => s && s !== '.' && s !== '..' && !s.includes('\\') && !s.includes('\0'))
}

// Replaces dest with a copy of src without writing into dest's inode. pnpm
// (and npm with hardlinked caches) share one inode between many projects and
// the global store, so writing in place would change every one of them.
export function atomicCopy(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  const tmp = `${dest}.wrn-tmp-${process.pid}-${Date.now()}`
  try {
    fs.copyFileSync(src, tmp)
    fs.renameSync(tmp, dest)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
}

// atomicCopy for every file in a directory tree (symlinks are recreated)
export function atomicCopyTree(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true })
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name)
    const dest = path.join(destDir, entry.name)
    if (entry.isSymbolicLink()) {
      fs.rmSync(dest, { force: true })
      fs.symlinkSync(fs.readlinkSync(src), dest)
    } else if (entry.isDirectory()) {
      atomicCopyTree(src, dest)
    } else {
      atomicCopy(src, dest)
    }
  }
}

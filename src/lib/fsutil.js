import fs from 'node:fs'
import path from 'node:path'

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

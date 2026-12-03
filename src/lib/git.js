import { execSync, execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export function getRepoRoot(cwd = process.cwd()) {
  try {
    return execSync('git rev-parse --show-toplevel', { cwd, encoding: 'utf8' }).trim()
  } catch {
    throw new Error('Not inside a git repository')
  }
}

export function currentBranch(cwd) {
  return execSync('git rev-parse --abbrev-ref HEAD', { cwd, encoding: 'utf8' }).trim()
}

// The patch is kept as raw bytes: decoding it would corrupt files that are not
// UTF-8. The flags pin the format so user config (diff.noprefix, external diff
// tools, textconv, color) can't produce a patch that `git apply` rejects.
export function capturePatch(repoRoot) {
  return execFileSync(
    'git',
    [
      'diff',
      'HEAD',
      '--binary',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--no-relative',
      '--src-prefix=a/',
      '--dst-prefix=b/'
    ],
    { cwd: repoRoot, maxBuffer: 1024 * 1024 * 1024 }
  )
}

// -z: names come back verbatim, not quoted (non-ASCII, spaces, quotes)
export function captureUntracked(repoRoot) {
  const out = execFileSync('git', ['ls-files', '-z', '--others', '--exclude-standard'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024 * 1024
  })
  return out.split('\0').filter(Boolean)
}

export function cleanWorkingDirectory(repoRoot, links, modified) {
  if (!repoRoot) throw new Error('No root directory specified')
  execSync('git reset --hard HEAD', { cwd: repoRoot, encoding: 'utf8' })
  execSync('git clean -fd', { cwd: repoRoot, encoding: 'utf8' })
  if (!modified.length) return
  fs.rmSync(path.join(repoRoot, 'node_modules'), { recursive: true, force: true })
  execSync('npm i', { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

export function applyPatch(patch, repoRoot) {
  if (!patch.length) return
  const result = spawnSync('git', ['apply', '--binary'], {
    cwd: repoRoot,
    input: patch,
    encoding: 'utf8'
  })
  if (result.status !== 0) {
    throw new Error(`git apply failed:\n${result.stderr}`)
  }
}

export function inspectPatch(patch) {
  const diff = []

  let file = null
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git')) {
      if (file) diff.push(file)
      file = fileDiff(line)
      continue
    }

    if (line.startsWith('+++')) continue
    if (line.startsWith('---')) continue

    if (line.startsWith('+')) file.added++
    if (line.startsWith('-')) file.removed++
  }

  diff.push(file)

  return diff

  function fileDiff(line) {
    return {
      filename: line.match(/(?<=\sa)[^\s]*/)[0],
      added: 0,
      removed: 0
    }
  }
}

export function countChangedFiles(patch) {
  if (Buffer.isBuffer(patch)) patch = patch.toString('latin1')
  return (patch.match(/^diff --git /gm) || []).length
}

export function isWorkingDirClean(repoRoot) {
  const out = execSync('git status --porcelain', { cwd: repoRoot, encoding: 'utf8' })
  return out.trim() === ''
}

export function checkoutBranch(branch, repoRoot) {
  execSync(`git checkout ${branch}`, { cwd: repoRoot, encoding: 'utf8', stdio: 'pipe' })
}

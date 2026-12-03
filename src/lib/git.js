import { execSync, execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { wrnError } from './errors.js'
import { getConfig } from './config.js'

export function getRepoRoot(cwd = process.cwd()) {
  try {
    return execSync('git rev-parse --show-toplevel', { cwd, encoding: 'utf8' }).trim()
  } catch {
    throw wrnError('NOT_A_REPO', 'Not inside a git repository')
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
  if (getConfig().untracked === false) return []
  const out = execFileSync('git', ['ls-files', '-z', '--others', '--exclude-standard'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024 * 1024
  })
  // `dir/` is a nested git repo: git clean leaves those alone, and copying
  // them isn't possible as files
  return out.split('\0').filter((f) => f && !f.endsWith('/'))
}

export function cleanWorkingDirectory(repoRoot, links, modified) {
  if (!repoRoot) throw new Error('No root directory specified')
  execSync('git reset --hard HEAD', { cwd: repoRoot, encoding: 'utf8' })
  // With `untracked: false` untracked files weren't stashed, so they stay
  if (getConfig().untracked !== false) {
    execSync('git clean -fd', { cwd: repoRoot, encoding: 'utf8' })
  }
  if (!modified.length) return
  fs.rmSync(path.join(repoRoot, 'node_modules'), { recursive: true, force: true })
  execSync(installCommand(repoRoot), {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  })
}

// The package manager this repo uses, from its lockfile (or the config)
export function installCommand(repoRoot) {
  const configured = getConfig().installCommand
  if (configured) return configured
  if (fs.existsSync(path.join(repoRoot, 'pnpm-lock.yaml'))) return 'pnpm install'
  if (fs.existsSync(path.join(repoRoot, 'yarn.lock'))) return 'yarn install'
  if (
    fs.existsSync(path.join(repoRoot, 'bun.lockb')) ||
    fs.existsSync(path.join(repoRoot, 'bun.lock'))
  ) {
    return 'bun install'
  }
  // Without a package-lock.json, don't let the reinstall create one: it would
  // be a new untracked file, and the restore would refuse the dirty checkout
  return fs.existsSync(path.join(repoRoot, 'package-lock.json'))
    ? 'npm install'
    : 'npm install --no-package-lock'
}

// Applies cleanly when the checkout is at the snapshot's base commit. If the
// code has moved on (e.g. restoring into another worktree), falls back to a
// 3-way merge. Conflicting files get conflict markers and are listed in
// `conflicts` rather than failing, since the merge has already been written.
export function applyPatch(patch, repoRoot) {
  if (!patch.length) return { threeWay: false, conflicts: [] }
  const result = spawnSync('git', ['apply', '--binary'], {
    cwd: repoRoot,
    input: patch,
    encoding: 'utf8'
  })
  if (result.status === 0) return { threeWay: false, conflicts: [] }
  const merged = spawnSync('git', ['apply', '--binary', '--3way'], {
    cwd: repoRoot,
    input: patch,
    encoding: 'utf8'
  })
  const conflicts = (gitOut(['diff', '--name-only', '--diff-filter=U'], repoRoot) || '')
    .split('\n')
    .filter(Boolean)
  if (merged.status === 0 || conflicts.length) return { threeWay: true, conflicts }
  throw new Error(`git apply failed:\n${result.stderr}${merged.stderr}`)
}

function gitOut(args, cwd) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' })
  return res.status === 0 ? res.stdout.trim() : null
}

// Identity shared by every clone/worktree of a repo: its root commit.
export function rootCommit(repoRoot) {
  const out = gitOut(['rev-list', '--max-parents=0', 'HEAD'], repoRoot)
  return out ? out.split('\n').sort()[0] : null
}

// Every root reachable from any ref, so the answer doesn't depend on which
// branch happens to be checked out (merged histories, orphan branches)
export function rootCommits(repoRoot) {
  const out = gitOut(['rev-list', '--max-parents=0', '--all'], repoRoot)
  return out ? out.split('\n') : []
}

export function hasCommit(repoRoot, sha) {
  return !!sha && gitOut(['cat-file', '-e', `${sha}^{commit}`], repoRoot) !== null
}

export function headCommit(repoRoot) {
  return gitOut(['rev-parse', 'HEAD'], repoRoot)
}

export function findRepoRoot(cwd) {
  try {
    return getRepoRoot(cwd)
  } catch {
    return null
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
  const args = getConfig().untracked === false ? ' --untracked-files=no' : ''
  const out = execSync('git status --porcelain' + args, { cwd: repoRoot, encoding: 'utf8' })
  return out.trim() === ''
}

// Switch to the snapshot's branch. Recreates it from `base` if it no longer
// exists (e.g. deleted along with a worktree). Detached snapshots check out
// their base commit.
export function checkoutBranch(branch, repoRoot, base = null) {
  let args
  if (branch === 'HEAD') {
    if (!base) return
    args = ['checkout', '--detach', base]
  } else if (gitOut(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repoRoot)) {
    args = ['checkout', branch]
  } else if (base) {
    args = ['checkout', '-b', branch, base]
  } else {
    args = ['checkout', branch]
  }
  const res = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' })
  if (res.status !== 0) {
    const msg = res.stderr.trim()
    if (/already (checked out|used by worktree)/.test(msg)) {
      throw wrnError(
        'BRANCH_IN_USE',
        `Branch "${branch}" is checked out in another worktree. ` +
          'Restore with --stay to apply onto the current branch instead.'
      )
    }
    throw new Error(`git checkout failed: ${msg}`)
  }
}

import path from 'node:path'
import fs from 'node:fs'
import { command, arg, flag, summary } from 'paparam'
import { recapture } from '../lib/snapshot.js'
import { makeRepoSlug } from '../lib/storage.js'
import { getRepoRoot } from '../lib/git.js'
import { bold, cyan, green, gray, dim } from '../lib/color.js'
import {
  activeSession,
  registerRepo,
  getSessionStashDir,
  addExtra,
  captureExtra,
  repoSlugFor
} from '../lib/sessions.js'
import { initStorageDir } from '../lib/config.js'
import { trackModuleFile } from '../lib/modules.js'
import { printJSON, fail } from '../lib/report.js'
import { wrnError } from '../lib/errors.js'

// The repo whose node_modules holds `file` (a real file, not one reached
// through a linked package, which belongs to its own repo), and the file's
// path as a stash sees it: under git's path for the repo, through no symlinks
// (so a pnpm package is keyed by its .pnpm path, as the stash walks it)
function nodeModulesRepo(file) {
  if (!file.split(path.sep).includes('node_modules') || !fs.existsSync(file)) return null
  const real = fs.realpathSync(file)
  let dir = path.dirname(file)
  while (dir !== path.dirname(dir)) {
    if (path.basename(dir) === 'node_modules') {
      const root = path.dirname(dir)
      const rel = path.relative(fs.realpathSync(dir), real)
      // git's own path for the repo, so the baseline lands under the slug a
      // stash uses even when `file` was reached through a symlink
      if (!rel.startsWith('..') && fs.existsSync(path.join(root, '.git'))) {
        const gitRoot = getRepoRoot(root)
        return { root: gitRoot, file: path.join(gitRoot, 'node_modules', rel) }
      }
    }
    dir = path.dirname(dir)
  }
  return null
}

export const trackCmd = command(
  'track',
  summary(
    'Add a repo, file, or folder to the current session; for a node_modules file, save its original'
  ),
  arg('[path]', 'Path to track (default: current directory)'),
  flag('--json', 'Output result as JSON'),
  (cmd) => {
    initStorageDir(cmd)
    try {
      const target = path.resolve(cmd.args.path || process.cwd())
      const found = nodeModulesRepo(target)
      if (found) {
        const moduleRoot = found.root
        // Before editing a node_modules file: save the original, so a stash
        // stores just the diff and a restore applies it to the installed version
        const res = trackModuleFile(moduleRoot, found.file)
        if (cmd.flags.json) return printJSON({ repo: moduleRoot, ...res })
        console.log(
          `\n  ${green('+')} ${res.already ? bold('Original already saved for') : bold('Saved original of')} ${dim('node_modules/' + res.file)}\n`
        )
        return
      }

      if (target.split(path.sep).includes('node_modules')) {
        throw wrnError(
          'UNSUPPORTED_PATH',
          `${target} is in a node_modules that wrn doesn't snapshot: only the node_modules at ` +
            "the root of a git repo is (not a workspace package's own node_modules)"
        )
      }

      const session = activeSession()
      if (!session) {
        console.log(`\n  ${gray('No active session.')}\n`)
        return
      }

      const targetPath = path.resolve(cmd.args.path || process.cwd())

      let repoRoot = null
      try {
        repoRoot = getRepoRoot(targetPath)
      } catch {
        // not a git repo — track as extra file/folder
      }

      if (repoRoot) {
        const slug = repoSlugFor(session, repoRoot, makeRepoSlug)
        const stashDir = getSessionStashDir(session, slug)
        recapture(slug, repoRoot, stashDir, session, { clean: false })
        registerRepo(session, slug, repoRoot)
        console.log(
          `\n  ${green('+')} ${bold('Tracking repo')} ${cyan(slug)} ${gray('in')} ${cyan(session)}\n`
        )
      } else {
        addExtra(session, targetPath)
        captureExtra(session, targetPath)
        console.log(
          `\n  ${green('+')} ${bold('Tracking')} ${dim(path.relative(process.cwd(), targetPath) || targetPath)} ${gray('in')} ${cyan(session)}\n`
        )
      }
    } catch (err) {
      fail(cmd, err)
    }
  }
)

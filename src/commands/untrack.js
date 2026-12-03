import path from 'node:path'
import { command, arg, flag, summary } from 'paparam'
import { printJSON, fail } from '../lib/report.js'
import { wrnError } from '../lib/errors.js'
import { bold, cyan, gray, red } from '../lib/color.js'
import { initStorageDir } from '../lib/config.js'
import { getRepoRoot } from '../lib/git.js'
import { makeRepoSlug, deleteStash } from '../lib/storage.js'
import {
  activeSession,
  readSession,
  removeRepo,
  removeExtra,
  getSessionStashDir,
  repoSlugFor
} from '../lib/sessions.js'
import { isParked } from '../lib/snapshot.js'

export const untrackCmd = command(
  'untrack',
  summary('Remove a repo, file, or folder from the current session'),
  arg('<path>', 'Path to untrack'),
  flag('--force', 'Also discard parked changes saved for the repo'),
  flag('--json', 'Output result as JSON'),
  (cmd) => {
    const json = !!cmd.flags.json
    initStorageDir(cmd)
    try {
      const session = activeSession()
      if (!session) throw wrnError('NO_SESSION', 'No active session.')

      const targetPath = path.resolve(cmd.args.path)
      const sessionData = readSession(session)

      let repoRoot = null
      try {
        repoRoot = getRepoRoot(targetPath)
      } catch {
        // not a git repo
      }

      if (repoRoot) {
        const slug = repoSlugFor(session, repoRoot, makeRepoSlug)
        if (!sessionData?.repos[slug]) {
          throw wrnError('NOT_TRACKED', `Repo ${slug} is not tracked in session ${session}.`)
        }
        if (isParked(getSessionStashDir(session, slug)) && !cmd.flags.force) {
          throw wrnError(
            'PARKED',
            `Session "${session}" holds parked changes for ${repoRoot} that exist nowhere else. ` +
              'Restore them first (wrn pop), or pass --force to discard them.'
          )
        }
        deleteStash(getSessionStashDir(session, slug))
        removeRepo(session, slug)
        if (json) return printJSON({ session, untracked: { repo: slug, path: repoRoot } })
        console.log(`\n  ${red('−')} ${bold('Untracked repo')} ${cyan(slug)}\n`)
      } else {
        const matched = sessionData?.extras?.find((e) => e.originalPath === targetPath)
        if (!matched) {
          throw wrnError('NOT_TRACKED', `${targetPath} is not tracked in session ${session}.`)
        }
        removeExtra(session, targetPath)
        if (json) return printJSON({ session, untracked: { path: targetPath } })
        console.log(`\n  ${red('−')} ${bold('Untracked')} ${cyan(targetPath)}\n`)
      }
    } catch (err) {
      fail(cmd, err)
    }
  }
)

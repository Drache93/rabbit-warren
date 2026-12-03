import { command, arg, flag, summary } from 'paparam'
import { recapture } from '../lib/snapshot.js'
import { bold, cyan, yellow, gray, green } from '../lib/color.js'
import {
  activeSession,
  setActiveSession,
  getSessionStashDir,
  registerRepo,
  repoSlugFor,
  captureExtras,
  validateSessionName
} from '../lib/sessions.js'
import { makeRepoSlug } from '../lib/storage.js'
import { getRepoRoot } from '../lib/git.js'
import { initStorageDir } from '../lib/config.js'
import { printJSON, fail } from '../lib/report.js'

export const stashCmd = command(
  'stash',
  summary('Save current dev context to a named session (default: "default")'),
  arg('[name]', 'Session name (default: "default")'),
  flag('--deep', 'Also capture modified files in transitively linked deps'),
  flag('--force', 'Replace parked changes already saved for this repo in the session'),
  flag('--json', 'Output result as JSON'),
  (cmd) => {
    initStorageDir(cmd)
    try {
      const name = validateSessionName(cmd.args.name || activeSession() || 'default')
      const repoRoot = getRepoRoot()
      const slug = repoSlugFor(name, repoRoot, makeRepoSlug)
      const stashDir = getSessionStashDir(name, slug)

      let extrasErrors = []
      const { meta } = recapture(slug, repoRoot, stashDir, name, {
        clean: true,
        deep: !!cmd.flags.deep,
        force: !!cmd.flags.force,
        onSaved: () => {
          registerRepo(name, slug, repoRoot)
          setActiveSession(name)
          // Tracked extra files/folders: save what they hold now
          extrasErrors = captureExtras(name)
        }
      })

      if (cmd.flags.json) {
        return printJSON({
          session: name,
          repo: slug,
          path: repoRoot,
          branch: meta.branch,
          base: meta.base,
          stats: meta.stats,
          ...(extrasErrors.length && { extrasErrors })
        })
      }

      console.log(`\n  ${green('↓')} ${bold('Stashed')} ${cyan(name)}`)
      console.log(`    ${gray('branch')}    ${yellow(meta.branch)}`)
      console.log(
        `    ${gray('git')}       ${meta.stats.files} tracked, ${meta.stats.untracked} untracked`
      )
      console.log(
        `    ${gray('modules')}   ${meta.stats.links} symlinks, ${meta.stats.modified} modified files`
      )
      if (meta.stats.deepDeps) {
        console.log(`    ${gray('deep')}      ${meta.stats.deepDeps} transitive deps`)
      }
      for (const e of extrasErrors) {
        console.log(`    ${yellow('!')} ${gray('extra not saved: ' + e)}`)
      }
      console.log(`\n  ${gray('Working directory is now clean.')}\n`)
    } catch (err) {
      fail(cmd, err)
    }
  }
)

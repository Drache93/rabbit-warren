import { command, arg, flag, summary } from 'paparam'
import { exportSession, capture, recapture, isParked } from '../lib/snapshot.js'
import { bold, cyan, gray, green } from '../lib/color.js'
import { printJSON, fail } from '../lib/report.js'
import { initStorageDir } from '../lib/config.js'
import {
  activeSession,
  readSession,
  getSessionStashDir,
  deleteSession,
  captureExtras,
  registerRepo
} from '../lib/sessions.js'
import { makeRepoSlug, deleteStash } from '../lib/storage.js'
import fs from 'node:fs'
import { getRepoRoot, isWorkingDirClean } from '../lib/git.js'

export const exportCmd = command(
  'export',
  summary('Export a session to a .wrn.tar.gz file'),
  arg('[name]', 'Session to export (default: most recent)'),
  arg('[output]', 'Output path (default: ./<name>.wrn.tar.gz)'),
  flag('--current', 'Snapshot the current state first, without cleaning (non-destructive)'),
  flag('--json', 'Output result as JSON'),
  (cmd) => {
    initStorageDir(cmd)
    try {
      if (cmd.flags.current) {
        // Snapshot all current repos without cleaning, export, then remove snapshots
        const name = cmd.args.name || activeSession() || 'default'
        const session = readSession(name)

        if (!session) {
          // No session exists — snapshot current repo as a one-off
          const repoRoot = getRepoRoot()
          const slug = makeRepoSlug(repoRoot)
          const stashDir = getSessionStashDir(name, slug)
          deleteStash(stashDir)
          capture(slug, repoRoot, stashDir, name, { clean: false })
          // So the archive is a complete session that import can read
          registerRepo(name, slug, repoRoot)
        } else {
          for (const { repoSlug, repoPath } of Object.values(session.repos)) {
            const stashDir = getSessionStashDir(name, repoSlug)
            if (isParked(stashDir)) {
              // The parked snapshot is that repo's only copy of its changes. If the
              // checkout has new edits too, neither can replace the other.
              if (fs.existsSync(repoPath) && !isWorkingDirClean(repoPath)) {
                throw new Error(
                  `${repoPath} has new changes, but session "${name}" also holds parked ` +
                    'changes for it. Pop the session first, or export without --current.'
                )
              }
              continue
            }
            recapture(repoSlug, repoPath, stashDir, name, { clean: false })
          }
          const errors = captureExtras(name)
          if (errors.length) throw new Error(`Could not save extras: ${errors.join('; ')}`)
        }

        const { outputPath } = exportSession(name, cmd.args.output)
        if (!session) deleteSession(name)
        if (cmd.flags.json) return printJSON({ session: name, file: outputPath, kept: !!session })

        console.log(
          `\n  ${green('↗')} ${bold('Exported')} ${cyan(name)} ${gray(session ? '(session updated)' : '(snapshot not kept)')}`
        )
        console.log(`    ${gray('file')}  ${outputPath}\n`)
        return
      }

      const { name, outputPath } = exportSession(cmd.args.name, cmd.args.output)
      if (cmd.flags.json) return printJSON({ session: name, file: outputPath })
      console.log(`\n  ${green('↗')} ${bold('Exported')} ${cyan(name)}`)
      console.log(`    ${gray('file')}  ${outputPath}\n`)
    } catch (err) {
      fail(cmd, err)
    }
  }
)

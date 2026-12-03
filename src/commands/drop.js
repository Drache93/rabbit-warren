import fs from 'node:fs'
import path from 'node:path'
import { command, arg, flag, summary } from 'paparam'
import { bold, gray, red } from '../lib/color.js'
import { initStorageDir } from '../lib/config.js'
import {
  activeSession,
  clearActiveSession,
  readSession,
  writeSession,
  deleteSession,
  mostRecentSession,
  getSessionStashDir
} from '../lib/sessions.js'
import { deleteStash } from '../lib/storage.js'
import { wrnError } from '../lib/errors.js'
import { printJSON, fail } from '../lib/report.js'

export const dropCmd = command(
  'drop',
  summary('Delete a session without restoring (defaults to current session)'),
  arg('[name]', 'Session name (default: current session)'),
  flag('--repo <path>', 'Only drop the snapshot of this repo (path or slug), keep the rest'),
  flag('--json', 'Output result as JSON'),
  (cmd) => {
    initStorageDir(cmd)
    try {
      const name = cmd.args.name || activeSession() || mostRecentSession()?.name
      if (!name) throw wrnError('SESSION_NOT_FOUND', 'No sessions found.')
      const session = readSession(name)
      if (!session) throw wrnError('SESSION_NOT_FOUND', `Session "${name}" not found`)

      let dropped
      if (cmd.flags.repo) {
        const want = cmd.flags.repo
        const abs = fs.existsSync(want) ? fs.realpathSync(want) : path.resolve(want)
        const repo = Object.values(session.repos).find(
          (r) => r.repoSlug === want || r.repoPath === abs || r.repoPath === path.resolve(want)
        )
        if (!repo) throw wrnError('REPO_NOT_FOUND', `${want} is not in session "${name}"`)
        deleteStash(getSessionStashDir(name, repo.repoSlug))
        delete session.repos[repo.repoSlug]
        dropped = [repo.repoSlug]
        if (Object.keys(session.repos).length || (session.extras || []).length) {
          writeSession(session)
        } else {
          deleteSession(name)
          if (activeSession() === name) clearActiveSession()
        }
      } else {
        dropped = Object.keys(session.repos)
        if (activeSession() === name) clearActiveSession()
        deleteSession(name)
      }

      if (cmd.flags.json) return printJSON({ session: name, dropped })
      const what = cmd.flags.repo ? `${dropped[0]} from session` : 'session'
      console.log(`\n  ${red('x')} ${bold('Dropped')} ${what} ${gray(name)}\n`)
    } catch (err) {
      fail(cmd, err)
    }
  }
)

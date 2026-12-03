import { command, arg, summary } from 'paparam'
import { restoreSession } from '../lib/snapshot.js'
import { bold, cyan, gray, green, yellow } from '../lib/color.js'
import { initStorageDir } from '../lib/config.js'
import { activeSession, clearActiveSession, readSession } from '../lib/sessions.js'
import { printRestoreResults } from '../lib/report.js'

export const popCmd = command(
  'pop',
  summary('Restore a session and remove it (defaults to current session)'),
  arg('[name]', 'Session name (default: current session)'),
  (cmd) => {
    initStorageDir(cmd)
    try {
      const name = cmd.args.name || activeSession()
      if (!name) {
        console.log(`\n  ${gray('No active session. Provide a session name.')}\n`)
        return
      }

      const session = readSession(name)
      if (!session) {
        console.log(`\n  ${gray('Session')} ${bold(name)} ${gray('not found.')}\n`)
        return
      }

      console.log(`\n  ${green('↑')} ${bold('Restoring session')} ${cyan(name)}\n`)

      const res = restoreSession(name)
      printRestoreResults(res.results)

      if (res.removed) {
        if (activeSession() === name) clearActiveSession()
      } else {
        console.log(
          `\n  ${yellow('!')} ${res.failed} repo(s) could not be restored and are still saved in ${cyan(name)}.`
        )
        console.log(`    ${gray('Fix the problem above, then run')} wrn pop ${name}`)
      }

      console.log()
      if (!res.removed) process.exitCode = 1
    } catch (err) {
      console.error(`\n  ${bold('\x1b[31mError:\x1b[0m')} ${err.message}\n`)
      process.exit(1)
    }
  }
)

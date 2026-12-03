import { command, arg, summary } from 'paparam'
import { restoreSession } from '../lib/snapshot.js'
import { bold, cyan, gray, green } from '../lib/color.js'
import { initStorageDir } from '../lib/config.js'
import { activeSession, setActiveSession, readSession } from '../lib/sessions.js'
import { printRestoreResults } from '../lib/report.js'

export const applyCmd = command(
  'apply',
  summary('Restore a session without removing it (defaults to current session)'),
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

      console.log(`\n  ${green('↑')} ${bold('Applying session')} ${cyan(name)}\n`)

      const res = restoreSession(name, { keep: true })
      printRestoreResults(res.results)
      setActiveSession(name)

      console.log()
      if (res.failed) process.exitCode = 1
    } catch (err) {
      console.error(`\n  ${bold('\x1b[31mError:\x1b[0m')} ${err.message}\n`)
      process.exit(1)
    }
  }
)

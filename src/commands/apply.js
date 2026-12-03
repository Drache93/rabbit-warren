import { command, arg, summary } from 'paparam'
import { restoreSession } from '../lib/snapshot.js'
import { bold, cyan, green } from '../lib/color.js'
import { initStorageDir } from '../lib/config.js'
import { activeSession, setActiveSession } from '../lib/sessions.js'
import { printRestoreResults, printJSON, fail } from '../lib/report.js'
import { restoreFlags } from './pop.js'

export const applyCmd = command(
  'apply',
  summary('Restore a session without removing it (defaults to current session)'),
  arg('[name]', 'Session name (default: current session)'),
  ...restoreFlags(),
  (cmd) => {
    initStorageDir(cmd)
    try {
      const name = cmd.args.name || activeSession()
      if (!name) throw new Error('No active session. Provide a session name.')

      const res = restoreSession(name, {
        keep: true,
        into: cmd.flags.into,
        stay: !!cmd.flags.stay
      })
      setActiveSession(name)
      if (res.failed) process.exitCode = 1
      if (cmd.flags.json) return printJSON(res)

      console.log(`\n  ${green('↑')} ${bold('Applied session')} ${cyan(name)}\n`)
      printRestoreResults(res.results)
      console.log()
    } catch (err) {
      fail(cmd, err)
    }
  }
)

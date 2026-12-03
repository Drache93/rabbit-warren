import { command, arg, flag, summary } from 'paparam'
import { restoreSession } from '../lib/snapshot.js'
import { bold, cyan, gray, green, yellow } from '../lib/color.js'
import { initStorageDir } from '../lib/config.js'
import { activeSession, clearActiveSession } from '../lib/sessions.js'
import { printRestoreResults, printJSON, fail } from '../lib/report.js'

export const restoreFlags = () => [
  flag('--into <path>', 'Restore into this checkout of the repo (e.g. another worktree)'),
  flag('--stay', 'Apply onto the current branch instead of switching to the saved one'),
  flag('--json', 'Output results as JSON')
]

export const popCmd = command(
  'pop',
  summary('Restore a session and remove it (defaults to current session)'),
  arg('[name]', 'Session name (default: current session)'),
  ...restoreFlags(),
  (cmd) => {
    initStorageDir(cmd)
    try {
      const name = cmd.args.name || activeSession()
      if (!name) throw new Error('No active session. Provide a session name.')

      const res = restoreSession(name, { into: cmd.flags.into, stay: !!cmd.flags.stay })
      if (res.removed && activeSession() === name) clearActiveSession()
      if (!res.removed) process.exitCode = 1
      if (cmd.flags.json) return printJSON(res)

      console.log(`\n  ${green('↑')} ${bold('Restored session')} ${cyan(name)}\n`)
      printRestoreResults(res.results)
      if (res.failed) {
        console.log(
          `\n  ${yellow('!')} ${res.failed} repo(s) could not be restored and are still saved in ${cyan(name)}.`
        )
        console.log(`    ${gray('Fix the problem above, then run')} wrn pop ${name}`)
      }
      if (res.conflicted) {
        console.log(
          `\n  ${yellow('!')} Resolve the conflicts above. The original snapshot is kept in ${cyan(name)}:`
        )
        console.log(
          `    ${gray('run')} wrn drop ${name} ${gray('once you are happy with the result')}`
        )
      }
      console.log()
    } catch (err) {
      fail(cmd, err)
    }
  }
)

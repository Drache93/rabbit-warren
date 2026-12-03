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
      // Conflicts are reported (in JSON: `conflicted`) but are not a failure:
      // the work was restored and the snapshot is kept
      if (res.failed) process.exitCode = 1
      if (cmd.flags.json) return printJSON(res)

      console.log(`\n  ${green('↑')} ${bold('Restored session')} ${cyan(name)}\n`)
      printRestoreResults(res.results)
      if (res.extrasError) {
        console.log(`\n  ${yellow('!')} Extra files could not be restored: ${res.extrasError}`)
      }
      if (res.failed) {
        console.log(
          `\n  ${yellow('!')} ${res.failed} repo(s) could not be restored and are still saved in ${cyan(name)}.`
        )
        console.log(`    ${gray('Fix the problem above, then run')} wrn pop ${name}`)
      }
      if (res.conflicted) {
        console.log(
          `\n  ${yellow('!')} Resolve the conflicts above. The original snapshot is kept in ${cyan(name)}.`
        )
        console.log(`    ${gray('Once you are happy with the result, drop it:')}`)
        for (const r of res.results.filter((r) => r.ok && r.conflicts.length)) {
          console.log(`    wrn drop ${name} --repo ${r.path}`)
        }
      }
      console.log()
    } catch (err) {
      fail(cmd, err)
    }
  }
)

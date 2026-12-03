import { command, arg, summary } from 'paparam'
import { importSession, restoreSession } from '../lib/snapshot.js'
import { bold, cyan, green } from '../lib/color.js'
import { initStorageDir } from '../lib/config.js'
import { setActiveSession } from '../lib/sessions.js'
import { printRestoreResults } from '../lib/report.js'

export const importCmd = command(
  'import',
  summary('Import a session from a .wrn.tar.gz file and apply it'),
  arg('<file>', 'Path to the .wrn.tar.gz file'),
  (cmd) => {
    initStorageDir(cmd)
    try {
      const session = importSession(cmd.args.file)
      if (!session) throw new Error('Invalid session archive')

      console.log(`\n  ${green('↙')} ${bold('Imported session')} ${cyan(session.name)}\n`)

      // Applied, not popped: the imported snapshots stay until `wrn pop`/`wrn drop`
      const res = restoreSession(session.name, { keep: true })
      printRestoreResults(res.results)
      setActiveSession(session.name)

      console.log()
      if (res.failed) process.exitCode = 1
    } catch (err) {
      console.error(`\n  ${bold('\x1b[31mError:\x1b[0m')} ${err.message}\n`)
      process.exit(1)
    }
  }
)

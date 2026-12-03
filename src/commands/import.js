import { command, arg, flag, summary } from 'paparam'
import { importSession, restoreSession } from '../lib/snapshot.js'
import { bold, cyan, green } from '../lib/color.js'
import { initStorageDir } from '../lib/config.js'
import { setActiveSession } from '../lib/sessions.js'
import { printRestoreResults, printJSON, fail } from '../lib/report.js'
import { restoreFlags } from './pop.js'

export const importCmd = command(
  'import',
  summary('Import a session from a .wrn.tar.gz file and apply it'),
  arg('<file>', 'Path to the .wrn.tar.gz file'),
  flag('--with-extras', 'Also restore the extra files/folders in the archive (absolute paths)'),
  ...restoreFlags(),
  (cmd) => {
    initStorageDir(cmd)
    try {
      const { session, skippedExtras } = importSession(cmd.args.file, {
        withExtras: !!cmd.flags.withExtras
      })
      if (!session) throw new Error('Invalid session archive')

      // Applied, not popped: the imported snapshots stay until `wrn pop`/`wrn drop`.
      // Paths from another machine fall back to the checkout you run this in.
      const res = restoreSession(session.name, {
        keep: true,
        into: cmd.flags.into,
        stay: !!cmd.flags.stay
      })
      setActiveSession(session.name)
      if (res.failed) process.exitCode = 1
      if (skippedExtras.length) res.skippedExtras = skippedExtras
      if (cmd.flags.json) return printJSON(res)

      console.log(`\n  ${green('↙')} ${bold('Imported session')} ${cyan(session.name)}\n`)
      printRestoreResults(res.results)
      if (skippedExtras.length) {
        console.log(
          `\n  Extra files in the archive were not restored (pass --with-extras to write them):`
        )
        for (const p of skippedExtras) console.log(`    ${p}`)
      }
      console.log()
    } catch (err) {
      fail(cmd, err)
    }
  }
)

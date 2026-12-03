import { command, flag, summary } from 'paparam'
import { bold, cyan, gray } from '../lib/color.js'
import { initStorageDir } from '../lib/config.js'
import { activeSession } from '../lib/sessions.js'
import { printJSON } from '../lib/report.js'

export const sessionCmd = command(
  'session',
  summary('Show the current session name'),
  flag('--json', 'Output as JSON'),
  (cmd) => {
    initStorageDir(cmd)
    const name = activeSession()
    if (cmd.flags.json) return printJSON({ session: name })
    if (name) {
      console.log(`\n  ${cyan(bold(name))}\n`)
    } else {
      console.log(`\n  ${gray('(no active session)')}\n`)
    }
  }
)

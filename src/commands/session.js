import { command, arg, flag, summary } from 'paparam'
import { bold, cyan, gray } from '../lib/color.js'
import { initStorageDir } from '../lib/config.js'
import {
  activeSession,
  setActiveSession,
  clearActiveSession,
  readSession
} from '../lib/sessions.js'
import { wrnError } from '../lib/errors.js'
import { printJSON, fail } from '../lib/report.js'

export const sessionCmd = command(
  'session',
  summary('Show the current session, or set it (wrn session <name>) or clear it (--clear)'),
  arg('[name]', 'Make this existing session the current one'),
  flag('--clear', 'Unset the current session'),
  flag('--json', 'Output as JSON'),
  (cmd) => {
    initStorageDir(cmd)
    try {
      if (cmd.flags.clear) clearActiveSession()
      else if (cmd.args.name) {
        if (!readSession(cmd.args.name)) {
          throw wrnError('SESSION_NOT_FOUND', `Session "${cmd.args.name}" not found`)
        }
        setActiveSession(cmd.args.name)
      }
      const name = activeSession()
      if (cmd.flags.json) return printJSON({ session: name })
      if (name) {
        console.log(`\n  ${cyan(bold(name))}\n`)
      } else {
        console.log(`\n  ${gray('(no active session)')}\n`)
      }
    } catch (err) {
      fail(cmd, err)
    }
  }
)

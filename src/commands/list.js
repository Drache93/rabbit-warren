import { command, flag, summary } from 'paparam'
import { listSessions, activeSession, getSessionStashDir } from '../lib/sessions.js'
import { green, bold, cyan, gray, dim } from '../lib/color.js'
import { initStorageDir } from '../lib/config.js'
import { printJSON, fail } from '../lib/report.js'
import { isParked } from '../lib/snapshot.js'

export const listCmd = command(
  'list',
  summary('List all sessions'),
  flag('--json', 'Output as JSON'),
  (cmd) => {
    initStorageDir(cmd)
    try {
      const sessions = listSessions()
      const current = activeSession()

      if (cmd.flags.json) {
        return printJSON(
          sessions.map((s) => ({
            name: s.name,
            active: s.name === current,
            timestamp: s.timestamp,
            repos: Object.values(s.repos || {}).map(({ repoSlug, repoPath }) => ({
              slug: repoSlug,
              path: repoPath,
              parked: isParked(getSessionStashDir(s.name, repoSlug))
            })),
            extras: (s.extras || []).map((e) => e.originalPath)
          }))
        )
      }

      if (sessions.length === 0) {
        console.log(`\n  ${gray('No sessions found.')}\n`)
        return
      }

      console.log()
      for (const session of sessions) {
        const date = new Date(session.timestamp).toLocaleString()
        const repoCount = Object.keys(session.repos || {}).length
        const extraCount = (session.extras || []).length
        const detail = dim(`${repoCount}r${extraCount ? ` ${extraCount}x` : ''}`)
        const marker = session.name === current ? green('* ') : '  '
        console.log(`${marker}${cyan(bold(session.name))}  ${gray(date)}  ${detail}`)
      }

      console.log()
      console.log(`  ${dim('r=repos  x=extras  * = active')}`)
      console.log()
    } catch (err) {
      fail(cmd, err)
    }
  }
)

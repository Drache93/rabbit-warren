import { command, arg, flag, summary } from 'paparam'
import { wrnError } from '../lib/errors.js'
import { recapture, restoreSession } from '../lib/snapshot.js'
import { printRestoreResults, printJSON, fail } from '../lib/report.js'
import { bold, cyan, yellow, gray, green, red } from '../lib/color.js'
import { initStorageDir } from '../lib/config.js'
import {
  activeSession,
  setActiveSession,
  readSession,
  getSessionStashDir,
  captureExtras
} from '../lib/sessions.js'

export const swapCmd = command(
  'swap',
  summary('Save current session and switch to another'),
  arg('<name>', 'Session to swap to'),
  flag('--force', 'Replace parked changes already saved for a repo in the current session'),
  flag('--json', 'Output results as JSON'),
  (cmd) => {
    initStorageDir(cmd)
    const json = !!cmd.flags.json
    const log = json ? () => {} : console.log
    try {
      const current = activeSession()
      if (!current) throw wrnError('NO_SESSION', 'No active session to swap from.')

      const target = cmd.args.name
      const targetSession = readSession(target)
      if (!targetSession) throw wrnError('SESSION_NOT_FOUND', `Session "${target}" not found`)

      const currentSession = readSession(current)

      log(`\n  ${green('⇄')} ${bold('Swapping')} ${cyan(current)} ${gray('→')} ${cyan(target)}\n`)
      const saved = []

      // Re-capture all repos in current session (update snapshots, clean working dirs)
      if (currentSession) {
        for (const { repoSlug, repoPath } of Object.values(currentSession.repos)) {
          const stashDir = getSessionStashDir(current, repoSlug)
          try {
            recapture(repoSlug, repoPath, stashDir, current, {
              clean: true,
              force: !!cmd.flags.force
            })
            saved.push({ repoSlug, repoPath, ok: true })
            log(`    ${gray('saved')}    ${cyan(repoSlug)}`)
          } catch (err) {
            saved.push({ repoSlug, repoPath, ok: false, error: err.message, code: err.code })
            log(`    ${red('!')} ${gray(err.message)}`)
          }
        }
      }

      const failedSaves = saved.filter((s) => !s.ok)
      if (failedSaves.length) {
        throw wrnError(
          failedSaves[0].code || 'SAVE_FAILED',
          `Could not save session "${current}", so not switching: ` +
            failedSaves.map((s) => `${s.repoPath}: ${s.error}`).join('; ')
        )
      }
      const extrasErrors = captureExtras(current)
      for (const e of extrasErrors) log(`    ${red('!')} ${gray('extra not saved: ' + e)}`)

      log()

      // Apply target session (keep its snapshot data intact). Goes through
      // restoreSession so removed worktrees resolve to another checkout.
      const restored = restoreSession(target, { keep: true })
      setActiveSession(target)
      if (restored.failed || saved.some((s) => !s.ok)) process.exitCode = 1

      if (json) {
        return printJSON({
          from: current,
          to: target,
          saved,
          ...(extrasErrors.length && { extrasErrors }),
          restored
        })
      }
      printRestoreResults(restored.results)
      console.log()
    } catch (err) {
      fail(cmd, err)
    }
  }
)

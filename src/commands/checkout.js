import path from 'path'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { command, arg, flag, summary } from 'paparam'
import { printJSON, fail } from '../lib/report.js'
import { wrnError } from '../lib/errors.js'
import { bold, cyan, yellow, gray, green } from '../lib/color.js'
import { initStorageDir } from '../lib/config.js'
import { readSession, getSessionStashDir } from '../lib/sessions.js'
import { readMeta } from '../lib/storage.js'
import { walkFiles } from '../lib/modules.js'
import { atomicCopy } from '../lib/fsutil.js'

// 'applied', 'merged' (3-way, maybe with conflict markers) or null
function applyPatchForPath(patch, repoRoot, relPath) {
  if (!patch.length) return null
  const include = [`--include=${relPath}`, `--include=${relPath}/*`]
  const run = (extra) =>
    spawnSync('git', ['apply', '--binary', ...extra, ...include, '-'], {
      cwd: repoRoot,
      input: patch
    })
  // Nothing in the patch for this path: git apply succeeds without changes
  const stat = spawnSync('git', ['apply', '--numstat', ...include, '-'], {
    cwd: repoRoot,
    input: patch,
    encoding: 'utf8'
  })
  if (!stat.stdout || !stat.stdout.trim()) return null
  if (run([]).status === 0) return 'applied'
  // The file moved on since the snapshot: merge instead of failing
  const merged = run(['--3way'])
  return merged.status === 0 || /conflict/i.test(String(merged.stderr)) ? 'merged' : null
}

export const checkoutCmd = command(
  'checkout',
  summary('Apply changes for a specific file or folder from a session snapshot'),
  arg('<session>', 'Session name'),
  arg('<path>', 'File or folder path relative to repo root'),
  flag('--json', 'Output result as JSON'),
  (cmd) => {
    initStorageDir(cmd)
    try {
      const sessionName = cmd.args.session
      const targetPath = cmd.args.path

      const session = readSession(sessionName)
      if (!session) throw wrnError('SESSION_NOT_FOUND', `Session "${sessionName}" not found`)

      let applied = false

      for (const { repoSlug, repoPath } of Object.values(session.repos)) {
        const stashDir = getSessionStashDir(sessionName, repoSlug)
        if (!fs.existsSync(stashDir)) continue

        const meta = readMeta(stashDir)
        const relPath = path.relative(repoPath, path.resolve(repoPath, targetPath))

        if (relPath.startsWith('..')) continue

        const patch = fs.readFileSync(path.join(stashDir, 'git.patch'))
        const patchApplied = applyPatchForPath(patch, repoPath, relPath)

        const untrackedDir = path.join(stashDir, 'untracked')
        const untrackedFiles = walkFiles(untrackedDir, untrackedDir).filter(
          (f) => f === relPath || f.startsWith(relPath + path.sep)
        )
        for (const relFile of untrackedFiles) {
          const src = path.join(untrackedDir, relFile)
          const dest = path.join(repoPath, relFile)
          atomicCopy(src, dest)
        }

        if (patchApplied || untrackedFiles.length > 0) {
          if (cmd.flags.json) {
            return printJSON({
              session: sessionName,
              path: targetPath,
              repo: repoPath,
              branch: meta.branch,
              patch: patchApplied,
              untracked: untrackedFiles
            })
          }
          if (patchApplied === 'merged') {
            console.log(`\n  ${yellow('!')} ${gray('3-way merged; check for conflict markers')}`)
          }
          console.log(
            `\n  ${green('→')} ${bold('Checked out')} ${cyan(targetPath)} ${gray('from')} ${cyan(sessionName)}`
          )
          console.log(`    ${gray('branch')}  ${yellow(meta.branch)}\n`)
          applied = true
          break
        }
      }

      if (!applied) {
        if (cmd.flags.json) {
          throw wrnError('NO_CHANGES', `No changes for ${targetPath} in session ${sessionName}`)
        }
        console.log(
          `\n  ${gray('No changes for')} ${bold(targetPath)} ${gray('found in session')} ${cyan(sessionName)}.\n`
        )
      }
    } catch (err) {
      fail(cmd, err)
    }
  }
)

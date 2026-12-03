import path from 'node:path'
import os from 'node:os'
import { command, flag, summary } from 'paparam'
import { printJSON, fail } from '../lib/report.js'
import { bold, green } from '../lib/color.js'
import { initStorageDir } from '../lib/config.js'
import { getRepoRoot } from '../lib/git.js'
import { makeRepoSlug, deleteStash } from '../lib/storage.js'
import { capture } from '../lib/snapshot.js'

export const cleanCmd = command(
  'clean',
  summary('Reset working directory, discarding all changes'),
  flag('--json', 'Output result as JSON'),
  (cmd) => {
    initStorageDir(cmd)
    try {
      const repoRoot = getRepoRoot()
      const slug = makeRepoSlug(repoRoot)
      const tempDir = path.join(
        process.env.WRN_HOME || path.join(os.homedir(), '.rabbit-warren'),
        '__clean__',
        `${slug}-${Date.now()}`
      )

      const { meta } = capture(slug, repoRoot, tempDir, null, { clean: true })
      deleteStash(tempDir)
      if (cmd.flags.json) return printJSON({ cleaned: true, path: repoRoot, stats: meta.stats })

      console.log(`\n  ${green('✓')} ${bold('Working directory cleaned.')}\n`)
    } catch (err) {
      fail(cmd, err)
    }
  }
)

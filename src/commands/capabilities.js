import fs from 'node:fs'
import { command, flag, summary } from 'paparam'
import { printJSON } from '../lib/report.js'

const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))

// What this wrn supports, for tools that drive it (e.g. bugbear). Never
// touches sessions, so it answers the same whatever state wrn is in.
export const FEATURES = [
  'json',
  'error-codes',
  'session-set',
  'module-baselines',
  'module-diffs',
  'restore-rollback',
  'extras-recapture',
  'clean-failed-code'
]

export const capabilitiesCmd = command(
  'capabilities',
  summary('Print the version and supported features (for tools that drive wrn)'),
  flag('--json', 'Output as JSON'),
  (cmd) => {
    const out = { name: 'rabbit-warren', version: pkg.version, features: FEATURES }
    if (cmd.flags.json) return printJSON(out)
    console.log(`\n  rabbit-warren ${out.version}\n  ${FEATURES.join(', ')}\n`)
  }
)

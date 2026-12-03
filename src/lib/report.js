import { bold, cyan, yellow, gray, red } from './color.js'

export function printRestoreResults(results) {
  for (const r of results) {
    if (r.ok) {
      const notes = [
        r.switched && 'switched',
        r.moved && `into ${r.path}`,
        r.threeWay && !r.conflicts.length && '3-way merged',
        r.conflicts.length && `conflicts in ${r.conflicts.join(', ')}`
      ].filter(Boolean)
      const note = notes.length ? gray(` (${notes.join(', ')})`) : ''
      console.log(`    ${cyan(r.repoSlug)}  ${yellow(r.branch)}${note}`)
    } else {
      console.log(`    ${cyan(r.repoSlug)}  ${red('!')} ${gray(r.error)}`)
    }
  }
}

// paparam drops an optional-value flag given without a value (`show --json`),
// so fall back to the raw argv
export function wantsJSON(cmd) {
  const v = cmd.flags.json
  return (v !== undefined && v !== false) || process.argv.includes('--json')
}

export function printJSON(value) {
  console.log(JSON.stringify(value, null, 2))
}

// Report an error in the command's output mode and exit 1
export function fail(cmd, err) {
  if (wantsJSON(cmd)) {
    printJSON({ error: err.message, code: err.code || 'ERROR' })
  } else {
    console.error(`\n  ${bold('\x1b[31mError:\x1b[0m')} ${err.message}\n`)
  }
  process.exit(1)
}

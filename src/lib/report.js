import { cyan, yellow, gray, red } from './color.js'

export function printRestoreResults(results) {
  for (const r of results) {
    if (r.ok) {
      console.log(
        `    ${cyan(r.repoSlug)}  ${yellow(r.branch)}${r.switched ? gray(' (switched)') : ''}`
      )
    } else {
      console.log(`    ${cyan(r.repoSlug)}  ${red('!')} ${gray(r.error)}`)
    }
  }
}

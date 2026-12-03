import { test, hook } from 'brittle'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execSync, spawnSync } from 'node:child_process'

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wrn-test-moddiff-'))
process.env.WRN_HOME = tmpHome

const { recapture, restoreSession } = await import('../src/lib/snapshot.js')
const { trackModuleFile } = await import('../src/lib/modules.js')
const { makeRepoSlug } = await import('../src/lib/storage.js')
const { registerRepo, getSessionStashDir, readSession } = await import('../src/lib/sessions.js')

const BIN = path.resolve('bin/rabbit-warren.js')
let repo
let pristine
let bin

const lib = (v, body) =>
  [`// lib v${v}`, 'function a() {', '  return 1', '}', body, 'module.exports = a', ''].join('\n')

// node_modules/lib as installed at `version`; `npm i` (faked) puts it back
function install(version, body = '// end') {
  fs.rmSync(pristine, { recursive: true, force: true })
  fs.mkdirSync(path.join(pristine, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(pristine, 'lib/package.json'), `{"name":"lib","version":"${version}"}`)
  fs.writeFileSync(path.join(pristine, 'lib/index.js'), lib(version, body))
  fs.rmSync(path.join(repo, 'node_modules'), { recursive: true, force: true })
  fs.cpSync(pristine, path.join(repo, 'node_modules'), { recursive: true })
}

hook(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wrn-test-moddiff-repo-')))
  pristine = path.join(repo + '-pristine')
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'wrn-fake-npm-'))
  fs.writeFileSync(
    path.join(bin, 'npm'),
    `#!/bin/sh\nmkdir -p node_modules && cp -r "${pristine}/." node_modules/\n`,
    { mode: 0o755 }
  )
  process.env.PATH = bin + path.delimiter + process.env.PATH
  execSync('git init -q -b main && git config user.email t@t && git config user.name t', {
    cwd: repo
  })
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n')
  fs.writeFileSync(path.join(repo, 'app.js'), 'app\n')
  execSync('git add . && git commit -qm init', { cwd: repo })
})

const libFile = () => path.join(repo, 'node_modules/lib/index.js')
const editLib = () =>
  fs.writeFileSync(
    libFile(),
    fs.readFileSync(libFile(), 'utf8').replace('  return 1', '  console.log("probe")\n  return 1')
  )

const mine = (res) => res.results.find((r) => r.repoPath === repo)

function stash(session) {
  const slug = makeRepoSlug(repo)
  const stashDir = getSessionStashDir(session, slug)
  const res = recapture(slug, repo, stashDir, session, {
    clean: true,
    onSaved: () => registerRepo(session, slug, repo)
  })
  return { ...res, stashDir }
}

test('a tracked node_modules edit is stored as a diff and applied onto an upgrade', (t) => {
  install('1.0.0')
  trackModuleFile(repo, libFile())
  editLib()
  const { meta, stashDir } = stash('md-diff')
  t.is(meta.stats.diffed, 1)
  t.is(meta.stats.modified, 0, 'not stored whole')
  t.absent(fs.existsSync(path.join(stashDir, 'node_modules/modified/lib/index.js')))
  t.absent(fs.readFileSync(libFile(), 'utf8').includes('probe'), 'reinstalled')

  install('1.1.0', '// new in 1.1') // upgraded meanwhile
  const res = restoreSession('md-diff')
  t.is(res.failed, 0, mine(res)?.error)
  t.alike(mine(res).conflicts, [])
  const now = fs.readFileSync(libFile(), 'utf8')
  t.ok(now.includes('console.log("probe")'), 'edit re-applied')
  t.ok(now.includes('// new in 1.1') && now.includes('lib v1.1.0'), 'upgrade kept')
})

test('a diff that no longer fits is a conflict: file untouched, snapshot kept', (t) => {
  install('1.0.0')
  trackModuleFile(repo, libFile())
  editLib()
  stash('md-clash')
  install('2.0.0')
  fs.writeFileSync(libFile(), 'rewritten entirely\n')
  const res = restoreSession('md-clash')
  t.alike(mine(res).conflicts, ['node_modules/lib/index.js'])
  t.is(fs.readFileSync(libFile(), 'utf8'), 'rewritten entirely\n')
  t.ok(readSession('md-clash'), 'session kept')
  t.exception(() => stash('md-clash'), /parked changes/, 'and protected from the next stash')
})

test('an untracked edit is still stored whole', async (t) => {
  fs.rmSync(path.join(tmpHome, 'baselines'), { recursive: true, force: true })
  install('1.0.0')
  await new Promise((resolve) => setTimeout(resolve, 2100)) // edit heuristic needs a gap
  editLib()
  const { meta } = stash('md-whole')
  t.is(meta.stats.modified, 1)
  t.is(meta.stats.diffed, 0)
  restoreSession('md-whole')
  t.ok(fs.readFileSync(libFile(), 'utf8').includes('probe'))
})

test('a restore that fails part-way rolls the checkout back', (t) => {
  install('1.0.0')
  trackModuleFile(repo, libFile())
  editLib()
  fs.writeFileSync(path.join(repo, 'app.js'), 'changed\n')
  fs.writeFileSync(path.join(repo, 'new.txt'), 'untracked\n')
  const { stashDir } = stash('md-rollback')
  // A snapshot file that fails to load after the patch was already applied
  const diffs = path.join(stashDir, 'node_modules/diffs.json')
  const saved = fs.readFileSync(diffs)
  fs.writeFileSync(diffs, '{ not json')

  // With `untracked: false`, the user's own untracked files must survive
  const config = path.join(tmpHome, 'config.json')
  fs.writeFileSync(config, '{ "untracked": false }')
  process.env.WRN_CONFIG = config
  fs.writeFileSync(path.join(repo, 'mine.txt'), 'keep me\n')

  const res = restoreSession('md-rollback')
  t.is(res.failed, 1)
  t.ok(/rolled back/.test(mine(res).error), mine(res).error)
  t.is(fs.readFileSync(path.join(repo, 'app.js'), 'utf8'), 'app\n', 'tracked change undone')
  t.absent(fs.existsSync(path.join(repo, 'new.txt')), 'untracked file from the restore removed')
  t.ok(fs.existsSync(path.join(repo, 'mine.txt')), "the user's untracked file kept")
  t.ok(readSession('md-rollback'), 'snapshot kept for a retry')
  fs.rmSync(path.join(repo, 'mine.txt'))
  delete process.env.WRN_CONFIG

  fs.writeFileSync(diffs, saved)
  t.is(restoreSession('md-rollback').failed, 0, 'retry works')
  t.is(fs.readFileSync(path.join(repo, 'app.js'), 'utf8'), 'changed\n')
  execSync('git checkout -- . && git clean -fdq', { cwd: repo })
})

test('wrn session sets and clears the active session', (t) => {
  const wrn = (...args) => {
    const r = spawnSync('node', [BIN, ...args, '--json'], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, WRN_HOME: tmpHome }
    })
    return JSON.parse(r.stdout)
  }
  install('1.0.0')
  fs.writeFileSync(path.join(repo, 'app.js'), 'x\n')
  stash('md-one')
  t.is(wrn('session', 'md-one').session, 'md-one')
  t.is(wrn('session', '--clear').session, null)
  t.is(wrn('session', 'nope').code, 'SESSION_NOT_FOUND')
  const tracked = wrn('track', libFile())
  t.is(tracked.file, 'lib/index.js')
  restoreSession('md-one')
  execSync('git checkout -- .', { cwd: repo })
})

hook(() => {
  for (const d of [tmpHome, repo, pristine, bin]) fs.rmSync(d, { recursive: true, force: true })
})

import { test, hook } from 'brittle'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execSync } from 'node:child_process'

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wrn-test-safety-'))
process.env.WRN_HOME = tmpHome

const { recapture, restoreSession, isParked } = await import('../src/lib/snapshot.js')
const { makeRepoSlug } = await import('../src/lib/storage.js')
const { registerRepo, getSessionStashDir, readSession } = await import('../src/lib/sessions.js')

let repoDir

hook(() => {
  repoDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wrn-test-safety-repo-')))
  execSync('git init', { cwd: repoDir })
  execSync('git config user.email "test@test.com"', { cwd: repoDir })
  execSync('git config user.name "Test"', { cwd: repoDir })
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'const x = 1')
  fs.writeFileSync(path.join(repoDir, 'blob.bin'), Buffer.from([0, 1, 2, 3]))
  execSync('git add . && git commit -m init', { cwd: repoDir })
})

const read = (f) => fs.readFileSync(path.join(repoDir, f))
const write = (f, v) => fs.writeFileSync(path.join(repoDir, f), v)

function stash(session, opts = {}) {
  const slug = makeRepoSlug(repoDir)
  const stashDir = getSessionStashDir(session, slug)
  const res = recapture(slug, repoDir, stashDir, session, {
    clean: true,
    onSaved: () => registerRepo(session, slug, repoDir),
    ...opts
  })
  return { ...res, stashDir }
}

test('stashing twice into a session refuses to overwrite parked changes', (t) => {
  write('app.js', 'first')
  const { stashDir } = stash('twice')
  t.ok(isParked(stashDir))

  write('app.js', 'second')
  t.exception(() => stash('twice'), /parked changes/)
  t.is(read('app.js').toString(), 'second', 'refused stash leaves the working dir alone')

  execSync('git checkout -- .', { cwd: repoDir })
  restoreSession('twice')
  t.is(read('app.js').toString(), 'first', 'first stash survived')
  execSync('git checkout -- .', { cwd: repoDir })
})

test('--force replaces parked changes', (t) => {
  write('app.js', 'old')
  stash('forced')
  write('app.js', 'new')
  stash('forced', { force: true })
  restoreSession('forced')
  t.is(read('app.js').toString(), 'new')
  execSync('git checkout -- .', { cwd: repoDir })
})

test('binary changes round-trip', (t) => {
  write('blob.bin', Buffer.from([9, 8, 7, 0, 255]))
  stash('binary')
  t.alike(read('blob.bin'), Buffer.from([0, 1, 2, 3]), 'cleaned')
  const res = restoreSession('binary')
  t.is(res.failed, 0)
  t.alike(read('blob.bin'), Buffer.from([9, 8, 7, 0, 255]))
  execSync('git checkout -- .', { cwd: repoDir })
})

test('pop keeps the session when a restore fails, and can be retried', (t) => {
  write('app.js', 'precious')
  const { stashDir } = stash('retry')
  write('app.js', 'dirty') // restore refuses a dirty working dir

  const res = restoreSession('retry')
  t.is(res.failed, 1)
  t.is(res.removed, false)
  t.ok(fs.existsSync(stashDir), 'snapshot kept')
  t.ok(readSession('retry'), 'session kept')

  execSync('git checkout -- .', { cwd: repoDir })
  const again = restoreSession('retry')
  t.is(again.failed, 0)
  t.is(again.removed, true)
  t.is(read('app.js').toString(), 'precious')
  t.absent(readSession('retry'), 'session removed once everything restored')
  execSync('git checkout -- .', { cwd: repoDir })
})

test('apply un-parks the snapshot so the session can be stashed again', (t) => {
  write('app.js', 'v1')
  const { stashDir } = stash('applied')
  restoreSession('applied', { keep: true })
  t.is(isParked(stashDir), false)
  write('app.js', 'v2')
  stash('applied')
  restoreSession('applied')
  t.is(read('app.js').toString(), 'v2')
  execSync('git checkout -- .', { cwd: repoDir })
})

test('tracking without cleaning cannot clobber a parked snapshot', (t) => {
  write('app.js', 'parked')
  stash('tracked')
  const slug = makeRepoSlug(repoDir)
  t.exception(
    () =>
      recapture(slug, repoDir, getSessionStashDir('tracked', slug), 'tracked', { clean: false }),
    /parked changes/
  )
  restoreSession('tracked')
  t.is(read('app.js').toString(), 'parked')
  execSync('git checkout -- .', { cwd: repoDir })
})

function fakeNpm(exitCode) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'wrn-fake-npm-'))
  fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\nexit ${exitCode}\n`, { mode: 0o755 })
  const prev = process.env.PATH
  process.env.PATH = bin + path.delimiter + prev
  return () => {
    process.env.PATH = prev
    fs.rmSync(bin, { recursive: true, force: true })
  }
}

// Installs files into node_modules, then waits: wrn counts a module file as
// edited when it changed more than 2s after it was created.
async function installModules(...rels) {
  const files = rels.map((rel) => path.join(repoDir, 'node_modules', rel))
  for (const file of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, 'orig')
  }
  await new Promise((resolve) => setTimeout(resolve, 2100))
  return files
}

test('a stash whose cleanup fails keeps the snapshot', async (t) => {
  fs.writeFileSync(path.join(repoDir, '.gitignore'), 'node_modules\n')
  execSync('git add .gitignore && git commit -m ignore', { cwd: repoDir })
  write('app.js', 'work')
  const [mod] = await installModules('foo/index.js')
  fs.writeFileSync(mod, 'edited')
  const restoreNpm = fakeNpm(1)
  let stashDir
  try {
    t.exception(() => stash('npmfail'), /Stash saved/)
    stashDir = getSessionStashDir('npmfail', makeRepoSlug(repoDir))
  } finally {
    restoreNpm()
  }
  t.ok(fs.existsSync(path.join(stashDir, 'git.patch')), 'snapshot on disk')
  restoreSession('npmfail')
  t.is(read('app.js').toString(), 'work')
  execSync('git checkout -- .', { cwd: repoDir })
  fs.rmSync(path.join(repoDir, 'node_modules'), { recursive: true, force: true })
})

test('untracked files with odd names and symlinks survive', (t) => {
  write('café ü.txt', 'accent')
  write('"quoted".txt', 'q')
  fs.symlinkSync('does-not-exist', path.join(repoDir, 'dangling'))
  stash('untracked')
  t.absent(fs.existsSync(path.join(repoDir, 'café ü.txt')), 'cleaned')
  restoreSession('untracked')
  t.is(read('café ü.txt').toString(), 'accent')
  t.is(read('"quoted".txt').toString(), 'q')
  t.is(fs.readlinkSync(path.join(repoDir, 'dangling')), 'does-not-exist')
  execSync('git clean -fd', { cwd: repoDir })
})

test('non-UTF-8 text round-trips byte for byte', (t) => {
  write('latin1.txt', Buffer.from('caf\xe9\n', 'latin1'))
  execSync('git add . && git commit -m latin1', { cwd: repoDir })
  const edited = Buffer.from('caf\xe9 cr\xe8me\n', 'latin1')
  write('latin1.txt', edited)
  stash('latin1')
  restoreSession('latin1')
  t.alike(read('latin1.txt'), edited)
  execSync('git checkout -- .', { cwd: repoDir })
})

test('user diff config does not break the patch', (t) => {
  execSync('git config diff.noprefix true && git config color.diff always', { cwd: repoDir })
  write('app.js', 'noprefix')
  stash('config')
  restoreSession('config')
  t.is(read('app.js').toString(), 'noprefix')
  execSync('git config --unset diff.noprefix && git config --unset color.diff', { cwd: repoDir })
  execSync('git checkout -- .', { cwd: repoDir })
})

test('stashing a clean repo twice is allowed', (t) => {
  stash('clean')
  t.execution(() => stash('clean'))
})

test('edits in bin/ and nested node_modules are captured', async (t) => {
  const [a, b, c] = await installModules(
    'foo/index.js',
    'foo/bin/cli.js',
    'foo/node_modules/bar/x.js'
  )
  for (const f of [a, b, c]) fs.writeFileSync(f, 'edited')
  const restoreNpm = fakeNpm(0)
  try {
    stash('nested')
  } finally {
    restoreNpm()
  }
  t.absent(fs.existsSync(c), 'node_modules was reinstalled')
  restoreSession('nested')
  for (const f of [a, b, c]) t.is(fs.readFileSync(f, 'utf8'), 'edited')
  fs.rmSync(path.join(repoDir, 'node_modules'), { recursive: true, force: true })
})

hook(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true })
  fs.rmSync(repoDir, { recursive: true, force: true })
})

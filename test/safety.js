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
  const res = recapture(slug, repoDir, stashDir, session, { clean: true, ...opts })
  registerRepo(session, slug, repoDir)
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

hook(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true })
  fs.rmSync(repoDir, { recursive: true, force: true })
})

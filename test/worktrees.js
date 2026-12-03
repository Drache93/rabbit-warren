import { test, hook } from 'brittle'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execSync, spawnSync } from 'node:child_process'

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wrn-test-wt-'))
process.env.WRN_HOME = tmpHome

const { recapture, restoreSession } = await import('../src/lib/snapshot.js')
const { makeRepoSlug } = await import('../src/lib/storage.js')
const { registerRepo, getSessionStashDir, readSession, repoSlugFor } =
  await import('../src/lib/sessions.js')
const sessionsRepoSlug = (session, dir) => repoSlugFor(session, dir, makeRepoSlug)

const BIN = path.resolve('bin/rabbit-warren.js')
let base
let main

const sh = (cmd, cwd) => execSync(cmd, { cwd, encoding: 'utf8' }).trim()

hook(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wrn-test-wt-repo-')))
  main = path.join(base, 'main')
  fs.mkdirSync(main)
  sh('git init -b main && git config user.email t@t && git config user.name t', main)
  fs.writeFileSync(path.join(main, 'app.js'), 'line1\nline2\nline3\n')
  sh('git add . && git commit -m init', main)
})

function stashIn(dir, session) {
  const slug = makeRepoSlug(dir)
  recapture(slug, dir, getSessionStashDir(session, slug), session, { clean: true })
  registerRepo(session, slug, dir)
}

function addWorktree(name, branch) {
  const dir = path.join(base, name)
  sh(`git worktree add -b ${branch} ${dir}`, main)
  return dir
}

test('session parked from a removed worktree restores into another checkout', (t) => {
  const wt = addWorktree('wt1', 'feat/one')
  fs.writeFileSync(path.join(wt, 'app.js'), 'line1\nchanged\nline3\n')
  stashIn(wt, 'park')
  sh(`git worktree remove ${wt}`, main)

  const res = restoreSession('park', { cwd: main })
  t.is(res.failed, 0, res.results[0].error)
  t.is(res.results[0].moved, true)
  t.is(res.results[0].path, main)
  t.is(sh('git branch --show-current', main), 'feat/one', 'switched to the saved branch')
  t.is(fs.readFileSync(path.join(main, 'app.js'), 'utf8'), 'line1\nchanged\nline3\n')
  sh('git checkout -- . && git checkout main', main)
})

test('missing branch is recreated from the saved base commit', (t) => {
  const wt = addWorktree('wt2', 'feat/gone')
  fs.writeFileSync(path.join(wt, 'app.js'), 'gone branch work\n')
  stashIn(wt, 'gone')
  sh(`git worktree remove ${wt} && git branch -D feat/gone`, main)

  const res = restoreSession('gone', { cwd: main })
  t.is(res.failed, 0, res.results[0].error)
  t.is(sh('git branch --show-current', main), 'feat/gone')
  t.is(fs.readFileSync(path.join(main, 'app.js'), 'utf8'), 'gone branch work\n')
  sh('git checkout -- . && git checkout main', main)
})

test('branch checked out in another worktree: clear error, --stay applies here', (t) => {
  const wt = addWorktree('wt3', 'feat/busy')
  fs.writeFileSync(path.join(wt, 'app.js'), 'busy work\n')
  stashIn(wt, 'busy')

  const res = restoreSession('busy', { into: main, keep: true })
  t.is(res.failed, 1)
  t.ok(/--stay/.test(res.results[0].error), res.results[0].error)

  const stayed = restoreSession('busy', { into: main, stay: true })
  t.is(stayed.failed, 0, stayed.results[0]?.error)
  t.is(sh('git branch --show-current', main), 'main', 'stayed on current branch')
  t.is(fs.readFileSync(path.join(main, 'app.js'), 'utf8'), 'busy work\n')
  sh('git checkout -- .', main)
  sh(`git worktree remove ${wt}`, main)
})

test('--into a checkout of a different repo is refused', (t) => {
  const other = path.join(base, 'unrelated')
  fs.mkdirSync(other)
  sh('git init -b main && git config user.email t@t && git config user.name t', other)
  fs.writeFileSync(path.join(other, 'x'), 'x')
  sh('git add . && git commit -m other', other)

  fs.writeFileSync(path.join(main, 'app.js'), 'mine\n')
  stashIn(main, 'wrong')
  t.exception(() => restoreSession('wrong', { into: other }), /not a checkout of any repo/)
  t.ok(readSession('wrong'), 'session untouched')
  restoreSession('wrong')
  sh('git checkout -- .', main)
})

test('patch onto moved-on code falls back to a 3-way merge', (t) => {
  fs.writeFileSync(path.join(main, 'app.js'), 'line1\nline2\nline3 edited\n')
  stashIn(main, 'moved')
  // Upstream edits a context line of the patch, on a different line
  fs.writeFileSync(path.join(main, 'app.js'), 'line1 upstream\nline2\nline3\n')
  sh('git commit -am upstream', main)

  const res = restoreSession('moved', { stay: true })
  t.is(res.failed, 0, res.results[0]?.error)
  t.is(res.results[0].threeWay, true)
  t.alike(res.results[0].conflicts, [])
  t.is(res.removed, true)
  t.is(fs.readFileSync(path.join(main, 'app.js'), 'utf8'), 'line1 upstream\nline2\nline3 edited\n')
  sh('git reset --hard -q HEAD', main)
})

test('3-way conflicts are reported and the snapshot is kept', (t) => {
  fs.writeFileSync(path.join(main, 'app.js'), 'line1\nline2 mine\nline3 edited\n')
  stashIn(main, 'clash')
  fs.writeFileSync(path.join(main, 'app.js'), 'line1\nline2 theirs\nline3 upstream\n')
  sh('git commit -am clash', main)

  const res = restoreSession('clash', { stay: true })
  t.is(res.failed, 0, res.results[0]?.error)
  t.alike(res.results[0].conflicts, ['app.js'])
  t.is(res.removed, false, 'session kept')
  t.ok(fs.readFileSync(path.join(main, 'app.js'), 'utf8').includes('<<<<<<<'))

  // The half-merged tree must not replace the only clean copy
  sh('git reset --hard -q HEAD', main)
  fs.writeFileSync(path.join(main, 'app.js'), 'something else\n')
  t.exception(() => stashIn(main, 'clash'), /parked changes/)
  sh('git reset --hard -q HEAD', main)
  const again = restoreSession('clash', { stay: true })
  t.ok(again.results[0].conflicts.length, 'original snapshot still there')
  sh('git reset --hard -q HEAD', main)
})

test('apply into another checkout, stash again: pop restores the latest work', (t) => {
  const wt = addWorktree('wt-a', 'feat/a')
  fs.writeFileSync(path.join(wt, 'app.js'), 'v1\n')
  stashIn(wt, 'moved')
  sh(`git worktree remove ${wt}`, main)

  const wtB = addWorktree('wt-b', 'feat/b')
  restoreSession('moved', { keep: true, into: wtB, stay: true })
  t.is(fs.readFileSync(path.join(wtB, 'app.js'), 'utf8'), 'v1\n')

  fs.writeFileSync(path.join(wtB, 'app.js'), 'v2\n')
  const slug = sessionsRepoSlug('moved', wtB)
  recapture(slug, wtB, getSessionStashDir('moved', slug), 'moved', { clean: true })
  t.is(Object.keys(readSession('moved').repos).length, 1, 'one entry, not two')

  const res = restoreSession('moved', { stay: true, cwd: wtB })
  t.is(res.failed, 0, res.results[0]?.error)
  t.is(fs.readFileSync(path.join(wtB, 'app.js'), 'utf8'), 'v2\n')
  sh(`git worktree remove --force ${wtB}`, main)
})

test('checkouts are recognised regardless of branch, merged histories and shallow clones', (t) => {
  // An unrelated history merged into main: main now has two roots
  const other = path.join(base, 'history2')
  fs.mkdirSync(other)
  sh('git init -b main && git config user.email t@t && git config user.name t', other)
  fs.writeFileSync(path.join(other, 'other.txt'), 'x\n')
  sh('git add . && git commit -m other', other)
  const before = sh('git rev-parse HEAD', main)
  sh(
    `git fetch -q ${other} main && git merge -q --allow-unrelated-histories -m merge FETCH_HEAD`,
    main
  )

  // A worktree on a branch from before the merge (only the original root)
  const wt = path.join(base, 'wt-old')
  sh(`git worktree add -b old ${wt} ${before}`, main)
  fs.writeFileSync(path.join(main, 'app.js'), 'after merge\n')
  stashIn(main, 'roots')
  const res = restoreSession('roots', { keep: true, into: wt, stay: true })
  t.is(res.failed, 0, res.results[0]?.error)
  sh(`git worktree remove --force ${wt}`, main)

  // A shallow clone holding the base commit
  const shallow = path.join(base, 'shallow')
  sh(`git clone -q --depth 1 file://${main} ${shallow}`, base)
  const res2 = restoreSession('roots', { keep: true, into: shallow, stay: true })
  t.is(res2.failed, 0, res2.results[0]?.error)
  t.is(fs.readFileSync(path.join(shallow, 'app.js'), 'utf8'), 'after merge\n')
  restoreSession('roots', { cwd: main })
  sh('git checkout -- .', main)
})

test('CLI --json output', (t) => {
  const wrn = (args, cwd = main) => {
    const r = spawnSync('node', [BIN, ...args], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, WRN_HOME: tmpHome }
    })
    return { code: r.status, out: JSON.parse(r.stdout) }
  }
  fs.writeFileSync(path.join(main, 'app.js'), 'json\n')

  const stashed = wrn(['stash', 'j', '--json'])
  t.is(stashed.code, 0)
  t.is(stashed.out.session, 'j')
  t.is(stashed.out.stats.files, 1)

  const listed = wrn(['list', '--json']).out.find((s) => s.name === 'j')
  t.is(listed.repos[0].parked, true)

  t.alike(wrn(['session', '--json']).out, { session: 'j' })

  const again = wrn(['stash', 'j', '--json'])
  t.is(again.code, 1)
  t.is(again.out.code, 'PARKED')

  t.is(wrn(['show', 'j', '--json']).out.name, 'j', 'show --json without a field')
  t.is(wrn(['show', 'nope', '--json']).out.code, 'SESSION_NOT_FOUND')
  t.is(wrn(['stash', '--json', '--bogus']).out.code, 'USAGE')

  const popped = wrn(['pop', 'j', '--json'])
  t.is(popped.code, 0)
  t.is(popped.out.removed, true)
  t.is(fs.readFileSync(path.join(main, 'app.js'), 'utf8'), 'json\n')
  sh('git checkout -- .', main)

  fs.writeFileSync(path.join(main, 'app.js'), 'drop me\n')
  wrn(['stash', 'd', '--json'])
  const dropped = wrn(['drop', 'd', '--repo', main, '--json'])
  t.is(dropped.code, 0)
  t.is(dropped.out.dropped.length, 1)
  t.absent(readSession('d'), 'empty session removed')
})

hook(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true })
  fs.rmSync(base, { recursive: true, force: true })
})

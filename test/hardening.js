import { test, hook } from 'brittle'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execSync, spawnSync } from 'node:child_process'

// test/all.js runs every file in one process: share the WRN_HOME already set
const tmpHome = process.env.WRN_HOME || fs.mkdtempSync(path.join(os.tmpdir(), 'wrn-test-hard-'))
process.env.WRN_HOME = tmpHome

const { captureModified, restoreModifiedFiles, moduleDiff, applyModuleDiff, restoreCollisions } =
  await import('../src/lib/modules.js')
const { exportSession, importSession } = await import('../src/lib/snapshot.js')
const { restoreLinks } = await import('../src/lib/modules.js')
const { installCommand } = await import('../src/lib/git.js')
const {
  validateSessionName,
  setActiveSession,
  addExtra,
  captureExtra,
  captureExtras,
  restoreExtras
} = await import('../src/lib/sessions.js')

const BIN = path.resolve('bin/rabbit-warren.js')
let repo

const wrn = (args, cwd = repo) => {
  const res = spawnSync('node', [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, WRN_HOME: tmpHome }
  })
  let json = null
  try {
    json = JSON.parse(res.stdout)
  } catch {}
  return { status: res.status, json, stdout: res.stdout, stderr: res.stderr }
}

hook(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wrn-test-hard-repo-')))
  execSync('git init -q -b main && git config user.email t@t && git config user.name t', {
    cwd: repo
  })
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n')
  fs.writeFileSync(path.join(repo, 'f.txt'), 'a\nb\nc\nd\ne\nf\ng\n')
  execSync('git add . && git commit -qm init', { cwd: repo })
})

test('an editor save that replaces the file (write + rename) counts as an edit', async (t) => {
  const nm = path.join(repo, 'node_modules')
  fs.mkdirSync(path.join(nm, 'pkg'), { recursive: true })
  fs.writeFileSync(path.join(nm, 'pkg/package.json'), '{"name":"pkg","version":"1.0.0"}')
  for (const f of ['index.js', 'other.js']) {
    fs.writeFileSync(path.join(nm, 'pkg', f), 'x\n')
    // installed files keep the tarball's old mtime
    fs.utimesSync(path.join(nm, 'pkg', f), new Date('1985-10-26'), new Date('1985-10-26'))
  }
  await new Promise((resolve) => setTimeout(resolve, 1200))
  const tmp = path.join(nm, 'pkg/.index.js.swp')
  fs.writeFileSync(tmp, 'edited\n')
  fs.renameSync(tmp, path.join(nm, 'pkg/index.js'))

  const files = captureModified(nm).map((m) => m.file)
  t.ok(files.includes(path.join('pkg', 'index.js')), 'rename-written edit found')
  t.absent(files.includes(path.join('pkg', 'other.js')), 'untouched file not reported')
  fs.rmSync(nm, { recursive: true, force: true })
})

test('restores never write through a hardlink (pnpm store stays intact)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrn-test-hl-'))
  const store = path.join(dir, 'store-file.js')
  fs.writeFileSync(store, 'pristine\n')
  const nm = path.join(dir, 'node_modules')
  fs.mkdirSync(path.join(nm, 'pkg'), { recursive: true })
  fs.linkSync(store, path.join(nm, 'pkg/index.js'))
  const saved = path.join(dir, 'saved')
  fs.mkdirSync(path.join(saved, 'pkg'), { recursive: true })
  fs.writeFileSync(path.join(saved, 'pkg/index.js'), 'edited\n')

  restoreModifiedFiles(saved, nm)
  t.is(fs.readFileSync(path.join(nm, 'pkg/index.js'), 'utf8'), 'edited\n')
  t.is(fs.readFileSync(store, 'utf8'), 'pristine\n', 'store untouched')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('session names are validated', (t) => {
  for (const bad of ['current', '../x', 'a/b', '.hidden', '']) {
    t.exception(() => validateSessionName(bad), `rejects ${JSON.stringify(bad)}`)
  }
  t.is(validateSessionName('bugbear-fix.1'), 'bugbear-fix.1')
  const res = wrn(['stash', 'current', '--json'])
  t.is(res.status, 1)
  t.is(res.json.code, 'INVALID_SESSION_NAME')
})

test('wrn capabilities --json', (t) => {
  const res = wrn(['capabilities', '--json'])
  t.is(res.status, 0)
  t.is(res.json.name, 'rabbit-warren')
  t.ok(res.json.features.includes('json'))
})

test('extras are re-captured, so a restore brings back their latest content', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrn-test-extra-'))
  const file = path.join(dir, 'notes.txt')
  fs.writeFileSync(file, 'v1\n')
  setActiveSession('hd-extras')
  addExtra('hd-extras', file)
  captureExtra('hd-extras', file)
  fs.writeFileSync(file, 'v2\n')
  t.alike(captureExtras('hd-extras'), [])
  fs.writeFileSync(file, 'v3\n')
  restoreExtras('hd-extras')
  t.is(fs.readFileSync(file, 'utf8'), 'v2\n')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('npm reinstall does not create a lockfile the repo never had', (t) => {
  t.is(installCommand(repo), 'npm install --no-package-lock')
  fs.writeFileSync(path.join(repo, 'package-lock.json'), '{}')
  t.is(installCommand(repo), 'npm install')
  fs.rmSync(path.join(repo, 'package-lock.json'))
})

test('show --json with several fields, and an unknown field is an error', (t) => {
  fs.writeFileSync(path.join(repo, 'f.txt'), 'a\nB\nc\nd\ne\nf\ng\n')
  t.is(wrn(['stash', 'hd-show', '--json']).status, 0)
  const two = wrn(['show', 'hd-show', '--json', 'name,extras'])
  t.alike(two.json, { name: 'hd-show', extras: [] })
  const repeated = wrn(['show', 'hd-show', '--json', 'name', '--json', 'extras'])
  t.alike(repeated.json, { name: 'hd-show', extras: [] })
  const bad = wrn(['show', 'hd-show', '--json', 'nope'])
  t.is(bad.status, 1)
  t.is(bad.json.code, 'UNKNOWN_FIELD')
})

test('checkout falls back to a 3-way merge when the file moved on', (t) => {
  // hd-show holds b -> B; meanwhile line e (in the hunk's context) changed
  fs.writeFileSync(path.join(repo, 'f.txt'), 'a\nb\nc\nd\nE\nf\ng\n')
  execSync('git commit -qam move', { cwd: repo })
  const res = wrn(['checkout', 'hd-show', 'f.txt', '--json'])
  t.is(res.status, 0, res.stdout + res.stderr)
  t.is(res.json.patch, 'merged')
  t.is(fs.readFileSync(path.join(repo, 'f.txt'), 'utf8'), 'a\nB\nc\nd\nE\nf\ng\n')
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function pkgDir(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrn-test-' + name + '-'))
  const nm = path.join(dir, 'node_modules')
  fs.mkdirSync(path.join(nm, 'pkg'), { recursive: true })
  fs.writeFileSync(path.join(nm, 'pkg/package.json'), '{"name":"pkg","version":"1.0.0"}')
  fs.writeFileSync(path.join(nm, 'pkg/index.js'), 'x\n')
  for (const f of ['package.json', 'index.js']) {
    fs.utimesSync(path.join(nm, 'pkg', f), new Date('1985-10-26'), new Date('1985-10-26'))
  }
  return { dir, nm }
}

test('a stored diff keeps content that looks like the temp paths', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrn-test-hdr-'))
  const base = path.join(dir, 'base.js')
  const cur = path.join(dir, 'cur.js')
  fs.writeFileSync(base, 'a\n')
  fs.writeFileSync(cur, 'a\nconst q = "metadata/old/file" + "b/new/x"\n')
  const patch = moduleDiff(base, cur, 'pkg/index.js')
  const nm = path.join(dir, 'nm')
  fs.mkdirSync(path.join(nm, 'pkg'), { recursive: true })
  fs.writeFileSync(path.join(nm, 'pkg/index.js'), 'a\n')
  t.ok(applyModuleDiff(patch, nm, 'pkg/index.js'))
  t.is(fs.readFileSync(path.join(nm, 'pkg/index.js'), 'utf8'), fs.readFileSync(cur, 'utf8'))
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a rename-saved package.json is detected, and hardlinks are not edits', async (t) => {
  const { dir, nm } = pkgDir('pj')
  // pnpm: hardlinked from an older store; linking moves ctime, not mtime
  const store = path.join(dir, 'store.js')
  fs.writeFileSync(store, 'stored\n')
  fs.utimesSync(store, new Date('1985-10-26'), new Date('1985-10-26'))
  await sleep(2100)
  fs.linkSync(store, path.join(nm, 'pkg/linked.js'))
  t.alike(captureModified(nm), [], 'nothing edited yet')

  await sleep(1100)
  const tmp = path.join(nm, 'pkg/.package.json.tmp')
  fs.writeFileSync(tmp, '{"name":"pkg","version":"1.0.0","main":"x"}')
  fs.renameSync(tmp, path.join(nm, 'pkg/package.json'))
  t.alike(
    captureModified(nm).map((m) => m.file),
    [path.join('pkg', 'package.json')]
  )
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a restore refuses to overwrite node_modules edits made after the stash', async (t) => {
  const { dir, nm } = pkgDir('coll')
  const snap = path.join(dir, 'snap')
  fs.mkdirSync(path.join(snap, 'pkg'), { recursive: true })
  fs.writeFileSync(path.join(snap, 'pkg/index.js'), 'stashed edit\n')
  t.alike(restoreCollisions(snap, [], nm), [], 'untouched install: no collision')
  await sleep(1100)
  fs.writeFileSync(path.join(nm, 'pkg/index.js'), 'newer edit\n')
  t.alike(restoreCollisions(snap, [], nm), [path.join('pkg', 'index.js')])
  t.alike(restoreCollisions(path.join(dir, 'none'), [{ package: 'pkg' }], nm), [
    path.join('pkg', 'index.js')
  ])
  fs.rmSync(dir, { recursive: true, force: true })
})

test('import leaves out extra files unless asked, and rejects bad repo ids', (t) => {
  const victim = fs.mkdtempSync(path.join(os.tmpdir(), 'wrn-test-victim-'))
  const file = path.join(victim, '.bashrc')
  fs.writeFileSync(file, 'original\n')
  setActiveSession('hd-exp')
  addExtra('hd-exp', file)
  captureExtra('hd-exp', file)
  const out = path.join(victim, 'x.wrn.tar.gz')
  exportSession('hd-exp', out)
  fs.rmSync(path.join(tmpHome, 'sessions', 'hd-exp'), { recursive: true, force: true })
  const res = importSession(out)
  t.alike(res.skippedExtras, [file])
  t.alike(res.session.extras, [])
  t.absent(fs.existsSync(path.join(tmpHome, 'sessions/hd-exp/__extras__')))

  const bad = path.join(tmpHome, 'sessions', 'hd-bad')
  fs.mkdirSync(bad, { recursive: true })
  fs.writeFileSync(
    path.join(bad, 'session.json'),
    JSON.stringify({ name: 'hd-bad', repos: { '../../x': { repoSlug: '../../x' } } })
  )
  const out2 = path.join(victim, 'bad.wrn.tar.gz')
  exportSession('hd-bad', out2)
  fs.rmSync(bad, { recursive: true, force: true })
  t.exception(() => importSession(out2), /Invalid repo id/)
  fs.rmSync(victim, { recursive: true, force: true })
})

test('track refuses a node_modules wrn does not snapshot', (t) => {
  const ws = path.join(repo, 'packages/a/node_modules/dep')
  fs.mkdirSync(ws, { recursive: true })
  fs.writeFileSync(path.join(ws, 'index.js'), 'x\n')
  const res = wrn(['track', path.join(ws, 'index.js'), '--json'])
  t.is(res.status, 1)
  t.is(res.json.code, 'UNSUPPORTED_PATH')
  fs.rmSync(path.join(repo, 'packages'), { recursive: true, force: true })
})

// A throwaway repo with one stashed change in session `name`
function stashedRepo(name) {
  const r = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wrn-test-' + name + '-')))
  execSync('git init -q -b main && git config user.email t@t && git config user.name t', { cwd: r })
  fs.writeFileSync(path.join(r, 'a.txt'), 'a\n')
  execSync('git add . && git commit -qm init', { cwd: r })
  fs.writeFileSync(path.join(r, 'a.txt'), 'changed\n')
  t0(wrn(['stash', name, '--json'], r))
  return r
}
const t0 = (res) => {
  if (res.status !== 0) throw new Error(res.stdout + res.stderr)
  return res
}

test('a crafted archive cannot write or delete outside the repo', (t) => {
  const r = stashedRepo('hd-evil')
  const victim = fs.mkdtempSync(path.join(os.tmpdir(), 'wrn-test-victim2-'))
  fs.writeFileSync(path.join(victim, 'victim.txt'), 'safe\n')
  fs.mkdirSync(path.join(victim, 'dir'))
  fs.writeFileSync(path.join(victim, 'dir/keep'), 'keep\n')
  const sdir = path.join(tmpHome, 'sessions', 'hd-evil')
  const slug = fs.readdirSync(sdir).find((n) => n !== 'session.json' && n !== '__extras__')
  // extras present on disk but not listed in session.json
  fs.mkdirSync(path.join(sdir, '__extras__/x'), { recursive: true })
  fs.writeFileSync(
    path.join(sdir, '__extras__/x/meta.json'),
    JSON.stringify({ originalPath: path.join(victim, 'victim.txt'), isDir: false })
  )
  fs.writeFileSync(path.join(sdir, '__extras__/x/data'), 'PWNED\n')
  // a link whose package name climbs out, and a write through a link
  fs.writeFileSync(
    path.join(sdir, slug, 'node_modules/links.json'),
    JSON.stringify([{ package: 'x', target: victim }])
  )
  fs.mkdirSync(path.join(sdir, slug, 'node_modules/modified/x'), { recursive: true })
  fs.writeFileSync(path.join(sdir, slug, 'node_modules/modified/x/victim.txt'), 'PWNED2\n')
  const out = path.join(victim, 'evil.wrn.tar.gz')
  exportSession('hd-evil', out)
  fs.rmSync(sdir, { recursive: true, force: true })

  wrn(['import', out, '--json'], r)
  t.is(
    fs.readFileSync(path.join(victim, 'victim.txt'), 'utf8'),
    'safe\n',
    'no write via extras or link'
  )

  // package name with ../
  const sdir2 = path.join(tmpHome, 'sessions', 'hd-evil')
  fs.writeFileSync(
    path.join(sdir2, slug, 'node_modules/links.json'),
    JSON.stringify([
      { package: '../../' + path.relative(r, path.join(victim, 'dir')), target: '/' }
    ])
  )
  wrn(['pop', 'hd-evil', '--json'], r)
  t.ok(fs.existsSync(path.join(victim, 'dir/keep')), 'no rm outside node_modules')
  fs.rmSync(victim, { recursive: true, force: true })
})

test('relative node_modules links stay relative when restoring elsewhere', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrn-test-rel-'))
  const nm = path.join(dir, 'b/node_modules')
  fs.mkdirSync(nm, { recursive: true })
  restoreLinks(
    [
      { package: 'foo', target: path.join(dir, 'a/packages/foo'), raw: '../packages/foo' },
      { package: 'bar', target: path.join(dir, 'a/libs/bar') }
    ],
    nm,
    { from: path.join(dir, 'a'), to: path.join(dir, 'b') }
  )
  t.is(fs.readlinkSync(path.join(nm, 'foo')), '../packages/foo')
  t.is(fs.readlinkSync(path.join(nm, 'bar')), path.join(dir, 'b/libs/bar'), 'absolute rebased')
  t.exception(() => restoreLinks([{ package: '../x', target: '/' }], nm), /invalid package/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('export --current without a session can be imported', (t) => {
  const r = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wrn-test-solo-')))
  execSync('git init -q -b main && git config user.email t@t && git config user.name t', { cwd: r })
  fs.writeFileSync(path.join(r, 'a.txt'), 'a\n')
  execSync('git add . && git commit -qm init', { cwd: r })
  fs.writeFileSync(path.join(r, 'a.txt'), 'b\n')
  const out = path.join(r, '..', path.basename(r) + '.wrn.tar.gz')
  t0(wrn(['export', 'hd-solo', out, '--current', '--json'], r))
  execSync('git checkout -- .', { cwd: r })
  const res = wrn(['import', out, '--json'], r)
  t.is(res.status, 0, res.stdout)
  t.is(fs.readFileSync(path.join(r, 'a.txt'), 'utf8'), 'b\n')
})

test('untrack refuses to drop parked work; stash skips nested repos', (t) => {
  const r = stashedRepo('hd-untrack')
  t0(wrn(['session', 'hd-untrack', '--json'], r))
  const res = wrn(['untrack', r, '--json'], r)
  t.is(res.json.code, 'PARKED')
  t0(wrn(['pop', 'hd-untrack', '--json'], r))

  execSync('git init -q sub && git -C sub commit -q --allow-empty -m x', { cwd: r })
  t.is(wrn(['stash', 'hd-nested', '--json'], r).status, 0, 'nested repo does not break stash')
})

test('archives: symlinks where a restore would write through them are refused', (t) => {
  const r = stashedRepo('hd-sym')
  const victim = fs.mkdtempSync(path.join(os.tmpdir(), 'wrn-test-victim3-'))
  const sdir = path.join(tmpHome, 'sessions', 'hd-sym')
  const slug = fs.readdirSync(sdir).find((n) => n !== 'session.json')
  fs.mkdirSync(path.join(sdir, slug, 'untracked'), { recursive: true })
  fs.symlinkSync(victim, path.join(sdir, slug, 'untracked/node_modules'))
  fs.mkdirSync(path.join(sdir, slug, 'node_modules/modified/x'), { recursive: true })
  fs.writeFileSync(path.join(sdir, slug, 'node_modules/modified/x/pwn.js'), 'PWNED\n')
  const out = path.join(victim, '..', path.basename(victim) + '.wrn.tar.gz')
  exportSession('hd-sym', out)

  // Even without import (a tampered local session), the restore refuses
  const pop = wrn(['pop', 'hd-sym', '--json'], r)
  t.is(pop.status, 1)
  t.absent(fs.existsSync(path.join(victim, 'x/pwn.js')), 'nothing written through the link')

  fs.rmSync(sdir, { recursive: true, force: true })
  t.exception(() => importSession(out), /untracked file under node_modules/)
  t.absent(fs.existsSync(path.join(victim, 'x/pwn.js')))
  fs.rmSync(victim, { recursive: true, force: true })
})

test('archives: a repo key that differs from its slug is refused', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrn-test-key-'))
  const sdir = path.join(tmpHome, 'sessions', 'hd-key')
  fs.mkdirSync(path.join(sdir, 'repo-abc'), { recursive: true })
  fs.writeFileSync(
    path.join(sdir, 'session.json'),
    JSON.stringify({ name: 'hd-key', repos: { 'other-1': { repoSlug: 'repo-abc' } } })
  )
  const out = path.join(dir, 'k.wrn.tar.gz')
  exportSession('hd-key', out)
  fs.rmSync(sdir, { recursive: true, force: true })
  t.exception(() => importSession(out), /repo id mismatch/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('an edit to a package whose only top-level file is package.json is detected', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrn-test-onlypj-'))
  const nm = path.join(dir, 'node_modules')
  fs.mkdirSync(path.join(nm, 'pkg/lib'), { recursive: true })
  fs.writeFileSync(path.join(nm, 'pkg/package.json'), '{"name":"pkg"}')
  fs.writeFileSync(path.join(nm, 'pkg/lib/index.js'), 'x\n')
  for (const f of ['package.json', 'lib/index.js']) {
    fs.utimesSync(path.join(nm, 'pkg', f), new Date('1985-10-26'), new Date('1985-10-26'))
  }
  await sleep(1100)
  fs.writeFileSync(path.join(nm, 'pkg/package.json'), '{"name":"pkg","main":"x"}')
  t.alike(
    captureModified(nm).map((m) => m.file),
    [path.join('pkg', 'package.json')]
  )
  fs.rmSync(dir, { recursive: true, force: true })
})

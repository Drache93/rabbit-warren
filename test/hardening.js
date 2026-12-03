import { test, hook } from 'brittle'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execSync, spawnSync } from 'node:child_process'

// test/all.js runs every file in one process: share the WRN_HOME already set
const tmpHome = process.env.WRN_HOME || fs.mkdtempSync(path.join(os.tmpdir(), 'wrn-test-hard-'))
process.env.WRN_HOME = tmpHome

const { captureModified, restoreModifiedFiles } = await import('../src/lib/modules.js')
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

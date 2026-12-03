import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Optional user config: $WRN_CONFIG, else $XDG_CONFIG_HOME/rabbit-warren/config.json
// (~/.config/rabbit-warren/config.json). Keys:
// - storageDir: where sessions live (default ~/.rabbit-warren; -d and
//   $WRN_HOME take precedence)
// - untracked: false leaves untracked files alone: they are not stashed and
//   not removed when cleaning (default true)
// - installCommand: run to reinstall node_modules after a stash that edited
//   them (default: from the lockfile: pnpm install, yarn install or npm install)
const DEFAULTS = { storageDir: null, untracked: true, installCommand: null }

let cached = null

export function configPath() {
  if (process.env.WRN_CONFIG) return process.env.WRN_CONFIG
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
  return path.join(base, 'rabbit-warren', 'config.json')
}

export function getConfig() {
  if (cached && cached.path === configPath()) return cached.config
  let user = {}
  try {
    user = JSON.parse(fs.readFileSync(configPath(), 'utf8'))
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new Error(`Invalid config file ${configPath()}: ${err.message}`)
    }
  }
  const config = { ...DEFAULTS, ...user }
  cached = { path: configPath(), config }
  return config
}

export function initStorageDir(cmd) {
  const dir = cmd.command?.parent?.flags?.storageDir
  if (dir) process.env.WRN_HOME = dir
  else if (!process.env.WRN_HOME) {
    const fromConfig = getConfig().storageDir
    if (fromConfig) process.env.WRN_HOME = fromConfig.replace(/^~(?=$|\/)/, os.homedir())
  }
}

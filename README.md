# 🐇 rabbit-warren

You've been debugging for two hours. You're three `console.log`s deep into `node_modules`, you've got a symlinked local build of some lib, and you have twelve uncommitted files scattered everywhere.

Now something urgent just landed on a different branch.

**rabbit-warren** saves your whole mess — git changes, untracked files, branch, hand-patched `node_modules`, symlinked local packages — and gets you out cleanly. Pop back in when you're done.

---

## Install

```sh
npm install -g rabbit-warren
```

Or link locally during development:

```sh
npm link
```

---

## Usage

```sh
# Core
wrn stash [name]       # save context and clean working directory (--force to replace parked changes)
wrn pop [name]         # restore and delete session
wrn apply [name]       # restore without deleting
wrn swap <name>        # save current session, switch to another

# Inspect
wrn list               # list all sessions
wrn show [name]        # inspect a session's contents
wrn status             # show current session and tracked repos
wrn session [name]     # print the current session, or switch to <name> (--clear to unset)
wrn diff [path]        # compare stashed files with current state

# Manage
wrn drop [name]        # delete session without restoring
wrn drop [name] --repo <path>  # drop one repo's snapshot, keep the rest
wrn clean              # reset working directory, no save
wrn track [path]       # add a repo, file, or folder to current session
                       # (a node_modules file: save its original before you edit it)
wrn untrack <path>     # remove from current session
wrn checkout <session> <path>  # apply a specific file from a session

# Share
wrn export [name]      # export session to .wrn.tar.gz
wrn import <file>      # import and apply session from archive
```

### Stash flow

```sh
# deep in a debug session on feature/auth — changes everywhere
wrn stash

# working directory is now clean — switch branches safely
git checkout main

# pick up exactly where you left off, returns to feature/auth
wrn pop
```

> `npm install` is not needed after stash — it runs automatically if `node_modules` were modified.

### Session flow

Every stash belongs to a named session. Multiple repos can live in the same session. Stashing always targets the active session (or `default` if none is set).

```sh
# name your session when you stash
wrn stash auth-refactor

# add another repo to the same session (no clean, just snapshot)
cd ~/dev/frontend
wrn track

# urgent fix needed — update snapshot for this repo and step away
wrn stash

# later, restore all repos in the session
wrn pop auth-refactor
```

Use `swap` to juggle two sessions without losing either:

```sh
wrn swap hotfix        # saves auth-refactor, restores hotfix
wrn swap auth-refactor # saves hotfix, restores auth-refactor
```

### Sharing sessions

```sh
# export a stored session
wrn export auth-refactor           # → auth-refactor.wrn.tar.gz

# snapshot current state, export, and discard the snapshot
wrn export --current

# import and apply on another machine (files outside the repo, i.e. extras and
# --deep linked deps, are left out unless --with-extras)
wrn import auth-refactor.wrn.tar.gz
```

---

### Worktrees

Park a worktree instead of keeping it around: stash it, remove it, and restore the work in any other checkout of the same repo later.

```sh
cd ~/dev/app-feature-x
wrn stash feature-x
cd ~/dev/app && git worktree remove ../app-feature-x

# later, from any checkout of the repo
wrn pop feature-x
```

Snapshots record the repo's root commit, so when the original path is gone `pop`/`apply`/`import` restore into the checkout you run them from. You can also pick one explicitly with `--into <path>`.

- If the saved branch no longer exists, it is recreated from the commit the work was based on.
- If the branch is checked out in another worktree, restore with `--stay` to apply onto the current branch instead.
- If the code has moved on since the stash, the patch is 3-way merged. Conflicts are reported, and the snapshot is kept (a later `wrn stash` won't replace it) until you `wrn drop <name> --repo <path>` it.

### Scripting

Every command accepts `--json`. `wrn capabilities --json` prints the version and supported features, without touching any session; use it to detect wrn. `show --json <field>` filters the output, and `show --json name --json repos` (or `--json name,repos`) picks several fields (an unknown field is an `UNKNOWN_FIELD` error). Errors, including usage errors, are printed as `{ "error": "...", "code": "..." }` with exit code 1. Codes: `PARKED`, `DIRTY`, `CLEAN_FAILED` (the stash was saved but cleaning the working directory failed), `NOT_A_REPO`, `SESSION_NOT_FOUND`, `INVALID_SESSION_NAME`, `NO_SESSION`, `NOT_TRACKED`, `NO_CHANGES`, `SNAPSHOT_NOT_FOUND`, `CHECKOUT_GONE`, `NOT_A_CHECKOUT`, `PATH_NOT_FOUND`, `BRANCH_IN_USE`, `REPO_NOT_FOUND`, `RESTORE_FAILED`, `NODE_MODULES_EDITED` (the restore would overwrite `node_modules` edits made since the stash; nothing was changed), `UNTRACKED_EXISTS` (the restore would overwrite a file that's already there), `UNSAFE_PATH` (a snapshot path leads outside the repo), `INVALID_REPO`, `UNSUPPORTED_PATH`, `UNKNOWN_FIELD`, `USAGE`. `pop`/`apply` exit 1 when any repo failed to restore (each failed result carries its own `code`); conflicts are not a failure, so check `conflicted`.

## What gets stashed

| Thing                            | How                                                                       |
| -------------------------------- | ------------------------------------------------------------------------- |
| Tracked file changes             | `git diff HEAD` patch                                                     |
| Untracked files                  | copied and removed from working dir                                       |
| Symlinked packages               | symlink targets saved as JSON                                             |
| Hand-edited `node_modules` files | a diff, if `wrn track` saved the original first; otherwise the whole file |

Sessions live at `~/.rabbit-warren/sessions/<name>/` — outside the repo, safe from git. One subdirectory per tracked repo plus a `session.json` index.

---

### Editing `node_modules`

Run `wrn track node_modules/<pkg>/<file>` before editing a file in `node_modules`. It saves the original, together with the package version. A stash then stores only your diff, and a restore applies it to whatever version is installed by then, so an upgrade in between isn't undone. If the diff no longer fits, the file is left as installed, listed under `conflicts`, and the snapshot is kept. Files you didn't track, or whose package version changed since tracking, are stored whole as before. Nothing is ever downloaded.

If a restore fails part-way, the checkout is rolled back to the clean state it was in (untracked files you had are kept), and the snapshot is kept for a retry. A restore that would overwrite `node_modules` files you edited since the stash refuses to start.

## Config

Optional, at `$WRN_CONFIG` or `~/.config/rabbit-warren/config.json` (`$XDG_CONFIG_HOME` respected):

```json
{
  "storageDir": "~/.rabbit-warren",
  "untracked": true,
  "installCommand": "pnpm install"
}
```

- `storageDir`: where sessions live. `-d <dir>` and `$WRN_HOME` take precedence.
- `untracked`: `false` leaves untracked files alone: not stashed, and not removed when cleaning.
- `installCommand`: how to reinstall `node_modules` after a stash that edited them. Default: from the lockfile.

## Notes

- `stash` always leaves the working directory clean (`git status` shows nothing)
- The package manager's install runs automatically after stash when `node_modules` were modified (pnpm, yarn or bun from the lockfile, else `npm install`, with `--no-package-lock` when the repo has no `package-lock.json`)
- An edited `node_modules` file is found by its timestamps: modified after its package was installed (however the editor saves it, `package.json` included). pnpm's hardlinked files don't count as edits. Not captured: deleted files, symlinks and `.node` binaries inside packages, which the reinstall puts back as installed
- Restores replace files rather than writing into them, so hardlinked files (pnpm's store) are never changed
- Tracked extra files and folders are saved again on every `stash`, `swap` and `export --current`
- `checkout` falls back to a 3-way merge when the file changed since the snapshot
- Session names can't contain path separators, start with a dot, or be `current`
- Gitignored files (including `node_modules` itself) stay put unless modified
- `stash --deep` also captures modified files in transitively linked dependencies

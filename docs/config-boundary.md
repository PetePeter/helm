# Config Boundary — repo ships defaults, the user dir holds runtime state

**The repository is read-only as far as the running app is concerned.** All writable
config, logs and temp files resolve to a per-user app-data directory —
`<appData>/Helm/{config,logs,tmp}` — in **both** dev and packaged mode.

## Why this exists

Three problems forced the boundary:

1. **A packaged app cannot write next to itself.** Inside `app.asar` (or under
   `C:\Program Files\`) relative paths point at a read-only install directory.
   Anything the app persists must go somewhere the user owns.
2. **Dev builds were writing into the working tree.** With a repo-relative
   `config/`, running the app dirtied git — real session lists, tokens and drafts
   landed in tracked files. The repo `config/` directory was therefore removed from
   git tracking, and only **seed stubs** remain, in `src/config/`.
3. **Dev and packaged must behave identically.** Resolving to different places in
   the two modes means bugs that only reproduce in one of them. So the resolution is
   unconditional: `isPackaged()` is *not* consulted by `getConfigDir` / `getLogDir` /
   `getTempDir` — they always return the user-data path.

```mermaid
graph LR
    subgraph "Repo (read-only)"
        SEED[src/config/ seeds]
    end
    subgraph "User machine (writable)"
        CONF[%APPDATA%/Helm/config]
        LOGS[%APPDATA%/Helm/logs]
        TMP[%APPDATA%/Helm/tmp]
    end
    SEED --"first launch\ncopy if absent"--> CONF
```

## The base directory

`defaultAppDataBase()` mirrors Electron's own `app.getPath('appData')`, so no-arg
callers land in exactly the same place Electron puts the app's `userData` /
`sessionData`:

| Platform | Base | Resolved from |
|---|---|---|
| Windows | `%APPDATA%` (…/AppData/Roaming) | `env.APPDATA`, else `<home>/AppData/Roaming` |
| macOS | `~/Library/Application Support` | `<home>/Library/Application Support` |
| Linux / other Unix | `$XDG_CONFIG_HOME` or `~/.config` | `env.XDG_CONFIG_HOME`, else `<home>/.config` |

`platform` and `env` are **injectable parameters**, for a specific testing reason
called out in the source: steering this through the real environment only exercises
the Windows branch (`APPDATA` is read on `win32` alone), which previously left the
macOS and Linux branches untested on a Windows CI host.

`APP_NAME` is `'Helm'`, and `getUserDataDir(appData?)` = `<base>/Helm`.

## Resolvers

| Function | Returns |
|---|---|
| `getUserDataDir(appData?)` | `<appData>/Helm` |
| `getConfigDir(_dirname, appData?)` | `<appData>/Helm/config` |
| `getLogDir(_dirname, appData?)` | `<appData>/Helm/logs` |
| `getTempDir(_dirname, appData?)` | `<appData>/Helm/tmp` (e.g. large-text temp files, the phone-share inbox). Helm deletes its own large-text files 24h after writing them (at startup and hourly); the notice tells recipients not to, since a worktree-confined CLI cannot touch files outside its working dir |
| `getSessionTempRoot()` | `<appData>/Helm/stmp`, or the place the user chose; one folder per session (see [session-temp-folder.md](session-temp-folder.md)) |
| `getSessionDataDir(_dirname, appData?)` | `<appData>/Helm/session-data` (Electron/Chromium runtime data) |
| `getRendererHtmlPath(dirname)` | `dist/renderer/index.html` — Vite output, relative to `dist-electron/` |
| `getAppRootDir(dirname)` | One level up from `dist-electron/`; works in dev and inside asar |
| `isPackaged(dirname)` | `dirname.includes('app.asar')` |

The `_dirname` parameters are vestigial (kept for call-site compatibility) — the
paths no longer depend on where the code is running from. That is the point.

## Seeding

`seedConfigIfNeeded(sourceDir, targetDir)` fills the user config dir in from the
bundled defaults. The decision is **per file**: a file that already exists is
never read, merged or overwritten, but a default shipped in a later version still
lands on upgrade instead of being locked out by the config dir merely existing.

Exception: `hooks/` holds Helm's own code (the CLI hook shim), which installed
CLIs execute from the config dir. It is refreshed whenever the shipped copy
differs — a stale shim once outlived an upgrade and printed `{}` as Claude's
status bar. Files Helm generates there (the statusline backup) are kept.

`src/config/` is the single source of shipped defaults. Dev mode seeds straight
from it; for packaged builds `prepareDeploy.py` copies it into `config-deploy/`
(overwriting the runtime-state files with empty stubs) and electron-builder maps
that to `config/` inside the asar.

Seed stubs shipped in `src/config/`:

| File | Purpose |
|---|---|
| `settings.yaml` | App settings. Names no [trash folder](trash-folder.md): that stays off until the user chooses one |
| `sessions.yaml` | Empty session list |
| `cli-types.yaml` | Default CLI types — Claude Code, Codex, GitHub Copilot CLI, cmd |
| `scheduled-tasks.yaml` | Empty scheduled-task list |
| `peers.yaml` | Empty fleet peer registry |
| `skills.yaml`, `skill-analytics.json` | Skill store stubs |

**asar-safe copying.** `copyDirRecursive` uses `readFileSync` + `writeFileSync`
rather than `copyFileSync`, because **Electron does not patch `copyFileSync` for
asar reads** — it would fail to read the packaged source. Both `readFileSync` and
`writeFileSync` *are* patched.

Seeding is invoked from `src/config/loader.ts` (module load, for the config dir)
and `src/electron/main-app.ts` (app startup). The runtime module is imported only
after the startup config backup gate has succeeded.

## Legacy migration

`migrateLegacyUserDataIfNeeded(appData?)` relocates data written by pre-platform-aware
builds, which used a bare `$HOME/Helm` fallback base. It moves `config`, `logs` and
`tmp` from `<home>/Helm` into the correct per-platform user-data dir.

Its guarantees, all enforced in the code:

- **Idempotent** — returns `[]` when the legacy dir does not exist.
- **No-op when they are the same path** — on Linux, `$HOME/Helm` may already *be*
  the target under some configurations.
- **Non-destructive** — a subdir is moved only when the destination does **not** yet
  exist; an existing destination is never overwritten.
- **Leaves `session-data` alone** — Electron already manages that at the correct
  location.

It runs after the startup backup gate and before the runtime module imports the
config loader. `configureElectronAppIdentity` may create the `Helm` parent before
the gate; migration still copies each missing `config`, `logs` or `tmp` child and
never overwrites an existing child.

### Draft store rename

`migrateLegacyDraftStore` (`src/session/draft-persistence.ts`, called from `main.ts`)
renames the old `config/scratchpads/` dir to `config/drafts/` (the scratchpad
feature became "Draft") and deletes the stale `drafts.yaml` (retired prompt memos)
and `prompt-templates.yaml` (retired template library). Those features were removed
outright, so their files are dead weight rather than data to carry forward.

## Startup order

```mermaid
graph TD
    A["main.ts: sandbox bootstrap and safe Electron setup"] --> B["First-start config backup gate"]
    B -->|verified or no config data| C["Copy legacy folders into Helm"]
    C --> D["Dynamically import main-app.ts"]
    D --> E["Profile migration and config seeding"]
    E --> F["ConfigLoader and managers load saved files"]
```

## First start after a version change

The installer cannot reliably make the archive: Helm may still be running during
an update, a silent update may not show an installer UI, and portable, dev and
sandbox starts do not go through the NSIS installer. `prepareDeploy.py` prepares
sanitized defaults; it does not have the user's config. The small Electron entry
point therefore runs the gate on the first start of each different version, before
it dynamically imports `main-app.ts`. This also covers a downgrade. The same
version restart only checks the sibling version marker and skips the archive.

The gate shows a small progress window while it scans paths and streams the ZIP.
It reads file names and metadata before opening file bytes. If a file is locked,
unreadable, too large for a safe ZIP32 part, or changes during the snapshot, the
gate retries changing snapshots and then offers **Retry** or **Quit**. There is no
continue option. A failed gate has not loaded, migrated or changed the saved Helm
data. Close another running Helm before retrying if its config is still changing.

## Backup location and contents

The backup root is `<appData>/Helm-backups`, beside `<appData>/Helm`. In sandbox
mode it is `<sandbox>/appdata/Helm-backups`; sandbox runs never write into the
user's real backup directory. Each completed backup is an atomically published
folder named `Helm-config-backup-from-<old>-to-<new>-<UTC timestamp>`. It contains
one ZIP or numbered ZIP parts, a `COMPLETE.json` marker, and (in the first ZIP)
`backup-manifest.json`. After the final source comparison, Helm clears the old
version marker before atomically publishing the verified set. If startup stops
between clearing the marker and publication, the next start makes the backup
again. The current version is recorded only after publication. Missing or
unreadable version records cause a backup when config data exists. Helm retains five newest
complete sets and only removes folders matching its exact naming pattern whose
part list is complete. `COMPLETE.json` records each ZIP part's byte size.
When Electron's app-data base differs from `defaultAppDataBase()`, Helm also
backs up its config and profile roots under `default-app-data/Helm/`.
Retention counts a set only when every listed part is a regular file with its
recorded size; damaged sets and sets without size records are left untouched.
If the ZIP set verifies but writing the version record fails, Helm logs a
warning and starts; Helm may make another backup at its next start. On Windows
this path cannot flush folder handles and relies on NTFS ordering for directory
entries.

| Included in ZIP | Left out |
|---|---|
| `<appData>/Helm/config/**` | `<appData>/Helm/logs/**` |
| `<appData>/Helm/profiles/<id>/config/**` | `<appData>/Helm/tmp/**` |
| Legacy `<appData>/gamepad-cli-hub/config/**` and profile config before the packaged migration | `<appData>/Helm/session-data/**` |
| Legacy `<home>/Helm/config/**` and profile config before the home relocation | `<appData>/Helm/crash-dumps/**`, Electron cache directories and `<localAppData>/Helm/tools/**` |
| Empty config directories and symlink path/target records | `restore-points/` directly inside every config root |

The backup uses stored ZIP entries, so already compressed files are not compressed
again. ZIP parts are streamed in bounded chunks and verified by reading the
central directory, checking every path and size, then streaming each payload
through CRC verification. A part stays at least 64 MiB below the 4 GiB ZIP32
limit; planning includes local headers, offsets and central-directory entries.
A single file that does not fit one safe part fails with its path. Helm does not
split an individual file across parts. Links are not followed except when a
link is itself a selected config root folder; in that case the root contents
are included and the link path and target are recorded in the manifest. A read
error identifies the failing path; file contents are never logged or uploaded.

The version marker and archives are local to the same per-user app-data base.
Their directories and files are created with owner-only permissions where the
platform supports them and inherit the user's app-data access controls. No
backup is made on a clean first install with no config data, but the current
version is recorded so the next same-version start does not make a false backup.

## Restore a backup by hand

1. Quit every running Helm process.
2. Open `backup-manifest.json` from the first ZIP and check its `parts` list. For
   a multi-part set, extract every listed ZIP into the same empty staging folder.
3. Keep a copy of the current `<appData>/Helm/config` and `profiles` folders, then
   restore `Helm/config/` and `Helm/profiles/<id>/config/` from the staged ZIP
   contents into those locations. If the archive contains `legacy-gamepad-cli-hub/`
   or `legacy-home/Helm/`, map their `config/` and `profiles/` paths into the new
   `Helm` tree only when you intend to recover that older copy. Legacy folders
   record pre-migration data and may be older than the current `Helm` tree; do not
   overlay them onto newer current config. Compare the timestamps and preserve the
   current folders before restoring. Do not copy `backup-manifest.json` into config.
4. Start Helm. It will use the restored files and will not remove the backup set.

## Per-profile config dirs

`<appData>/Helm/config` is now the **machine-wide** root (settings, bindings, peers, mobile devices, `user-profiles.yaml`). Each user profile's data lives in `<appData>/Helm/profiles/<id>/config`, resolved by `getProfileConfigDir` (the id must be one safe path segment). The boundary rule is unchanged: both roots are under app data in dev and packaged mode, and the first launch after upgrade moves the legacy tree into profile 1 before any seeding. Details: [user-profiles.md](user-profiles.md).

At startup, after that move and before profile data is loaded, Helm removes the retired
`mess/` directory and the exact `plan-contexts.json` and `plan-context-bindings.json`
files only when the current process has verified each exact path in its startup backup.
For `mess/`, Helm checks every regular file against that backup and unlinks only backed-up
files. Files added after the backup stay with their containing directories. Links are
left in place and logged; Helm does not follow or remove them. Empty backed-up directories
are removed deepest first with non-recursive directory removal. A failed file removal is
logged, does not block removal of other backed-up files, and does not stop startup.

The verified backup gate runs before the first profile move. Retired paths moved from the
legacy config into profile 1 therefore have no backup proof at their new paths during that
startup, so they safely stay until a later version creates and verifies a backup of the
moved paths. A same-version restart creates no new backup and cannot retry a failed or
unproven deletion; a later version that creates and verifies a new backup can try again.
Memory files are not part of this cleanup.

Dreaming was removed too. Its saved rows in `scheduled-tasks.yaml` (`systemKind: dream`) never
become tasks, so they cannot run or be listed. The scheduler takes them out of the file at start
only when this startup's verified backup holds that file; otherwise it writes them back unchanged
and a later version with a verified backup removes them. The `dreaming` key in `settings.yaml` is
dropped by name on load. The scheduler never writes `scheduled-tasks.yaml` before it has read it:
a file it cannot parse is left as it is, no task runs, and creating a task fails with an error
that names the file. Unknown keys, in settings and on ordinary tasks, are kept.

## Key modules

| File | Role |
|------|------|
| `src/utils/app-paths.ts` | `APP_NAME`, `defaultAppDataBase`, `getUserDataDir`, `getConfigDir`/`getLogDir`/`getTempDir`/`getSessionDataDir`, `getRendererHtmlPath`, `getAppRootDir`, `isPackaged`, `seedConfigIfNeeded`, `migrateLegacyUserDataIfNeeded` |
| `src/utils/app-paths.test.ts` | Per-platform base resolution, seeding, migration behaviour |
| `src/electron/main.ts` | Sets up Electron paths, runs the backup gate, then imports the runtime |
| `src/electron/main-app.ts` | Runs profile migrations, seeding, loaders and managers after the gate |
| `src/config/loader.ts` | `DEFAULT_CONFIG_DIR`, seeds on module load, reads profiles/settings |
| `src/session/persistence-paths.ts` | Per-feature file paths from `getProfilePersistencePaths(profileConfigDir)`; machine-wide ones from `getGlobalPersistencePaths` (`global-persistence-paths.mjs`) |
| `src/config/profile-config-migration.ts` | One-time, journalled, locked move of the legacy config tree into profile 1 |
| `src/config/*` | The shipped seed stubs |

## Consequences to remember

- **Never write a runtime file to a repo-relative path.** Route it through
  `getConfigDir` / `getTempDir` (or a constant in `persistence-paths.ts`).
- **Adding a new persisted feature** means adding a seed stub to `src/config/` only
  if the file must exist before first write; managers generally tolerate a missing
  file and start empty.
- **`config/` in the repo is not the app's config.** It is untracked scratch at most;
  the shipped defaults are `src/config/`.

## Sandbox mode

`defaultAppDataBase()` is also the switch for [sandbox mode](sandbox-mode.md): with `--sandbox` active it answers with `<sandbox>/appdata`, so every path above resolves under the sandbox dir instead — config, logs, tmp, session-data, profiles. Nothing else needs to know.

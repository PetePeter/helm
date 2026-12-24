# Build & Test

## Commands

```bash
npm run build    # esbuild: main (dist-electron/main.js) + preload (dist-electron/preload.cjs); Vite: renderer (dist/renderer/)
npm run start    # Build and launch
npm run package  # Build + package portable Windows EXE to release/
npm test         # Vitest suite
npm run typecheck # tsc (main/preload, tsconfig.electron.json) + vue-tsc (renderer incl. .vue, tsconfig.renderer.json) — gates every merge
```

## Release Workflow (two-step)

```bash
python prepareDeploy.py patch   # Bump version, strip configs, build, package EXE -> release/YYYYMMDD-vX.Y.Z/
# ... validate the EXE manually ...
python sendDeploy.py            # Commit, tag, push, upload installer via gh CLI
```

| Script | Purpose |
|--------|---------|
| `runApp.py` | Dev workflow - install deps, build, launch |
| `runTests.py` | Run Vitest suite |
| `prepareDeploy.py` | Release step 1 - bump version, strip configs for deploy, build, package EXE, build + signer-verify the Android APK |
| `sendDeploy.py` | Release step 2 - commit, tag, push, upload installer **and APK** to GitHub Releases via `gh` CLI |
| `deploy_android.py` | The shared Android half - APK build, certificate verification, refuse-to-publish gates. See [apk-distribution.md](apk-distribution.md) |

## Deploy Config Stripping

`prepareDeploy.py` creates a `config-deploy/` staging directory containing sanitised config files:
- **Profile YAMLs** - `workingDirectories` removed (no personal paths)
- **settings.yaml** - clean defaults only (no window bounds or session groups)
- **sessions.yaml** - empty (no saved sessions)

`electron-builder` overlays `config-deploy/` onto `config/` during packaging (see `build.files` in `package.json`). The staging directory is automatically cleaned up after the build, and is gitignored.

## Build Notes

- Three outputs, two bundlers: esbuild for main (`dist-electron/main.js`, ESM) and preload (`dist-electron/preload.cjs`, CJS — the preload runs in a context that is not ESM); Vite for the renderer into `dist/renderer/` from `renderer/index.html`
- Renderer filenames are **unhashed** (`assets/[name].js`) and `emptyOutDir` is off, because Helm can rebuild the renderer while Electron windows are still open — hashing would leave live windows pointing at chunks the build just deleted
- node-pty is `--external` in the electron esbuild (native addon, not bundled)
- `postinstall` (`scripts/fix-node-pty-permissions.mjs`) makes node-pty's macOS `spawn-helper` executable: it is published without that bit, and no terminal starts without it. No-op on Windows and Linux

## The lock in node-pty (Windows)

node-pty 1.1.0 changes its list of terminals from several threads without a lock. Terminals that end together can crash Helm, or one never reports its end. No stable release has the lock yet, so packaging compiles it in:

- **`scripts/node-pty-lock.patch`** is the lock, with its origin and why it is safe.
- **Before packaging**, `scripts/node-pty-lock.mjs` patches the source in `node_modules`. It runs in `npm run package`, and in `prepareDeploy.py` before the version bump. If the compiled `conpty.node` lacks the lock, it also deletes `build/Release/.forge-meta`: with that marker @electron/rebuild keeps the old build. A build with the lock is kept, so not every release compiles.
- **After packing**, the same file is electron-builder's `afterPack` hook. It checks the `conpty.node` inside the packaged app and stops the packaging when the lock is missing.
- **It refuses, and changes nothing,** while a Helm that runs from the folder has the binary loaded. Close that Helm first.
- **In development** the lock is there only after a packaging in that checkout.
- `npm run package` from a shell with `NoDefaultCurrentDirectoryInExePath` set (Claude Code sets it) cannot compile node-pty. `prepareDeploy.py` drops the variable for its packaging.
- **To measure:** `node scripts/pty-exit-stress.mjs --pty <copy of node-pty>` ends many real terminals together, in a process of their own. An unlocked node-pty can show an assert box on the screen.
- **A newer node-pty** makes the script stop. If it has the lock, delete the script, the patch, the hook in `package.json` and the call in `prepareDeploy.py`.

## Test temp files

Each Vitest run has one temp folder, `<os.tmpdir()>/helm-tests/run-<8 hex>`. `tests/global-setup.ts` creates it before the workers start and points `TEMP`, `TMP`, `TMPDIR` and `APPDATA` into it, so a test only has to use `os.tmpdir()`. Never create test folders in the repo.

- **Normal end, also with failed tests:** the main process deletes the folder on exit. A file that stays locked never fails the run; the folder is named in a warning and left to the next run.
- **Killed run:** the next run deletes its folder. A live run holds a named pipe (Windows) or a socket (elsewhere) that the OS drops when the process dies, so runs and shards side by side leave each other alone. Only `run-<8 hex>` folders are ever deleted, never through a link.
- **Setup fails:** no test runs, because tests would otherwise see the real `TEMP` and `APPDATA`.
- **Known limit:** Vitest picks a randomly named folder of its own, directly in `os.tmpdir()`, before it reads our config. It deletes that folder itself; only a killed run leaves it behind.

## Tech Stack

| Component | Technology |
|-----------|-----------|
| Desktop shell | Electron 41 |
| Language | TypeScript (ESM) |
| UI framework | Vue 3 (Composition API) + Pinia stores |
| Bundler | Vite (renderer) + esbuild (electron main/preload) |
| Tests | Vitest + @vue/test-utils |
| Gamepad input | Browser Gamepad API (sole input source) |
| Embedded terminals | node-pty (PTY) + @xterm/xterm (xterm.js) |
| PTY shell | cmd.exe (Windows), bash (Unix) |
| Haptic feedback | Config setting (implementation pending - PowerShell XInput path removed) |
| Config | YAML (yaml package) |
| Logging | Winston |

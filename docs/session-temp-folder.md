# Session temp folder

Every session has its own temp folder, so its scratch files land in one place instead of all over the PC.

    <appData>/Helm/stmp/<session id>

At start Helm creates the folder and points four variables at it: `TEMP`, `TMP`, `TMPDIR` and `HELM_TMP`. Most tools
use the first three without being told. `HELM_TMP` is the name to use when a session is told where to write.

| Session | What gets the variables |
|---|---|
| CLI or shell | The PTY: on a new start, resume, restore, restart, and the fresh retry of a failed resume |
| API tool | The commands its Shell tool runs |
| ComfyUI, or a remote session opened here | Nothing here: ComfyUI has no process per session, and a remote session's folder is on the peer that runs it |

## Rules

- **The folder follows the session id**, so a resumed or restored session finds its files again.
- **Helm's folder wins over the CLI type.** A `TEMP`, `TMP` or `TMPDIR` in a CLI type's environment settings, in any
  letter case on Windows, is replaced. One log line gives the names, never the values.
- **A session always starts.** If the folder cannot be created, Helm logs it and the session gets its normal environment.
- **The id must be a plain name:** letters, digits, `_` and `-`, at most 100, and no Windows device name. A link in
  place of the folder, or of the root, is refused.
- **A sandbox keeps its own root**, because the app-data folder is the sandbox's own (see [sandbox-mode.md](sandbox-mode.md)). Its
  launcher already starts the app with the sandbox's temp folder, not that of the session it was launched from.
- **Helm's own temp files** (large texts, artifact copies) are not kept here.
- **Nothing deletes these folders yet.**

## Limits

- A session can still write to a fixed path outside this folder.
- **Path length.** On Windows the folder takes about 80 characters, against about 35 for the normal temp folder. Programs
  without long-path support stop at 260, which leaves about 180 for what they create below it. The root is called `stmp` to save space.

## Code

- `src/session/session-temp-dir.ts` owns the root. `sessionTempPath(id)` gives the path or null, `ensureSessionTempDir(id)`
  creates the folder, `sessionTempEnv(dir)` gives the variables.
- `src/session/configured-session-spawn.ts` calls it; every local session starts there.
- `src/utils/env-merge.ts` joins environments. Windows ignores the case of variable names, so `Temp` and `TEMP`, or `Path`
  and `PATH`, become one variable and the session's value wins. On other systems they stay separate.

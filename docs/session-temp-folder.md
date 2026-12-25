# Session temp folder

Every session has its own temp folder, so its scratch files land in one place instead of all over the PC.

    <appData>/Helm/stmp/<session id>

At start Helm creates the folder and points four variables at it: `TEMP`, `TMP`, `TMPDIR` and `HELM_TMP`. Most tools
use the first three without being told. `HELM_TMP` is Helm's own name for the folder.

| Session | What gets the variables |
|---|---|
| CLI or shell | The PTY: on a new start, resume, restore, restart, and the fresh retry of a failed resume |
| API tool | The commands its Shell tool runs |
| ComfyUI, or a remote session opened here | Nothing here: ComfyUI has no process per session, and a remote session's folder is on the peer that runs it |

## What a session is told

An LLM can still pick a fixed path, so the session-start context holds one short note: put scratch files in this folder,
when Helm deletes it, and where to put what is worth keeping. It comes again after a clear or compaction. Factory workers
and reviewers get it the same way. The text is the **Session temp folder** injection in Settings, see [cli-hooks.md](cli-hooks.md).

- The note gives the real path, because `HELM_TMP` can be missing from what a CLI's tools see.
- It is left out when the folder is not there at that moment. Without the note, a session uses the normal temp folder.
- A CLI without hooks gets only the variables, and so does an API tool, which has no session start.
- Copilot documents no event after a clear or compaction, so it is told only at start and resume.

## Rules

- **The folder follows the session id**, so a resumed or restored session finds its files again.
- **Helm's folder wins over the CLI type.** A `TEMP`, `TMP` or `TMPDIR` in a CLI type's environment settings, in any
  letter case on Windows, is replaced. One log line gives the names, never the values.
- **A session always starts.** If the folder cannot be created, Helm logs it and the session gets its normal environment,
  without a `HELM_TMP` of its own (see [Limits](#limits)).
- **The id must be a plain name:** letters, digits, `_` and `-`, at most 100, and no Windows device name. A link in
  place of the folder, or of the root, is refused.
- **The root must be an absolute path.** With a relative app-data path no session gets a folder, and nothing is deleted.
- **A sandbox keeps its own root**, because the app-data folder is the sandbox's own (see [sandbox-mode.md](sandbox-mode.md)). Its
  launcher already starts the app with the sandbox's temp folder, not that of the session it was launched from.
- **Helm's own temp files** (large texts, artifact copies) are not kept here.

## When a folder is deleted

| Event | Folder |
|---|---|
| The session closes into the [recycle bin](recycle-bin.md) | Kept, so a restored session finds its files |
| Its entry expires, or the user picks Forget or Empty | Deleted, after the session's other data |
| A session closes that cannot be restored, such as a shell | Deleted |
| Helm restarts or crashes, or the session compacts | Kept |
| Helm starts, and no profile knows the session | Deleted by the start-up sweep. Shells do not come back after a restart, so theirs go here |

**When in doubt, Helm deletes nothing.** Right before each deletion, and before each retry, it checks that:

- the path comes from the session id, never from an environment variable, and is a real folder directly inside a real root;
- no profile has the session open, in its bin or waiting for purge;
- the session is not starting, and has no running terminal;
- no other Helm uses the same root.

The folder is then renamed to `.trash-<uuid>` in the same step, so no session can start in between, and removed in the
background. Links and junctions are removed themselves, never followed. While a process has a file open, Windows refuses
the rename and the folder stays whole. Helm tries again for about 40 seconds, then again every hour while it runs (not once it has seen another Helm on the same data), and at the next start.
With a [trash folder](trash-folder.md) set, a renamed folder that still cannot be deleted after the first tries is moved there. Helm never
stops a process for it, and the purge of the session's other data does not wait.

### The start-up sweep

It handles only folders that were there before any session could start. Helm reads every profile's session list and
recycle bin first, before default files are added or migrations run, because those can turn a lost file into a good-looking
empty one. It writes missing files only after the sessions are restored: with an empty list in place, the restore would drop
the plan claims of every session that is not in it.

| What Helm finds | What it does |
|---|---|
| Every file complete | Sweeps |
| A missing `recycle-bin.yaml` | Sweeps nothing, writes an empty one; the next start sweeps |
| A missing `sessions.yaml`, or a session list or bin that is broken or has a bad row | Sweeps nothing, and puts every existing folder on the keep list, because someone may still repair the file from a backup |
| A folder under `profiles` that is not a loaded profile, a keep list it cannot read or write, or another Helm on the same data | Sweeps nothing |

Helm's own files in the root start with a dot, which a session id cannot:

- `.keep.json` is the keep list. The sweep never removes a folder it names; Forget, Empty, expiry and close still do.
  Once the damaged file is repaired, or no longer matters, delete the list to let the sweep clean up.
- `.helm-<process id>` is an empty file that says a Helm is running. Files of processes that are gone are dropped. A link, a
  hard link or a file with content under such a name is left alone and counts as a running Helm. If another program now
  has that id, Helm deletes nothing until that program ends.

## Limits

- **A lost `sessions.yaml` without a `sessions.yaml.bak` must be put back before the next start.** Plan claims of its sessions survive the start that finds it
  missing. The next start reads the new, empty list and drops them.
- A session can still write to a fixed path outside this folder.
- **An inherited `HELM_TMP`.** If Helm itself was started from a Helm session and a folder cannot be created, the new
  session inherits the `HELM_TMP` of that other session. It gets no note.
- **An older Helm writes no process file.** If one runs on the same data next to this version, its open shells look like
  leftovers, and the sweep can delete their folders.
- **Path length.** On Windows the folder takes about 80 characters, against about 35 for the normal temp folder. Programs
  without long-path support stop at 260, which leaves about 180 for what they create below it. The root is called `stmp` to save space.

## Code

- `src/session/session-temp-dir.ts` owns the root. `sessionTempPath(id)` gives the path or null, `ensureSessionTempDir(id)`
  creates the folder, `sessionTempEnv(dir)` gives the variables.
- `src/session/session-temp-cleanup.ts` is the only code that deletes these folders: `remove(id)`, `retryLocked()` and `sweep()`.
- `src/session/session-temp-startup.ts` reads what the sweep relies on, and owns the keep list and the process files.
- `src/session/configured-session-spawn.ts` calls `ensureSessionTempDir`; every local session starts there.
- `src/utils/env-merge.ts` joins environments. Windows ignores the case of variable names, so `Temp` and `TEMP`, or `Path`
  and `PATH`, become one variable and the session's value wins. On other systems they stay separate.

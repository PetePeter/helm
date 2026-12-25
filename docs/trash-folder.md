# Trash folder

Windows refuses to delete a folder while a program has something in it open. The user can choose one folder where such
things are moved instead, so project folders stay clean and there is one place to empty.

**Settings > System > Trash folder.** One setting for the whole machine (`trashFolder` in `settings.yaml`), off until a
folder is chosen. Only an admin profile can change it. Helm never empties the folder.

## What goes in

The user empties the folder without looking, so Helm puts in only what is known to be safe to delete, and only after
deleting has failed:

| Item | Condition |
|---|---|
| A factory worktree after a merge, `factory_cleanup` or a huddle takeover | Its branch has landed, or holds nothing of its own, and it had no uncommitted and no untracked files (ignored ones do not count) |
| A worktree at Force close | The user chose to discard the work |
| A [session temp folder](session-temp-folder.md) | It was already due for deletion |

**Everything else stays out.** A leftover that Helm did not check, or that held uncommitted or untracked files, goes to
`<repo>.helm-worktrees-quarantine` as before ([software-factory.md](software-factory.md)). Helm remembers its checks only while
it runs, so a worktree that is still held when Helm restarts also ends in the quarantine. A worktree git refuses to
remove is not moved at all.

With its check Helm notes the files of a worktree (path, size and time) and compares them right before the move, which can be hours
later. If a file is new or changed, the worktree goes to the quarantine. Files that are gone do not matter.

A held folder usually cannot be moved either. Then the retries go on as without a trash folder, and a later one moves it.
The branch of a worktree is deleted in the same pass.

Not covered: a spawn that is rolled back, single temp files, and Helm's own data (profiles, artifacts, attachments).

## How an item is moved

- **Name:** `<origin>-<date and time>-<8 characters>`. Nothing is ever overwritten.
- **Links and junctions**, such as a linked `node_modules`, are removed themselves. What they point to is never read or touched.
  An item that is itself a link, or a mounted volume, is not moved.
- **Same drive:** a rename, so it is instant. This is what the settings page recommends.
- **Another drive:** a copy.
  1. The item is renamed and back. This fails while anything in it is open, and then nothing is copied.
  2. Without enough free space (the size plus 100 MB) no copy starts.
  3. The copy is made as `<name>.partial`. File list, sizes and hashes are compared, and the source must not have changed meanwhile.
  4. Only then does it get its name and is the source deleted. After any failure the copy is dropped and the source stays.

  A worktree first moves to the quarantine folder, which is on its own drive. That frees its name at once, and the copy runs
  without holding up merges. If the copy fails, the worktree stays in the quarantine:
  the log says where and why, Helm does not try again, and you delete it by hand. A `.partial` folder can be left when
  Helm stops during a copy; it is safe to delete.

## Which folder can be chosen

A full path to a real folder that can be written to. It is made when missing. Refused: a whole drive or share, a link,
and a folder that is in, or contains, a project, its worktrees, the session temp folders or Helm's own data, also when reached through a link.

The same check runs again before every move, and gives up on a drive that does not answer within 3 seconds. If the folder cannot
be used, Helm logs why and does what it does without one. Nothing is checked at start, so a drive that is offline does not slow it.

## What sessions are told

| Where | What |
|---|---|
| Session start, and again after a compaction or clear | The path, what may be moved there and what may not. Text: the **Trash folder** injection, see [cli-hooks.md](cli-hooks.md) |
| Role text of a factory session | Worktrees stay Helm's job |
| `session_info` | `trash_folder`, for CLIs without hooks and API tools |

Without a setting nothing is said. The path loses line breaks, control characters and quotes before it goes into a text,
so an edited settings file cannot add instructions. A [sandbox](sandbox-mode.md) does not take over the setting.

## Code

- `src/session/folder-tools.ts`: the folder check and the verified copy, shared with the [session temp folder](session-temp-folder.md).
- `src/session/trash-folder.ts`: `check(path)`, `approve(item)` and `move(item, label)`. `approve` notes the files; `move` never rejects; it says where the item is now, or why it stayed.
- `src/mcp/services/helm-factory-service.ts`: `dueWorktrees` holds the checked worktrees with their files, `moveDue` moves them.
- `src/session/session-temp-cleanup.ts`: calls `move` after the last retry.
- `src/electron/ipc/trash-folder-handlers.ts`: picker, admin check, and the list of folders to keep clear of.

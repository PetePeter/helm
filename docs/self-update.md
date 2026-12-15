# Self-Update

Launch-time check against GitHub releases, followed by a **silent download →
install → restart** when the user accepts. One flow, no browser involved.

```mermaid
sequenceDiagram
    participant R as Renderer
    participant M as Main (update-handlers)
    participant GH as GitHub (PetePeter/helm)
    participant CMD as Detached cmd.exe

    R->>M: update:check (5 s after bootstrap)
    M->>GH: GET releases/latest
    GH-->>M: tag, assets
    M-->>R: { packaged, current, update | null }
    Note over R: No update / offline → silence
    R->>M: update:install (installerUrl) — toast click
    M->>GH: GET installer (streamed)
    M-->>R: update:progress (percent)
    M->>CMD: spawn helm-update-run.cmd (detached)
    M-->>R: { success }
    M->>M: app.quit() after 1 s
    CMD->>CMD: wait 8 s (app exit + cleanup)
    CMD->>CMD: installer /S
    CMD->>CMD: start Helm.exe, cleanup
```

## The check

- Runs 5 s after renderer bootstrap (`renderer/composables/useUpdateCheck.ts`),
  fire-and-forget, only in packaged builds (`packaged: false` is reported for
  dev and the renderer stays silent).
- **Settings → ⬆ Updates** holds `updateCheck: auto | manual` in
  `settings.yaml` (missing/unknown = `auto`). `manual` skips the launch check
  entirely — no GitHub request at all. **Check now** works in either mode and
  always answers (up to date / available / could not check), because a
  user-initiated check that stays silent reads as broken. A release it finds
  is offered **in place** — an *Update to vX* button beside Check now, with
  progress in the status line — not as a toast; only the launch check toasts
  (the user may be anywhere). Check now retires a launch toast for the same offer.
- `parseLatestRelease` (`src/session/update-checker.ts`) compares the tag
  against `app.getVersion()` and picks the one asset matching
  `Helm-Setup-X.Y.Z.exe` — APK, blockmap, checksums and Mac builds are ignored.
- Every failure (offline, rate limit, DNS, malformed payload) answers
  `{ update: null }` — a failed check must never look like an update, or a
  phantom one.

## Version picker

**Settings → ⬆ Updates → Install a specific version** lists every published
release so the user can move to (or back to) any of them, not just the latest.

- **List** — `update:listReleases` reads `releases?per_page=100` through
  `ReleaseListCache` (`src/session/release-list.ts`) and parses it with
  `parseReleaseList`. Drafts and prereleases are excluded (the repo ships
  stable `X.Y.Z` tags only); newest first. Each row carries tag, date,
  release notes (capped at 4000 chars, shown as plain text in a collapsible —
  never rendered as markup), whether it is the running version, and whether
  it has a Windows installer. A release with no `Helm-Setup-X.Y.Z.exe` asset
  is listed but disabled.
- **Manners with GitHub** — the list is reused for 5 min; after that it
  revalidates with the ETag (a 304 does not cost quota). A 403 with no quota
  left, or a 429, stops all requests until the reset time. Offline, rate
  limits, 5xx and junk bodies never throw: the last good list is still served,
  flagged `stale`, with an `error` the tab turns into a one-line notice.
  Refresh forces revalidation but not past a rate-limit block.
- **Manual mode** — opening the tab makes no GitHub request when
  `updateCheck: manual`; the button reads **Load versions** until pressed.
- **Selection** — defaults to the newest release with an installer; the
  running version is labelled `(current)` and is not installable.
- **Install** — the same `update:install` as the update offer, handed that
  release's own asset URL (so the same URL check, streamed download, detached
  script and restart apply). It already requires an admin profile, so a chosen
  version does too; listing is open to every profile.
- **Downgrade** — picking a version older than the running one asks first:
  *"Downgrade to vX? Settings written by newer versions may not be read."*
  Nothing is downloaded until the user confirms.
- **Phone** — unaffected. The APK flow (`mobile:apkRelease`) shares only the
  repo constant and always addresses the running version's tag, never a
  picked one.

## The install

1. **Validate** — the URL handed back by the renderer must be a
   `github.com/PetePeter/helm/releases/download/…` URL. A tampered renderer can
   at worst re-trigger downloading our own release.
2. **Download** — streamed to disk into the Helm temp dir (app-data, never
   the repo tree) as `helm-update-Helm-Setup-X.exe` — never buffered in
   memory, the installer is ~150 MB and the main process hosts every PTY.
   Size checked against `Content-Length`. Progress broadcasts on
   `update:progress` to every live window.
3. **Script** — `helm-update-run.cmd` (built by `buildUpdateScript`) waits 8 s
   for the app to exit (before-quit cleanup caps at 5 s), runs the NSIS
   installer with `start /wait … /S` (silent; installs over the previous
   directory the installer remembers in the registry — and `start /wait`
   because a GUI-subsystem installer returns to cmd instantly, which would
   let the relaunch race a half-written install), relaunches
   `process.execPath`, then deletes the installer and itself.
4. **Quit** — main quits ~1 s after resolving, so the renderer can show its
   "Installing & restarting" toast. Quitting runs the normal close path:
   PTYs close into the recycle bin and restore-with-resume on relaunch.

Backstops:

| Risk | Cover |
|------|-------|
| App still alive when the installer starts | The silent electron-builder NSIS installer kills a running Helm |
| Update never completes (crash mid-download) | `helm-update-` prefix joins `OWNED_TEMP_PREFIXES`; the startup temp sweep reaps stranded files |
| Double-click during install | Main (`installing` flag) and renderer both no-op |
| Renderer toast | Persistent, click = install, × = dismiss; failures swap to an 8 s error toast |

## Preload surface

| Method | Channel | Effect |
|--------|---------|--------|
| `updateCheck` | `update:check` | Release check result (never rejects) |
| `updateListReleases` | `update:listReleases` | Release list for the version picker (never rejects; `{ force }` skips the cache) |
| `updateInstall` | `update:install` | Download + silent install + restart |
| `updateGetMode` / `updateSetMode` | `update:getMode` / `update:setMode` | Read / persist the auto/manual launch-check setting |
| `onUpdateProgress` | `update:progress` | `{ stage, percent, … }` push |

Domain `update` in the preload contract; renderer client
`renderer/ipc/clients.ts` → `updateClient`.

## Key modules

| Module | Role |
|--------|------|
| `src/session/update-checker.ts` | Pure decisions: version compare, asset pick, release parse (latest + list), downgrade message, update script text |
| `src/session/release-list.ts` | `ReleaseListCache`: TTL, ETag revalidation, rate-limit backoff, stale fallback for the release list |
| `src/electron/ipc/update-handlers.ts` | `update:check` / `update:install` handlers, streamed download, detached spawn |
| `renderer/composables/useUpdateCheck.ts` | Mode-gated launch check (toast offer), Check now (in-place `updateOffer`), install with progress |
| `renderer/composables/useReleasePicker.ts` | Version picker state: default selection, installable rule, downgrade confirm, option labels |
| `renderer/components/settings/pages/UpdatesTab.vue` | Settings tab: mode select + Check now + Update button + version picker + running version |

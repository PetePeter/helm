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
    R->>M: update:install (version) — toast click
    M->>GH: GET releases list → this version's installer URL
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

**Settings → ⬆ Updates → Install a specific version** lists every release the
desktop can install so the user can move to (or back to) any of them, not
just the latest.

- **List** — `update:listReleases` reads `releases?per_page=100` through
  `ReleaseListCache` (`src/session/release-list.ts`) and parses it with
  `parseReleaseList`. Only installable releases are listed: drafts,
  prereleases (the repo ships stable `X.Y.Z` tags only) and any release with
  no `Helm-Setup-X.Y.Z.exe` asset (APK-only or mac-only) are dropped, so every
  row can be installed. Newest first. Each row carries tag, date, release
  notes (capped at 4000 chars, shown as plain text in a collapsible — never
  rendered as markup) and whether it is the running version.
- **Pagination** — the repo already has about 100 releases, so the cache
  follows `Link: rel="next"` (at most 5 pages, only to GitHub's own releases
  endpoint for this repo; anything else ends the walk). Each page revalidates
  with its own ETag, and a refresh replaces the whole list or none of it.
- **Manners with GitHub** — the list is reused for 5 min; after that every
  page revalidates with its ETag (a 304 does not cost quota). A 403 with no
  quota left, or a 429, stops all requests until the reset time. Any other
  failure (offline, 5xx, junk body) waits 30 s before the next non-forced
  attempt. Nothing throws: the last good list is still served, flagged
  `stale`, with an `error` the tab turns into a one-line notice. Refresh
  skips the TTL and the 30 s wait but not a rate-limit block.
- **Manual mode** — opening the tab makes no GitHub request when
  `updateCheck: manual`; the button reads **Load versions** until pressed.
- **Selection** — defaults to the newest listed release; the running version
  is labelled `(current)` and is not installable.
- **Install** — the same `update:install` as the update offer, by **version**
  (see below), so the same lookup, URL check, streamed download, detached
  script and restart apply. It requires an admin profile, so a chosen version
  does too; listing is open to every profile.
- **Downgrade** — picking a version older than the running one asks first:
  *"Downgrade to vX? Settings written by newer versions may not be read."*
  Nothing is downloaded until the user confirms. The launch check still
  compares against the latest release, so in `auto` mode the next launch
  toast offers the latest version again after a downgrade; set
  `updateCheck: manual` to stay on an older one.
- **Phone** — unaffected. The APK flow (`mobile:apkRelease`) shares only the
  repo constant and always addresses the running version's tag, never a
  picked one.

## The install

1. **Resolve and validate** — `update:install` takes a **version** (`X.Y.Z`,
   optional `v`), never a URL; the launch toast, Check now and the picker all
   send one. Main refuses non-admin profiles and any build that is not
   packaged, then looks the version up in its own release list (one forced
   refresh if the cached list predates it) and refuses a version GitHub does
   not list with a Windows installer. The asset URL then passes
   `isRepoDownloadUrl`, which parses it rather than prefix-matching: origin
   exactly `https://github.com`, path
   `/PetePeter/helm/releases/download/<tag>/Helm-Setup-X.Y.Z.exe`, no query,
   fragment or userinfo — so `..` / `%2e%2e` escapes, the APK and other repos
   are refused. A tampered renderer can only pick which of our own releases to
   install.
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
| `updateInstall` | `update:install` | Install a release **by version**: look it up, download + silent install + restart (admin, packaged builds only) |
| `updateGetMode` / `updateSetMode` | `update:getMode` / `update:setMode` | Read / persist the auto/manual launch-check setting |
| `onUpdateProgress` | `update:progress` | `{ stage, percent, … }` push |

Domain `update` in the preload contract; renderer client
`renderer/ipc/clients.ts` → `updateClient`.

## Key modules

| Module | Role |
|--------|------|
| `src/session/update-checker.ts` | Pure decisions: version compare, asset pick, release parse (latest + list), installer URL check, downgrade message, update script text |
| `src/session/release-list.ts` | `ReleaseListCache`: pagination, TTL, per-page ETag revalidation, rate-limit block, failure backoff, stale fallback for the release list |
| `src/electron/ipc/update-handlers.ts` | `update:check` / `update:install` handlers, streamed download, detached spawn |
| `renderer/composables/useUpdateCheck.ts` | Mode-gated launch check (toast offer), Check now (in-place `updateOffer`), install with progress |
| `renderer/composables/useReleasePicker.ts` | Version picker state: default selection, installable rule, downgrade confirm, option labels |
| `renderer/components/settings/pages/UpdatesTab.vue` | Settings tab: mode select + Check now + Update button + version picker + running version |

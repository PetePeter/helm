# Artifact Manager + Viewer

Per-session, **ephemeral** store of renderable outputs an AI produces for the
user to *read* — explanations, reports, analyses, results — rendered in a
dedicated in-app panel instead of making the user open a random file. Artifacts
are **markdown or HTML**, **versioned**, and **die with their session**.

## Artifact intent

Artifacts default to the `normal` intent and are not automatically added to session context. Set an artifact's intent to `manifesto` to make its latest content persistent context. Every manifesto artifact belonging to a session is supplied after context resets, alongside any one-shot handover note. Multiple manifesto artifacts are all included.

### Keeping the manifesto current

A manifesto only helps if the session keeps writing it, so the UserPromptSubmit hook nudges — sparingly, because a reminder on every prompt becomes noise the model learns to ignore.

```mermaid
stateDiagram-v2
    [*] --> Missing
    Missing --> Missing: prompt (reminder on 1st, then every 10th)
    Missing --> Fresh: artifact_create intent=manifesto
    Fresh --> Fresh: prompt (silent)
    Fresh --> Stale: 10 prompts with no new version
    Stale --> Fresh: artifact_update
```

- **Missing** — `[HELM_MANIFESTO]` asks for one with a fixed outline (Goal / Decisions / State / Gotchas / Next), rewritten in place rather than appended. While Settings → Auto memory → **Idea prompts** is on, a `[HELM_IDEAS]` line rides along, pointing curiosities and inspiration at idea memories instead — same cadence, so it adds no prompts of its own.
- **Stale** — the reminder names the manifesto and its id, so the update is one call.
- The amber and red context alerts say to update the manifesto before compacting, and the restored block after a reset is labelled as the session's own saved notes — the payoff that makes the habit stick.

Staleness is counted per session in memory from the manifestos' latest version numbers; a restart simply starts the count again. The reminder is skipped while a requested compact is pending and for sessions that cannot call `artifact_update`. Both texts are editable under Hook injections (`manifestoPromptMissing`, `manifestoPromptStale`, `ideasPrompt`).

Use the MCP `artifact_create` or `artifact_update` `intent` field when creating or revising content. Use `artifact_set_intent` to change intent without adding a content version. The session-addressed `session_artifact_update` tool can also change intent; omitting it preserves the current value. `artifact_list` and `session_artifact_list` report the intent.

The context is supplied after CLI compact, Quick Compact, and clear flows, and after those resets in API sessions. It is not a replacement for the existing handover note.

Distinct from:
- **Drafts** (per-session prompt memos the user composes) — see [directory-plans.md](directory-plans.md) neighbours.
- **Plans** (per-directory DAG work items).
- **Contexts** (project knowledge nodes).

## Lifecycle — tied to the recycle bin

Artifacts belong to a single session, keyed by its hub `sessionId`. Their fate
follows the session's **recoverability**:

- **Recoverable close** (session carried a `cliSessionName` → goes to the recycle bin): the `session:removed` listener **keeps** the artifacts under the same id. They live alongside the bin entry for its 30-day window.
- **Restore** reuses the session's **original id**, so the preserved artifacts come straight back attached, with no re-keying. One `recycleBin:restore` call resolves the owning profile, validates its project cwd, spawns, and removes the entry only after success; a failed spawn leaves the entry and artifacts intact for retry.
- **Forget** (delete one bin entry) clears that entry's artifacts; **Empty** clears every binned entry's artifacts. An entry that **expires** past the 30-day window at runtime fires `recycle-bin:expired` and its artifacts are cleared then too (not only at startup).
- **Non-recoverable / ephemeral close** (no bin entry): the listener clears the artifacts immediately.
- **Startup reclamation**: `pruneOrphanArtifacts` drops any stored artifact whose session is neither live nor in the bin — crash orphans, or a bin entry that expired past the 30-day window.
- Nothing leaves the session except an explicit **Export** to a user-chosen file.

Persisted per session under the profile config dir — see [Storage](#storage). Sessions with zero artifacts have no folder.

## Storage

```
artifacts/layout.json                      format marker
artifacts/<sessionId>/<artifactId>/meta.json   title, kind, timestamps, version list
artifacts/<sessionId>/<artifactId>/v<N>.md|html one immutable file per version body
artifacts/<sessionId>/<artifactId>/draft.json   the user's uncommitted edit, if any
```

**Why not one file.** Artifacts used to live in a single `artifacts.yaml`, and every
change — an MCP `artifact_update`, a compaction snapshot, the editor's 500 ms draft
autosave — re-serialised and synchronously rewrote *all* of it. Version history is
never trimmed, so the file only grew (41 MB, one manifesto alone 17 MB over 138
versions) and each change froze the main thread for seconds. Versions are immutable,
so a change now costs one new body file plus a few-KB meta file, for that artifact only.

- **A session owns a folder.** Artifacts still die with their session, exactly where
  [Lifecycle](#lifecycle--tied-to-the-recycle-bin) says. Nothing new deletes anything.
  Removal only ever touches what the store wrote and knows: an artifact's own folder,
  then its session folder *only if that is now empty* (a plain `rmdir`). So a removal
  that has to be retried can never reach an artifact created after it was asked for,
  and an artifact the store could not load at startup (damaged meta, a transient
  read error) is left on disk with its folder rather than swept up with its siblings.
  Ids are never trusted as paths: plain lowercase tokens are used as folder names,
  anything else (an empty session id goes to `_unscoped`) is hashed; the real ids live
  in `meta.json`.
- **Writes are async and atomic; only drafts wait.** `ArtifactManager` hands its persist
  sink *what changed* (`ArtifactChange`). A save — create, update, rename, intent,
  delete, a manifesto edit from MCP or IPC — goes out on the next turn (a burst in one
  turn is still one write; there is no timer), so a hard kill loses at most a write in
  flight. Only the editor's draft autosave, which fires every 500 ms while someone
  types, waits out a 1 s quiet window. Each file is written to a temp file, flushed to
  the device, then renamed, so a crash leaves a stray temp file at worst (swept at the
  next start, only the store's own, only stale ones) and the meta file — written last —
  is the commit point: it never lists a body that is not on disk. On quit
  `flushPersist()` waits out the write in flight and writes the rest (waiting first
  matters: a blocking write racing a running one could be overwritten by the older
  bytes landing last); `dispose()` (profile removal, runtime teardown) writes what is
  pending and writes through from then on. A recycle-bin purge (`clearSession(id,
  true)`) needs the removal on disk before it returns, so it is the one synchronous
  path; an in-flight write consults a tombstone set before touching disk, so it cannot
  write back what that purge just removed. A quit that never runs cleanup (a native crash,
  Task Manager, Windows shutdown or logoff) loses at most the write in flight plus up to
  1 s of draft autosave. The blocking write used at quit retries a rename a scanner
  refuses, like the async one.
- **The marker (`layout.json`) means "complete and authoritative".** It is what makes the
  store win over a legacy `artifacts.yaml` at the next start, so it is written only
  once that is true: by the migration *after* its read-back check, or by an ordinary
  flush *after* the artifacts it covers are on disk — never first. The fallback that
  runs when a migration could not be verified rewrites everything through the ordinary
  path and earns its marker the same way, once ALL of it has landed and been read back
  against memory, so work done in that run is not hidden at the next start. A start
  that finds a legacy file and no marker therefore always means "the migration did not
  finish": it is redone from the legacy file, and the unfinished folder is set aside
  (`artifacts.incomplete-<date>`), not built on. A crash anywhere in a migration or its
  fallback cannot promote a partial store. If that folder holds work from a run whose
  rewrite could never be verified, it is not stranded: at startup any `incomplete` folder
  is reconciled into the store: artifacts the store lacks are written in; an artifact the
  store has gets the stranded copy's extra versions appended (and its draft, if the store
  has none) when the stranded history starts with the store's (same numbers and times) —
  pure addition; a diverging history keeps the store's version; a folder already on disk
  is never overwritten. The folder is renamed `.reconciled-<date>` (never deleted). The log
  says how many were recovered, extended or kept diverged; a folder that held nothing to
  recover (an ordinary crash mid-migration) is set aside with no warning.
- **Lazy bodies.** Startup reads only `meta.json` files; a version's `content` is read
  from disk the first time something touches it (an accessor, so the `Artifact` shape
  callers see is unchanged, and it serialises like plain data over IPC/MCP). A read
  that fails returns '' but is *not remembered*: the next access tries again, and
  anything about to copy or inject the body (`copySession`, manifesto delivery) checks
  first and refuses/omits rather than taking the blank.
- **Creation order is data.** `meta.json` carries a `seq`, so load restores artifact
  order within a session (manifesto delivery order depends on it).
- **Migration.** On first start with a legacy `artifacts.yaml`, `artifact-migration.ts`
  writes the folders (each file flushed to the device — one-off, a few seconds on a
  40 MB store), reads them back through a fresh store and compares every session, id,
  order, field, draft and version body. Only if that is identical is the marker
  written and the old file *renamed* to `artifacts.yaml.migrated-<date>` — it is never
  deleted, edited or trimmed, and no history is dropped. Any failure leaves the old
  file in place and (without a marker) keeps trusting it next start; an unparseable
  one also keeps persistence off for that run, so a damaged file is never built over.
  The same artifact id under two sessions migrates fine (folders are per session). The
  same id twice in ONE session cannot share a folder (and the app can only address the
  first), so the later one is kept under a fresh `<id>-dupN` id — logged, nothing
  dropped, and the original file still has the original ids — which keeps the migration
  deterministic instead of failing every start. A stray legacy file beside a verified
  store (an older build was run after migrating, and wrote a new `artifacts.yaml`) is
  merged — artifacts the store lacks are brought over, the store wins on conflicts — and
  then set aside. Only a file written AFTER the store went live is merged: an older one
  is a leftover of the migration itself (its rename was refused) and would resurrect
  artifacts deleted since, so it is only set aside, retried at each start — with a
  warning naming how many artifacts it held that the store lacks and the set-aside file
  (a restore by copy keeps the old time; rename it back and touch it to have it merged). An artifact
  whose folder is already on disk is never overwritten, even one that failed to load.
  Attachments are a separate store keyed by artifact id (`artifact-attachments/`) and
  are untouched.
- **Deleting an artifact and its attachments is one ordered step.** The attachments go
  *after* the artifact's folder is removed, in the same flush (`onRemoved`, which also
  writes the attachment index): a crash in between leaves orphaned attachments, which
  startup prunes, never an artifact whose attachments have vanished. That startup
  prune spares the attachments of artifacts the store holds on disk but could not load
  (`unloadedArtifactIds`): they are not orphans, they are just not loaded yet.
- **A body that cannot be read is never exported as empty.** The accessor returns '' for
  it (a property read cannot throw) but does not remember that, and export,
  open-externally, the phone download and the MCP file download refuse it with an error
  (`assertBodyReadable`) instead of writing a blank file; an MCP `artifact_get` without a
  version refuses a blank NEWEST body (what callers act on) but is not locked out for
  good by one gone-for-good old version — that one is refused only when asked for by
  number. The message says "try again" only when a retry could help; a missing file says
  it is missing. The startup attachment
  prune never fails the launch: a locked index skips it until the next start.
- **A saved draft goes last.** On a save the draft file is removed only after the meta
  that lists the new version has landed: a crash in between leaves a stale draft
  (harmless — it equals what was saved), never a lost save.
- **Attachment index** (`artifact-attachments/index.json`) is cached in memory and
  written on the next turn, atomically and flushed to the device (it used to be
  rewritten whole, synchronously and non-atomically, on every add and delete — twice per
  compaction snapshot). A streamed attachment is written as
  `<uuid><ext>.<pid>.helm-part` — a name no stored attachment can have (those are
  `<uuid>` or `<uuid>.<ext>`) — and renamed on commit. Stale ones, an index temp file
  and trash left by a crash are swept at startup, never a file the index references.
  An index that cannot be READ (a scanner holding it) is not treated as damaged: it is
  neither renamed nor replaced by an empty one cached for the run; the call fails and
  the next one tries again. Only an index that is there and does not parse is kept
  aside as `index.json.corrupt-<ts>`. Deleting an attachment directory is a rename
  plus a background remove: a freshly written 100 MB transcript took up to ~2 s to
  delete synchronously while antivirus scanned it.

## Versioning

Each artifact holds an ordered `versions[]` stack (1-based). The AI only ever
writes the newest version:
- `artifact_create` → version 1 (always a new uuid; duplicate titles allowed).
- `artifact_update(id, content)` → appends the next version and brings it forward.
- A user-attached file (`artifact:createWithFile`) → **also just version 1**. The
  attachment is filed under the artifact's id, so the handler pre-mints that uuid and
  passes it to `ArtifactManager.create` (the optional trailing `id`), storing the file
  and building the markdown *before* the artifact exists. Creating it empty and
  `update`-ing it afterwards produced two versions and doubled the changed/reveal
  events per drop.

The user can read any prior version in the viewer (‹ › steppers + a version
dropdown, with a "viewing older version" banner and *Jump to latest*).

## Adding a file — readable vs binary

Drag-drop, clipboard paste, and the 📎 picker all funnel through one decision
(`renderer/artifacts/text-file-drop.ts`), so they cannot drift:

| Input | Result |
|---|---|
| `.md` / `.markdown` | markdown artifact holding the file's text — it renders |
| `.txt`, `.json`, `.csv`, `.log`, source files, or any `text/*` | artifact holding the text in a fence long enough to contain it |
| anything else, or over 1 MB | attachment: bytes on disk + a metadata card |

**Identification is by file EXTENSION first.** Chromium reports an empty
`blob.type` for `.md` and most source files, so a mime-only rule filed
documents as `application/octet-stream` and handed the user a binary card
instead of their notes.

**The attachment card's link.** It is `helm-attachment://<artifactId>/<attachmentId>`,
not a filesystem path — the markdown sanitizer's href allowlist is
https/mailto, so an absolute path is stripped and the link was dead on click
however valid the stored file was. The scheme is allowed on `<a href>` only
(never navigated); the frame reports the click and `openArtifactLink` turns it into
`artifact:openAttachment`, which shell-opens the real stored file. Build and
parse it with the helpers in `src/types/artifact-attachment.ts`.

## MCP surface (AI-driven)

The calling session is resolved from the MCP auth context (`authContext.sessionId`),
so the AI operates only on **its own** session's artifacts. Id-based tools
additionally verify the artifact belongs to the caller — a cross-session id
surfaces the same `Artifact not found` error (no existence leak).

| Tool | Args | Effect |
|------|------|--------|
| `artifact_create` | `title, kind('markdown'\|'html'), content` **or** `filePath, title?, contentType?` | New artifact; auto-reveals. With `filePath`, `.html`/`.htm` become `html` artifacts and other text files markdown; the caller owns the source file; Helm reads it but never deletes or modifies it. |
| `artifact_update` | `id, content` **or** `id, filePath, contentType?` | Append a version; brings forward. With `filePath`, the caller owns the source file; Helm reads it but never deletes or modifies it. |
| `artifact_show` | `id` | Bring forward in the viewer (no change) |
| `artifact_list` | — | The caller's artifacts (id/title/kind/versionCount/timestamps) |
| `artifact_get` | `id, version?, asFile?, attachmentId?` | Read own content inline, or receive a Helm temp path for artifact content/attachment. Caller must delete returned `tempPath` after reading; Helm may reap stale temp files on startup. |

Create and update (including `session_artifact_create`/`_update`) reply with a
receipt — `{id, title, kind, version, intent}`, plus `attachmentId` for binary
files — never the content: the caller just wrote it, and echoing every version
back was a large avoidable payload in usage analysis.

The old `artifact_delete`/`artifact_delete_all` MCP tools were removed: they
resolved the subject from the caller's auth context, which a paired phone can
never satisfy. Deletion is now `session_artifact_delete` (`sessionId`,
`artifactId`) — see [mobile-app.md](mobile-app.md) — and there is deliberately
no bulk variant; the renderer's artifact panel keeps its own delete/deleteAll
IPC, which is unaffected.

### MCP file ownership

For every MCP API that accepts `filePath`, the caller owns the source file. Helm
only reads it during the call and never deletes or modifies it. The path is
resolved on the Helm instance handling the call (for peer calls, the receiving
instance). The source must remain available until the call returns; after a
successful call the caller may delete it.

For every MCP API that returns `tempPath`, Helm creates a temporary copy on the
Helm instance handling the call for the caller. The caller must read it and
delete it promptly. Helm's startup cleanup is only a safety net for stale files,
not a replacement for caller cleanup. Stored
artifact attachments are different: Helm owns those copies and they remain until
the artifact or attachment is deleted through Helm.

`session_info` advertises the viewer so any connected AI knows to post
user-facing reports here rather than dumping files.

## UI — master / detail panel

Right-hand, resizable dock (width persisted). Master/detail so it scales to many
artifacts:

- **Filter bar + card strip** (master): kind (MD/HTML/IMG/BIN/COMPACT) and intent tri-state `FilterChip`s — the same chips and matching rule as Plans — plus a Created / Updated / A–Z sort switch, persisted as the shared `artifact.list` filter preference so every window agrees. Below it, a horizontal strip of cards with unread dots; the card timestamp follows the sort. No search: the strip is short enough to scan. The Android Artifacts tab (phone and tablet) uses the same layout — chips, sort, card strip, selected body inline, ⤢ for the full detail screen. The kind label is computed on the desktop (`src/session/artifact-kind-label.ts`) and sent as `label` on `session_artifact_list`, because the phone never sees version content in a list and cannot tell IMG/BIN apart. Both sides are pinned to `tests/fixtures/artifact-list-vectors.json`. Phone prefs are per device (SharedPreferences), not the synced desktop preference.
- **Detail pane**: sanitized render (see below), version bar (title + ✎ rename + ‹ › + dropdown + older-version banner + *Jump to latest*), footer with **Edit / Open externally / Export… / Copy reference / Delete**.

**Rename** is inline in the version bar — the ✎ button or a double-click on the
title (`artifact:rename`, title-only, no new version).

**Edit** opens the raw source of the shown version in place and saves it through
`artifact:update`, i.e. as a **new version** — history is never rewritten. It is
therefore offered on the latest version only; while an older one is on screen the
button is disabled ("Jump to the latest version to edit"). Blank content is
refused in the main process rather than stored, so a stray Save can never blank
an artifact. Markdown and HTML both edit as source.

**Draft autosave.** While the user types, the text is autosaved 500 ms after
they pause into the artifact's **draft** (`artifact:setDraft`) — the editor
stays open and the footer shows *Unsaved / Saving… / Draft saved*. A draft is
not a version:

```mermaid
stateDiagram-v2
    [*] --> Viewing
    Viewing --> Editing: Edit / Resume draft
    Editing --> Editing: typing → autosave into draft
    Editing --> Viewing: Save → commit ONE new version, draft spent
    Editing --> Viewing: Cancel → draft discarded
    Editing --> Viewing: switch artifact / close → draft kept
```

- **Save** (`artifact:update` → `ArtifactManager.commitDraft`) appends one
  version and clears the draft. **Cancel** (`artifact:discardDraft`) throws the
  draft away.
- Leaving any other way — selecting another artifact, closing the panel,
  restarting Helm — keeps the draft (it is persisted on the artifact). The
  artifact shows a **Draft** badge and the button reads **Resume draft**.
- A draft is the user's typing, not content anyone was told about, so saving
  one is a *quiet* change: no reveal, `updatedAt` untouched, and
  `artifact:changed` carries no artifact ids, which keeps the phone's
  artifact notice unarmed. MCP and mobile surfaces only expose versions.
- A version appended by someone else (`ArtifactManager.update`, the AI's path)
  leaves the draft alone; the user's next Save lands on top of it.

**Open externally** writes the version *currently on screen* to a read-only temp
file under `<appData>/Helm/tmp` (`helm-artifact-<sessionId>--<title>-<stamp>.md|.html`)
and hands it to the OS default app via `shell.openPath`. It is `chmod 0o444` because
the artifact store is the source of truth and edits to the copy would be silently lost.
`shell.openPath` *resolves* an error string rather than throwing (e.g. Windows with no
`.md` handler registered), so the reason is shown inline in the footer instead of the
button appearing dead.

*Temp-copy lifecycle.* The copy outlives the IPC call — the external app still holds
it — so it is attributed to the owning session, both in the filename and in the
in-memory `ArtifactTempRegistry`. It is deleted when that session goes away:

| Trigger | Effect |
|---|---|
| `session:removed` (any close, recoverable or not) | Drains that session's temp copies. A restore re-opens artifacts from the store, never from these files. |
| Recycle-bin **Forget** / **Empty** / 30-day expiry | Drains the binned session's temp copies alongside its artifacts. |
| App startup (`cleanupWorkTempFiles`) | Backstop only — sweeps anything a crash or a quit-with-open-sessions stranded, including legacy names with no session id. |

Deletion goes through `forceDeleteTempFile`, which clears the `0o444` bit before
`unlink` — without that, Windows fails the unlink with `EPERM` and the copies
accumulate forever. A copy the external app still has locked survives the drain and
is caught by the next startup sweep.

**Export…** differs on both counts: it prompts for a location and always writes the
**latest** version.

**Attachments (desktop CRUD).** Below the detail body, an *Attachments (n)*
section manages the side store for the selected artifact:

- **Add** — native picker (`artifact:pickAndReadFile`) → `artifact:attachmentAdd`
  (base64 in, 100 MB cap, body untouched — attachments are a side store, and any
  body links stay as the AI/user wrote them).
- **Open** — `artifact:openAttachment` (shell-open the stored file).
- **Delete** — `artifact:attachmentDelete`; a body link to a deleted
  attachment becomes inert text and never breaks rendering.

The list loads through `artifact:attachmentList` whenever the selection or the
session's artifact list changes (metadata only — no bytes cross the bridge).
This is desktop-side CRUD on an *existing* artifact; the phone-only
`session_artifact_attachment_add`/`_commit` upload path is unchanged.

**Show / hide:** the dock owns pane visibility and close/restore, with the View
menu recovering closed panes and the right rail revealing collapsed panes.
`Ctrl+Shift+A` shows/focuses Artifacts and never toggles it. In a snapped-out
window, the slim right **edge tab** (📄 + badge) remains the reveal affordance
and pulses when a new artifact arrives. ArtifactViewer itself has no duplicate
panel-close button.

**Snap-out follow:** the panel is bound to its session. Its `⧉` snaps the
terminal out; the `SnapOutWindow` mounts its own `ArtifactViewer` bound to that
window's session, so artifacts travel with the terminal and never render in two
windows at once.

**Mermaid:** ```mermaid fenced blocks are emitted as `<pre class="mermaid">` (the
only class the sanitizer keeps, and only on `<pre>`). The served document then
loads the local mermaid bundle and renders those nodes to SVG **inside the
frame** (`theme: dark`, `securityLevel: strict`) — see
[Mermaid](#mermaid). The heavy bundle is referenced only when a diagram is
actually present.

## Images

The AI writes plain markdown or HTML image syntax with a local path; Helm rewrites it internally — the artifact body never needs a custom URL.

- `![alt](C:\reports\chart.png)` or `<img src="/home/user/chart.png">` — any absolute local path works.
- `resolveImageSrc()` (`renderer/artifacts/render-artifact.ts`, line 56) converts the raw `src`/`href` to `helm-img://f/?p=<encodeURIComponent(absPath)>` before the HTML reaches DOMPurify.
- The `helm-img://` Electron protocol handler (`src/electron/helm-img-protocol.ts`, `registerHelmImgProtocol()` line 86) runs in the main process, reads the file bytes with `fs/promises.readFile`, and returns a typed `Response` — `webSecurity` stays ON throughout.
- `file:` URIs are normalised and treated identically to bare absolute paths (the leading `/` before a Windows drive letter is stripped).
- `data:image/<safe-type>` (png/jpeg/gif/webp/bmp/avif) pass through unchanged.

**Dropped sources** (resolve to `null` → image removed, alt text kept for markdown; `<img>` node removed for HTML):

| Source | Reason |
|--------|--------|
| `http://` / `https://` | Deliberate: remote images would leak session context to third-party servers. |
| `data:image/svg+xml` | SVG can embed scripts; serving it via a privileged scheme with the preload attached is a security risk. |
| `javascript:` / relative paths / anything else | Sanitised out. |

The DOMPurify `uponSanitizeAttribute` hook (`render-artifact.ts`, line 131) confines `helm-img:` and `data:image/*` to `<img src>` only — those schemes are rejected on `<a href>` and all other attributes, so the `<a>` URI allowlist (https/mailto only) is not loosened.

```mermaid
graph LR
    AI["AI writes<br/>![alt](C:/path/img.png)"] --> RA["resolveImageSrc()<br/>render-artifact.ts:56"]
    RA -->|"helm-img://f/?p=..."| DP["DOMPurify.sanitize<br/>uponSanitizeAttribute hook"]
    DP -->|"safe <img src>"| DOM["artifact frame<br/>(isolated document)"]
    DOM -->|"browser requests helm-img://"| PH["helm-img:// protocol handler<br/>helm-img-protocol.ts:86"]
    PH -->|"readFile(absPath)"| FS[("local filesystem")]
    FS -->|"bytes + Content-Type"| DOM
```

## Isolated rendering

Every artifact — markdown **and** HTML — is served as its own **isolated
document** in a sandboxed frame. AI-authored content never enters the app DOM;
containment comes from origin isolation and a CSP.

The two kinds differ only in how the document is built:

- **HTML** is left intact. Passing it through the markdown sanitizer discarded
  every visual decision the author made (`<style>`, `style`, `class`, `<svg>`),
  so HTML reports arrived as unstyled prose. It keeps full CSS/SVG/JS fidelity.
- **Markdown** is prose, so it is additionally sanitized against a document
  allowlist before it is wrapped: the only scripts in a markdown document are
  the ones Helm injects (link bridge, mermaid renderer).

```mermaid
graph TB
    A[Artifact content] --> K{kind}
    K -->|markdown| M[marked GFM] --> S[DOMPurify allowlist] --> MD["buildMarkdownDocument()<br/>base CSS + mermaid renderer"]
    K -->|html| B["buildArtifactDocument()<br/>img rewrite + fallback CSS"]
    MD --> BR[link bridge + ready ping]
    B --> BR
    BR -->|"IPC artifact:prepareRender"| N["main: bounded store<br/>nonce → html"]
    N --> P["helm-artifact:// handler<br/>Response + CSP header"]
    P --> I["iframe src<br/>origin 'null' · sandbox=allow-scripts"]
```

Markdown used to be bound into the app DOM, with mermaid run in the app
window. Mermaid sanitizes its SVG with the **same DOMPurify instance** the
markdown sanitizer hooks, so that hook stripped every `class` from the diagram
and its scoped CSS never matched (default fills, filled "bowtie" edges).
Rendering inside the frame gives mermaid its own realm.

### Why not `<iframe srcdoc>`

Documents with a *local scheme* (`about:srcdoc`, `about:blank`, `blob:`,
`data:`) **inherit the embedding document's CSP**, and the inherited policy
applies *in addition* to anything the frame declares — the intersection wins.
W3C closed the request to opt out ([webappsec-csp#700]) as **wontfix**. The
renderer's policy is `script-src 'self'`, so a `srcdoc` frame would silently
refuse to run the artifact's own inline scripts and would block `helm-img:`
images.

A document fetched over a **real scheme via `src`** does not inherit, and can
carry an authoritative `Content-Security-Policy` **response header** that
artifact script cannot strip. Electron additionally gives custom-protocol
iframes origin `"null"` ([electron#40663]) — the opaque origin, for free.

[webappsec-csp#700]: https://github.com/w3c/webappsec-csp/issues/700
[electron#40663]: https://github.com/electron/electron/issues/40663

### The pipeline

| Stage | Where |
|---|---|
| Build the document: HTML — parse (inert), rewrite `<img src>` via `resolveImageSrc`, fallback CSS; markdown — sanitize, base CSS, mermaid renderer; both — link bridge | `renderer/artifacts/build-artifact-document.ts` |
| Stage the document, mint a nonce | `artifact:prepareRender` → `src/electron/helm-artifact-protocol.ts` |
| Serve with `text/html` + CSP header | `helm-artifact://doc/?k=<nonce>` handler |
| Display | `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">` in `ArtifactViewer.vue` |

The store is a small, **bounded** insertion-ordered cache
(`MAX_PENDING_DOCUMENTS`), so rapid selection changes cannot evict a frame
whose navigation has not started, and stale documents cannot accumulate.

### Policy

```
default-src 'none'; img-src helm-img: data:; style-src 'unsafe-inline';
font-src data:; script-src 'unsafe-inline' helm-artifact:; form-action 'none';
base-uri 'none'; frame-ancestors 'self' file:
```

`script-src 'unsafe-inline'` carries **no** `'self'` and no host source: the
artifact's own inline `<script>` runs, but no external script can load. The
single exception is the `helm-artifact:` scheme itself, which serves exactly
one script — the locally-bundled mermaid (below). The `sandbox` attribute adds
denial of top-level navigation, popups and form submission on top of the opaque
origin.

Denied: app DOM access, the preload bridge, `localStorage`/cookies, and **all
network egress** — no CDN, no fetch, no web fonts, no remote images.

### Styling

Markdown always gets `ARTIFACT_BASE_CSS`
(`renderer/artifacts/artifact-base-css.ts`). For HTML the rule is "artifact
decides, app provides fallback": it is injected **only** when the document has
no `<style>`, no stylesheet `<link>` and no inline `style` attribute, so an
unstyled HTML artifact looks like a markdown one. CSS custom properties do not
cross the document boundary, so the values are inlined literals mirroring
`renderer/styles/main.css`.

### Links

Links in the frame are inert by design, so an injected capture listener posts
`{ type: 'helm-artifact-open-url', url }` to the parent. The parent
(`openArtifactLink`) allows exactly two things: a `helm-attachment:` id opens
the stored attachment, and an `http(s)` URL opens via `shell.openExternal`.
Everything else is ignored. The parent gates on
**`event.source === frame.contentWindow`** — the frame's opaque origin makes
`event.origin` the useless string `"null"`.

### When the frame renders nothing

A document that fails to come up is *silent*: an iframe fires no error event, and
a document carrying its own restrictive CSP can kill the injected bridge script
while still "loading" fine. So the same injected script posts
`{ type: 'helm-artifact-ready' }` once it runs, and the viewer treats **the
absence of that ping within 1.5 s** as failure — it overlays the frame with a
centred card offering **⧉ Open externally**, which routes through exactly the
same handler as the footer button. Selecting another artifact resets the watch.

Without this the user sees a blank panel and a footer button whose relevance is
not obvious; the same document usually renders fine in a real browser.

### Mermaid

The one script the frame may load is mermaid itself: the build copies
`node_modules/mermaid/dist/mermaid.min.js` to `dist-electron/assets/` and the
protocol serves it at `helm-artifact://asset/mermaid.js` (`script-src
helm-artifact:` above).

- **Markdown:** when the body has a ` ```mermaid ` fence, the document loads the
  bundle and `MERMAID_RENDER_SCRIPT` renders each marker in turn under its own
  id. It does not use `mermaid.run()`, which names diagrams
  `mermaid-<Date.now()>` — two in the same millisecond share an id and one
  loses its id-scoped styles. A fence that fails to parse leaves a visible ⚠
  note under the kept source instead of looking like styled code.
- **HTML:** the author brings their own mermaid `<script>`. Because AI-authored
  HTML almost always pulls it from a CDN — which the zero-egress CSP refuses —
  `buildArtifactDocument` rewrites any `http(s)` `<script src>` whose last path
  segment starts with `mermaid` to the local URL. Every other remote script
  stays untouched and stays blocked.

### Limitations

- **No network.** Artifacts must inline assets or use `data:` / `helm-img:`.
- **No auto-height.** The frame fills the panel and scrolls internally.

### Scroll memory

Switching artifacts, or away and back, returns each one to where it was read.
The opaque-origin frame owns its scroll, so the parent cannot read it: the frame
posts `helm-artifact-scroll` (throttled), the parent records it per
**artifact + version** (`renderer/artifacts/artifact-scroll-positions.ts`), and
replies `helm-artifact-scroll-to` once the frame reports ready. Keyed by version
because a new version's layout differs — it opens at the top. Memory only: a
reading position is not worth a write to disk.

Each session also remembers **which artifact and pinned version** was open
(`useArtifactViewer`, in memory), so switching sessions and back reopens it —
and, through the map above, at the same scroll. A remembered artifact that was
deleted meanwhile falls back to the newest.

## Selection & copy

Artifact text is fully selectable. The selection lives inside the frame, and
key events in a frame never reach the app's keyboard router, so Ctrl+C / Ctrl+X
there is a plain **native browser copy** — nothing is forwarded to the PTY.

## Security

Artifact bodies are AI-authored (untrusted):

- Both kinds render in the opaque-origin sandboxed frame described in
  [Isolated rendering](#isolated-rendering): no app DOM, no preload bridge, no
  network.
- Markdown gets a second layer: `renderArtifact()` compiles it with a
  synchronous `marked` instance, then runs **`DOMPurify.sanitize`** against a
  strict **document allowlist** — prose/lists/tables/code/links/images only.
  Scripts, forms, controls, inline `style`, `target`, and non-`http(s)`/`mailto`
  URLs are stripped. `<img src>` is rewritten by the `uponSanitizeAttribute`
  hook before DOMPurify evaluates it.
- Link clicks are reported by the frame and gated by the parent (see
  [Links](#links)); they never navigate the app.
- `system:openExternalUrl` re-validates the scheme (http/https/mailto only).
- An app-wide navigation policy (`src/electron/navigation-policy.ts`) is applied to every privileged window (main, snap-out, planner pop-out): `will-navigate` to non-`file:` targets is denied (web URLs go to `shell.openExternal`) and `setWindowOpenHandler` blocks all in-app window opens.

## Data flow

```mermaid
graph TB
    subgraph "Main process"
        AM["ArtifactManager<br/>versioned<br/>persist + clock injected"]
        IPC["artifact-handlers<br/>list/get/delete/deleteAll/reveal/export"]
        MCP["MCP tools + dispatcher<br/>caller-session scoped + ownership check"]
        SVC["HelmControlService"]
        STORE[("artifacts/&lt;session&gt;/&lt;artifact&gt;/<br/>meta.json + v&lt;N&gt; files")]
        SR["session:removed"]
        BIN["Recycle bin<br/>forget / empty / restore"]
    end
    subgraph "Renderer"
        COMP["useArtifactViewer<br/>(module-singleton state)"]
        VIEW["ArtifactViewer.vue<br/>master/detail + versions"]
        RENDER["build-artifact-document<br/>→ helm-artifact:// frame"]
        MAIN["MainWindowApp / SnapOutWindow<br/>dock or edge reveal · Ctrl+Shift+A"]
    end

    AI["AI"] -->|artifact_*| MCP --> SVC --> AM
    AM -->|"persist (what changed)"| STORE
    AM -. "artifact:changed / artifact:reveal" .-> COMP
    COMP --> VIEW --> RENDER
    MAIN --> VIEW
    VIEW -->|list/delete/export| IPC --> AM
    SR -->|"clear only if ephemeral<br/>(keep if recoverable)"| AM
    BIN -->|"forget/empty → clearSession<br/>restore → reuse id, artifacts return"| AM
```

## Key modules

| Module | Role |
|--------|------|
| `src/types/artifact.ts` | `Artifact`, `ArtifactVersion`, `ArtifactKind` |
| `src/session/artifact-manager.ts` | CRUD + versioning + reveal, `artifact:changed`/`artifact:reveal` events |
| `src/session/artifact-store.ts` | Per-session folders: lazy version bodies, coalesced async atomic writes, flush on quit |
| `src/session/coalesced-flusher.ts` | The write-behind scheduler (window, one write in flight, retry, drain) shared by the store and the attachment index |
| `src/session/artifact-migration.ts` | One-time, verified move from legacy `artifacts.yaml`; opens the profile's storage |
| `src/session/artifact-persistence.ts` | Legacy `artifacts.yaml` reader + type-guard sanitize (migration only; nothing writes it) |
| `src/session/artifact-orphan-prune.ts` | Pure startup reclamation of artifacts with no live/binned owner |
| `src/electron/ipc/recycle-bin-handlers.ts` | Forget/Empty clear a binned session's artifacts; restore preserves them |
| `src/electron/ipc/artifact-handlers.ts` | IPC channels incl. `artifact:export` (native save dialog) and `artifact:openExternal` (read-only temp copy → `shell.openPath`) |
| `src/session/artifact-temp-file.ts` | Pure filename helpers — `sanitizeFilename`, `artifactExtension`, `artifactTempFileName` (shared by export and open-externally) |
| `src/session/artifact-temp-registry.ts` | In-memory sessionId → temp paths written by `openExternal`; `attachSessionTempCleanup` drains on `session:removed` |
| `src/utils/temp-file-delete.ts` | `forceDeleteTempFile` — clears the read-only bit then unlinks (Windows `EPERM`), restoring it if the unlink fails |
| `src/mcp/tools/{definitions,dispatcher,validation}.ts` | 7 MCP tools, caller-session scoping, ownership check |
| `src/mcp/helm-control-service.ts` | Service methods + `requireOwnedArtifact` guard |
| `src/mcp/guides/session-info-guide.ts` | `artifact_viewer` advert in `session_info` |
| `renderer/artifacts/render-artifact.ts` | marked + DOMPurify strict-allowlist sanitized markdown body; `resolveImageSrc()` rewrites local paths to `helm-img://`; ```mermaid → `<pre class="mermaid">` marker |
| `src/electron/helm-img-protocol.ts` | `helm-img://` privileged protocol handler — serves local image bytes; `mimeForPath()` allowlist (png/jpeg/gif/webp/bmp/avif); SVG refused |
| `renderer/artifacts/build-artifact-document.ts` | `buildArtifactDocument()` / `buildMarkdownDocument()` — the complete document served to the frame; link bridge, ready ping, mermaid renderer |
| `renderer/artifacts/artifact-base-css.ts` | Stylesheet for markdown documents and unstyled HTML ones |
| `src/electron/helm-artifact-protocol.ts` | `helm-artifact://` handler — serves staged documents under the artifact CSP, plus the local mermaid bundle |
| `src/electron/navigation-policy.ts` | App-wide privileged-window navigation guard (deny remote nav / window opens) |
| `renderer/composables/useArtifactViewer.ts` | Module-singleton reactive state + event subscription |
| `renderer/components/panels/ArtifactViewer.vue` | Master/detail panel |

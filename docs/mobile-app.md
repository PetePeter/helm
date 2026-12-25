# The Helm mobile app

An Android companion that pairs with Helm over Bluetooth LE and gives full
session control away from the desk. It is a second client, not a viewer: it
lists sessions, carries the chat, spawns and closes work, takes dictation and
buzzes when something needs you.

This document explains what the app does and why its transport and control
choices exist. Its Android domain boundaries and adaptive phone/tablet layout
are mapped in [mobile-tablet.md](mobile-tablet.md). It avoids restating details
that already have a more specific home:

| For | Read |
|-----|------|
| Build, design system, voice, control surface, notifications, versioning | [`../android/README.md`](../android/README.md) |
| GATT roles, characteristics, chunk framing, link ownership | [mobile-ble-transport.md](mobile-ble-transport.md) |
| Handshake, AEAD, protocol version negotiation **and the version history table** | [mobile-secure-channel.md](mobile-secure-channel.md) |
| SAS confirmation, the device registry, revocation | [mobile-pairing.md](mobile-pairing.md) |
| The call boundary — proxy identity, allow-list, audit | [mobile-gate.md](mobile-gate.md) |
| ChatBroker fan-out and the wire records | [chat-fan-out.md](chat-fan-out.md) |
| How the phone gets the APK | [apk-distribution.md](apk-distribution.md) |
| Android domains and adaptive phone/tablet layout | [mobile-tablet.md](mobile-tablet.md) |

## Adaptive workspace

One selected-session model serves phone and tablet. The layout follows current window width and changes live on resize or rotation: below 600dp stays phone, 600–839dp is a collapsed tablet, and 840dp and above expands the tablet workspace.

On a collapsed tablet, the session title opens the shared session picker and the open-todos chip opens a sheet. Expanded tablets keep the session list and the selected session's open/waiting todos in a split left pane; completed todos stay hidden.

Session rows reserve a fixed slot for ETA before status icons, with overdue time in amber. The session-list header's settings cog groups notifications, local Wireless ADB, log export, desktop connections, and the PTT binding. The shared behavior and the reason for two presentations are mapped in [mobile-tablet.md](mobile-tablet.md).

## The screens

A handful of screens plus one sheet, in a hand-rolled `when` over a
`rememberSaveable` route (plus a saveable tab). There is still no navigation
library: the graph is small enough that one would be more machinery than it
removes.

- **Pairing** — the 6-digit SAS shown next to the same digits on the desktop.
  Confirming on both ends is what turns a radio link into a trusted device.
- **Session list** — the live sessions, each with an activity dot. The dot reads
  **activity**, never pipeline state, mirroring desktop invariant 8. Its app bar
  carries the two controls that belong to the app rather than to a session: the
  notification bell and the log export. Tapping the **link badge** opens Desktops
  — the badge is already what you look at to ask "what am I connected to", so the
  longer answer costs no extra chrome on a full bar.
  A session with a mission shows it as a dim third line that scrolls like a
  ticker when it does not fit (`MissionTicker`), so each row says what the
  session is for at a glance; with system animations off it holds still.
  Back from a chat the list stands where it was left; one row that moved meanwhile does not take the
  list along (`SessionListPlace`). It also stays through a [reconnect](#a-reconnect-and-the-open-screen).
  A huddle's workers are one row ([below](#a-huddle-in-the-session-list)).
- **PC stats** — a row directly under the Sessions header (`ui/sessions/PcStatsRow.kt`): how busy the
  linked PC is, not the phone ([pc-stats.md](pc-stats.md)). CPU and RAM with a graph of the last 2 hours,
  each local disk with its percent only. A missing slot in a graph stays empty; a real 0 gets a sliver.
  When it does not all fit on one line, CPU and RAM share the first and the disks wrap below, so nothing is
  cut off. An item the desktop marks as an alert is red in a red frame and beats like the context
  circle of a full session, also with system animations off (the user's choice; the circle itself holds
  still then). The beat only scales what is drawn, so nothing beside it moves, and a screen reader hears one
  steady label. On a collapsed tablet, which has no list, the row shows until a
  session is opened.
  The app reads the stats when the row's screen opens or the link comes up, then every 15 s while it is
  visible, and not while a file downloads (`link/PcStatsClient.kt`). The row is hidden for a desktop that does
  not list `__pc_stats__`, before the first answer, when the link drops, and when the last answer is 45 s old.
- **Broadcast** — the megaphone in the Sessions bar opens one notice to all root sessions
  ([broadcast.md](broadcast.md)): a bottom sheet on a phone, a centred dialog on a tablet
  (`ui/broadcast/BroadcastSheet.kt`). It shows once a preview succeeded on this link, so an
  older desktop, or one that does not let this phone send text, never shows it. Every arrival at
  the Sessions tab asks again, because the desktop can change that on a live link; a refusal hides
  the button and closes the sheet. Letting go of
  the mic only fills the box; it never sends. While sessions are still sending, the phone asks
  again with the same request id every 3 s. 60 s after Send it stops asking and says so; an answer
  that still comes later updates the result.
  **A notice that may have arrived is locked**: after a lost answer, "Try again" repeats the
  same id and text, and only to the desktop it was first sent to. The text opens again, under a
  new id, only when every session failed. Closing the sheet keeps the notice; Cancel drops it.
  A notice is stored on the phone before it is sent and until its result is final
  (`data/BroadcastStore.kt`), so a killed app comes back with it locked. Text that was never sent is
  forgotten with the app. Taps, answers, timers and link changes run one at a time on a queue in
  `link/BroadcastClient.kt`, and a send checks there that its try is still open and in time; the disk
  has its own lane, so a slow write holds up the send but not the screen. If that write fails (disk
  full) nothing is sent: the sheet says so and keeps the text and its id for another try. If clearing
  a settled or cancelled notice fails, it is tried again at the next cancel or replaced by the next
  notice; an app killed before that brings the old one back as unanswered.
  In a chat the notice carries a "Broadcast" label. The copies that come back count as neither
  unread nor a notification: they are the user's own words, one per recipient.
- **Desktops** — every desktop this phone holds a key for, the live one first.
  Pairing more than one has always worked (keys are stored per `machineId`); until
  this screen existed, nothing said so, a second pairing was invisible, and a key
  could not be revoked from the phone. Each row can be renamed or forgotten.
  **One at a time is reported here, never enforced here**: the phone advertises
  and the desktop connects, so the radio itself refuses a second central
  (`BleLinkSession.onCentralConnected`) and advertising stops once linked.
- **Pair a desktop** — opens a Bluetooth pairing that asks for the six digits even if the phone still has
  a key for that computer; see [mobile-pairing.md](mobile-pairing.md#pairing-a-known-computer-again-over-bluetooth).
  The page says so when no pairing is running, for instance after leaving the app or while linked over Wi-Fi.
- **Statistics** — a root surface independent of the selected session. The
  Timesheet view shows every project's You, AI and token totals, then drills
  into folder rows with the same hour, day, week and month periods as desktop.
  Tokens shows per-CLI/model totals for those periods, including configured
  CLIs with no usage and the shared `other` row. Both views use the desktop's
  chart markup over the existing read-only `__timesheet__` route.
- **Session tabs** — an open session shows four tabs under one app bar: **Chat**,
  **Terminal**, **Artifacts** and **Plans**. They are places, not actions, which is why they are tabs and
  not sheet rows; the bar (title, link badge, ⋮) is owned by the scaffold, so
  switching tabs swaps only the body. A freshly opened session starts on Chat.
  Under the session name the bar shows the session's **mission** (`session_list`
  `mission.text`) on one ellipsized line in `HelmColors.Terminal`; no mission, no
  line. It refreshes with the session list, which an open session watches like
  the list screen does (paused while an attachment is being pulled).
  The context strip below the bar uses the latest compact `session_list.context`
  reading; when the desktop has none, it falls back to the latest reply's usage.
  Reply samples still provide the history graph, with the row reading appended
  as its newest sample.
- **Chat** (tab) — one session's thread. Sending marks `Sending` → `Sent`/`Failed`.
  Threads survive an app restart (saved with their catch-up cursor; a send still
  `Sending` when the app died comes back `Failed`), so only newer messages are
  fetched — see [chat-fan-out.md](chat-fan-out.md).
  A thread follows new messages, the keyboard and a growing draft only from the bottom. Scrolled up it stays
  put until you send or tap the jump button (`ChatFollow`).
  Bubbles cap at three quarters of the width, and the URLs in them are tappable
  (see **Links** below). The composer's mic is **push-to-talk**: hold it and the
  recogniser's partials land in the draft at the caret, each guess replacing the
  last. A pause does not end the dictation — the platform may close the
  utterance on its own silence threshold, but while the mic is held the
  controller reopens it and the segments join, so what is dictated can be edited and re-read before the send tap that is
  still the user's. The action buttons stand in a vertical stack along the right
  edge at every draft size — they never reorganise under the thumb when the text
  wraps — and the field's minimum height matches that stack, so the composer
  reads as one solid block. A half-typed draft is
  **phone-local and per-session** (`PrefsDraftStore`):
  every edit persists, so leaving the thread — or killing the app — and coming
  back finds the words and the caret where they were left, while a draft never
  follows the user into another session's thread. Sending or backspacing to empty
  clears it.
- **Attachments** — a message carrying a file shows a tile with its name and
  size, and **nothing is fetched until it is tapped**: the bytes cross the same
  radio as the conversation, and a thread of photos fetching themselves would
  hold it for minutes. A tap pages the file down in slices sized to whichever
  transport owns the link (`session_artifact_download` with `offset`/`length`),
  showing progress and
  offering a stop; a stumble retries and **resumes** from what arrived. Up to
  four asks ride at once, because a round trip costs far more than the bytes do;
  answers may therefore arrive out of order and are held until the gap ahead of
  them closes. A duplicate, or an answer to an abandoned attempt, is dropped.
  That loop is not chat's own — it lives in `data/AttachmentPulls.kt`, shared
  with the artifact screen's attachment rows (below), because a second copy of
  these rules is a second chance to get them wrong. The
  file lands in **`Downloads/Helm`**, an image draws itself in the tile (decoded off the
  main thread and downsampled — a 12MP photo decoded whole is ~48MB of bitmap),
  and **Open** hands it to whatever app the phone uses for that type. Deleting it
  from the tile deletes Helm's copy too. See
  [chat-fan-out.md](chat-fan-out.md) for why the file is an artifact attachment
  rather than bytes on the wire.
- **The session list is pushed, not polled.** The app fetches the list once when
  a screen showing sessions appears, and again only when Helm sends a `changes`
  notice saying it moved — and then it asks for just the rows that changed. It
  used to call `session_list` every two seconds, the whole list each time, which
  was the app's largest standing cost on a Bluetooth link. A notice that arrives
  while no such screen is visible only marks the list stale; nothing is fetched
  until one is. Never mid-transfer either: a `session_list` between the slices
  of an attachment pull made every slice two round trips. An answer that is
  still missing after 60 seconds on a link that keeps talking counts as lost and
  is asked again; if it was only slow it is still used, unless a newer one landed
  first. An answer from an earlier link never counts. See **Session change
  feed** in [chat-fan-out.md](chat-fan-out.md). The app therefore needs a Helm
  that speaks protocol 5 and refuses an older one by name.
- **Terminal** (tab) — the session's terminal, live: the same rendered-screen
  `session_read_terminal` pull as **Snapshot**, re-asked every second while the
  tab shows and the app is resumed (never a stream; leaving the tab, switching
  session or backgrounding stops it). The screen stays up between reads; a failed
  read keeps it, marked offline, and a late answer for the previous session is
  dropped. Below it, two rows of pill keys a phone keyboard lacks (Esc, Tab, ↑,
  ⌫, Ctrl, ⏎ / ⇧Tab, ←, ↓, →, ^C, Del) in accent outline (filled while
  held, acting on release), and the Chat composer — same stacked circles, with
  a chat circle in the first slot swapping back to Chat, and 📎 attach in place
  of the mic/call circle (the uploaded file's path lands at the caret). Everything goes out as
  `session_send_input` sequence syntax. Send types the draft literally (braces
  doubled) and presses Enter; an empty send is a bare Enter. Input re-reads
  the screen at once. Long lines scroll sideways, never wrap. The view follows
  the last row with text, or the cursor (`cursorRow`, only sent while it is
  visible) when it is lower, so a
  short terminal stays in sight above the keyboard.
  Ctrl is a one-shot latch: armed, it chords with the next key or typed letter.
  Chat's 🖥 button jumps here.

  ```mermaid
  graph LR
    T[Terminal tab visible] -->|every 1s| R[session_read_terminal screen]
    R --> S[ControlRepository.snapshot]
    S --> V[Tail view, follows bottom]
    K[Key row / composer] -->|sequence| I[session_send_input]
  ```
- **Artifacts** (tab) — the session's artifact list, re-pulled on every arrival.
  Opening a row pushes the artifact **detail**, which hangs off the tab and
  carries its own bar.
- **Voice** — on-device speech, dictated straight into the chat composer rather
  than a screen of its own: leaving the conversation to speak meant coming back
  with a message already sent. **No audio ever crosses the link**, and the
  manifest carries no `INTERNET` permission, so the app is structurally incapable
  of uploading any.
- **Call Helm** — a full, phone-call-style voice call to the operator (the 📞 on the
  **Helm** home tab — first in the home dropdown — which also shows the
  operator's status, last reply and chat thread; the operator is not repeated
  in the session list) or to any session (the round voice button in its chat,
  set to 📞 — hold 🎙 and slide up, or hold 📞, to switch). Full duplex: the mic
  stays open and talking over Helm stops it.
  Each utterance is a gated `session_send_text`; replies in the target's thread
  are spoken back. Audio stays on the phone — speech in and out is on-device.
  See [voice-operator.md](voice-operator.md).
- **Links** — a URL in agent-written text (chat, plan prose, an
  artifact) is tappable and opens in the system resolver. `LinkRules` is the one
  allow-list — `http`/`https` only — so a `javascript:`, `intent:`, `file:` or
  `data:` target renders as plain, unstyled text and is never handed on. That is
  invariant 9 on the phone: the content may offer an address, never an action.
- **Copy references** — the ⧉ button copies a reference that names its own kind:
  `[helm plan P-0007]`, `[helm artifact art-123]`. A bare
  id pasted into a session says nothing about which tool should resolve it.
- **Snapshot** — recent terminal output for a session, read on request.
- **Spawn** — start a new session. The CLI choices come from `tool_list` (the
  desktop's full configured catalogue, with each type's display name), fetched
  when the screen opens. When that fetch fails or comes back empty — an older
  desktop, a refused call — the form falls back to harvesting the distinct CLI
  types out of `session_list`, so it can only offer a kind of session already
  running. The name is optional: a blank name is omitted from the wire and the
  desktop names the session after the CLI type. The submit button — and the
  session list's New session button — stay grey until the spawn is **over**
  (`ControlRepository.spawn`: Creating → Opening → Idle), because two taps are
  two sessions. The answer does not end it: the form says "Creating…", then
  "Opening…" until the new row is in the list and its thread opens. If the row
  does not come within 20 s, or Helm never answers (60 s, or the link drops
  after sending), the session exists or may exist, so the user lands on the
  session list with a notice, never on a live form. A refusal, an error or a
  create that was never sent gives the form back with its values. Back while
  waiting leaves the form, and the new session then does not pull the user in.
  With fleet peers online that let the desktop in (`peer_list` →
  `mayCallThem`), a **Runs on** row picks the machine: its folders come from
  `peer_call(peer, "directory_list")`, the spawn is `peer_spawn`, and the
  desktop opens the result as a Remote row whose local id the phone opens —
  see [remote.md](remote.md). A refused `peer_list` just hides the row.
  Ordinary new sessions use four pages: **Name + machine → CLI → Project →
  Folder**. The Project page groups folders by project; Folder shows the
  selected project's paths, with its canonical folder marked **Main** and
  first. Ungrouped folders — or all folders when an older desktop has no
  project metadata — appear under **Other**. Changing machines clears the
  chosen CLI, project, and folder. Plan spawns keep their plan's folder fixed
  and use a compact form.
- **Session list by machine** — a Remote row (`remote.machineName` on
  `session_list`) groups under 🖥 its machine, after the desktop's own
  project groups (`HelmSession.groupLabel`).
- **Factory fields on `session_list`** — a Software Factory member's row carries
  `factoryId`, `factoryName`, `factoryRoleId` (absent = adhoc), `parentSessionId`
  (its spawner, only when in the same factory — otherwise it is a root, as in
  the desktop tree), `roleEnforcement` and `surfaced`. All optional and absent
  for a normal session, so additive (no protocol bump); the phone builds its
  factory groups from these without the factory tree.
- **Factory summary** — `factory_summary` answers one row per factory:
  `factoryId`, `name`, `paused`, `fmSessionId`, `sequencesDone`/`sequencesTotal`,
  `sequences` (`id`, `title`, plans `done`/`total`), `members` (`sessionId`,
  `name`, `roleId`, `planId`, `planTitle`, `activityLevel`, `lastActiveAt`, and
  the ETA window `etaStartedAt`/`etaAt`) and open `asks` (`askId` = the asking manager's session id, `fromSessionId`, `fromRole`,
  `text`, `at`). Sequence progress uses the desktop board's rule
  (`src/session/factory-sequences.ts`), so the two never disagree. The phone
  re-asks whenever a `session_list` poll returns any change (an ask surfaces its
  manager's row) and keeps the last good list on failure; answering an ask is a
  plain session send to `fromSessionId`. The device's allow-list must include
  `factory_summary`. Parsed into `FactoryRepository` and shown on the **Factory** root surface (top
  dropdown, badge = open asks): one block per factory (name, workers active,
  one "N / M plans" bar per sequence), its asks inline beneath it with Yes / No
  (plain sends) and Reply (opens the asker's chat). Tapping a block opens its
  floor: FM and SM rows, then workers/reviewers, each with an elapsed-vs-estimate
  bar ("7m left", red "4m over"; no estimate → "no ETA set · idle Nm"). The bar
  ticks on a local minute clock; tapping a row opens that member's chat.
- **Pausing a factory** — a paused factory shows "Paused by you" in the list and on
  its floor, and the floor has the switch (`factory_set_paused`): pausing asks
  first, resuming is one tap, a failure is said beneath it in words. No switch when
  the desktop sends no `paused` (too old) or the device's list lacks the tool. A
  flip made elsewhere arrives as a `changes` notice of kind `factories`, because a
  pause moves no session row. A summary stays owed after a notice, a switch or a
  lost link until a current one has arrived; one asked before that is dropped.
  A summary or switch unanswered for 60 s is given up, however busy the link is:
  the summary is asked again, the switch says its result is not known. It says the
  same when the link is silent for 10 s or drops before the answer: it may have worked.
- **Session sheet** — the per-session actions. Forbidden ones are greyed with
  "not permitted", read from the reserved `__mobile_tools__` meta-method and
  never a hardcoded list. Actions that are *reachable but meaningless* to a
  phone are **absent rather than greyed** — greying would claim you lack
  permission, when the truth is there is nothing there to call. How an action
  ended is said once in the notice bar under the app bar: tap to dismiss, or
  it dismisses itself after 30 seconds, because a stale outcome left standing
  starts describing an action the user has already moved past.

### Back, and what it costs

Every screen above owns a `BackHandler` for its own in-app step. At the **true
root** — a root tab with nothing open over it — back first retraces the tabs
picked in the selector (Sessions → Helm, back → Sessions; each tab once, via
`HomeTabHistory`). Only when that trail is empty does back ask instead of
acting, offering *leave it running* or *quit*.

This is not a way to enable background running; background running is already
the status quo. The foreground service keeps the BLE link and the notifications
alive while the app is backgrounded, so **quitting is the destructive option**
and a stray back used to take it silently. Backgrounding uses
`moveTaskToBack(true)`, never `finish()`, so the task stays in Recents where the
user left it.

The root handler is **gated on being at the root**, not merely composed last: it
composes after the nested handlers, and Android's dispatcher gives back to the
most recently added *enabled* callback — ungated it would swallow every in-app
back and offer to quit from halfway down the app.

The visual design lives as an attachment on the screen plans (P-0740 and
siblings) and deliberately has no copy in this repo — one source of truth,
nothing to drift. Where the mockup and a plan's prose disagree about an
interaction, the mockup wins.

### A reconnect and the open screen

The link drops often, so a reconnect must not cost the user their place. `PairingGate` decides what is on
screen from the pairing state:

| What happens | On screen |
|---|---|
| A computer this phone has a key for links again | The home screen stays as it is: page, open plan or chat, sheet, dialog, typed text, keyboard |
| A new pairing: handshake, then the six digits; or a failure | Only that step. The home screen is **removed**, not covered: an open dialog is a window of its own and would lie on top of the digits |
| Digits turned down, or a failure dismissed | The home screen again, with what was saved of it |
| Another computer is linked, or a pairing was confirmed | A fresh home screen, on Sessions |
| The computer on screen is unpaired (Forget), linked or not | A fresh home screen, on Sessions, with nothing of that computer; also when the app was killed in between. Forgetting another computer changes nothing |

- The phone learns who is calling when the computer names itself (`PairingController`), before any proof.
  Until then a phone with stored pairings shows the home screen, and one without any the handshake page.
- During the handshake the transport already says Linked. The home screen shows Connecting (`provenLink`)
  until the computer has proven itself, and `PairingController.send` refuses everything until then.
- Because the screens stay, whatever a screen loads when it opens is loaded again on every new link
  (`HelmClient.links`).
- With another computer, or when its own is unpaired, the phone first drops what it holds in memory of the last one: sessions,
  factories, plans, projects, tasks, artifacts. Chats, drafts and unread counts stay for both. A chat
  remembers which computer its session is on, so one computer's session list never prunes the chats of
  another. The unsent broadcast text is kept per computer until the app is closed.
- An open session closes only when an up-to-date list no longer has it (`SessionRepository.current`): a
  tapped notification can be about a session newer than the held list.
- There is only ever one `MainActivity` (`launchMode="singleTask"` in the manifest), whoever starts it: the
  icon, a notification, "Call operator", a call, a share. A second copy would have a home screen of its own,
  and a tapped chat could open in the one the user does not see. The price: a file picker or camera that was
  left open closes without a result when Helm is started again; returning through Recents keeps it.
  That one home stays alive under a share, so an open message box reads its stored draft again whenever Helm
  comes to the front (`MessageDraft`): a shared file joins the half-typed text instead of being written over.
- A walkthrough still closes when the link drops, because the desktop has to send it again.

## Plans and sequences — reading and writing (P-0812)

The Plans tab and the in-session Plans tab (sequence lanes, + Sequence and Clear unused live on both boards) read through
`plan_summary`, `plan_get`, `sequence_list` and `sequence_get`, and since P-0812
also write:

- **Plans board** — *New plan* (title, description, type) → `plan_create`.
- **Plan detail** — edit title/description (`plan_update`); state moves that the
  desktop accepts (`plan_set_state` to planning/ready, `plan_complete` only from
  coding/review and only with ≥10 chars of documentation the phone prompts for,
  `plan_reopen` from done); move to a sequence or ungrouped (`sequence_assign`);
  archive with a confirm (`plan_delete`); archived plans remain openable by P-number in the Archive in Helm on the computer.
- **Sequences** — create, edit title/mission, archive with a confirm
  (`sequence_create` / `_update` / `_delete`) and remain in the Archive in Helm
  on the computer. The desktop's cleanup uses `plan_cleanup_counts` first, and
  a confirmed *Clear unused* runs
  `plan_clear_completed` then `sequence_clear_empty` — the same order and logic
  as the desktop planner (shared `src/session/plan-cleanup.ts`).

Several sessions can be on one plan. The board row shows the lead and how many
others there are ("name +2"); the plan detail then lists everyone under *On this
plan* in the desktop's order, the lead first. A session Helm cannot name reads
*Unknown session*, never its id. A plan with one session looks as before, and an
older Helm that sends no `members` counts as one session.

Writes never parse their answer into a cache: success re-pulls the small
summary/list answers, a confirmed archive removes its row from active lists at
once, and a failed write only sets the write line (`PlanWrites`) — every cache
stays as it was.
`plan_list` (the full-record list whose 419 KB reply once broke the link) is
still never called.

### A huddle in the session list

While two or more workers of a [huddle](software-factory.md#huddles-several-workers-on-one-plan) are listed, they are one
row at the lead's place: the plan's title, "Huddle, 3 workers", and by name who waits for an answer, is out of quota or
is frozen. The desktop says who is in it (`huddle` on each worker's `session_list` row, `RowEntry.Huddle` here); without
it, as from an older Helm, every worker has its own row.

- **A tap or a long press** opens the plan's Chat tab. No session is selected behind it, so Back goes to the list at its
  place and no key or action can hit one of the workers.
- **One stop** for swipes, the pickers and the keyboard (`ListStops`). From a worker's own chat the huddle is where the swipe starts.
- **Unread** is the sum of its workers. An answer in the plan already counts there, once. Seeing the plan's Chat reads only its
  answers (`ChatRepository.readingPlan`); a worker's other messages stay unread until its own chat is opened.
- **Names.** A worker Helm named after the plan ("P-7 title (huddle 2)") is "P-7 (huddle 2)" in the row and in the plan's tabs, where the
  title is already on the screen (`nameBesideTitle`, the desktop's rule). Its own chat and the actions show the full name.
- **When it ends** the last worker has a normal row again. An open chat stays open, also when the session behind it is gone.

### A plan's Chat, Terminal and Notebook tabs

An open plan has four tabs: **Chat**, **Terminal**, **Notebook** and **Plan** (the detail above). It opens on Chat.
What a message to a plan does, and the calls behind it, are in [plan-chat.md](plan-chat.md); this is the
phone's side.

- **Who is on it.** A strip above the conversation shows each session's activity dot, its role and the note
  it works on, with the minutes left before Helm takes it back, or that it waits for an answer. A tap offers *Message* (picks its
  badge), *Own chat* with its unread count, and *Actions*; a long press goes straight to the actions. The last two
  need the session in the phone's list. Back from either returns here, also when that session was closed.
- **Badges** above the message box say where the next message goes: *Everyone*, *Question* or one session.
  The box names the target, also while there is text in it. The choice stays after sending and is remembered per plan. When the picked
  session leaves, it goes back to *Everyone*; the text in the box stays and is never sent by itself. Dictated
  words go to whoever was picked when the mic was pressed, or stay in the box when that changed meanwhile.
- **Terminal** shows the live terminal of the session picked in the strip, with the same screen, keys and
  message box as a session's own Terminal tab. The pick is the one Chat uses; over the terminal a tap only picks. Keys go to the session on screen;
  what was typed but not sent is dropped when you pick another. It is read only while the tab shows. When the
  session leaves the plan, the tab asks for another pick.
- **Notebook.** A dead end also says where it holds. A tap on a note shows the rest of it.
- **Colours.** Helm gives each person a number. `ui/theme/PlanPersonColors.kt` turns it into the same colour
  as the desktop's `renderer/plans/plan-person-colors.ts`; a test compares the two. Lime is only the user.
- **Sending.** The bubble shows at once and carries the message's id. When no answer came it stays as *Not
  sent*, also after a restart of the app. *Send again* uses the same id, so Helm never takes it twice, and a
  read that already has the id turns the bubble into the entry. *Edit* is offered only when Helm refused it:
  otherwise the changed text could be a second message.
- **Reading.** Pages of 30, older ones while scrolling up. A `planChat` notice costs a read only while that
  plan is on screen, one at a time. If the newest page no longer meets what the phone holds, it starts over
  from that page instead of showing a gap.
- **Closed plan:** the conversation stays, the box is gone. The same when the phone lacks the
  `session_send_text` grant.
- **Older Helm, or no `plan_get` grant:** the first read is refused and the plan opens as the detail alone.
  The next link asks again.

The answer of a session is also a chat message with `planId`. Its notification opens the plan, has its own
row beside the session's ordinary messages, and stays silent while that plan's Chat is on screen. Its reply box writes into the plan's
conversation, to that session, and takes down only that row. If Helm refuses the reply, the row comes back and the text is in the plan as
*Not sent*.

## Artifacts — reading, writing, downloading

The desktop's `artifact_*` tools are unreachable from a phone: they address the
caller's own session, and the phone's identity is a proxy that owns nothing (see
[mobile-gate.md](mobile-gate.md)). Rather than loosen that boundary, artifacts
got a **session-addressed** family that takes the session as an argument:

| Tool | Does |
|------|------|
| `session_artifact_list` | id/title/kind/versionCount/timestamps for one session |
| `session_artifact_get` | metadata plus ONE version's content — the latest, or the version asked for |
| `session_artifact_create` | mint a new artifact — **markdown only in v1** |
| `session_artifact_update` | append a version and/or rename (`title`) an artifact that session owns |
| `session_artifact_download` | `{ filename, mimeType, base64 }` for saving as a file |
| `session_artifact_delete` | delete one artifact — the only delete; the desktop-only `artifact_delete`/`artifact_delete_all` were removed, and there is **no bulk variant** (artifact-viewer.md) |

Two deliberate edges: **create is markdown-only** because HTML authored from a
phone keyboard is a sanitization question (invariant 9) nobody has answered, and
**reads and downloads are budgeted to the wire frame**, each on the form that
actually ships. A download body is base64 (3 bytes to 4 chars, ~94KB decoded at
the cap); an inline read body is a plain JSON string, so **JSON escaping counts
against the frame** — a quote doubles, a control character costs 6 bytes — and
the authority is the measured escaped length (JSON-inert content may run larger
than the download cap; escape-heavy content is refused sooner). Each cap once
let its boundary-size body ride past the 128KiB ceiling and tear the link
instead of refusing. Over budget, both refuse and point at the desktop viewer. A
cross-session artifact id answers not-found like a genuinely missing one, so
nothing leaks about which artifacts exist elsewhere.

On the phone these are rows on the artifacts screens, not sheet entries: a New
row under the list, and Revise / Save to phone / Delete under the open artifact.
Each greys from `__mobile_tools__` against its own tool — the sheet's greying
rules, drawn where the thing acted on is visible — and Delete is the one action
that confirms, naming the artifact. There is deliberately **no bulk delete**:
`session_artifact_delete` is the only delete on the wire and the phone offers
nothing bigger. A create mints markdown only (the wire kind is `md`); a revise
inherits the artifact's kind and an HTML body is edited as source even though the
viewer now renders it (below). A save lands in **`Downloads/Helm`** through
`MediaStore.Downloads` on API 29+ — user-visible, and no storage permission —
falling back to the app's own Download folder (no subfolder) below 29; the
notice waits until the file is actually on
disk, because "saved" before that would be a lie. An authored body is measured
against the same 128KiB frame the desktop caps its answers with
(`data/ArtifactRules.kt` mirrors `ARTIFACT_INLINE_MAX_ESCAPED_BYTES`), so a body
that would not fit is refused at the submit button instead of tearing the link.
The screens re-pull on every visit, so a write needs no refresh of its own —
returning from one reconciles the list for free.

**Create and revise share one editor layout** — title, body, staged chips,
attach toolbar, plus the existing attachments on a revise; only the app bar and
submit label differ. A revise sends only what changed (`ArtifactRules.Revision`):
a new title renames, a new body appends a version, and a files-only revise skips
the update and goes straight to the upload chain. It is a no-op (submit dark)
only when title and body are unchanged and nothing is staged.

**The editor can attach files, on a create and on a revise alike.** Both halves
enter the same staged-file chain (`HelmClient.beginArtifactUploads`) once the
artifact is known to exist — the new id for a create, the id already being
edited for a revise. Revise previously had no attachment path at all, so staged
files were dropped on submit, which is indistinguishable to a user from an
upload that failed silently. The editor stays open until the last file has
crossed, because a notice that closed it would strand a half-sent file with
nowhere to report itself.

**A revise can also delete and replace existing attachments** (read from the
list cache, like the detail screen). Delete confirms first, then calls
`HelmClient.deleteArtifactAttachment`, the one `session_artifact_attachment_delete`
path that chat tiles use too. On Ok the cached row is pruned at once; on failure
the row stays and shows the reason. Replace uploads and commits the new file
through the staged chain first, and deletes the old one only after that commit
returns Ok. So if the upload fails, the original stays, next to a chip you can
retry. A replace never navigates away from the editor.

**An artifact's attachments are rows, and a tap pulls one down in slices.** This
is the same transfer a chat attachment makes, on the same shared driver. It has
to be: the desktop ALWAYS slices an attachment and defaults `length` to one
slice budget, so a single ask with no offset answers the first slice and nothing
more — and this screen used to save that answer as the whole file, which is how
a multi-megabyte image arrived truncated and opened corrupt. An artifact BODY
download stays single-shot; it has its own inline cap and is answered whole.
Progress, the saved location and any failure are drawn **on the row itself**
rather than in the single notice line under the action rows, because several
rows can be pulling at once and one line cannot say so. A finished row becomes
an open button instead of re-fetching what is already on the phone.

**Everything the phone saves goes to `Downloads/Helm`** (`save/DownloadFolder.kt`)
— artifact bodies, pulled attachments, log exports. Two reasons, and the second
is the load-bearing one. For the user, Helm's files were unfindable loose among
a browser's downloads. For the code, de-collision was guesswork: under scoped
storage a query of `MediaStore.Downloads` returns only what *this app*
contributed, so a name the browser had already taken was invisible and the save
collided anyway. A folder only Helm writes into makes that query the truth, so
the names chosen are the names that exist. The suffix goes before the
extension (`photo (1).jpg`), because MediaStore's own de-duplication appends
after the whole display name — `photo.jpg (1)`, which no viewer, installer or
share sheet reads as a jpg. Below API 29 nothing changes: the app's own external
Download folder, no `Helm` subfolder.

**How artifacts render.** Markdown gets the phone's deliberate subset
(`ui/artifacts/MarkdownRules.kt`), and ` ```mermaid ` fences render as diagrams
rather than code: each becomes a `MdBlock.Diagram` drawn in a small WebView
running the mermaid bundle **shipped inside the APK** (`assets/mermaid/`), never
fetched from a network. HTML artifacts render in that same WebView, with
"view source" one tap away. Containment is invariant 9 again, the mobile answer
to the desktop's opaque-origin iframe: the CSP the desktop sends as a response
header rides INSIDE the document (`ui/artifacts/HtmlContainment.kt` —
`default-src 'none'`, inline script/style, `data:` images, `form-action 'none'`,
`base-uri 'none'`), the load uses a null base URL so the page runs on an opaque
origin, file/content access and every network load are switched off, and all
navigation is refused by the client. There is deliberately **no JS bridge**: the
one thing a contained page can ask for is a diagram-height report via a
`helm-diagram://height/<px>` navigation the WebView intercepts and swallows,
which is how a diagram sizes itself in the list. One WebView per fence, each
destroyed on dispose; the accepted cost of that simplicity is that every
diagram shell embeds its own copy of the ~3.5MB mermaid bundle — fine at the
one-or-two diagrams an artifact actually has, and pooling is the fix if that
ever stops being true.

Artifacts also **push**. `MobileArtifactNotifier` (sibling of the state-alert
notifier) listens to the ArtifactManager and emits a chat record with the
additive `kind: 'artifact'` plus `artifactId`/`title`, so a report an agent just
wrote buzzes the pocketed phone over the same link, with the same fire-and-forget
rules and no retry — a notice is only true while it happens. The phone keys its
row on the artifact id, so revisions replace rather than pile up. Re-opening an
artifact you have already read does not buzz; only a change does. The new keys
and the `'artifact'` kind are additive and omitted when absent, so the committed
envelope vectors still match byte for byte.

## Share to Helm — a file into a session

Any app's share sheet offers **Helm** for a single file (`ACTION_SEND`, `*/*`).
`ShareActivity` copies the file into the app cache (the same staging the artifact
editor uses), shows the live session list, and on a pick sends the bytes over
the secure channel. The desktop writes the file to `<appData>/Helm/tmp/inbox/<uuid>/<name>`
(never the repo tree, per [config-boundary.md](config-boundary.md)) and commits
with `draft:false`, so **nothing reaches the CLI**. The phone adds
`[file] <absolute path>` to that session's phone chat draft — exactly what the
chat 📎 button does (`attachToDraft`) — and opens Helm on that chat. A share sent
straight to the CLI arrived unseen; landing in the composer lets the user add
words and send it like any attachment. A retried commit returns the same receipt.
The share screen shows progress and any failure reason until the file lands.

Over LAN the socket's send buffer is capped (`SEND_BUFFER_BYTES`) so the blocking
write tracks the wire. With the OS default (megabytes) a slow 5G/VPN uplink
swallowed the whole file at once: the bar hit 100% and then sat waiting.

```mermaid
sequenceDiagram
    participant App as Other app
    participant P as ShareActivity (phone)
    participant G as MobileGate
    participant U as Upload slots
    participant I as MobileShareInbox
    App->>P: ACTION_SEND (content:// uri)
    P->>P: stage copy + sha256, pick session
    P->>P: shareRefusal() — link, protocol, allow-list, size cap
    P->>G: session_share_file_add {sessionId, filename, sizeBytes, sha256}
    G->>U: openShare (session must exist, cap 100 MB)
    U-->>P: {uploadId, maxSliceBytes}
    P->>U: blob slices (uploadId)
    P->>G: session_share_file_commit {uploadId, draft:false}
    G->>U: verify size + sha256
    U->>I: receive(sessionId, filename, bytes)
    I-->>G: {sessionId, path}
    G-->>P: {sessionId, path}
    P->>P: attachToDraft → open the session's chat
```

**Size cap — 100 MB on either link, refused on the phone before a byte leaves.**
That is the desktop's own upload ceiling (`MAX_ATTACHMENT_BYTES`). BLE was once
held to 2 MB for speed; the user chose the bigger file over the shorter wait, so
a 100 MB file over Bluetooth is a ~30-minute transfer by design. Downloads
spool to a part-file on disk as slices land (`AttachmentTransfer`), so a
100 MB file never sits in the phone's memory.

### Chat attach — the send button's second mode

Holding the chat composer's send button switches it between **Send** and
**Attach** (📎), like the voice button's mic/phone modes; the choice is
remembered. In Attach mode, with nothing typed, a tap opens the file picker and
the file rides the same share upload — but the commit carries `draft: false`,
so nothing is sent to the CLI. The returned desktop `path` is inserted into the
composer as `[file] <path>` and goes out with the message. Typed text always
wins: with words in the box the button sends.

```mermaid
flowchart LR
  H[hold send] --> M{mode}
  M -->|Attach, box empty| P[file picker] --> U[share upload] --> C["commit {draft:false}"] --> I["composer += [file] path"]
  M -->|Send, or text typed| S[send message]
```

The desktop's 100 MB check at slot-open is the backstop, not the message. The
share reuses the artifact upload's slot machinery (`mobile-artifact-upload.ts`
on the desktop, `pumpSlices` in `HelmClient`) — only the open/commit pair and
where the committed bytes land differ. A slot opened for a share can never be
finished by an artifact commit, and vice versa.

## Notifications — messages, a reply box, and one switch

Until now the phone buzzed for **events** (a session needs you, finished, went
quiet, wrote an artifact) and stayed silent for the one record type the user can
actually answer: something an agent said. A plain chat record went to the thread
and nowhere else, so between glances the phone looked dead.

```mermaid
graph LR
    HC[HelmClient.onInbound] -->|kind present| AR[AlertRouter.onAlert]
    HC -->|kind absent| CR[ChatRepository<br/>the thread]
    HC -->|kind absent| AM[AlertRouter.onMessage]
    AR & AM --> EN{notifications on?}
    EN -->|no| X[dropped]
    EN -->|yes| NP[AndroidNotifications]
    NP -->|Message only| RB[reply box<br/>RemoteInput]
    RB --> RR[ReplyReceiver] --> RD[ReplyDelivery]
    RD -->|sendChat| HC2[HelmClient]
    HC2 -->|no link| F[thread: Delivery.Failed]
    RD -->|Sent / Failed| AR
```

The outcome goes back through `AlertRouter` — `replySent` / `replyFailed` —
rather than straight to the port, so the router's record of what is on the shade
stays true. A row taken down behind its back would leave it spending a cancel on
a row that had already gone.

A message appears in the thread and can also raise an Android notification, so
it is visible when the app is in the background.

Rows are keyed by session and kind, with artifacts also keyed by artifact id
and answers to a plan by plan id.
Message and Attention rows can coexist; an Idle or Completion row is suppressed
while either is showing. Reposting the same row updates it without cancelling a
different channel, and Android alerts only on its first post. Alert ids start
above the reserved range 1–1,000,001.

The app reports a thread as viewed only while its lifecycle is **RESUMED** and
its window has focus. Incoming alerts for that thread are ignored without
cancelling rows; opening it clears its existing rows. Alerts received before the
notification surface is attached are queued and replayed once. On desktop, an
Idle or Completion alert is also suppressed for five seconds after a chat row
for the same session is delivered to a phone.

Four decisions worth keeping:

- **Only a `Message` carries a reply box.** The other kinds report that something
  happened; a reply box on "a session went idle" invites the user to talk to an
  event. `AlertKind.Message` has no wire value the desktop sends — it is what a
  record with *no* kind means — and `fromWire` still falls back to `Attention`,
  so a future desktop event can never arrive wearing a reply box.
- **A reply that cannot be sent says so, and is not lost.** `sendChat` already
  writes the message into the thread before it calls and settles it as
  `Delivery.Failed` when the link refuses it. So there is no queue here: the
  reply is already recorded where the user will look. What was missing is that
  the user is looking at a *notification*, not the thread — so the row rewrites
  itself to "not sent", keeping its box for a retry.
- **The receiver can reach the link because the process is the link.**
  `HelmPairing` is process-scoped, so a `BroadcastReceiver` talks to the same
  client the UI does. And if there is a notification to reply to, a message
  crossed BLE, which means the foreground service was up. A process killed since
  then takes the link with it — which is the failure path above, and it is tested.
- **One master switch, not one per kind.** Android already gives per-channel
  control in system settings, which is exactly why the channels exist. What the
  OS does not give is a switch one tap from the screen you are already on. It
  lives beside the link badge as a bell, and turning it off **takes down the rows
  already showing** — rows left standing after you silenced them are
  indistinguishable from the setting not working.

Tap-to-open and swipe-to-dismiss were already there: `PendingOpen` parks a tap
until a screen can honour it (surviving a cold start), and `setAutoCancel` makes
the row disappear when it is used.

The setting is a one-byte file under the app's own storage rather than
`SharedPreferences`, so the thing that ships is the thing the tests exercise —
`SharedPreferences` is an unmocked stub on the JVM, and persistence is the whole
point of a toggle. Unreadable or unwritable resolves to **on**: the failure that
cannot be noticed is the silent one.

> The reply text is a **payload**. `ReplyReceiver` logs the session and the
> outcome, never what was typed — [`HelmLog`'s one rule](../android/app/src/main/kotlin/com/potatomotato/helm/log/HelmLog.kt),
> enforced by `NoPayloadInLogsTest`.

**One bundle, and where a tap on it goes.** All session rows share one group with
Helm's own summary (`AlertBundle`). Without it Android bundles them itself, and a
tap on that bundle only launches the app: the chat already open stays. A row, an
expanded row and a heads-up open their own chat. The collapsed bundle opens the
chat with the newest message (the plan, when that is an answer to one), looked up on the shade when the tap arrives,
because Android never says which line was tapped; an older line needs expanding
first. The link, call and ring notifications stay outside the group.

## Logs — always on, exportable without a cable

The phone logs to disk in every build, and the session list carries a `⤓` next
to the link badge that writes those logs to `Downloads/Helm/helm-log.txt`.

This exists because of how the BLE chunk defect was diagnosed: the only run that
mattered happened offsite, where nobody could attach `adb`, and logcat is a ring
the system recycles within minutes. By the time a user can report something, the
evidence is gone.

```mermaid
graph LR
    CALL[HelmLog.v/d/i/w/e] --> FLS[FileLogSink]
    FLS --> LOGCAT[AndroidLogSink → logcat]
    FLS --> CUR[helm.log]
    CUR -->|at 256 KB| PREV[helm.log.1]
    BTN["⤓ on the session list"] --> EXP[LogExport]
    CUR & PREV -->|snapshot, oldest first| EXP
    EXP --> DL[Downloads/Helm/helm-log.txt]
```

Four decisions worth keeping:

- **`FileLogSink` wraps the logcat sink rather than replacing it.** A developer
  with the phone on a cable keeps the stream they already use; the file is an
  addition.
- **Two files, rotated, not one truncated.** The moment the log matters is the
  moment it just got big. Truncating at the cap throws away exactly the history
  that explains what happened. Disk stays bounded at ~512 KB.
- **`debugEnabled` is on in release.** At INFO the chunk defect was invisible —
  the sender logged every chunk as complete. A log that cannot show what went
  over the radio is not worth its storage.
- **The export never touches the link.** The report it serves is "it says Linked
  but nothing arrives", so an export that needed the desktop would be broken in
  precisely the case it exists for.

The filename is fixed, so each export replaces the last one: a Downloads folder
full of `helm-log(4).txt` makes it impossible to say which file is the run under
discussion. [`HelmLog`'s one rule](../android/app/src/main/kotlin/com/potatomotato/helm/log/HelmLog.kt)
matters more now that the file is something a user can mail onward — never log a
secret or a payload, enforced by `NoPayloadInLogsTest` scanning every call site.

## Context fill graph — built from chat replies (v1)

Each session row shows a small token graph of the last 2 hours with the % full under it. The open-session header shows a strip graph of the whole history, with the window limit and amber/red guides. Colours: `Accent` normally, `CacheWarn` above the amber limit, `Danger` above the red limit. The limits are the desktop's, per CLI type ([session-list-previews.md](session-list-previews.md#warning-limits--per-cli-type)): each reply carries `contextAmber`/`contextRed`, and the phone falls back to 75% / 90% of the window for a desktop that sends none.

- **Why reply stats, not a new record:** every chat reply already carries `contextTokens`/`contextWindow` and now the limits. `ContextGraph.fromThread` turns a session's stored thread into its history, so the graph comes from data the phone already keeps.
- **Limit, stated plainly:** a session that has never replied over chat has no graph. The next step would be to send the desktop's persisted `contextHistory` with each session's details.

## Why it is built this way

**Why BLE, and not LAN or a cloud relay.** Battery over range, and it works
where a corporate network does not — no VPN, no shared subnet, no account. A
session finishing on the desk buzzes a phone in your pocket with no cloud, no
APNs and no Firebase in the path. The cost is stated honestly under
*Limitations*: the range genuinely does not cross an office.

LAN now preempts BLE when available; pairing still happens over BLE. See
[mobile-lan-transport.md](mobile-lan-transport.md).

**Why the phone is the peripheral and Helm the central.** This is inverted from
the original design. `@stoprocent/bleno` cannot serve a GATT server on Windows —
it routes `win32` to a USB/HCI binding needing a Zadig/WinUSB driver swap, which
removes the adapter from Windows Bluetooth settings entirely. That is
unacceptable on a user's daily machine, so bleno is banned. `@stoprocent/noble`
uses the real WinRT bindings and works with no driver change, so Helm takes the
central role and the phone advertises. The consequence is that **the phone
cannot initiate**: recovery is always Helm rescanning, with backoff.

**Why app-layer crypto rather than BLE pairing.** BLE's own Just Works pairing
offers no MITM protection, and terminal control is not something to hand to a
transport's weakest mode. But the deeper reason is that trust must **outlive the
transport**: `SecureChannel` rides an abstract `BytePipe`, and a LAN socket is
just another pipe. The LAN transport uses the same security model, and
**pairing stays over BLE regardless**, because physical
proximity is what makes comparing six digits mean anything.

**Why Kotlin and Compose, not React Native or Flutter.** There is no iOS target
and there will not be one. With nothing to share, cross-platform tooling is pure
overhead: a second toolchain, a bridge, and a layer between the app and the
Bluetooth and speech APIs it exists to use.

**Why Helm does not host the APK.** The repo is public, so a GitHub release
asset is a plain HTTPS URL a phone can fetch with no server, no token and no
TTL on this side. Downloading it grants nothing — a fresh install is an unpaired
stranger until SAS pairing completes. The URL always addresses the **running**
Helm's tag, never `latest`, because a `latest` URL renders identically and hands
over an APK from a different release, which version negotiation then refuses:
a support problem that looks like a broken radio.

**Why both sides were written without ever meeting — and survived.** The Kotlin
and TypeScript halves had to agree byte for byte on framing, handshake and the
application envelope, and a mismatch does not fail loudly; it fails as "pairing
just never works". So whichever side was built second was tested against
committed fixture vectors rather than by inspection, read in place from
`tests/fixtures/`. All three layers matched on the first run. **Regenerating any
vector is a wire break**, and a breaking wire change increments `PROTOCOL_MAX`
and adds a row to the version history table in
[mobile-secure-channel.md](mobile-secure-channel.md) in the same commit.

**How session notifications reach the phone.**
The desktop classifies session transitions once, then the mobile notifier sends
the resulting chat record over the active phone link. The phone replaces rows
by session and kind, so a repeated state update does not create another row.

```mermaid
graph LR
    SA[session-alert.ts<br/>what counts as 'something happened'] --> MN[MobileAlertNotifier]
    MN --> MB[MobileChatBridge]
    MB -->|BLE| PH[Phone notification<br/>keyed on session and row kind]
```

`session-alert.ts` defines worthwhile transitions and their notification
classes. The phone keeps one row per session and kind, so repeats update in
place. Idle and Completion are omitted when a Message or Attention row already
tells the user about that session; a short desktop window also omits status
immediately after a delivered chat row.

## Limitations — stated plainly

These are real and current. None of them is a to-do in disguise; each was a
decision or a known gap at the time of writing.

- **Nothing in this app has ever been driven against a real radio.** Both sides
  were built to committed vectors and to unit tests over fakes. The first live
  pairing, the notification look, lock-screen truncation, the cold-start deep
  link and voice quality are all still unjudged.
- **A phone that gave up searching is unreachable until it is re-armed.** After
  15 minutes with no link both radios stand down
  ([mobile-lan-transport.md](mobile-lan-transport.md), *link energy policy*).
  Opening the app, a network appearing, or Retry on the notification starts the
  search again; walking up to a Bluetooth-only desk does not. Losing a LAN link
  also costs a few seconds offline while Bluetooth is found again, because it is
  no longer kept connected as a spare. None of this has been measured or judged
  on a device — the policy is unit-tested, the battery saving is not quantified.
- **Call Helm has not been judged on a device.** Audio routing, screen-off
  survival and Bluetooth switching are framework behaviour the JVM suite cannot
  reach; see [voice-operator.md](voice-operator.md#limitations).
- **The reply box has never been typed into on a phone.** Everything it decides
  is unit-tested through `ReplyDelivery`, but `RemoteInput` extraction, the
  heads-up presentation and the "not sent" rewrite are framework behaviour, and
  the Android suite is JVM-only — there are no instrumentation tests. The one
  path most worth watching is a reply sent while the link is down: it should
  rewrite the row rather than vanish.
- **Four of the six screens have never been photographed.** They are gated
  behind an open session and need a live desktop link. The window-inset fix is
  owned at the theme root and a test fails the build if any screen tries to own
  insets itself, but nobody has *seen* those four.
- **"Waiting for Helm" on the phone is EXPECTED** until the desktop BLE side is
  running. It is not a fault, and it has already cost debugging time.
- **No release has been cut end-to-end with the APK pipeline.** The refuse-to-
  publish gates were exercised directly against real artifacts — a release APK
  accepted, a debug-signed one refused — which is good evidence and is not the
  same thing as one full run.
- **R8 is off.** Roughly 4 MB of the ~9.1 MB APK is Bouncy Castle, which supplies
  X25519 where the platform does not. Shrinking needs keep rules and must be
  retested on hardware, because a stripped crypto class fails as "pairing just
  never works". Deferred on purpose rather than left unnoticed.
- **BLE range does not cross an office.** A meeting room on the far side may be
  out of reach. LAN is available when both devices can reach the same local
  network; this companion does not provide remote access over the internet.
- **The accent green sits close to the active-state green.** `#ccff00` next to
  the mint activity dot was a deliberate call, made with the similarity known.
  It is not a bug to fix.
- **Revocation is a soft gap.** A revoked phone still offers its stored PSK and
  dies on the confirm-MAC rather than being told it was revoked. Recovery is the
  user tapping forget on the phone.
- **Phone-side chat history is in-memory only**, capped at 200 entries. Nobody
  has asked for durability yet.
- **Peripheral-role support is a per-adapter fact.** The desktop adapter was
  measured as `Central=True Peripheral=True`, but it is a generic USB dongle —
  **re-check if Helm moves machines.** (Helm only needs the central role, so this
  matters less than it did before the role flip, but the measurement was taken
  on one dongle and should not be assumed universal.)
- **A mistyped call argument is ignored, not rejected.** The dispatcher drops it
  silently, so a wrong type reads as a setting that had no effect.

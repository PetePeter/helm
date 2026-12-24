# Chat fan-out — ChatBroker, ChatBridge and the mobile chat surface

The chat service and broker provide a transport-neutral path. The mobile bridge
is the active registered provider, and the desktop Chat pane shares its journal.

| Module | Role |
|--------|------|
| `src/session/chat/chat-bridge.ts` | The interface one chat surface implements |
| `src/session/chat/chat-broker.ts` | Unbounded registry, fan-out, inbound routing |
| `src/session/chat/chat-bindings.ts` | Per-provider session bindings and retired-field cleanup |
| `src/mobile/mobile-chat-bridge.ts` | `provider: 'mobile'` — the phone, and the inbound call path |
| `src/mobile/mobile-chat-journal.ts` | The session-lifetime rolling record used by phones and the desktop Chat pane |
| `src/mobile/mobile-envelope.ts` | The records that cross the BLE wire |
| `renderer/components/dock/ChatPane.vue` | Desktop top-level session threads over the shared journal |
| `src/electron/ipc/chat-handlers.ts` | Desktop history/send IPC; target delivery precedes broker fan-out |

```mermaid
graph TB
    DESK[Desktop Chat pane] -->|chat:send| IPC[chat IPC]
    IPC -->|after target delivery succeeds| BROKER
    CLI[AI CLI] -->|chat_send MCP tool| SVC[HelmChatService]
    SVC --> BROKER[ChatBroker<br/>unconditional fan-out]
    BROKER --> MOB[MobileChatBridge<br/>provider: mobile]
    MOB --> LINK[MobileLinkManager] --> PHONE[Paired phone]

    PHONE -->|call record| LINK --> MOB
    MOB -->|"the ONLY route"| GATE[MobileGate] --> MCP[callMcpTool]
```

## Fan-out is unconditional

Every registered bridge receives every outgoing message. Delivery is not
selected based on link state, and each bridge reports its result independently.

One bridge failing never silences another: each send is isolated, and a throw
becomes a `sent: false` row rather than propagating.

### What `chat_send` reports

The phone bridge journals every message before it pushes, and the desktop Chat
pane reads that journal, so its row carries `saved: true` even when no phone took
the live push. `chat_send` folds the rows into `{ sent, deliveredTo, notDelivered }`:
`sent` is true when ANY surface has the reply, desktop Chat included
(`deliveredTo: ['desktop chat (saved)']`), and `notDelivered` names the surfaces
that did not take it live (`mobile: No phone is linked`). Reporting a journaled
reply as not-sent made agents tell the user a delivered reply had failed.

The registry is **unbounded**. A new surface uses one `register()` call and an
interface implementation; the broker, service and MCP tools stay
transport-neutral. `chat_send` is the sole MCP reply tool and routes through
the chat service to every registered surface.

The desktop pane is also a broker source. `chat:send` delivers to the target
session first; only a successful delivery is sent through `ChatBroker` with
`source: 'desktop'` and a stable `desktop:` origin id. The phone and journal
keep the original text and origin id.

## chatBindings — where a session lives on each surface

`SessionInfo.topicId` was a provider-specific session address. Persisted
bindings now use `chatBindings`, a map keyed by provider.

Two rules, both learned the hard way:

1. **Forward compatible.** An unrecognised provider key survives a load/save
   round-trip untouched. An older Helm must not silently delete a newer one's
   binding — that is exactly how fleet lost `machineId`.
2. **One source of truth per provider.** Retired address fields are discarded
   on load. `chat-bindings.ts` owns that cleanup. Per invariant 6,
   `chatBindings` is in
   `serializeSession`'s allow-list; the regression test is
   `tests/chat-bindings.test.ts`.

Mobile deliberately has **no** binding — a phone addresses a session by its id.

## Inbound

The phone's inbound path is a **security boundary**: every
record a phone sends is a `call`, and every call goes through
`MobileGate.handle`. A chat reply from the phone is a `session_send_text` call —
gated, rate-limited and audited like any other — not a privileged side channel.
There is no second gate and no other route from `MobileChatBridge` to a tool. If
no gate is wired the bridge **denies**; a missing boundary never becomes an open
one.

Anything that is not a well-formed `call` from a **registered** machine is
dropped silently — answering would tell a stranger their bytes were understood.
`MobileDeviceStore.getByMachineId` is the bridge between the link manager (keyed
on `machineId`) and the gate (keyed on the local `MobileDevice` record id).

### Phone call interruption report

When TTS is cut off during a voice call, the next non-empty user message can
carry one optional top-level `interruption` object on the same `call` record:

```json
{
  "interruption": {
    "text": "The complete active reply",
    "characterOffset": 24,
    "queuedReplies": ["A reply that never started"]
  }
}
```

`text` is the active utterance, `characterOffset` is the UTF-16 start index of
the latest TTS text range (omitted if the engine gave no ranges), and
`queuedReplies` preserves every dropped line in order. The field is appended
after `params`; its nested keys are emitted as `text`, optional
`characterOffset`, then `queuedReplies`. It is omitted entirely on ordinary
messages, so existing bytes stay unchanged. Older desktops ignore this unknown
additive field and still dispatch the original `params.text`.

For a current desktop, `MobileChatBridge` turns it into plain text before the
user's words and makes one normal `MobileGate` call. It lists only complete
sentences under **Heard**, labels the cut sentence and nearby word as a hint,
and lists the remaining text plus all queued replies under **Not heard**. If
the offset is absent or unusable, it says position unknown and lists the full
active reply as not heard. `journalPhoneReply` records only the user's original
words, not the report. The report does not create a second message or a second
delivery. Both codec suites cover the optional fields in the committed
cross-language call vector.

## The mobile wire records

`src/mobile/mobile-envelope.ts` defines the UTF-8 JSON records carried inside a
`SecureChannel` message. Key order is fixed and optional keys are omitted rather
than emitted as null, so two encoders in two languages produce identical bytes.

| Record | Direction | Purpose |
|--------|-----------|---------|
| `call` | phone → Helm | A tool invocation. The only inbound kind. |
| `result` | Helm → phone | The gate's return value for one call id. |
| `error` | Helm → phone | JSON-RPC-shaped failure; deny messages stay uniform. |
| `chat` | Helm → phone | An unsolicited agent message for a session — or, with `kind`, an alert. Messages carry the journal `seq`; alerts never do. Replayed journal records add `replay: true`; a phone's own echoed reply adds `originId` (see below). Optionally carries an attachment's ids (see below). |
| `lan` | Helm → phone | Where this desktop can be dialled; see [mobile-lan-transport.md](mobile-lan-transport.md). |
| `changes` | Helm → phone | A feed moved — `{kind, seq}`, no data. The phone fetches what changed with an ordinary gated call. See **Session change feed** below. |

Decoding never throws — a malformed record is dropped and logged.

### Session change feed

The phone mirrors the session list, and it used to do that by calling
`session_list` every two seconds while the list was on screen — the whole list,
every time, to notice one dot turning green. That poll is gone. The list is now
kept current the way CouchDB's `_changes` feed works: **one update channel that
says something moved, plus a retrieval call that returns only what did.**

```mermaid
sequenceDiagram
    participant P as Phone (HelmClient)
    participant B as MobileChatBridge
    participant F as SessionChangeFeed
    participant S as SessionManager

    P->>B: call session_list {since: 0}
    B->>P: result {epoch, seq: 12, full: true, sessions: [all]}
    Note over B: phone is now OWED one notice past seq 12
    S->>F: session:updated (a dot turned green)
    F->>B: moved (seq 13)
    B->>P: changes {kind: sessions, seq: 13}
    Note over B: owed nothing more until the phone fetches
    S->>F: session:updated ×20
    Note over B,P: silence
    P->>B: call session_list {since: 12, epoch}
    B->>P: result {seq: 33, full: false, sessions: [changed rows], removed: []}
```

- **`SessionChangeFeed`** (`src/session/session-change-feed.ts`) gives every
  session add / update / remove the next number in one sequence and remembers,
  per session, the number it last changed at. Closed sessions leave a tombstone.
  It records *that* a session changed, never what — rows are built by the same
  code `session_list` always used.
- **Retrieval** is `session_list` itself with an optional `since` (and the
  `epoch` a previous reply returned). With `since` the reply is
  `{epoch, seq, full, sessions, removed}`; without it, the plain array every
  other caller expects. Same tool, same allow-list entry, same gate.
- **In memory, deliberately.** Chat is history, so its journal is persisted;
  sessions are state, and the list is always there to be read again. A restart
  starts a new `epoch`, and a cursor from another epoch — or one older than a
  tombstone the feed has dropped — is answered with the whole list and
  `full: true`.
- **One notice per fetch.** A delta fetch the gate allowed arms the phone for
  exactly one `changes` record. After it is sent the bridge says nothing more to
  that phone until it fetches again, so a phone in a pocket costs one small
  record however busy the desktop gets. Two notices to one phone are at least a
  second apart, so a flickering dot cannot become a stream.
- **Every profile has its own feed**, and the bridge follows it from the moment
  the profile is added until it is removed (`followSessionFeed`), no restart
  needed. The alert, artifact, User Tasks and factory notifiers do the same
  through `ProfileBindings` (`src/mobile/profile-bindings.ts`).
- **A notice carries no data**, only `kind` and `seq`. What the phone learns
  still comes through a gated call, so a device whose allow-list excludes
  `session_list` is never armed and never told.
- **The phone fetches only while a screen showing sessions is visible**
  (`HelmClient.watchSessions`). A notice that arrives otherwise marks the list
  stale, and it is fetched when the screen next appears.

What still refreshes on its own schedule: a row's git branch and a keep-warm
window expiring are not session events, so they update with the next change to
that row, or the next whole fetch.

A row's `scheduled` flag (the 🕒, same rule as the desktop row — see
`src/session/scheduled-task-indicator.ts`) is not a session event either, so
the feed follows the scheduler too: on each task event it diffs the set of
scheduled sessions and moves only the rows whose flag flipped.

`kind` names the feed. `userTasks`, `factories` and `planChat` ([plan-chat.md](plan-chat.md#following-along))
use the same record as a plain nudge: they are not armed by a fetch, and `seq` only counts. Protocol 5 marks the feature — see
[mobile-secure-channel.md](mobile-secure-channel.md).

### `planId` — a session's answer to a plan

A `chat` record with `planId` is a session's answer to what the user wrote to that plan. It is an
ordinary message in every other way: journaled, replayed, one notification. `planId` is the last key
and is omitted when absent. See [plan-chat.md](plan-chat.md#the-answer-is-also-a-chat-message).

### `kind` — the field that splits a message from an alert

A `chat` record carrying the optional `kind` (`attention` / `completion` /
`idle`) is **not** something an agent said. It is Helm reporting an event, and
the phone routes it to a notification and puts **nothing** in the thread.

That split is the whole point. A reported event rendered as an agent bubble would
grow a conversation on the phone that the desktop never had, and the drift would
be invisible from the desktop side — nobody would ever file it.

`kind` is additive and omitted when absent, so every committed vector still
encodes byte-identically and **no vector was regenerated** — the same precedent
as `SessionSummary.activityLevel`. It is emitted last, after the other optional
keys, because key order is part of the format. Routing happens once, at decode,
in `HelmClient.onInbound`.

`seq` followed the same precedent when the journal arrived (emitted after
`sizeBytes`, no vector regenerated). It is the one field that turns a message
into something a phone can be *reminded of* — see below. Two more keys rode the
same precedent, emitted after `seq`: `originId` and `replay`, both omitted when
absent.

- **`originId`** marks a record as a PHONE'S OWN message, echoed into the journal
  (below) — the value is the phone's `session_send_text` call id, prefixed with
  its machineId so two phones that number their calls alike can never drop each
  other's echoes.
- **`replay: true`** means "file this without a notification". It is stamped on
  records streamed from the journal during catch-up, and on live records with an
  `originId`: the user's own words are no news to them (below).

## The journal — why a phone never misses a message

Live fan-out answers "was it sent?", never "was it received". A phone out of
range, or an app whose process died with its in-memory threads, may miss a live
message. The journal provides catch-up when the phone reconnects.

So every **message** the mobile bridge fans out is appended to ONE global
journal (`mobile-chat-journal.json`, under the user config dir) before anyone is
told, and the wire record gains its `seq`. The mobile bridge is therefore
**always available** to the broker — whether or not a phone is linked right
now — so a message sent while every phone is offline is still journaled (the
live push reports not-sent honestly). The desktop Chat pane reads the same
journal for every top-level session. The journal keeps **delivered**
entries too, because a fresh APK install is *designed* to refetch its history.
Retention is the session's lifetime, not an age: entries survive until their
session is permanently gone — purged from the recycle bin (expiry, Forget,
Empty) or closed without ever being recoverable — with a hard 100,000-entry
ceiling as the only runaway guard.

Each phone keeps just its own cursor — the seq of the last message it holds,
saved beside the threads it counts. On every link up the phone reports it
via a second reserved in-gate meta-method, `__chat_cursor__` (the
`__mobile_tools__` precedent: answered in the gate, never dispatched, so a
disabled device cannot pull the journal), and Helm streams everything after
that seq over the same link, oldest first. The phone reports the cursor on its
link-up hook AND from its session-watching pass (`refreshStaleSessions`, which
runs every two seconds while a session screen is visible and sends nothing when
there is nothing to say) whenever the current link has
not heard it — a relink that comes up without the hook firing (observed after a
failed handshake retry) still catches up within one pass instead of leaving the
threads empty for the process lifetime. One global sequence means the hub
tracks nothing per phone — a fourth paired phone needs no new hub state.

"Has this link heard it" is owned by the HANDSHAKE, not the transport: the
link-up hook clears the phone's reported-flag every time a SecureChannel is
established, because the link-LOST hook it used to rely on fires only when the
transport itself changes. A channel re-made over a transport that never went
down — a desktop restart, a re-handshake after a stumble — otherwise left the
flag standing, and that reconnect came back with permanently empty threads.
Re-reporting costs nothing: Helm replays from the same seq and the phone
dedupes. The report also goes STALE after five minutes — a replay streamed
over BLE can outrun a link that drops mid-stream, and the desktop, having
answered once, never sends the rest; saying the cursor again on a later pass
heals that hole without waiting for a reconnect.

The cursor persists ONLY together with the threads: `ChatStore` writes one
snapshot (threads capped at 200 rows each, cursor, recent own-echo ids) to
`chat-threads.json` in app-private storage, atomically and coalesced. A cursor
saved alone would describe history the restarted process no longer holds and
talk Helm out of the replay it needs; saved with its threads it only claims
what the restart gets back, so a restart shows the chats at once and Helm
replays just the gap. No file (fresh install, wiped data) or an unreadable one
is a cold start: cursor zero, full journal. Threads of sessions the desktop no
longer lists are pruned on each session-list sync.

```mermaid
graph LR
    A[App start] --> B{chat-threads.json?}
    B -- yes --> C[Restore threads + cursor N]
    B -- no / corrupt --> D[Cursor 0]
    C --> E[__chat_cursor__ N → gap replay]
    D --> F[__chat_cursor__ 0 → full journal]
```

**Journal epoch.** The desktop journal can be recreated from nothing (a wiped
config dir, an unreadable file) and then numbers from 1 again — while every
phone's cursor still sits at the old high number and drops each new live record
as a duplicate. So the journal carries an `epoch` (a UUID minted with it,
persisted beside `nextSeq`; a file saved before epochs gets one on load), and
the `__chat_cursor__` answer is `{ ok, epoch, latestSeq }`. The phone saves the
epoch per desktop beside its cursor and resets that cursor to zero — then
reports again, for a full replay — when the epoch differs from the saved one,
or, with none saved yet, when its cursor is above `latestSeq`. A superseded
epoch's row seqs are forgotten so a reused number is not mistaken for a held
row. One epoch per desktop journal; the answer sends it as `<epoch>:<profileId>`
of the asking device. The numbering is global across profiles, so a device moved
to another profile holds a cursor past history it was never allowed to see —
the changed answer resets it the same way, and the replay fills that profile's
threads. A reset forgets row seqs, so switching back may show duplicates.

```mermaid
graph LR
    R[__chat_cursor__ N] --> A{answer epoch = saved?}
    A -- yes --> K[keep cursor]
    A -- none saved --> L{N > latestSeq?}
    L -- no --> K2[adopt epoch, keep cursor]
    L -- yes --> Z[adopt epoch, cursor 0]
    A -- different --> Z2[adopt epoch, cursor 0, drop row seqs]
    Z --> RR[__chat_cursor__ 0 → full journal]
    Z2 --> RR
```

Two deliberate edges:

- **A refused send stops the stream.** The phone reports its cursor again on the
  next link up and takes the remainder then; the re-request *is* the retry
  story, so none is attempted inline.
- **The phone dedupes by seq — and FILLS by it.** Messages fanned out live
  while the cursor was in flight can race the replay; the cursor is the only
  order both sends share. A live record above the cursor advances it; a
  record at or below it can only be a duplicate — UNLESS it is stamped
  `replay: true`, which means it is the gap itself: the cursor jumped over it
  while the request was in flight, and dropping it there loses the hole until
  the app restarts. So a replayed record below the cursor files into its
  thread in seq order (deduped by seq, cursor untouched). A record with no
  `seq` (an older hub) updates nothing — catch-up degrades to live-only
  rather than advancing past history nobody held.

### Phone-origin echoes

The journal would otherwise hold only half of every conversation: the agent's
messages. So when the gate ACCEPTS a phone's `session_send_text` call, the
bridge appends an echo to the journal — `journalPhoneReply` — stamped with
`originId` (`<machineId>:<callId>`). It live-fans that journal entry, including
its `seq`, to every other enabled, online device in the sender's profile. The
sender gets only the tool result and drops its own echo by `originId`; offline
devices receive it on catch-up. A reply the gate denies, or one naming a
session that no longer exists, is answered but journaled as nothing.

The phone that sent it recognises its own words on replay and drops the echo —
after the cursor advanced, so the history it now holds is never re-requested.
`HelmClient` registers the originId the moment a send is *carried* (an unsent
call claims nothing), keeping a bounded recent-sends set; `ChatRepository`
compares against it. Other phones' echoes land in the thread as phone-side
messages (`fromPhone`), because an originId names a phone and rendering it as an
agent bubble would fabricate a speaker the desktop never had.

### No buzz on catch-up

Everything in a replay is old news the phone *asked* to be given, so the bridge
stamps replayed records with `replay: true` and the
phone's `AlertRouter` files them silently. The message still reaches the thread
and still marks unread; only the notification is suppressed. A hub old enough to
never send the key degrades to today's behaviour: a backlog replays and buzzes,
which is annoying but honest.

### No buzz for the user's own words

A record with an `originId` is something the user said: at the desktop (typed or
spoken), in a broadcast, or on another phone. It belongs in the thread but is no
news, so the bridge sends it live with `replay: true` as well, which keeps phones
that are already installed quiet. It also does not count as the "recent chat
message" that holds back a completion alert. Newer apps check `originId`
themselves, for the notification and for the unread count; an older app still
counts such a message as unread.

One accepted edge: after the journal was recreated or the phone moved to another
profile, an own message that arrives before the phone's cursor reset is filed at
once and can come again with the full replay, so it shows twice on that phone.

Alerts are **not** journaled. They are only true while they happen; the table
below is unchanged for them.

## Attachments — one file, two ways to name it

`chat_send` takes a `filePath`. The paired phone has no server in the middle —
BLE or LAN direct is the pipe — and a desktop path reaches it as a string
naming another machine's filesystem. The phone needs an **id it can ask for**.

So `ChatBroker.send` takes Helm's own copy of the file **once**, before fan-out,
through the injected `ChatAttachmentRegistrar`
(`src/session/chat/chat-attachment-registrar.ts`), and puts the ids on the
message beside the path:

```mermaid
graph LR
    CS["chat_send(filePath)"] --> CB[ChatBroker]
    CB -->|registers once| AA[Artifact attachment<br/>'Chat files' artifact]
    CB --> MB[Mobile bridge<br/>uses attachmentId]
    MB -.->|tap to pull| SAD[session_artifact_download<br/>offset/length slices]
    SAD --> AA
```

Each bridge takes the half it can carry — the same rule that already lets a
text-only bridge skip `filePath`. Registration is once per **send**, not once per
bridge: doing it per bridge would store one photo twice and give two surfaces
different ids for one file. A failure to take the copy is logged and dropped; a
message that lost its file still beats no message.

**Why artifact attachments and not a new store.** They are already per-session,
already capped at 100MB, already pruned with the session, and already reachable
from a phone through the allow-listed `session_artifact_*` family. A second
store would have duplicated all four and given the user two places to look. All
of a session's chat files sit under **one** artifact (`Chat files`), so a chatty
afternoon does not bury the session's real reports.

**Slices.** A frame carries just under 1MiB and a photo is measured in
megabytes, so `session_artifact_download` takes optional `offset`/`length` and
answers `{ offset, total, eof }` for an attachment. The phone asks in ~1MB
slices over LAN and 93KiB over BLE — the Bluetooth message cap is 256KiB, so the
size is chosen from whichever transport owns the link at the moment of the ask —
and keeps **four asks in flight**, because a
measured round trip on this link costs far more than the bytes in it. Answers
may therefore arrive out of order; they are held until the gap ahead of them
closes, and only a **whole** file is ever saved. A duplicate, or an answer to an
attempt already abandoned, is dropped. A retry resumes from what arrived.

There is no such thing as an *unsliced* attachment download: `length` defaults
to one slice budget, so an ask without an offset answers the FIRST slice and
nothing more. A caller that saves that answer as the file writes a truncated,
plausible-looking one. That is why the phone runs every attachment fetch —
chat tile or artifact-screen row — through the one driver
(`data/AttachmentPulls.kt` over `AttachmentTransfer`); the second
implementation it replaced was producing corrupt images.

Fetching is always a **tap**, never automatic: a thread of photos fetching
themselves would hold the link for minutes.

The first measurement of this path is worth keeping: 754KB took ~15s, and the
cause was not base64 (a flat +33%) but round trips — 64KiB slices, strictly
serial, with the phone's then-two-second `session_list` poll landing between every one of them.
Slice size and pipelining are second-order; **round trips are the cost**.

That measurement is why the reply is now **binary**. A download answers with a
marker byte, a small JSON header and the RAW bytes — see `encodeBlobResult` in
`src/mobile/mobile-envelope.ts` — so nothing is base64'd and the 1MiB frame
carries a 1MB slice. A 10MB file went from 111 round trips to ~11. The marker is
never `{`, so a reader tells a blob from a JSON record by its first byte; the
record is Helm→phone **only**, and `decodeRecord` refuses one, so the inbound
surface is unchanged and every phone call is still a JSON `call` through
MobileGate. This was a wire break, carried by protocol 3.

Measured on the first build that shipped it: **9.9MB over LAN in 2–3 seconds**,
against a baseline of 754KB in ~15s. Roughly 3–5 MB/s where it had been ~50KB/s.
The bytes were never the problem.

### Compressed answers and the idle deadline

A big JSON answer (a `plan_summary` board with many open plans) used to miss the
phone's 10 s request deadline over BLE. Two fixes, neither a wire break:

- **Opt-in gzip.** A phone call may carry `compress: true` (last key). The
  bridge remembers the flag of each phone's NEWEST call; while it is on, every
  record it sends that phone — answers, pushed chat, journal replay — goes out
  as `GZIP_MARKER` (0xb2) + gzip of the whole JSON record (`encodeCompressed`)
  when it is ≥512 bytes and actually shrinks. Blobs are exempt (file bytes are
  usually compressed already). An older phone never sets the flag and gets
  plain JSON. A dropped link (any app update/reinstall) forgets the flag, so
  the reconnecting build gets plain JSON until its own first call says
  otherwise; an older desktop ignores the flag. Helm→phone only; `decodeRecord` refuses the marker inbound. The phone
  caps inflation at 16 MiB and accepts only a JSON record inside.
- **Idle deadline.** The phone's deadline fails a call only after 10 s in which
  the link delivered *no bytes at all*. Every BLE chunk / LAN read re-arms it
  (`HelmLink.onInboundProgress`), so an answer still streaming in is never
  failed as silent. Chunks are encrypted, so any inbound traffic counts.

`session_artifact_attachment_delete` bins one file without binning the artifact.

## Alerts — the phone's notification path

```mermaid
graph LR
    SM[SessionManager<br/>session:updated] -->|activity leaves active (turn ended)| MAN[MobileAlertNotifier]
    NM[NotificationManager<br/>notify_user · flash_attention] --> MAN
    SA[session-alert.ts<br/>shared transition filter] -.-> MAN
    MAN -->|chat record with a kind| MCB[MobileChatBridge.sendAlert]
    MCB -->|BLE| PH[Phone<br/>AlertRouter → 3 channels]
```

`src/session/session-alert.ts` states **once** what counts as "something
happened": an active (`implementing` / `planning`) → non-active transition, and
which of the three classes the new state belongs to. The mobile notifier uses
this shared filter before sending a chat record to the phone.

Per-transport notification preferences remain an open config-surface question.

What the mobile path deliberately does **not** do:

| Not done | Why |
|----------|-----|
| Deduplication | The phone keys its notification on the session id, so repeated alerts from one session replace into one row. |
| Journaling / retry | An alert is only true when it happens, so it is in no journal and is replayed by nothing — a queue would deliver "needs input" about something that finished an hour ago. Catch-up (above) is for **messages** only. |
| Preferences | See above. |

**Cross-language contract:** `tests/fixtures/mobile-envelope-vectors.json` pins
the exact bytes for both directions plus the payloads a conformant decoder must
refuse. P-0743 (Kotlin) asserts against that file. Regenerate it **only** for an
intentional wire change:

```bash
npx tsx scripts/generate-mobile-envelope-vectors.ts
```

Regenerating is a wire break.

## Context badge — how full a session is

A reply's bubble on the phone carries a muted badge: `ctx 60.1k · 30%`. It
answers "is this session about to run out of context?" without opening the
desktop.

```mermaid
graph LR
    API[API tool loop<br/>server usage] -->|usage| S
    CLI[CLI session<br/>chat_send] --> S[HelmChatService<br/>usageBadge]
    T[cliTranscriptPath<br/>from CLI hooks] -->|readTranscriptUsage| S
    C[cli-types.yaml<br/>contextWindow] -->|window fallback| S
    S -->|ChatTurnUsage| B[ChatBroker] --> P[phone badge]
```

- **Why the transcript.** An API tool's loop sees the server's `usage`; a CLI in
  a PTY reports nothing. Its own JSONL log does, and hooks already tell Helm
  where that log is — so `src/session/transcript-usage.ts` reads the last usage
  from the file's tail when the session sends a chat message. `session_info` and
  `session_get` use the same resolver, so known transcript counts and their
  window fallback match the phone badge. `session_list` and the session feed
  omit it to avoid a transcript read for every row.
- **Per CLI.** Claude stamps `usage` on every reply (fresh + cached prompt +
  output). Codex emits `token_count` with the last request's size *and* the
  model window. Copilot writes its context size only at `session.shutdown`, so
  it gets no badge rather than a stale one.
- **Percent needs a window.** Taken from the transcript when it names one
  (Codex), else from the CLI type's optional `contextWindow` (tokens). With
  neither, the badge is the count alone.
- **No hooks, no badge.** The transcript path arrives only through
  [CLI hooks](cli-hooks.md). A read that fails for any reason drops the badge,
  never the message.

On the wire this is `contextTokens` plus optional trailing `contextWindow`,
`contextAmber` and `contextRed` (the per-CLI warning limits, see
[session-list-previews.md](session-list-previews.md#warning-limits--per-cli-type))
on the chat record; `toolCalls` stays API-only.

## Deleting messages

Deleting a bubble on the phone is no longer only local. The phone calls the
reserved `__chat_delete__` method with `{ sessionId, items: [{ seq } | { originId }] }`.
A phone's own sends carry no seq, so they are named by the originId they were
journaled with. The gate licenses the call like `__chat_cursor__`; the bridge
does the work:

```mermaid
graph LR
    P[Phone: multi / range select → Delete] -->|__chat_delete__| G[MobileGate<br/>reserved, rate-limited]
    G --> B[MobileChatBridge.deleteMessages]
    B -->|remove| J[(Journal)]
    B -->|"kind: deleted, deletes: seq<br/>(journaled → offline phones catch up)"| S[Every phone + desktop chat pane]
    B -->|onMessagesDeleted| H[ApiSessionHost → drop turns from model history]
```

Each removed entry becomes a `kind: 'deleted'` tombstone carrying `deletes: <seq>`.
It is journaled, so it takes its own seq and a phone that was offline applies it
on catch-up. Unknown items are skipped: the phone has already removed its
bubble, so a lost message is not an error. Items are resolved only within the
named session, so one session can never delete another's message.

# Voice operator — "Call Helm"

A phone-call-style voice conversation with Helm from the Android app. A call
is a mode of a chat: the composer's round voice button, set to 📞, rings that
session and the composer turns into the call's controls. Talk; Helm says "on it"
and later speaks the result. Built for driving: it runs through the car's
Bluetooth, the handset or the speaker, and survives the screen turning off.

It is full duplex like a phone call, not a walkie-talkie: the mic stays open
while Helm speaks, and talking over Helm stops it.

This page covers the phone half (P-0834, P-0835), the desktop's
[operator session](#the-operator-session--helm) (P-0833) and
[desktop voice](#desktop-voice) (P-0836). With no operator
configured, any session's chat can be called.

## Shape

```mermaid
graph LR
    subgraph Phone
        UI[ChatScreen<br/>CallPanel in the composer] -- intents --> SVC[VoiceCallService<br/>FGS: microphone]
        SVC --> CC[CallController<br/>pure state machine]
        CC --> STT[CallMic<br/>VoskCallMic]
        CC --> TTS[TtsEngine<br/>AndroidTtsEngine]
        SVC -- sendChat --> CL[HelmClient]
        CL --> CR[ChatRepository<br/>target thread]
        CR -- CallFeed --> CC
        SVC -- call StateFlow --> UI
    end
    CL -- session_send_text<br/>gated --> Helm[Helm desktop<br/>target session]
    Helm -- chat records --> CR
```

No new wire surface: an utterance is the same gated `session_send_text` a typed
chat message is, and a reply is whatever lands in the target's chat thread. The
call is drawn inside that thread's chat, so the transcript **is** the thread and
the call and the chat can never disagree.

## Who is called

The session whose chat the call was started from — its composer's 📞, the 📞
on its control sheet, or (for the operator) the 📞 on the Helm home tab. One
call at a time: while a call is live, other chats' phone buttons go dark.

## The composer's voice button

One round button with two remembered modes, either 🎙 or 📞:

- 🎙 **hold** to dictate into the draft; **slide up** while holding to switch mode.
- 📞 **tap** to call this session; **hold** to switch mode.

While a call with the session is live, `CallPanel` replaces the composer:
status, what was heard, Handset / Speaker / Bluetooth, the three-state mic
control, and Hang up. Leaving the chat does not hang up — like a phone app; the
notification can.

The mic control cycles through **Open → Muted → PTT**. In PTT mode the mic is
muted until a talk key is held; releasing it mutes the mic again. The release
is the send: a pause while the key is held sends nothing, and on release
everything heard (finalised chunks plus words not yet finalised) goes as one
message. There are two
talk keys: the panel's **Hold to talk** button, and the ThinkPhone Red Key, which
Android delivers as `KEY_SEARCH` and `MainActivity` consumes only during a live
PTT call.

Both work only while Helm is on screen. Catching the Red Key from the background
needs an accessibility service, and Play Protect refuses to install a sideloaded
APK that declares one ("App blocked to protect your device") — which would block
every release APK, so Helm declares none.

## The Helm home tab

The operator is the FIRST entry of the phone's home dropdown — **Helm**, then
Sessions, Plans, Contexts (`HomeTab`; Sessions stays the default). The Helm tab
is `ui/operator/OperatorSection.kt` — status dot, last reply (tap → the full
thread), 📞 Call — with the operator's chat thread below
it, the same `ChatScreen` a session's Chat tab uses. Seeing it there counts as
reading it (unread clears). The operator session is filtered OUT of the Sessions
list (`withoutOperator`), so it is shown in one place only.

```mermaid
graph TD
    S[session list + chat threads] --> Q["operatorSummary()"]
    Q -->|operator present| On["On: name · activity dot · last reply"]
    Q -->|none| Off["Off: 'enable it in desktop Settings > Operator'"]
    On -->|tap| Chat[operator chat thread]
    On --> Call[📞 → call in the operator chat below]
    On --> Thread[operator chat below the section]
```

The last reply is the newest non-phone row of the operator's thread — the same
journal the chat screen reads. The 📞 appears only when an operator exists and
no call is live; any session is still callable from its own chat. The phone matches the literal string
`"operator"` (`CallTarget.kt`), so that value is a wire contract.

## The operator session — "Helm"

One locked session named **Helm** that the phone and desktop Chat pane talk to.
It answers questions about Helm state and general questions (including web
searches and page fetches)
itself; for work, it is a router: it passes an instruction to the right work
session, acknowledges at once, and speaks a short summary when the reply comes
back. It never edits files, runs commands, reads repo code or restarts Helm —
coding stays in the sessions that own it. The phone and desktop Chat pane read
and write the same journaled conversation.

**It manages Helm itself.** Every other Helm MCP tool is open to it: schedules
(a "remind me" is a `scheduler_create` direct task with `targetSession:"caller"`),
plans, contexts, sequences, artifacts, and sessions — it may `session_create` a
session for work nothing fits, hand it over, and `session_close` it when done
(never one it did not create, unless asked).

**Its own memories and tasks.** It ALWAYS lives in `<config>/operator`,
registered as the **Helm Operator** project (`ensureOperatorHome`); there is no
working-dir setting, because a repo dir put its memories and task plans in that
repo's project. An operator found anywhere else (restored from an older build)
is demoted and a fresh one spawned at home. It may READ every
project's memories — `MemoryManager.canReadAll`, wired to `role === 'operator'` —
but writes stay fenced to its own project: reading is never owning, enforced in
`owns()`, not in the prompt.

```mermaid
graph LR
    V[Phone / desktop<br/>voice or chat] -- session_send_text<br/>gated --> OP[Helm operator<br/>role=operator, locked]
    OP -- session_send_text<br/>expectsResponse=true --> W[Work session]
    W -- HELM_MSG reply --> OP
    OP -- chat_send<br/>1–2 spoken sentences --> V
    subgraph Main process
        CFG[Settings → Operator<br/>enabled · cliType · workingDir] --> OSM[OperatorSessionManager.ensure]
        OSM -- spawn once --> SPAWN[spawnConfiguredSession<br/>+ operator guide]
    end
    SPAWN --> OP
```

- **Singleton.** `OperatorSessionManager.ensure()` (`src/session/operator-session-manager.ts`)
  runs at startup, after `restoreSessions`, and on every settings save. It
  keeps exactly one `role: 'operator'` session: a persisted one is reused (the
  renderer's auto-resume brings it back on the same `cliSessionName`), a
  missing one is spawned through `spawnConfiguredSession`. Duplicates keep the
  oldest and have their role cleared — demoted, never closed. Lock and the
  name "Helm" are re-asserted on every ensure.
- **Off means demoted.** Disabling the setting clears the operator's role, so
  the phone stops routing to it; the session itself stays open until you close
  it (force, since it stays locked).
- **Restart.** A force-restart (`helm_restart` with `resume:false`) skips the
  operator: its lock is by design, so it neither blocks the restart nor gets
  closed, and it resumes next launch.
- **Settings.** `settings.yaml → operator: { enabled, cliType, workingDir, compactEveryMinutes }`,
  edited in Settings → 🎙 Operator. `cliType` is a dropdown of your own CLI
  types — ids are per-machine UUIDs, so there is no shipped default and
  nothing spawns until one is chosen. Changing `cliType` takes effect at once
  (and on restart): the operator on the old type is demoted and unlocked, not
  closed, and a fresh operator spawns on the new type.
- **Persistence.** `SessionInfo.role` is in `serializeSession`'s allow-list
  (invariant 6), in the renderer's session-refresh allow-list, and in
  `session_list`/`session_get` summaries. An unknown role drops on load.
- **Rules.** `src/mcp/guides/operator-guide.ts` is delivered as the initial
  prompt. There are three modes (P-0838):

  ```mermaid
  flowchart LR
      Q[User asks] --> K{Kind?}
      K -->|Helm state| A[Read-only lookups:<br/>plan_* · sequence_* · session_* · context_*<br/>scheduler_list · memory_* · skill_list<br/>directory_list · project_list · tool_list] --> R[chat_send answer]
      K -->|general| G[Own knowledge + web search] --> R
      K -->|work| W[session_send_text to owning session]
  ```

  The only writes are `chat_send` and `session_send_text`. It never edits
  files, runs commands, reads repo code, mutates Helm state, or spawns or
  closes sessions. It asks back when the target is ambiguous, and it keeps a
  speakable style (no markdown, paths or UUIDs). CLI types come from the
  existing `tool_list`, so no new tool was needed.
  **Rule changes need a fresh prompt:** the guide is the operator's initial
  prompt, so a running operator only picks up edits after it is respawned or
  cleared. The idle self-clear below re-sends it every time.
- **User rules (P-0842).** Settings → Operator has a **Rules** section. It
  lists the built-in hard rules read-only and has a "Your rules" box.

  ```mermaid
  flowchart LR
      OR[OPERATOR_RULES<br/>operator-guide.ts] --> G[buildOperatorGuide rules]
      OR --> TAB[OperatorTab.vue<br/>read-only list]
      TAB -->|Save| CFG[settings.yaml<br/>operator.rules]
      CFG --> G
      G --> SP[spawn: initial prompt]
      G --> HC[self-clear context]
  ```

  - **The built-ins remain.** User rules are appended as a `[user_rules]`
    section (one `rule_N` per non-blank line), ranked as the highest priority.
    They can narrow the operator or grant it more. The built-in `[rules]` are
    still sent every time, and blank rules add no section.
  - **One source.** The tab imports `OPERATOR_RULES` from the guide module, so
    the list shown is exactly the text the operator receives.
  - Both deliveries read the rules from config at that moment, so an edit
    applies from the next spawn or clear. Saving goes through the existing
    `config:setOperatorConfig` channel; there is no new IPC.
- **Idle self-clear (P-0839).** The operator lives for days, so its context
  would grow without bound. It is *cleared*, not compacted: a compaction summary
  must name a goal, so a finished one got re-summarised into every later
  handover and the operator kept chasing work that was long done. A clear plus
  the guide carries nothing over; durable facts belong in memories and task
  plans. Handover summaries stay for sessions whose context actually fills up. Every `compactEveryMinutes` (default 60; 0 = off)
  the manager checks it:

  ```mermaid
  flowchart TD
      T[Tick] --> B{Busy?<br/>dot active · implementing ·<br/>handover pending · open relay}
      B -->|yes| R[Retry in 30 min]
      B -->|no| S{Settling after<br/>a self-clear?}
      S -->|yes| RB[Baseline = lastOutputAt] --> N[Next tick in interval]
      S -->|no| A{lastOutputAt > baseline?}
      A -->|no| N
      A -->|yes| C[session_clear path<br/>context = operator guide] --> R
  ```

  - It reuses `clearSession` with a context, so [handover.md](handover.md)'s
    delivery and terminal lock apply unchanged. The context says "you are Helm,
    the operator, no relays are open" and then repeats the full guide.
  - **Why a settle step.** The clear's output, and the operator's answer to
    the guide, move `lastOutputAt` too. The first idle check afterwards
    rebaselines, so that echo never counts as activity. Otherwise an untouched
    operator would clear every hour forever. The cost: activity in that same
    window is picked up an interval later. Rebaselining on `handover-delivered`
    was rejected: the operator's reply to the handover comes *after* delivery,
    so it would count as activity and bring back the hourly loop.
  - **In-flight safety.** A tick awaits the clear. A generation counter,
    bumped on every timer clear, stops a tick that outlived a
    dispose/disable/interval change from rescheduling.
  - **Open relays.** An operator send with `expectsResponse` (seen on the
    message-flight sink) opens a relay. The recipient's next message to the
    operator closes it. Clearing mid-relay would lose what the reply is for.
    A relay stops blocking after 2 h, so a reply that never comes cannot pin the
    context forever.
  - The baseline is in memory. After a restart, the first idle tick clears
    once if the operator has any output at all.
- **Launch race.** Main can spawn the operator before the renderer's
  auto-resume runs; `pty:spawn` treats a resume of an already-live PTY as an
  attach, not a second process.

## The call state machine — `CallController`

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Idle: start (user's call): ask Telecom, "Connecting…"
    Idle --> Listening: Telecom took the call / answered ring (mic opens once)
    Idle --> Ended: Telecom refused (Busy / Unavailable) / hang up while connecting
    Listening --> Listening: non-empty final (stitched into the turn; turn hold armed)
    Listening --> Sending: turn hold (1s past the last final) or mute (barge-in report rides on this call)
    Sending --> Listening: carried
    Sending --> Speaking: send failed (spoken error)
    Listening --> Speaking: reply arrives, user not mid-turn (mic stays open)
    Speaking --> Speaking: next queued reply
    Speaking --> Listening: queue empty
    Speaking --> Listening: barge-in (2+ words; snapshot active range + dropped queue)
    Listening --> Ended: hang up / mic failure
    Speaking --> Ended: hang up
```

Why each rule exists:

- **One open mic.** `CallMic` is a single stream from pick-up to hang-up. The
  old per-utterance `SpeechRecognizer` restarted on every pause, grabbed audio
  focus on each restart (which churned the Bluetooth headset's call link) and
  could not listen while Helm spoke.
- **A pause is not "send".** Vosk closes a final on every short pause; the
  user has not finished. `TurnStitcher` joins finals into one turn, writing
  each pause of 300ms+ inline (`[pause 0.8s]`) so the agent can tell
  hesitation from separate thoughts. The turn is sent once the user has been
  quiet 1s past the last final (~1.5s in total, since Vosk already waited out
  its endpoint); any partial before then keeps it open. Muting sends what was
  already heard. The same concept as Timbre's P-1172, not shared code.
- **Never talk over the user.** A reply that arrives mid-turn (words heard, or
  a turn not yet sent) is queued and spoken once the turn is sent.
- **Silence is never sent.** Empty or whitespace finals are dropped.
- **Heard, instantly.** Each send plays a short ack tone on the call route.
  TTS runs at 1.15×. `call sending` / `call target replied` /
  `text to speech speaking` / `call barge-in` log lines give the per-turn trace.
- **Barge-in.** Helm speaks with the mic open; a partial of 2+ words stops it,
  drops what was queued, and what the user says is sent. One stray word while
  speaking is taken as residual echo and ignored — echo removal itself is the
  recorder's job (below).
- **What the caller heard.** A sent final after barge-in carries the interrupted
  reply, the TTS character offset and every dropped queued reply on that same
  phone `call` record. The desktop prepends a plain-text report to the user's
  words before making the ordinary gated `session_send_text`, so the operator
  and a picked session receive it in one ordered message. The report marks only
  complete sentences as heard; it labels the cut sentence and nearby word as a
  hint, then lists the remaining reply and queued replies as not heard. If a
  new reply is interrupted before the final is sent, only the latest interruption
  is reported. TTS range callbacks can run ahead of audible buffered audio, so the offset is
  preserved without a guessed safety margin. If ranges are unavailable, the
  report says position unknown and treats the full active reply as not heard.
  A short echo partial, an empty final, a normally completed reply, or a final
  that was not carried produces no report.
- **Replies queue in order**, including ones that arrive mid-send.
- **Mute is the phone's own microphone mute** (`MicSwitch` →
  `AudioManager.isMicrophoneMute`), not an app flag. The Mute button, a car
  screen and the system call UI all flip that one switch, so they cannot
  disagree. Telecom reports a change through the legacy
  `onCallAudioStateChanged` callback or Android 14+'s mute callback; the call
  re-reads the switch (`syncMute`), which is why a repeated or stale report
  can never flip it. Nothing is sent while muted, a muted user never interrupts,
  and the switch is handed back as it was found when the call ends. A headset
  that mutes inside itself tells the phone nothing: Helm just hears silence.
- **On a phone, every call is a system call** (`CallLine` → `HelmCalls` → `HelmTelecom`). A call the user
  starts is placed with Telecom first and opens the mic only once Telecom has
  created it; a refusal (`CallRefusal.Busy` — another call is up — or
  `Unavailable`) ends it before any audio is taken, with a toast saying why.
  Telecom only says "no", also for an account it never took, so `telecomRefusal`
  says "another call" only when there is one.
  There is no call outside Telecom, so the car's mute and hang-up always reach it.
  The one exception is a device without phone hardware, next section.
- **Send failures are spoken** ("That did not send.") and the call keeps going.
- **A mic that cannot run** (no recorder, no model) ends the call with an error.

## Calls without phone hardware — `DirectCalls`

A Wi-Fi tablet must be able to call too, but Android's Telecom ignores the phone
account of a device that is not voice capable (seen on Android 10), and refuses
every call after that. There, and only there, Helm holds the call itself.

- **Chosen by the device, never by a refusal** (`HelmCalls`, `callsUseTelecom`),
  once per app run. Voice capable: always Telecom. Not voice capable: Telecom only
  if Android 13+ confirms that it registered Helm's account. A phone's real "busy"
  can therefore never become a call the car cannot reach.
- **What `DirectCalls` does in Telecom's place:** one call at a time; the ring
  notification with its 30 s limit, Answer and Decline; audio focus; the route.
  Another app's call (the audio mode is not normal) is `Busy`, a refused focus
  `Unavailable`, also when a ring is answered: then the ring is over and no
  microphone opens.
- **Route** (`TabletCallAudio`): Bluetooth, then a wired headset, then the speaker;
  a headset connected mid-call takes the call. The earpiece is never offered: some
  tablets report one they do not have, and the call would be silent.
- **Losing the audio focus for good ends the call.** A passing loss (another app's
  ring) does not.
- **A lost link ends the call** once it has been down for 30 s. Only here; on a
  phone a call outlives a lost link, and a failed send is spoken.
- **Everything is given back in `end()`**, whichever way the call ends.
- **Not there:** headset and car buttons do not answer, mute or hang up. They
  reach a call through Telecom.

## The call mic — `VoskCallMic`

One `AudioRecord` as `VOICE_COMMUNICATION` (so the platform's call echo
canceller applies; `AcousticEchoCanceler` and `NoiseSuppressor` are enabled
when present), 16 kHz mono in 100 ms frames, fed to an offline
[Vosk](https://alphacephei.com/vosk/) recogniser. Partials drive barge-in;
finals are utterances. Nothing leaves the phone but the recognised text.

**The model** is `vosk-model-small-en-us-0.15` (~40 MB zip, English only). It
is not checked in: the Gradle `voskModel` task downloads it once into
`android/app/build/vosk/` and unpacks it into generated assets with a `uuid`
file; on first call it is unpacked to `filesDir` (`StorageService.unpack`) and
loaded once per process. The dictation mic (🎙) still uses the platform
recogniser — it is per-utterance by nature.

`CallFeed` turns the target thread into events: rows present at call start are
history and never read out; each new agent row is a reply; each own row that
settles `Failed` is one spoken failure.

## Audio — `VoiceCallService`

A foreground service of type `microphone` (manifest:
`FOREGROUND_SERVICE_MICROPHONE`, `MODIFY_AUDIO_SETTINGS`). For the call's
lifetime it:

- sets `AudioManager.MODE_IN_COMMUNICATION` and restores the previous mode on end
  (only if the call actually began — a service that never began touches nothing);
- requests no audio focus of its own: on a phone every call is a Telecom call, Telecom
  holds the call focus for it, and a second request for the same call is always
  refused. A GSM call taking over ends ours through Telecom
  (`HelmConnection.onDisconnect`). Without phone hardware `DirectCalls` holds focus and route;
- requests routes through its self-managed Telecom `Connection` (legacy route
  API through Android 13, call endpoints on Android 14+), and marks only the
  route Telecom confirms as active. The recorder and voice share that route;
- speaks TTS as `USAGE_VOICE_COMMUNICATION`, so replies follow the call route.

The call screen offers the routes Telecom reports as available. Its route
selection follows Telecom's confirmed current route, so a rejected request does
not make the UI claim the audio moved. Call controls have a 64 dp minimum height
for reliable taps while moving.

The notification carries a **Hang up** action. The call is not sticky: a killed
call is never restarted behind the user's back.

## Desktop voice

Hold a gamepad button bound to `voice-talk` (or press **Ctrl+Shift+Space**,
press again to send) and talk; the words go to the operator and its reply is
spoken through the speakers. It uses the app's existing local speech tools, so
there is one STT/TTS stack.

```mermaid
sequenceDiagram
    participant R as Renderer<br/>useVoiceCall
    participant M as Main<br/>VoiceService
    participant OP as Operator "Helm"
    participant P as Phone
    R->>M: voice:transcribe(clip)
    M->>M: OpenWhisprTranscriber (src/voice)
    M-->>R: text
    R->>M: voice:ask(text)
    M->>OP: deliverPromptSequenceToSession
    M->>P: recordDesktopTurn (journal + live push)
    OP->>M: chat_send (ChatBroker fan-out)
    M-->>P: MobileChatBridge
    M-->>R: DesktopVoiceBridge → voice:operatorReply
    R->>M: voice:speak(text)
    M-->>R: OGG/Opus bytes (PiperTts)
```

- **Shared modules.** `openwhispr-transcriber.ts`, `piper-tts.ts` and `ffmpeg.ts`
  live in `src/voice/` and provide the local speech tools. Piper keeps its
  OGG/Opus output — Chromium plays it natively.
- **Configuration.** The tool paths live in the top-level `voice` settings
  section and are edited in Settings → Voice. `CapabilityDetector.getVoiceTools()`
  checks them; a missing tool is a clear error, and nothing is spawned.
- **Config boundary.** The recorded clip, its transcript and the synthesized
  OGG live in the app-data temp dir and are deleted on success and failure.
- **Replies.** The operator answers with `chat_send`, as for the phone.
  `DesktopVoiceBridge` is one more ChatBroker surface, so the desktop hears
  exactly what the phone receives; it declines every non-operator session.
- **One conversation.** The user's desktop words are journaled
  (`originId: desktop:<uuid>`) and pushed live to linked phones, so the phone
  thread shows both sides.
- **Call window.** The first talk opens the call; while it is open each
  reply is spoken once, strictly in arrival order. After **Hang up** replies
  are still listed but not spoken — the phone may be the one talking.
- **Gating.** Talk and Call refuse (with a message) while no operator exists.

### The sidebar "Helm" section

The desktop twin of the phone's first tab (`OperatorSummary.kt`):
`OperatorSection.vue` is pinned above the session list and fed by the pure
`operatorSummary()` (`renderer/operator-summary.ts`) — the operator's activity
dot (`state-colors.ts`), its last reply (seeded at startup from the chat
journal via `voice:lastOperatorReply`, so it survives a restart), **Call / Hang up**, and while a call is
open the live phase and transcript (it replaced the floating call panel — one
UI). Clicking the title opens the operator's pane. With no operator it
reads "Enable in Settings > Operator". `buildSessionGroups` drops the operator
(`withoutOperator`), so it is never listed twice — the same rule as the phone.
Instead it is the pinned first gamepad nav item (`buildFlatNavList` →
`type: 'operator'`), so the D-pad and stick reach it like any session card
(Invariant 1: the gamepad reaches everything). Starting a call from any binding
restores/activates/reveals the Sessions pane, so the Hang up button is always
on screen.

### The desktop Chat pane

The old `OperatorChat.vue` overlay inside the terminal has been removed. The
standalone **Chat** dock pane (`Ctrl+Shift+J`) lists sessions, including Helm,
and reads their shared chat journal. Select Helm in the list to open its thread;
the sidebar's Helm section remains the place to see operator status and control
the voice call. See [chat-tab.md](chat-tab.md) for the pane, send path, and
origin labels.

The pane uses `chat:history` and the journal's `chat:entry` feed. Desktop sends
go through `chat:send`: target delivery must succeed before `ChatBroker` fans
the turn out to linked phones. Operator replies use the normal `chat_send` broker
path and return to the same journal; voice-call controls remain separate from
the chat composer.

`spawnConfiguredSession` gives Helm its `role` and `locked` fields during
`addSession`, so it stays out of the ordinary session list while remaining
available in the Chat pane's session list.

### Hands-free call

**Call** (or a gamepad button bound to `voice-call`, a toggle) keeps the mic
open and lets a voice-activity gate cut it into turns; hold-to-talk still works
outside a hands-free call.

```mermaid
stateDiagram-v2
    [*] --> listening: Call (mic.open + listen)
    listening --> listening: Vad 'end' (quiet ≥ 800ms after ≥ 250ms speech, or 30s cap) — fresh recording, segment transcribed into the turn
    listening --> listening: Vad 'discard' (blip / 30s silence) — drop, fresh recording
    listening --> listening: 1.5s quiet past the last speech — stitched turn → voice:ask
    listening --> speaking: operator reply, user not mid-turn (mic.take — paused)
    speaking --> listening: clip played + 300ms (fresh recording)
    listening --> [*]: Hang up (mic.close)
    speaking --> [*]: Hang up
```

- **Turns, not segments.** Each segment is transcribed as soon as it ends,
  behind a fresh recording, so the text is ready when the pause runs out. A
  `TurnStitcher` (`renderer/voice/turn-stitcher.ts`) joins them with inline
  `[pause Xs]` markers; the turn is asked once the voice has been quiet 1.5s.
  A reply that arrives mid-turn waits until the turn is sent instead of
  pausing the mic mid-sentence. Rolling overlapped windows were not needed:
  segments already cut on the VAD's quiet edges.
- **Vad** (`renderer/voice/vad.ts`) is pure: fed one RMS energy per 20ms frame
  with its time, it emits `start` / `end` / `discard` (blips shorter than the
  minimum speech length). No WebAudio in its tests.
- **Mic** (`createBrowserMic`, `browser-audio.ts`): one stream for the call, an
  `AnalyserNode` meter, and a fresh `MediaRecorder` per turn. A turn's clip
  runs from when listening resumed, so the speech onset is never clipped.
- **Bounded.** A turn is cut at 30s (forced `end`); a recording that held no
  speech for 30s, or only a blip, is `discard`ed — dropped, and a fresh one starts.
- **Race-safe.** A hang-up (or a second `voice-call` press) while the mic is
  still opening cancels the call; the mic is closed as soon as it opens. A
  generation counter makes late transcribe/playback work from an ended call inert.
- **No echo.** The mic asks for browser echo cancellation, noise suppression
  and AGC; recording and meter are paused while Piper speaks and resume 300ms
  after it ends; words spoken over a reply are dropped. A failed or repeated
  `open()` releases the stream and audio context. Empty transcripts send
  nothing. No new main-process code — the same `voice:*` IPC.

## The "Call operator" shortcut — a hardware key

The app publishes one static launcher shortcut, `call_operator` (`res/xml/shortcuts.xml`), so a hardware key can call the operator without opening the app first. Long-pressing the Helm icon shows it too.

```mermaid
flowchart LR
    K[Key / shortcut] --> CO[CallOperatorActivity<br/>KeyPress.gate: lock screen]
    CO -->|OperatorKey.request| HH[HelmHome]
    HH --> D{OperatorKeyAction.decide}
    D -->|no call| Dial[dial operator]
    D -->|any call live| Hang[hang up]
    D -->|no operator| Toast[operator off]
```

- **No target in the intent.** The entry is exported, so it only says "operator"; the id is resolved from the live session list. It can never dial an arbitrary session.
- **Toggle.** A press during any call — the operator's or another session's — hangs it up; otherwise it rings the operator.
- **Locked phone** (`KeyPress.gate`, decided in `CallOperatorActivity` before Helm comes up):
  - a live call is hung up;
  - within 10 min of a call ending or the screen going off, it rings over the lock screen (the phone was just in use);
  - otherwise the system unlock prompt comes first — a pocket press never dials.
  Both moments are in memory (`OperatorKey`); a killed process forgets them and falls back to the unlock prompt. The over-lock pass is read in-process, never from an intent extra, since `MainActivity` is exported.
- **Once per press.** The press is parked in `OperatorKey` and consumed once, so a rotation never redials.
- **Cold start waits, bounded.** The operator is not listed until the link is up, so a press stays parked (consumed only when acted on — cold-start compositions are torn down) for up to 10 s, then reports the operator off instead of dialling late.
- The microphone grant goes through the same `rememberDialer()` as every call button.

**"Helm - Operator" launcher entry.** Key-mapping UIs that can only pick an app (Motorola's "Choose app") get a second launcher entry: `CallOperatorActivity`, an invisible activity in its own task. A launcher launch into a running Helm only brings the task forward and delivers no intent, so this entry parks the press in `OperatorKey` itself and then brings Helm up. The shortcut targets it too.

**Motorola AI / Red key** (edge 70, MyKey 2.x). Pick "Helm - Operator" under Choose app. Or map the shortcut itself over ADB (record the old value first):

```
adb shell settings get system tap_app_quick_single
adb shell "settings put system tap_app_quick_single 'intent:#Intent;action=com.motorola.mykey.action.SHORTCUT;launchFlags=0x10000000;S.shortcut_package_name=com.potatomotato.helm;S.shortcut_id=call_operator;end'"
```

The id `call_operator` is a contract with that mapping — do not rename it.

## Speaker or earpiece — the proximity sensor

During a call the proximity sensor picks the route (`proximityRoute`): at the
face the earpiece, away from it the speaker. Bluetooth or a wired headset is
never switched away from. A route picked by hand on the call screen is a manual
override: its chip turns from green (automatic) to blue, and it sticks at the
face and when Bluetooth connects (`wantedRoute`). Tapping the blue chip again
hands the route back to automatic. A mic mode picked on screen sticks too: the
talk key only drives a push-to-talk call.

A call the talk key started, left muted (or push-to-talk released) with nothing being read hangs up
after 5 minutes with the cue (`CallState.idle`); an open mic never times out. Face down on a stand reads as "at the
face", so that call stays on the earpiece.

## The AI Key as a walkie-talkie — `PttKey`

With the Motorola AI Key's push-to-talk option on (`ptt_enable=1`), Motorola's
MyKey broadcasts `android.intent.action.PTT.down` / `PTT.up`. The broadcasts
are implicit, which Android never delivers to a manifest receiver, so
`PttKeyReceiver` is registered for the process's lifetime (`HelmApp`), not the
link service's: Android can restart the process without the service. A press in a cold process knows no target yet (no session list), so
it only brings Helm forward to link; the next press calls.

```mermaid
flowchart LR
    D[PTT.down] -->|live call| H[mic open]
    D -->|no call, lock gate allows| S[push-to-talk call to open session, else operator + cue]
    U[PTT.up] --> M[mic muted; replies read aloud]
```

- A press while Helm is reading a reply stops it, like talking over it does;
  the next words carry the interruption.
- A release always goes through, even before the call connects: a press that
  ends while the call is still being placed leaves the mic muted.
- On Android 17 MyKey sends down+up a few ms apart on press, and again on
  release. `MyKeyPairDecoder` rebuilds the one hold from their arrival times,
  which `PttKeyArrivals` takes on the receiver's own thread: opening Helm keeps
  the main thread busy for longer than the 200 ms that tells a pair.
- The broadcasts carry no sender permission, so any app could fake one. A fake
  can only call the session the user has open (else the operator), and the
  call opens with an audible cue.
- Locked, the operator key's rule applies (`KeyPress.gate`): a phone used in
  the last 10 minutes calls over the lock screen; otherwise Helm says
  "Please unlock the phone before continuing" and the press does nothing.
- Only an app on screen may start the microphone, so a press is parked
  (`voice/ParkedPress.kt`) and brings Helm forward on the target's chat;
  `MainActivity` starts the call. If Android still refuses the microphone, the
  call is refused, never a crash.
- Android blocks that start once Helm has been in the background for some
  seconds (logcat: `Background activity launch blocked!`, `BAL_BLOCK`), and does
  not tell the app. A press still parked after 0.6 s therefore posts one
  heads-up row, "Tap to talk to Helm" (`notify/PttPrompt.kt`); more presses
  reuse it. With the screen off or locked, its full-screen intent opens Helm
  without a tap where Android grants that. With notifications off, Helm says
  "Open Helm to talk" instead.
- Optional: the settings menu row "Open Helm with the talk key" leads to
  Android's "Display over other apps" page. With it allowed, Android lets the
  press bring Helm up itself (`BAL_ALLOW_SAW_PERMISSION`). Helm never asks for it.
- A parked press does not wait: opening Helm any other way starts its call only
  within 3 s, a tap on the row within 15 s, and the row leaves with it (also when
  Helm opens or a call starts). Later, Helm just opens.
- A call opened from the row starts muted unless the key is surely held: one
  `PTT.down` with no `PTT.up` yet. A pair is no proof, because press and release
  send the same one, and with no call a pair more than 10 s after the first
  counts as a new press (a lost release must not block the key). The key's state
  goes with the call's start, so the mic is not even open for a moment on a
  tablet, whose direct line answers at once. Two limits, accepted:
  - A key that sends pairs, really held while the row is tapped, also starts
    muted: let go and press again to talk.
  - If a release was lost and a new press more than 10 s later is still held
    while the row is tapped, its release opens the mic, until the next press and
    release. The broadcasts are the same as for a late release.
- A blocked start still hands its intent to a living `MainActivity`, which gets it
  at the next opening (`BAL_BLOCK` with `result code=3`). So the row gets a new
  ticket and the start's ticket is dead from then on.
- `MainActivity` is exported, so the press's own intents carry a one-shot random
  ticket and no target. Without the right ticket an intent only opens Helm.
- The target is what HelmHome last showed; with Helm never opened since the
  process started, there is no target and a press does nothing.

## Ring me — a session calls the user

"Hey operator, call me when P-0850 finishes or has blocking questions." Calls
were phone-initiated only; `ring_user` is the one reverse path.

```mermaid
sequenceDiagram
  participant U as User (phone)
  participant O as Operator
  participant W as Work session
  U->>O: "call me when X"
  O->>O: memory_create "[RING-ME] X"
  O->>W: session_send_text "tell me when X"
  Note over O: /compact → SessionStart re-lists [RING-ME] memories
  W->>O: X happened (text or artifact id)
  O->>U: ring_user {reason} → chat kind:"ring"
  U->>O: Answer → ordinary Call Helm to the operator
  O->>O: memory_delete the watch
```

- **Any session.** `ring_user` rings as the calling session: the phone shows its
  name as caller ID and Answer opens a Call Helm straight to it. The flow above is
  the operator's "call me when X"; a work session the user asked directly just
  rings when X is met. A work session may still hand the operator what to say
  (`session_send_text`, or an artifact id) and let it make the call.
- **Watches are plain memories**, tldr prefixed `[RING-ME]` (`RING_ME_PREFIX`,
  `context-injector.ts`). No new store: SessionStart fires after every
  compaction, and for the operator it lists those tldrs with the instruction to
  check them.
- **Wire:** the existing alert push with `kind: "ring"` (`MobileChatBridge.sendRing`).
  A phone that predates it degrades to an ordinary notification.
- **Phone:** `notify/IncomingRing.kt` — high-importance CALL notification with a
  full-screen intent and the default ringtone, 30 s timeout. Answer opens the
  app and starts `VoiceCallService` (a visible activity may start the mic FGS;
  a background broadcast may not). Answering on a locked phone shows the app
  over the lock screen and turns the screen on (`MainActivity.showOverLockScreen`),
  so the call starts without an unlock; the pass is dropped in `onStop`, so only
  the answered call ever sits over the keyguard. Because `MainActivity` is
  exported, Accept carries a one-shot `RingTicket` minted with the ring; an accept
  intent without the live ticket (another app's) only opens the thread. Decline just stops ringing;
  nothing is reported back.
- **A real incoming call.** The ring is an Android Telecom call
  (`telecom/HelmTelecom.kt`, a self-managed PhoneAccount + `HelmConnectionService`),
  so car Bluetooth call screens, steering-wheel and headset buttons can answer,
  decline and mute it. Self-managed calls draw their own UI, so the ring
  notification is its incoming UI; Answer from anywhere runs the same
  MainActivity accept path. The system call ends with ours and times out with
  the notification (30 s, missed). A ring Telecom refuses (a phone call is up,
  no permission) does not ring: it lands as an ordinary alert, and being
  unanswered it still gets Helm's one retry. A ring answered without the microphone
  permission opens the thread and ends the call (`answerRing`): no call service
  starts then, and a call left up would make every later one "busy". A tablet
  without phone hardware rings through `DirectCalls`, with the same notification.
- **Opens speaking.** Within a breath of Answer the phone says "Hi, it's Helm.
  I have a message about <reason>. Is now a good time?" (`RingGreeting`, spoken
  via `CallController.start(opening)` with the mic already open). The user's
  spoken yes / no / "call me back in N" reaches the operator, whose guide says
  how to honour each — a call-back is a once scheduler self-timer.
- **One retry per session.** The phone reports only ANSWERED (`__ring_answered__`
  with `{ sessionId }`, in-gate; an older phone names none and ends every chain).
  No answer inside 45 s — declined, timed out, phone off — and Helm rings once
  more 10 min later (`src/session/ring-retry.ts`). Each session keeps its own chain, so one
  session's ring never cancels another's retry. Each miss leaves a note in
  the ringing session's chat: the first says when Helm will call back (~HH:MM), the
  second says there are no more retries. In memory: a restart drops a pending retry.
- **Ear sensor.** For the whole call, on any route, a proximity wake lock
  darkens the screen while the sensor is covered — at the ear, or face down
  on a stand to save battery. Lifting it wakes the screen. Released when the call ends.
- **Fails legibly** when no phone takes the ring; the caller falls back to
  `chat_send`.

## Sessions the operator starts report back to it

A session created by the operator gets `reportsTo = <operator id>` (persisted).
Every SessionStart — so also after each compaction — tells it that it works for
the operator and must send progress, results and questions there with
`session_send_text`, not to the user. The user taking it over clears the field:
a phone message to it (seen by the prompt hook), or typing into its terminal.
From then on it is an ordinary session and answers the user.

## Call transfer — `call_transfer`

A live call can be handed from the session holding it to another, so the user
speaks with a work session directly and can be passed on again (or back).

```mermaid
sequenceDiagram
  participant U as Phone (call with A)
  participant A as Session A
  participant B as Session B
  A->>U: call_transfer {B} → chat kind:"transfer", fromSessionId A
  U->>U: live call target == A? retarget to B
  U->>U: speak "Now talking to B."
  U->>B: next utterance → sendChat(B)
```

- **Only the holder moves it.** The desktop cannot see which session the phone
  is talking to, so the phone checks: a transfer whose `fromSessionId` is not
  the live call's target is ignored (`VoiceCallService.transfer`).
- **Nothing drops.** Mic, the Telecom call and route stay; only the send target and
  the reply feed change. The new feed baselines on the thread as it stands, so
  the new session's history is never read out.
- **Wire:** the alert push with `kind: "transfer"`, `sessionId` = the session
  taking the call, plus `fromSessionId` (emitted last). A phone that predates it
  shows an ordinary notification; the call stays where it was.

## Operator tasks — asks it follows through

"Check ABC and get it done later", "check EF too", "build G": each is an ask the
operator must keep chasing across compactions. A task is an ordinary plan in the
operator's own project carrying a `task` block — `builderSessionId`,
`watchPlanId`, `waitingOn` — set with `plan_update`. **Why a plan:** plans already
persist, render on both boards and complete with notes; a task differs only in
being a follow-up in flight, which its project and block say.

**Helm opens the task, not the model.** The operator's prompt asked it to open a
task and timer on every hand-off, and it forgot, above all after compaction.
So for the operator only, `session_create` and `session_send_text` take
`task` when the hand-off needs following up: a short title (Helm opens the plan)
or the P-id of an open task (Helm reuses it). A one-off note takes no task and
is not tracked. Helm records `builderSessionId` and starts a 2-hour safety-net
check timer unless one already runs (`src/session/operator-delegation.ts`); its
prompt names the session to probe. When every plan a timer watches is completed,
the scheduler cancels it (`plan:completed` in `ScheduledTaskManager`), so no
timer outlives its task.

**Checks follow the builder's news, not a clock** (`OperatorTaskWatcher`).
Polling woke the operator every 30 minutes with nothing to do. Now:

```mermaid
graph LR
    B[builder turn ends<br/>activity leaves active] -->|run check now| O[operator:<br/>check task P-x: probe session]
    R[builder session removed<br/>or gone at startup] -->|delete timer,<br/>waitingOn: gone| X[no prompt]
    C[user cancels the timer] -->|task.checks = off| N[never re-armed]
```

A cancelled check stays cancelled: `trackOperatorTask` skips a task whose
`checks` is `"off"`, so a later hand-off for it cannot quietly bring the timer back.
The result echoes `taskId`. `session_create` from the operator also requires
`initialPrompt`, because a session opened without its work sits idle. Both are
checked before anything spawns or sends, and each refusal names what is missing.

Three more guards back this up. A built-in PreToolUse deny stops the operator
reading, running or changing code; Glob and the web stay open (see
[cli-hooks.md](cli-hooks.md#enforcement-g2--pretooluse-denies)). And every
SessionStart re-injects `OPERATOR_MANTRA` first, because the full guide arrives
only at spawn.

The check timer is an ordinary scheduler row (`targetSession:"caller"`) whose
`planIds` include the task, so "next check" is derived (`nextCheckAt` in
`src/session/operator-tasks.ts`) and never stored twice. `plan_summary` rows
carry the task block plus the builder's name and next check, so the phone and PC
cards need no full record. After every compaction SessionStart re-lists the
operator's open tasks.

**On the PC** the Plans pane shows an "Operator tasks" button while the operator
runs (found via its session's working dir, not the renameable project name). A
task card replaces its description with 👷 builder (click: go to the session),
📋 watched plan (click: open it in its own canvas), ⏰ next check, and ⏳
waiting-on. "no timer" is shown deliberately: a task nobody will check is a
dropped ask.

**On the phone** the Helm home tab's operator row has a **Tasks** link that opens
the operator session's Plans tab — its project's plans are its tasks. A task row
adds 👷 builder (tap: its chat), 📋 watched plan (tap: its detail, via the
`watchPlanUuid` the summary resolves), ⏰ next check and ⏳ waiting-on. Everything
rides `plan_summary`, so the phone never asks for full records.

```mermaid
sequenceDiagram
    participant U as User
    participant O as Operator
    participant S as Builder session
    U->>O: build G
    O->>S: session_send_text (task) or session_create (task, initialPrompt)
    Note over O: Helm opens the task plan + interval timer
    loop every check
        O->>S: check progress, update waitingOn
    end
    S-->>O: done
    O->>O: plan_complete (Helm cancels the timer)
    O->>U: ring_user (if asked)
```

## Limitations

- Desktop voice: the transcript holds only this run's lines (the phone
  keeps history); no barge-in — a reply waits for your turn to end, but once
  speaking it cannot be talked over. The VAD threshold is a fixed energy level, not calibrated.
  Not yet judged live (needs a restart + a real call).

- Not yet judged on a device: routing, screen-off survival, BT switching and
  hang-up from the notification need the manual adb check in P-0834's
  acceptance criteria.
- The small Vosk model is less accurate than Google's recogniser; a larger
  model (~128 MB more) is the upgrade path.
- Barge-in quality depends on the phone's echo canceller; on speaker, a loud
  reply can still leak two words and cut itself off.

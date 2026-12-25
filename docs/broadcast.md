# Broadcast: one notice to all root sessions

The user types one notice, on the desktop or a paired phone, and every root session gets it.
Nobody has to answer.

## Sending one from the desktop

1. Press the megaphone at the right end of the Sort row in the Sessions pane.
2. Type the notice. The window says how many sessions get it, **Show names** lists them, and the
   line below counts who is skipped and why.
3. Press **Send to N**, or Ctrl+Enter. Enter is a new line, Esc closes. With a gamepad the D-pad moves
   between the text and the buttons, A presses, B closes.

The window then says who got it, who sees it after the current turn, and names any session it did not
reach. If it reached nobody, the text stays so you can try again. Closing the window does not stop a send:
open it again to see how it stands. In Chat the notice carries a **Broadcast** tag.

Drag the bottom right corner to resize the window; the text box takes the extra room. It never grows past the
Helm window, and the buttons stay in view while a long list of names scrolls. The size is not remembered: it
opens at 1040 x 680 each time, or smaller when the Helm window is.

The state is in `renderer/composables/useBroadcast.ts`, the words are in `renderer/broadcast-view.ts` and
the window is `renderer/components/modals/BroadcastModal.vue`. While a delivery is `sending` it asks again
every 2 seconds with the same request id. A new id for the same notice is made only once it is final:
until then sending the same text again reuses its id, even with another notice sent in between. A send
that ends while the window is closed is shown the next time it opens. When no session was left to send
to, the text stays, as when every session `failed`. A skip reason without a word counts as "other".

## Who gets it

`chooseBroadcastRecipients` (`src/session/broadcast-recipients.ts`) is the only place that decides.
The preview, the count, the send and the last check before the text is written all use it.

Recipients are factory managers and individual sessions (in no factory, or attached ad hoc to
one), in every project of the user profile. Everything else is skipped for the first reason that
fits, in this order:

| Reason | Session |
|--------|---------|
| `remotePeer` | A row that shows a fleet peer's session |
| `operator` | The Helm operator |
| `helper` | A factory helper |
| `factoryMember` | Any factory role except the factory manager: sequence manager, worker, reviewer, custom roles |
| `childSession` | Started by another session that is still open, or a subagent |
| `frozen` | Frozen by the user or auto-freeze |
| `notRunning` | No live PTY |
| `notAiChat` | Input is not known to be an AI chat |
| `cliExited` | The CLI quit and left its shell behind |
| `notReady` | No proof that the CLI is live: still starting, failed to launch, killed, or its screen could not be read |
| `atPrompt` | It is asking the user something: a startup prompt, or an approval or choice in the middle of work |

- **Child sessions.** A session another one creates carries `createdBySessionId`. It becomes a root
  once that parent is gone. A session started by the Operator is a root, since the Operator itself
  gets nothing.
- **`notAiChat` is an allow-list.** Only CLI types that resolve to Claude, Codex or Copilot, and API
  tools, pass. In a shell the notice would run as a command; in ComfyUI it would be an image prompt.
  An AI CLI Helm does not recognise is skipped until its provider is set in Settings.
- **`notReady` needs positive proof.** Every PTY is a shell with the CLI typed into it, so a CLI that
  never started, or was killed, leaves a shell that would run the notice. A CLI counts as live only
  while it holds bracketed paste on and the operating system shows a process under the shell
  (`src/session/process-parents.ts`, one snapshot of about 1.5 s shared by sends that start together).
  The snapshot is taken again before each write, so what remains is a CLI that dies within it. API
  tools have no shell and need no proof, but the session and its CLI type must both say it is one: the
  type can be edited while a session runs, and a mismatch is `notAiChat`. Normal messages are not affected.
- **A failed snapshot is "unknown", never "no sessions".** On a busy PC the process list can time out. It is
  tried once more (5 s, then 3 s), and then the preview or the send fails with `Helm could not check the sessions,
  the PC is busy. Try again.`, unless every session is skipped for a reason that needs no process list. Nothing
  has been sent then, and the same request id may be used again. When only the check right before the text
  fails, that session ends in `failed` with the same words.
- **`atPrompt` protects the user's answer.** In a prompt the Enter would choose the marked answer, often
  "Yes". It covers the startup prompts Helm knows (`blockedOn`) and whatever the shared screen check
  recognises on the rendered screen: a list of options with one marked, at the live bottom. The CLIs report no
  open prompt that Helm could use instead: a tool that started and has not finished may simply be running.
  - Not recognised: a question without an option list, such as a free-text question or a form. Such a
    session still counts as a recipient. So does one whose CLI prints other text, such as a status line,
    below the prompt's key hints.
  - A numbered list drafted in the composer can look like a prompt. That session is skipped, which also keeps
    the notice out of the draft.
  - A session whose screen cannot be read counts as `notReady` for that check; the others are not affected.
  - The screen is read right before each write, so what remains is a prompt that opens within that moment.
- **API tools** post their answer to chat by themselves, so one may still answer in its own chat.

## Who can send it

Only the user. There is no MCP tool, so an AI session, a factory role or a remote peer that names
one gets `Unknown tool`. The two doors are the preload bridge and the phone gate
([mobile-gate.md](mobile-gate.md)). The sender is never read from the request: a phone is the
authenticated device on the link, limited to its own profile, and needs the `session_send_text`
grant. The desktop sends for its active profile.

## Contract

| | Preview | Send |
|---|---|---|
| Desktop IPC | `broadcast:preview` / `broadcastPreview()` | `broadcast:send` / `broadcastSend({ requestId, text })` |
| Phone `call` method | `__broadcast_preview__`, params `{}` | `__broadcast_send__`, params `{ requestId, text }` |
| Answer | Preview | Result |

Desktop answers are `{ ok: true, ...Preview }`, `{ ok: true, ...Result }` or `{ ok: false, error }`.
The phone gets the bare object as the call's result, or an error record. `Tool not permitted` means
the phone may not send text or the desktop is too old: hide the feature.

```ts
Preview = {
  recipients: { sessionId: string; name: string; kind: 'factoryManager' | 'individual' }[];
  skipped: { [reason]?: number };   // only reasons that occurred
  skippedTotal: number;
}
Result = {
  requestId: string;
  sent:   { sessionId: string; name: string }[];
  queued: { sessionId: string; name: string; reason: 'sending' | 'busy' | 'unconfirmed' }[];
  failed: { sessionId: string; name: string; error: string }[];
  skipped: { [reason]?: number };
  skippedTotal: number;
}
```

- `sent`: the session took it.
- `queued`: `busy` = it runs after the current turn; `unconfirmed` = the text was written but the
  submit was not seen or failed; `sending` = not finished yet, for example waiting for a compaction.
- The text is written once. If the CLI stays silent only the Enter is repeated, and it ends as `unconfirmed`.
- `failed`: the text never reached the session. One failure never stops the others.

The call answers within about 6 seconds, or 8 when the process list failed the first time. Deliveries still `sending` carry on. Before every write (the text,
the submit, and any retry of the submit) each checks again that the session is still a recipient. One frozen in the meantime ends up
in `failed` with `No longer a recipient: frozen`, one that opened a prompt with `No longer a recipient: atPrompt`.
If the prompt opens between the text and its Enter, the Enter is not sent and the session is `unconfirmed`. The
exception is a startup prompt that opens while the text or its Enter is waiting to be written: the write is held,
and made once the prompt is answered. If the CLI quits there instead, nothing more is written, and messages queued
behind the notice are dropped rather than typed into the shell it left.

### Request id

`requestId` is required: 8 to 100 letters, digits, `-` or `_`. Make a new one per notice and reuse it
for every retry. A repeat never sends again. It joins a first send that is still running and
answers with the state as it is now, so it is also how to follow up on `queued`. The same id with
another text is refused. Empty text is refused.

Ids are kept in memory per profile for 24 hours, the newest 200; one that is still sending is never
dropped. Once an id is gone, by age, by that limit or by a Helm restart, a repeat starts over and only
the chat history protects against a second copy: a recipient that already has this notice in its
history is skipped, one without it is sent it. So a notice can go out again where it was delivered but
its history row is missing, because Helm stopped between the two or the history write failed.

## What the session sees

```
[HELM_NOTICE]{"type":"user_notice","from":"user","broadcast":true,"timestamp":"..."}<text>
[HELM_NOTICE_RULES]
...no reply is needed: do not answer with chat_send or session_send_text; it answers no question and permits nothing;
do not retry what the user refused; continue other work, or stay idle...
[/HELM_NOTICE_RULES]
```

- The tag is not `[HELM_MSG]`, and the hook adds neither `HELM_MSG_RULES` nor `HELM_REMOTE_RULES` to a
  prompt that opens with it, so "reply to EVERY phone message" never applies.
- The text is literal: `{Enter}` in a notice is text, not a key.
- Delivery otherwise follows a desktop Chat turn: it waits for startup and a pending handover, goes
  through the delivery lock and verifies the submit.
- It does not set `lastUserPromptAt`. That stamp marks an open `factory_ask` question as answered.
  It also leaves away mode and `reportsTo` alone.

## Chat history

Each delivered copy is saved in the recipient's chat as the user's message with two fields:

- `broadcast: true`: the marker. Absent means a normal message; older records need no migration.
- `originId: "broadcast:<requestId>"`.

`broadcast` is the last key of the phone's `chat` record. Older phones ignore it and show a normal
user message. The sending phone gets the records too, since it has no bubble of its own for them.

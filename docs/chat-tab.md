# Desktop Chat pane

The Chat pane (`Ctrl+Shift+J`) shows a journal-backed thread for the active
top-level session. The main sidebar, `Ctrl+Tab`, and `Ctrl+<digit>` choose the
session shown here. The thread shows messages, timestamps, safe web links,
attachment tiles and send status. Draft text and a chosen file are kept per
session.

```mermaid
flowchart LR
    Pane[ChatPane.vue] <--> Store[useChatStore]
    Store -->|chat:send| IPC
    Store -->|chat:history| IPC[chat-handlers.ts]
    IPC -->|read session history| Journal[MobileChatJournal]
    IPC -->|CLI gets desktop reply envelope; API and ComfyUI use native routes| Target[CLI, API or ComfyUI session]
    IPC -->|on success, fan out original text and desktop origin| Broker[ChatBroker]
    Agent[Agent chat_send] --> Broker
    Broker --> Mobile[MobileChatBridge]
    Mobile -->|append before push| Journal
    Journal -->|onAppend / chat:entry| Store
    Phone[Phone session_send_text] --> Mobile
    Mobile -->|accepted call| Gate[MobileGate]
    Gate --> Target
```

`useChatStore` merges the initial history with the live feed by journal sequence.
It keeps drafts and attachments per session. Chat history is loaded for
top-level sessions while the Chat or Sessions pane is mounted, and live entries
are merged once by sequence.

The same store derives each session's unread Chat count from its journal entries
and a per-session read-through sequence. The first history load sets a baseline;
subsequent incoming messages count until that session's thread is visible in the
active Chat pane. User-originated turns and typed system records do not count.
The Sessions pane and Chat pane share the store and its live subscription.

User turns carry an `originId`: `desktop:` renders as **Desktop** and phone
origins as **Phone**. A notice sent to all root sessions carries `broadcast: true` and
renders as a boxed **Broadcast** tag ([broadcast.md](broadcast.md)). Agent replies have no origin badge. CLI-backed desktop Chat sends use
the existing `[HELM_MSG]` envelope and reply directive, marked as coming from
the user through **Desktop Chat**. The directive tells the agent to answer with
`chat_send`, which returns the reply to this pane. The journal still receives
and displays the original plain text with its `desktop:` origin. API sessions
stay unwrapped because their host already posts the model response to chat;
ComfyUI uses its generation submission path. An envelope would add reply
instructions to routes that already handle their own responses.

The thread follows new messages only while the user is at or near its end. Once
they scroll up, nothing that arrives or changes moves the view, until they return
to the end, send a message, or switch to another session. The plan conversation
uses the same near-end rule (`isNearThreadEnd` in `renderer/chat-view.ts`).

`ChatPane.vue` holds the header and the composer, `ChatThread.vue` the message list
and its scroll position, `ChatMessage.vue` one message. They are apart for speed: the
draft changes on every key, and in one component each key rendered every message
again. A message takes its record, state and error as separate props, so a new
message renders only itself. CSS (`field-sizing`) sizes the composer; measuring it
from script forced a layout on every key.

Switching the session puts the focus in the composer while Chat is the active pane,
unless a dialog is open or another text field has the focus.

Right-clicking a message or the composer opens the shared terminal context
menu. Its Text group copies a selected message/composer range or pastes into the
composer at the saved caret; message-list paste appends to the draft. The
composer inserts a newline on Enter and sends on Ctrl+Enter. It grows with the
draft up to 30% of the window height, then scrolls internally, and shrinks when
text is removed or sent. While the Chat pane is focused, PgUp/PgDn page the message
list and Ctrl+Home/End jump to its ends, even from the composer — the composer is
capped at 30% height, so it never needs paging itself. Plain Home/End jump only
when focus is outside the composer, where they would otherwise move the caret. Pasting a clipboard file uploads it to the session's
shared **Chat files** artifact and selects it as the message attachment; image,
text-file, and binary MIME types all use the same path. Plain text pastes remain
in the draft. The composer shows upload progress and the uploaded file's name
and size, and reports upload or 100MB size-limit errors inline. Paste one file at
a time. A sent turn carries the stored file path to the target CLI and the
artifact reference to connected chat surfaces.

The context header shows the session name, mission, project folder, CLI label,
context tokens/window with the per-CLI amber/red thresholds and sparkline, plus
activity and session state. These values come from existing session metadata.

The ComfyUI profile and reference-gallery picker is a follow-up. The pane keeps
basic prompt and single-file submission, using the default profile and size.

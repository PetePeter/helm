# Talk to a plan: the plan's conversation

The user writes to a plan, not to a session. Helm brings the message to the sessions on it, and one
of them answers. This page is the contract for both screens; the types are in `src/types/plan-chat.ts`.

```mermaid
sequenceDiagram
    participant U as User (desktop or phone)
    participant H as Helm
    participant L as Lead
    participant B as Other session
    U->>H: "How far are you?" to everyone
    H-->>B: next hook: the message, "the lead answers"
    H-->>L: next hook: the message, "you answer"
    L->>H: plan_reply
    H-->>U: the answer, in the plan and in the lead's chat
```

## Who a message is for

| Target | Who is told | Who answers |
|--------|-------------|-------------|
| `everyone` | Every session on the plan | The lead. If it is frozen or out of quota: the next session on the plan that is not |
| `question` | Every session on the plan, until it is settled | Whoever takes it, also after it is settled. It is the first note in the [pool](memory.md#the-pool-of-a-plan), ahead of the sessions' own |
| `session` | That session | That session |

- A session is on a plan while it is among the plan's claims. The first live one leads.
- In a factory the plan's manager gets a copy of every message, marked "for your information".
- **One answer per message.** Another session that tries is told who answers. The one who answered may
  add to it by passing `messageId`.
- **Settled is not answered.** A question in the pool can be settled with anybody's fact, but `answered` is only
  true after a `plan_reply`. Whoever settled it owes the user that answer; if that session is gone, frozen or out
  of quota, the lead does.
- What the user writes is an instruction, not a checked fact. The hook text says so.

## How a message arrives

1. **A session that works** reads it in its next hook, whole. A message that does not fit waits for the
   hook after that; it is never cut.
2. **Nobody works:** the session that has to answer is woken with one line, and that prompt's hook
   brings the message.
3. **A CLI without hooks** gets the message itself as soon as it is quiet. It is written once, also when
   Helm did not see it arrive.
4. **A settled question without an answer:** the session that owes it is reminded with one line, once, when it
   is quiet.
5. **After a compaction or clear** the messages come again while the plan is open.

**Helm types only where it is safe**, by the same rules as for the [pool](memory.md#the-pool-of-a-plan)
(`src/session/can-type-into.ts`): not over unsent text of the user, not into an open question, not into a session
it has not heard from since it started. This is checked before the text, before Enter and before every retry. What is
not safe waits: Helm looks again every 30 seconds, and a hook of the session brings the message in any case.

One prompt can be too small for all messages. Only those it really brought count as delivered; the rest gets a wake
of its own once the session is quiet.

A message nobody can act on is kept. The conversation gets one `helm` line per reason, and the message
carries `waiting`:

| `waiting` | Reason |
|-----------|--------|
| `nobody` | No session is on the plan. The next one that joins reads it first |
| `unavailable` | Everybody on it is frozen or out of quota |
| `frozen`, `quota` | The picked session is |
| `left` | The picked session left before it read the message |

## Who can write as the user

Only the user, through the desktop's IPC or a paired phone. `PlanChat.sendFromUser` takes no author, and
no MCP tool calls it. A session has one tool, `plan_reply { message, messageId? }`, which always writes as
the session that called it. Phones and fleet peers cannot call `plan_reply`.

A phone reads and writes the plans of its own user profile. Any other plan answers `Plan not found`,
exactly like one that does not exist. Plans of a project with private memories are included: it is the
user's own phone.

## Contract

| | Conversation | Notebook | Send | Something moved |
|---|---|---|---|---|
| Desktop | `planChatRead(input)` | `planChatNotebook({ planId })` | `planChatSend(input)` | `onPlanChatChanged(({ planId }) => ...)` |
| IPC channel | `planChat:read` | `planChat:notebook` | `planChat:send` | `planChat:changed` |
| Phone `call` method | `__plan_chat_read__` | `__plan_notebook__` | `__plan_chat_send__` | `changes` record, `kind: "planChat"` |
| Phone needs the grant | `plan_get` | `plan_get` | `session_send_text` | none |
| Input | `PlanChatReadInput` | `{ planId }` | `PlanChatSendInput` | |
| Answer | `PlanChatView` | `PlanNotebookView` | `PlanChatSendResult` | |

`planId` is the plan's UUID, not its P-number. Desktop answers are `{ ok: true, ...answer }` or
`{ ok: false, error }`, for the active profile. The phone gets the bare answer or an `error` record;
`Tool not permitted` means the phone lacks the grant or the desktop is too old: hide the feature.

### Reading

```js
{ planId, before?, limit? }    // limit: 100 if absent, at most 200
```

- `entries` are oldest first. Without `before` they are the newest page. While `more` is true, read again
  with `before` = the `id` of the first entry you have.
- An entry can change later (`seen`, `answered`, `waiting`, `takenBy`), so replace entries by `id`.
- A phone should ask for small pages, about 30: a message can be 4,000 characters.

| `from` | Show it as |
|--------|-----------|
| `user` | The user's message. `target` says to whom; `seen` is "seen by 2 of 3". `takenBy`: who has the question |
| `session` | The answer of `author`. `replyToKind: "question"` reads "answering your question"; `factsAdded` counts facts it wrote in between |
| `fact` | One small line: `author` found a fact |
| `helm` | Helm's own line about the message `about` |

Skip a `from` you do not know.

`members` has the sessions on the plan now, the lead first: `activity`, `frozen`, `outOfQuota`, and `taken`,
the note it works on. `taken.releasesAt` is when Helm takes the note back; show it as minutes left. It moves with
new evidence, and is absent when no limit is known; the notes in the notebook carry it too. `plan.open: false`
means the plan is done: show the conversation, hide the input. `plan.huddle` is how many workers its huddle
has: "Huddle, 3 workers". It is absent without a huddle and from an older Helm; then say how many sessions are on it.

**Colours.** Each person has a `colour`: 1, 2, 3 and so on. It is decided here, so desktop and phone agree; each
screen maps the numbers to its own palette and repeats it past the end. A session keeps its number while
it is on the plan. The number of one that left may go to the next, and `0` means it never had one.

### The notebook

`open` is the pool in the order it is taken, the user's questions first. `facts`, `deadEnds` and `other`
are newest first. A note without `author` is the user's. `stuck`: it came back too often, so no session can take it
for now ([memory.md](memory.md#the-pool-of-a-plan)). Every guess is shown: the
[independent start](memory.md#independent-start) holds them back from sessions, not from the user.

### Sending

```js
{ requestId, planId, target: { kind: 'everyone' } | { kind: 'question' } | { kind: 'session', sessionId }, text }
```

- `requestId`: 8 to 100 letters, digits, `-` or `_`. Make one per message and reuse it for every retry. The
  same id never sends twice, also after a restart; with another text it is refused. A question carries it on its
  note, so a retry after a failed send finds that note and what was done on it.
- `text`: 1 to 4,000 characters.
- The result is `{ entryId, waiting? }`; `entryId` equals the `requestId`.
- Refused, with a text the user can read: a closed plan, and a session that is no longer on the plan.

### Following along

Both notices carry no content; read again.

- **Desktop:** at most one per plan every 250 ms, and only for the active profile. It covers the
  conversation, the notebook and the members. It starts once a plan was read or written to.
- **Phone:** at most one per profile every 2 seconds, for any plan of the profile. Read again only while
  the plan is on screen. A read costs one of the 120 calls a phone has per minute.

### The answer is also a chat message

An answer goes into the chat history of the session that gave it, as a normal chat message with `planId`.
That message is the one notification; the `planChat` notice must stay silent.

- `planId` is the last key of the phone's `chat` record. Older phones ignore it and show a normal message.
- A phone that knows it opens the plan from the notification, and counts the answer as read once the plan's chat was seen
  ([mobile-app.md](mobile-app.md#a-huddle-in-the-session-list)).
- The tap shows the newest answer, once. After that the phone's chat follows new answers only from the bottom:
  someone who scrolled up stays where they are (`ChatFollow`, as in a session's chat).
- Only the answer is copied. The user's message stays in the plan.

## On the desktop

The plan editor has two tabs, Details and Conversation; the app remembers the last one. Conversation shows who is
on the plan, the chat, and the notebook.

- **The header** says "Huddle, 3 workers" by the same rule as the plan's row, or else how many sessions are on the plan.
  When a worker asked for the huddle, it also says who and why.
- **Badges** choose the target: Everyone, Question, or one session. A click on a session on the left picks its badge.
  The choice stays after sending and is remembered per plan.
- **The picked session leaves:** the badge goes back to Everyone. The text stays in the box and is not sent.
- **Unsent text** is kept per plan until Helm closes. A failed send keeps it too; sending it again reuses the `requestId`.
- **Keys:** Ctrl+Enter sends, Enter starts a new line, Esc closes the editor.
- **Colours** of people are in `renderer/plans/plan-person-colors.ts`, apart from the activity dots. Lime is the user's.
- **Text** from sessions is shown as text; only `http` and `https` addresses become links.
- **Terminal**, beside Chat, shows the picked session's own terminal, moved there while you look at it
  ([terminal-architecture.md](terminal-architecture.md#a-terminal-shown-in-the-plan-editor)).

### A huddle in the session list

While two or more live workers are in a plan's huddle, the list shows **one item** for them, where the lead's card was:
the plan's title and "Huddle, 3 workers". Main says who is in it (`HuddleRecord`, [software-factory.md](software-factory.md#huddles-several-workers-on-one-plan));
sessions that only share a plan keep their own cards. With one worker left it is a normal card again, and what is open stays open.

- **Opening it** (click, Enter, gamepad A, its Ctrl+N) shows the Conversation tab, without changing the remembered one. Esc or B
  goes back to the item. The D-pad and the wheel stop on it without opening it; Ctrl+Tab skips it.
- **It says what the cards would say**: a green dot if any worker works, the sum of unread messages, notifications, todos, subagents and artifacts, and
  by name who waits, is frozen or is out of quota. Its tooltip has one line per worker.
- **Unread**: an answer in the plan counts once, with the worker that wrote it. Looking at the conversation reads the plan's answers only; a
  worker's other messages stay unread until its own chat is opened.
- **It is no session**, so nothing picks a worker for the user: while it is selected in the list, close, chip actions, bindings
  and the context menu do nothing. A picked worker has buttons in the conversation: Terminal, Own chat, Actions
  (the session menu) and Close. Each worker also shows there what its card would. A planner in its own window has no buttons.

## Storage

One file per plan, `plan-chats/<planId>.json` in the profile's folder: the entries, who was told what, and the
colour numbers. It goes with the project. A single deleted plan keeps it, since the plan can come back from the
recycle bin. Fields and entry kinds an older Helm does not know stay in the file.

## Code

| File | Role |
|------|------|
| `src/session/plan-chat/plan-chat.ts` | Targets, who answers, what the screens read |
| `src/session/plan-chat/plan-chat-feed.ts` | The hook text |
| `src/session/plan-chat/plan-chat-waker.ts` | Waking, and CLIs without hooks |
| `src/session/plan-chat/plan-chat-notifier.ts` | Notices to the screens, and the answer in the chat |
| `src/session/plan-chat/plan-chat-store.ts` | The files |
| `src/session/plan-chat/attach.ts` | Follows claims, notes and sessions of one profile |
| `src/electron/ipc/plan-chat-handlers.ts` | The desktop's door |
| `renderer/composables/usePlanChat.ts` | Reading, following and sending for the desktop view |
| `renderer/stores/plan-chat.ts` | Badge and unsent text per plan, last tab |
| `renderer/components/plan-chat/` | The desktop view |
| `renderer/factory/huddle-list.ts` | Which cards become one huddle item |
| `renderer/plans/huddle-item.ts`, `renderer/plans/worker-signals.ts` | Opening the item; what its workers have to tell |
| `renderer/components/sidebar/HuddleCard.vue` | The item |
| `src/mobile/mobile-gate.ts` | The phone's door ([mobile-gate.md](mobile-gate.md#a-plans-conversation)) |

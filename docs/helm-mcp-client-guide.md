# Helm MCP Client Guide for Claude Code Sessions

## Quick Start: Receiving and Responding to Inter-Session Instructions

When a Claude Code session receives a `[HELM_MSG]` message, it should:
1. **Detect** the `[HELM_MSG]` prefix
2. **Parse** the JSON metadata on the first line
3. **Extract** `envelope.fromSessionName` as the reply target
4. **Process** the instruction after the first newline
5. **Reply** via Helm MCP to `envelope.fromSessionName`

> **Never block on a prompt.** A `[HELM_MSG]` comes from another LLM, not from a
> human at your terminal — an `AskUserQuestion` modal there is one nobody can see
> or answer, and your session hangs silently. If you need a decision, send the
> question back to `envelope.fromSessionId` with `session_send_text`
> (`expectsResponse=true`), and
> stand by for the reply. Do not guess. Helm restates this in the
> `[HELM_MSG_RULES]` block appended to every enveloped message — see
> [helm-mcp-protocol.md](helm-mcp-protocol.md).

> **Was the target busy?** `session_send_text` returns `targetBusy` and `cliType`,
> read just before delivery (busy = activity dot green, hook-driven when hooks
> are installed). When busy, `busyHint` says the message is queued behind the
> current turn — do not resend; if it still sits unsubmitted once the target
> idles (e.g. a Codex composer), send `session_send_input "{Enter}"`.

## Session Start Context

A CLI with Helm hooks gets **Session instructions** as SessionStart context at start and again after compaction or clear (by default: call `session_info`). The user edits them in Settings → hook injections → Session start; they apply to every hooked CLI. Nothing is typed into your terminal for this, so a fresh session waits for its first real prompt. CLIs without hooks still get their CLI type's `initialPrompt`.

## Verifying a New Session

`session_create` takes `expectsResponse` (default false): set it to have the `initialPrompt` envelope ask the new session to reply to you, exactly as `session_send_text` does.

About five seconds after `session_create`, call `session_read_terminal`, even when `initialPrompt` was supplied. Helm also detects known folder-trust prompts during startup and reminds the live creator session to resolve them; if the creator is unavailable, Helm alerts on the blocked session. Resolve the prompt with `session_send_input`, then reread the terminal. Confirm the CLI is ready and the initial prompt arrived; report if startup is still blocked.

Examples: Claude Code may ask you to trust the folder, Codex may request workspace access, and Copilot CLI may ask you to trust the directory.

## Detecting and Parsing the Envelope

Your Claude Code session receives text in chunks via PTY. Watch for the `[HELM_MSG]` prefix:

```typescript
function parseHelmInstruction(chunk: string) {
  const PREFIX = '[HELM_MSG]';

  if (!chunk.startsWith(PREFIX)) {
    return null;  // Not a Helm instruction
  }

  // First line: [HELM_MSG]{json}
  const envelopeEnd = chunk.indexOf('\n');
  const envelopeJson = chunk.slice(PREFIX.length, envelopeEnd);
  const envelope = JSON.parse(envelopeJson);

  // Rest is the instruction
  const instruction = chunk.slice(envelopeEnd + 1).trim();

  return {
    targetSession: envelope.fromSessionName,  // reply to sender
    fromSessionId: envelope.fromSessionId,
    expectsResponse: envelope.expectsResponse,
    instruction,
  };
}

// Usage:
const msg = `[HELM_MSG]{"type":"inter_llm_message","fromSessionId":"uuid-123","fromSessionName":"test-session","expectsResponse":true,"timestamp":"2026-04-26T10:00:00Z"}
INSTRUCTION: What is your purpose?`;

const parsed = parseHelmInstruction(msg);
// → { targetSession: 'test-session', fromSessionId: 'uuid-123', expectsResponse: true, instruction: 'INSTRUCTION: What is your purpose?' }
```

## Responding via Helm MCP

Once you've parsed the envelope, reply to the target session using HELM_MCP_TOKEN:

```typescript
async function replyViaHelm(
  targetSession: string,
  responseText: string
): Promise<void> {
  const sessionId = process.env.HELM_SESSION_ID;
  const sessionName = process.env.HELM_SESSION_NAME;
  const token = process.env.HELM_MCP_TOKEN;

  if (!token) {
    throw new Error('HELM_MCP_TOKEN not available — cannot reply');
  }

  const response = await fetch('http://127.0.0.1:47373/mcp', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: {
        name: 'session_send_text',
        arguments: {
          name: targetSession,
          text: responseText,
          senderSessionId: sessionId,
          senderSessionName: sessionName,
          expectsResponse: false
        }
      }
    })
  });

  if (!response.ok) {
    throw new Error(`Helm MCP error: ${response.statusText}`);
  }

  console.log(`✓ Reply sent to ${targetSession}`);
}

// Usage:
const parsed = parseHelmInstruction(incomingChunk);
if (parsed && parsed.expectsResponse) {
  const myResponse = `I completed: ${parsed.instruction}`;
  await replyViaHelm(parsed.targetSession, myResponse);
}
```

## Complete Example: Helm-Aware Session

Minimal code to receive Helm instructions and reply:

```typescript
// Handle incoming text from PTY
async function onPtyData(chunk: string) {
  const PREFIX = '[HELM_MSG]';

  if (!chunk.startsWith(PREFIX)) {
    console.log(chunk);  // Normal output
    return;
  }

  // Parse envelope
  const envelopeEnd = chunk.indexOf('\n');
  const envelope = JSON.parse(chunk.slice(PREFIX.length, envelopeEnd));
  const instruction = chunk.slice(envelopeEnd + 1).trim();

  console.error(`[Helm] Received instruction from ${envelope.fromSessionName}`);
  console.error(`[Helm] Instruction: ${instruction.slice(0, 100)}`);

  // Process instruction...
  const response = `✓ Processed: ${instruction}`;

  if (!envelope.expectsResponse) return;

  // Reply via Helm MCP
  await fetch('http://127.0.0.1:47373/mcp', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.HELM_MCP_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: {
        name: 'session_send_text',
        arguments: {
          name: envelope.fromSessionName,
          text: response,
          senderSessionId: process.env.HELM_SESSION_ID,
          senderSessionName: process.env.HELM_SESSION_NAME,
          expectsResponse: false
        }
      }
    })
  });
}
```

## Environment Variables Available

When your Claude Code session starts, these are already set:

```bash
HELM_SESSION_ID=pty-claude-code-1777154777746
HELM_SESSION_NAME=claude-code
HELM_MCP_TOKEN=helm_session_v1.pty-claude-code-1777154777746.Y2xhdWRlLWNvZGU.yf3zzDdFdmHRhnaBLVWHHpyoERiNfbcmUodTJDCTbIE
```

Use these to:
- **Read from env:** `process.env.HELM_SESSION_ID`, `process.env.HELM_SESSION_NAME`
- **Authenticate replies:** Include `HELM_MCP_TOKEN` in `Authorization: Bearer` header
- **Identify yourself:** Send `senderSessionId` and `senderSessionName` when replying

## Common Mistakes

❌ **Mistake 1: Using the wrong prefix to detect the envelope**
```typescript
// Bad: old plain-text format that is no longer used
if (chunk.startsWith('[HELM_MSG: REPLY_VIA_HELM_MCP_TO_')) { ... }

// Good: JSON envelope format
if (chunk.startsWith('[HELM_MSG]')) { ... }
```

❌ **Mistake 2: Missing authentication token in reply**
```typescript
// Bad: call fails with 401 Unauthorized
const response = await fetch('http://127.0.0.1:47373/mcp', {
  headers: { 'Content-Type': 'application/json' }  // No Authorization!
});

// Good: include token in header
const response = await fetch('http://127.0.0.1:47373/mcp', {
  headers: {
    'Authorization': `Bearer ${process.env.HELM_MCP_TOKEN}`,
    'Content-Type': 'application/json'
  }
});
```

❌ **Mistake 3: Hardcoding session names in replies**
```typescript
// Bad: won't work when calling a different session
senderSessionId: 'hardcoded-id-12345'

// Good: use environment variables
senderSessionId: process.env.HELM_SESSION_ID
```

❌ **Mistake 4: Not extracting reply target from envelope**
```typescript
// Bad: target not extracted, reply fails
await replyViaHelm('hardcoded-name', response);

// Good: parse fromSessionName from the envelope JSON
const envelope = JSON.parse(chunk.slice(10, chunk.indexOf('\n')));
await replyViaHelm(envelope.fromSessionName, response);
```

## Batching: one call instead of N

Every tool call is a full model round trip that re-reads the whole context, so
the tools you call in runs take a plural argument in place of the single one:

| Tool | Single | Batch |
|------|--------|-------|
| `skill_get` | `id` | `ids: [...]` |
| `memory_get` | `id` | `ids: [...]` |
| `plan_get` | `uuid` | `ids: [...]` |
| `session_todo_add` | `text` | `items: [...]` (kept in order) |
| `session_todo_done` | `id` | `ids: [...]` |
| `session_read_terminal` | `sessionId` | `sessionIds: [...]` |

A batch replies `{items, errors}`: one failing entry is reported in `errors`
and never sinks the rest. Pass one form, not both. `session_mission_set` also
takes `etaMinutes`, setting mission and ETA in one call.

## Profiles: your tools only see your profile

Helm resolves every call to the profile that owns your session (from your signed session token), so plans, memory, drafts, sessions and projects are your profile's only; another profile's ids are unknown to you. `peer_*`, `mobile_*` and `helm_restart` are admin-profile only and fail with `Admin only` otherwise. Spawns must use a working directory inside one of your profile's project folders. See [user-profiles.md](user-profiles.md).

## Picking a CLI type: `tool_list`, `tool_get`

```text
tool_list()                 -> [{ cliType, name, kind, model? }]   (model only for API tools)
tool_get(cliType="...")     -> { ...that row, command, supportsResume }
directory_list()            -> the directories a session can be spawned into
```

`tool_list` stays small on purpose: it is read at the start of many workflows,
and repeating every directory and spawn command under every type made it tens
of kilobytes. Ask `tool_get` only when you need one type's details.

## Keeping your mission current: `session_mission_set`

Every session has a mission — a TL;DR (max 500 characters) pinned above its
terminal. The UserPromptSubmit hook shows it to you on every prompt as
`[HELM_MISSION] ...`. When there is none, set one; when a prompt changes the
direction of work, replace it; otherwise ignore the line.

```
session_mission_set(text="Port the planner canvas to Vue; keep DAG layout stable")
```

- `sessionId` is optional and defaults to your own session.
- Text is trimmed; an empty string clears the mission.
- Over 500 characters is rejected and the existing mission is kept.
- Read it back with `session_get` (`mission`) or `session_info` (`your_mission`).

See [mission-statement.md](mission-statement.md).

## The session draft: `session_draft_*`

Every session has a draft: one plain-text pad the user types in (a Helm
tool window) and you can read and write too. Use it for the running notes of
this session, such as a to-do list or something the user pasted for you.
Lasting knowledge belongs in `memory_*`; the pad is deleted with the session.

```
session_draft_get()                              -> { text, revision, bytes, maxBytes }
session_draft_append(text="- tests green")       -> { ok, revision }
session_draft_set(text="...", revision=4)        -> { ok, revision }
```

- Helm does not show you the pad: read it when the user refers to it.
- `set` replaces the whole text and needs the `revision` from your last read.
  If the user changed the pad since, you get `ok: false, reason: "stale"` with
  the current `text` and `revision`: redo your change on that text and retry.
- `append` adds a line at the end and needs no revision. Prefer it for notes.
- You write only your own session's pad; `get` takes a `sessionId` to read another's.
- Max 65536 bytes; an over-limit write is refused and nothing changes.

See [draft.md](draft.md).

## The session todo list: `session_todo_*`

Each session has an LLM-maintained checklist. The desktop Todos pane and the
sidebar's open-item count show the same list read-only. Every tool acts on
your authenticated session; do not pass `sessionId`.

```text
session_todo_add(text="Add a regression test") -> { id, text, status, createdAt }
session_todo_done(id="...")                 -> completed todo (removed from the list)
session_todo_clear()                          -> number of removed items
session_todo_list()                           -> items still to do
```

Done removes the item, finished or no longer wanted. The
`[HELM_TODOS]` prompt block contains open items and asks you to keep the list
and session mission current. Helm supplies it again after session resets; see
[todos.md](todos.md) for storage and lifecycle details.

## Work only the user can do: `user_task_*`

Your todos are YOUR steps. When something needs the USER — pick an option,
approve a change, test on a device, buy, sign in, hand over a secret — post it
to their User Tasks board instead of leaving a "you need to…" line in the
terminal, where it scrolls away:

```text
user_task_add(title="Pick palette A or B", body="…", urgent=false,
              checklist=[{text:"Open both mockups"}, {text:"Reply A or B"}],
              attach=[{artifactId:"…"}, {planId:"…"}, {filePath:"C:/…/shot.png"}])
user_task_list()            -> open tasks, urgent first (check before adding)
user_task_check(id="…", itemId="…")  -> tick one step the user says they did
user_task_done(id="…")      -> when the user tells you it is done
```

Give multi-step work a `checklist` so the user can tick steps off; ticking the
last one does not close the task. The task outlives your session: Helm records your name, CLI and folder, and
copies every attachment. See [user-tasks.md](user-tasks.md).

## Setting your session ETA

For multi-step work, use `session_eta_set` with positive `minutes` from now or
an absolute `at` epoch-millisecond timestamp. Supply exactly one; `note` is
optional. Update the ETA when your expected finish changes, or clear it with
`session_eta_clear()`. The estimate is returned by `session_info.your_eta` and
`session_list` / `session_get` as `eta`. The desktop row shows local time and
turns amber with `late Nm` after it passes; the phone has no ETA display.

See [session-eta.md](session-eta.md) for the record and display details.

## Checking your context size

`session_info` includes your context size at startup. For routine checks, call `session_get` with `{ "sessionId": process.env.HELM_SESSION_ID }`; it returns the same positive token count, source, and transcript timestamp in a smaller response. If the count is not available, inspect `context.reason`; do not infer a size from earlier chat badges.

`session_get` and `session_info` check the transcript's size and modification time and read a bounded tail only if it changed. `session_list` and its change feed carry a compact `context` per row from an in-memory cache that refreshes in the background (see [helm-session-info.md](helm-session-info.md)), so listing never reads a transcript and a row can lag a couple of seconds.

## Restarting Helm: the `helm_restart` ritual

`helm_restart` is a two-phase gate. A restart destroys your own context, so the
first call exists only to be told to leave a handover — it ALWAYS fails:

```mermaid
sequenceDiagram
    participant S as Session
    participant H as helm_restart
    S->>H: helm_restart {} (phase 1)
    H-->>S: refused — do the ritual first
    Note over S: session_send_text a pointer<br/>artifact_create the handover
    S->>H: helm_restart { handoverArtifactId } (phase 2)
    H->>H: artifact exists + owned by you?
    H-->>S: restart approved (self-resume scheduled)
```

1. **Phase 1** — call without `handoverArtifactId`. It throws; nothing restarts.
   Follow the error's instructions:
   - `session_send_text` a short message pointing teammates at your handover doc.
   - `artifact_create` the handover itself: what was in flight, key decisions,
     the next concrete step.
   - Re-call `helm_restart` with `handoverArtifactId` set to that artifact id.
2. **Phase 2** — the id must name an artifact YOUR session created (a foreign
   or unknown id fails identically, with no cross-session existence leak).
   The artifact's latest content becomes the self-resume prompt, re-delivered
   to your session ~2 minutes after relaunch — the restart never strands the
   work that asked for it.

`resume` defaults to `true` (sessions preserved and auto-resumed). `resume:false`
closes every session first — refused while any session is locked, and no
self-resume is scheduled since your session is closed too. Remote peers and
phones can never invoke `helm_restart` (hard-denied in both gates).

## Directory cleanup: `plan_cleanup_counts`, `plan_clear_completed`, `sequence_clear_empty`

The same bulk cleanup as the desktop planner (P-0805), exposed as MCP tools so the phone can drive it. All take `{ dirPath }`.

- `plan_cleanup_counts` — read-only `{ donePlans, emptySequences }`.
- `plan_clear_completed` — archives eligible done plans, keeping P-number and attachments, while leaving plans with unfinished direct follow-ups active. Run first. Returns `{ archived, kept }`, where `kept` counts those exceptions.
- `sequence_clear_empty` — archives sequences with no live member plans. Returns `{ archived }`.

Clears archive rather than delete (P-2600): archived items carry `archivedAt`, drop out of lists and dependency logic, and stay readable by id / P-number. On the desktop, the planner's read-only **Archive** view lists them, searchable by P-number or title (see [directory-plans.md](directory-plans.md#archive-view-p-2601)).

`plan_delete` and `sequence_delete` keep their tool names for existing clients but archive the record. Plans remain readable with `plan_get` by UUID or P-number, and their attachments stay available. Deleting a suggested plan rejects and archives it; `plan_reject_suggestion` accepts an optional `reason`.

Call them in that order. Replies stay tiny on purpose — large replies have broken the phone link.

## Revising a session artifact: `session_artifact_update`

`session_artifact_update(sessionId, artifactId, content?, title?)` takes
`content`, `title`, or both (at least one).

- `content` appends a new version; earlier versions are kept.
- `title` renames the artifact (it is trimmed first). A title-only call renames
  **without** adding a version, because versions record body history and a
  rename only changes metadata.
- A blank title is rejected before anything changes, so a bad call never
  leaves a half-applied revision.
- Leave `title` out to keep the current name.

## Testing Your Envelope Handler

```bash
# Terminal 1: Start Claude Code session (spawned by Helm to get env vars)
$ claude --session-id test-session

# Terminal 2: Send a Helm instruction with sender info
$ mcp tool: session_send_text(
    name: 'test-session',
    text: 'Summarize the gamepad CLI hub in 1 sentence and reply.',
    senderSessionId: $HELM_SESSION_ID,
    senderSessionName: $HELM_SESSION_NAME,
    expectsResponse: true
  )

# Terminal 1 shows:
[HELM_MSG]{"type":"inter_llm_message","fromSessionId":"...","fromSessionName":"test-caller","expectsResponse":true,"timestamp":"..."}
Summarize the gamepad CLI hub in 1 sentence and reply.
```

## Debugging

Set environment variable to enable logging:

```bash
export DEBUG=helm:*
claude --session-id my-session
```

Then monitor stderr for envelope parse errors.

## See Also

- [helm-mcp-protocol.md](./helm-mcp-protocol.md) — Full protocol specification
- [localhost-mcp-server.ts](../src/mcp/localhost-mcp-server.ts) — MCP tool definitions
- [helm-control-service.ts](../src/mcp/helm-control-service.ts) — Envelope creation

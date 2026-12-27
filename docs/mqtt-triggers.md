# MQTT Triggers

Helm subscribes to an MQTT broker (typically Home Assistant's Mosquitto) and turns matching messages into prompts in a session. External events such as a Timbre call question, a doorbell or a sensor reach an LLM without polling.

## Why

- **Events, not RPC.** Machine-to-machine calls between Helms go over [Fleet](fleet.md), which is paired, per-peer and request/response. MQTT is a one-to-many event bus with trust held by the broker, which suits "something happened" and nothing more. That is why it triggers prompts and never exposes tools.
- **Owner-authored rules, untrusted payloads.** Anyone who can publish to the broker controls the payload. Rule prompts come from the owner (Settings or MCP), and payload values are only ever inserted as quoted data.

## Flow

```mermaid
graph LR
    B[MQTT broker] -->|topic, payload| M[MqttTriggerManager]
    M -->|topicMatches + rate limit| R{Rule target}
    R -->|session| D[deliverPromptSequenceToSession<br/>literal, background]
    R -->|spawn / reuse| S[spawnConfiguredSession<br/>contextTextLiteral]
    D --> P[PTY stdin]
    S --> P
```

## Rules

| Field | Meaning |
|-------|---------|
| `topic` | MQTT topic filter. `+` matches one level and a final `#` matches the rest. Validated on save. |
| `prompt` | Template using `{topic}`, `{payload}` and `{payload.a.b}`. |
| `target` | `session`: an existing session id. `spawn`: a CLI type plus a configured folder. With `reuse`, the rule keeps the session it spawned (`ownSessionId`) and sends later triggers there while that session lives. See [Session bindings](#session-bindings). |
| `minIntervalMs` | Triggers sooner than this after the last fired one are dropped. Defaults to 5000. |
| `enabled` | Disabled rules are not subscribed to. |

**Retained messages never fire a rule.** The broker replays its stored message on every subscribe, so a restart or reconnect would otherwise look like a new event. A retained topic still triggers on each change while Helm is connected; its value at connect time does not.

Messages that no enabled rule matches are ignored. Every trigger, drop and failure is logged under `[MqttTrigger]`.

## Session bindings

A rule aimed at an existing session is either **pinned** or **bound**:

```mermaid
graph LR
    C[Rule on session S] -->|onClose: delete| P[Pinned: session target]
    C -->|onClose: respawn| B[Bound: reuse spawn target<br/>cliType + folder of S, ownSessionId = S]
    P -->|S closes| X[Rule deleted]
    B -->|S closes| R[Next trigger spawns same CLI in same folder<br/>and rebinds ownSessionId]
```

- **Why no third target kind:** a bound rule is exactly a reuse spawn rule that already owns S, so `respawn` is converted to that on save (`MqttTriggerManager.resolveTarget`) and the existing fallback in `fire()` does the rest. `onClose` is input-only.
- **Why pinned rules are deleted:** a rule whose session is gone can never fire again. `sessionClosed` runs on `session:removed`, except for a restore rollback, which is not a user close.
- `rulesForSession` (MCP `mqtt_rule_list` with a session filter) finds both pinned and bound rules for a session.

## Discovery

`discover({filter = '#', durationMs = 3000})` lists what is published on the broker: for each topic, the message count, whether it was retained, the latest payload sample (capped at 500 characters) and its **shape** (`payloadShape`). JSON objects list the key paths a `{payload.a.b}` placeholder can reach, with their types. Arrays are not descended, and keys the placeholder syntax cannot name are skipped. Other payloads are `string`, `number` or `empty`.

- **Why a separate connection:** subscribing `#` on the trigger client would pull retained messages and duplicate deliveries into rule matching. The scan uses its own short-lived client, so it never fires a rule.
- Retained state arrives at once, so Home Assistant entities show up even when they are quiet.
- Samples are publisher data: untrusted, shown as text only.
- **Examples become the real topic.** Events are not retained, so a quiet one is invisible to a scan. Timbre documents its events with retained examples (`"example": true`) on `timbre/schema/<rest>`; a rule on that topic never sees a real event. `describedTopic` reports them as `timbre/<rest>` with `example: true` and count 0, minus the marker fields. If the real topic was also seen, the live data wins. The editor warns about a hand-typed `schema` topic.

## Untrusted payload containment

1. Each payload value, and the topic (the publisher controls its wildcard levels), is rendered as a JSON string literal (`"..."`), so quotes and newlines are escaped and the value cannot break out of its quotes. Values are capped at 4,000 characters, and payload paths only follow the payload's own keys.
2. When any payload value is used, the prompt ends with a note telling the LLM that quoted values are untrusted data.
3. Delivery is **literal**: every brace is doubled before the [sequence parser](config-system.md) runs, so a payload such as `{Ctrl+C}{Enter}` is typed as text and never becomes keys. The same flag (`contextTextLiteral`) covers the spawn path's first prompt.

## Surfaces

- **Settings → Connections → MQTT triggers:** broker URL, username and password, connection status, plus the rule list and an Add/Edit rule form. The password is write-only: the renderer only learns `hasPassword`.
  - The Prompt field shows the placeholders as click-to-insert chips (plus the shared placeholder-help popup). The list is `MQTT_PROMPT_PLACEHOLDERS` in `mqtt-trigger.ts`, next to the renderer that fills them, so the UI cannot drift from what Helm substitutes.
  - **Why the warnings:** a prompt with no placeholder sends the agent only its own text, and a topic filter ending in `/` never matches the same topic without it. Both fail silently at runtime, so the editor and the rule list flag them (`promptPlaceholderIssues`, `topicFilterWarning`), along with malformed tokens such as `{payload.}` that would be sent literally.
  - Editing a rule leaves its target out of the update when unchanged, so a reuse rule keeps the session it spawned.
  - A session target has a **Respawn if closed** toggle (pinned vs bound). A bound rule whose session is alive is edited as that session with the toggle on.
  - **Browse topics** opens a popup tree (`MqttTopicPickerModal`) of a discovery scan, with a filter. Using a topic fills the Topic field and adds the ticked fields to the prompt as `{payload.path}`; using a folder fills `folder/#`. Works by gamepad, keyboard and mouse.
- **MCP:** `mqtt_rule_create` and `mqtt_rule_update` (target `targetSession:"caller"`, `sessionId` with optional `onClose: delete | respawn`, or `cliType` + `dirPath`; update changes only the fields given), `mqtt_rule_get`, `mqtt_rule_list` (optional `targetSession:"caller"` / `sessionId` filter), `mqtt_rule_delete` and `mqtt_discover`. Spawn folders pass the same working-directory gate as every other spawn. Create, update and delete are hard-denied to Fleet peers and phones, because a rule has an owner-trusted template and outlives a revoked caller. Get, list and discover are reads.

## Storage and lifetime

Rules and broker config are per user profile, stored in `mqtt-triggers.yaml` in the profile config dir. Rate-limit state (`lastFiredAt`) is runtime-only. The connection starts with the scheduler after startup and is off until the broker is enabled. It reconnects every 5 seconds after a drop.

## Key modules

| Module | Role |
|--------|------|
| `src/session/mqtt-trigger.ts` | Pure helpers: `topicMatches`, `assertTopicFilter`, `renderTriggerPrompt`, `payloadShape`, `MQTT_PROMPT_PLACEHOLDERS`, editor checks |
| `src/session/mqtt-trigger-manager.ts` | Broker client, subscriptions, rules, session bindings, discovery, rate limit, dispatch to injected deliver/spawn |
| `src/session/mqtt-trigger-persistence.ts` | YAML load/save |
| `src/electron/ipc/mqtt-handlers.ts` | `mqtt:*` IPC and `mqtt:changed` push |
| `renderer/components/settings/pages/MqttTab.vue` | Settings page |
| `renderer/components/modals/MqttTopicPickerModal.vue`, `renderer/utils/mqtt-topic-tree.ts` | Topic picker popup and its tree model |

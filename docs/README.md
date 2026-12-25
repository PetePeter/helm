# Helm Documentation Index

**Orientation**

| Document | Content |
|----------|---------|
| [modules.md](modules.md) | Module reference table — all modules including Vue stores, composables, and SFC components |
| [file-structure.md](file-structure.md) | Complete directory tree with per-file descriptions |
| [build-and-test.md](build-and-test.md) | Build commands, output paths, build notes, tech stack details |
| [config-system.md](config-system.md) | Profile YAML, binding types, sequence parser syntax, stick/dpad config |
| [user-profiles.md](user-profiles.md) | User profiles — per-profile config dirs + runtimes, MCP/phone routing, admin role, PIN, spawn-cwd confinement, active-profile event gating; not an OS sandbox |
| [css-architecture.md](css-architecture.md) | CSS ownership, global exceptions, tokens, primitives, and selection states |
| [config-boundary.md](config-boundary.md) | Where writable config/logs/temp live, seeding, legacy migration |
| [trash-folder.md](trash-folder.md) | The one folder, chosen by the user, for what may be deleted but cannot be: what goes in, how it is moved, what sessions are told |
| [session-temp-folder.md](session-temp-folder.md) | Each session's own temp folder: `TEMP`/`TMP`/`TMPDIR`/`HELM_TMP`, which sessions get it, how to keep them all in another place, when it is deleted, rules and limits |
| [sandbox-mode.md](sandbox-mode.md) | Sandbox mode — a second, isolated Helm from a build, beside the real install: own paths/lock/MCP/tokens, settings-only seed, scratch project + dir guard, services off, agent driver, emulator phone bridge |
| [self-update.md](self-update.md) | Launch-time GitHub release check, silent NSIS self-update + relaunch, version picker (incl. downgrade) |
| [preload-api-boundary.md](preload-api-boundary.md) | IPC/contextBridge boundary rules |
| [settings.md](settings.md) | Full-screen settings — page registry, grouped nav, gamepad pane model, autosave, tinted-fill selection |
| [onboarding.md](onboarding.md) | First-run flow, Configure hub, completion persistence, and extension points |
| [docking.md](docking.md) | Dock workspace — pane registry, tabs/splits/edge docks, rails, close & restore, chips-in-pane |
| [grid-window.md](grid-window.md) | Multi-session grid window — select rows, Open grid, one place per session, tiles per page, tap-Ctrl HUD, zoom, per-monitor bounds, gamepad (pad cursor, A/B focus, LB/RB paging, which window gets the pad) |
| [android/README.md](../android/README.md) | Android companion app — Gradle build, permanent applicationId/keystore rules, derived versionCode, Node↔JVM toolchain boundary |

**Input & terminals**

| Document | Content |
|----------|---------|
| [controls.md](controls.md) | Gamepad button + keyboard mappings, navigation priority chain |
| [gamepad-input-model.md](gamepad-input-model.md) | **Proposal, not shipped** — pane-addressed gamepad model, shared input contract, command registry + radial wheel |
| [uat-review-mode.md](uat-review-mode.md) | Walkthroughs for live UAT, saved evidence and designs, Android controls, annotated issues and the fixed-step recap |
| [keyboard-routing.md](keyboard-routing.md) | Keyboard router — one listener, declared precedence, per-screen handlers, focused-vs-visible ownership |
| [terminal-architecture.md](terminal-architecture.md) | PTY stack, input/output routing, activity dots, key modules |
| [push-heartbeat.md](push-heartbeat.md) | Push heartbeat — detects late or lost main-to-window pushes, one log warning, throttled state fetch by call; cause of the fault not found |
| [pc-stats.md](pc-stats.md) | PC stats — CPU, RAM and local fixed disks: the data contract, desktop channel, phone read, and how it is measured |
| [api-tools.md](api-tools.md) | API tools — Helm-hosted agent loop over an OpenAI-compatible endpoint, ticked tools, cache-first prompt, auto chat reply |
| [comfyui.md](comfyui.md) | ComfyUI sessions — profiles and sizes, the serialized GPU queue, and the reply an LLM gets when it asks for an image or video |
| [pattern-matcher.md](pattern-matcher.md) | Per-CLI regex rules over PTY output — send-text and wait-until schedules |

**Session features**

| Document | Content |
|----------|---------|
| [session-list-rows.md](session-list-rows.md) | Session List row anatomy — two lines, two-chip budget, one status icon, hover actions, slim groups, hidden footer link; responsive aligned preview column and nesting (`depth`) contract |
| [session-list-previews.md](session-list-previews.md) | Session List rows — passive PTY tail (Off / 1–8 lines setting), message-flight envelopes (hold/ack) |
| [chat-tab.md](chat-tab.md) | Desktop Chat pane — top-level session threads, origin tags, context header, and broker fan-out |
| [factory-pane.md](factory-pane.md) | Factory dock pane — the factory floor [board](factory-pane.md#board) (a band per SM, live work by stage, Queued/Done counters), pending-question banner, quota meters, settings, shared session menu, `openFactoryPane`; the Session List factory tree, All/Factory/Normal filter and collapsed chat reminder |
| [runtime-groups.md](runtime-groups.md) | Custom cross-directory groups, exclusive membership, restore-to-group, drag/close flows |
| [recycle-bin.md](recycle-bin.md) | Closed recoverable sessions — 3-day rolling bin, restore-with-resume |
| [session-freeze.md](session-freeze.md) | Prompt-cache staleness (one per-CLI cache timer: Default / Custom / Off), row fade + banners, freeze / auto-freeze, `session_set_frozen` |
| [time-tracking.md](time-tracking.md) | Project time + CLI tokens — 5-minute You/AI slots, Statistics pane (Timesheet + Tokens + Estimates), per-folder token totals, JSONL + CSV |
| [broadcast.md](broadcast.md) | One notice from the user to every root session — who gets it, desktop and phone contract, request ids, no-reply marker, chat history field |
| [mission-statement.md](mission-statement.md) | Per-session mission TL;DR — pinned bar above the terminal, `session_mission_set`, 500-char limit, `[HELM_MISSION]` hook reminder |
| [draft.md](draft.md) | Per-session draft — one plain-text pad the user (dock pane) and the session's LLM (`session_draft_*`) both write, stale-write refusal, 64 KB cap, deleted with the session |
| [todos.md](todos.md) | Per-session LLM-maintained todo list — `session_todo_*`, read-only Todos pane, done/total session-row chip, and compaction/reset context |
| [user-tasks.md](user-tasks.md) | User Tasks — post-it board of work only the user can do, posted by the user or any AI; snapshot author + owned attachment copies, `user_task_*`, desktop pane + Android |
| [session-eta.md](session-eta.md) | LLM-set session finish estimate, persisted MCP record, desktop row timer with learned (~N) range, Statistics → Estimates accuracy tab, hook reminder |
| [handover.md](handover.md) | Compaction handover — a note carried across a session's own `/compact`, pasted back on the next lull |
| [quick-compact-switch-cli.md](quick-compact-switch-cli.md) | Quick Compact + Switch CLI — strip the hook-reported transcript, reload it into a cleared session or a different CLI |
| [tools-and-roles.md](tools-and-roles.md) | Settings → Tools and Roles — status box (hooks per login folder, account, enforcement, cache), Account card and quota cap, Roles page edited in place, narrow / gamepad layout |
| [software-factory.md](software-factory.md) | Software Factory (backend) — roles layered on CLI types (write scope, canSpawn, brief), factory instances, layered enforcement, worktree-per-plan workers, merge/close gates, `role_*` / `factory_*` |
| [artifact-viewer.md](artifact-viewer.md) | Ephemeral per-session versioned md/html reports, per-session on-disk store (write-behind, lazy bodies, verified migration from artifacts.yaml), sanitized render, `helm-img://` protocol |
| [flash-attention.md](flash-attention.md) | The grab-the-user session flash — accent colour, contrast, pulse/solid phases |

**Planning & scheduling**

| Document | Content |
|----------|---------|
| [memory.md](memory.md) | Memory as a knowledge graph — atoms, note kinds with evidence and verification, similar-on-write, typed links, MiniSearch ranking, cross-project search + privacy |
| [directory-plans.md](directory-plans.md) | Directory Plans — DAG work items, lifecycle, canvas, layout, badges |
| [plan-chat.md](plan-chat.md) | Talk to a plan — the user's conversation with everyone on a plan: targets, one answer, waking, desktop and phone contract, colour numbers |
| [plans-file-structure.md](plans-file-structure.md) | On-disk plan file layout |
| [scheduled-task-history.md](scheduled-task-history.md) | 7-day rolling run log of scheduled-task executions |

**Integrations**

| Document | Content |
|----------|---------|
| [chat-fan-out.md](chat-fan-out.md) | Transport-agnostic chat — ChatBroker fan-out, ChatBridge, `chatBindings`, the mobile chat surface and its wire records |
| [apk-distribution.md](apk-distribution.md) | Android APK delivery — GitHub release asset per tag, signer verification, version-pinned QR/URL, why R8 is off |
| [mobile-app.md](mobile-app.md) | Android companion behavior, transport rationale, and limitations |
| [mobile-tablet.md](mobile-tablet.md) | Android domain boundaries and the shared phone/tablet workspace |
| [voice-operator.md](voice-operator.md) | "Call Helm" — Android voice call to the operator/picked session, CallController state machine, audio routing FGS; the desktop "Helm" operator singleton (role=operator, route-only) |
| [mobile-ble-transport.md](mobile-ble-transport.md) | Phone ↔ Helm BLE link — Helm as central, GATT characteristics, chunk framing, link ownership and online state, cross-language vectors |
| [mobile-lan-transport.md](mobile-lan-transport.md) | Phone ↔ Helm LAN link — Helm listens, transport ranking (LAN preempts BLE), generations, address push over the authenticated channel |
| [mobile-secure-channel.md](mobile-secure-channel.md) | Phone ↔ Helm app-layer encryption — X25519 + SAS handshake, AEAD framing, cross-language vectors |
| [mobile-pairing.md](mobile-pairing.md) | Phone pairing — SAS confirmation, device registry keyed on machineId, atomic finalize, revocation |
| [mobile-gate.md](mobile-gate.md) | Phone call boundary — `mobile:<deviceId>` proxy identity, allow-list + hard-deny, ownership, rate limit |
| [fleet.md](fleet.md) | Cross-machine peer MCP proxy — TLS-WS transport, PSK + TOFU pinning, SAS pairing, InboundCallGate |
| [remote.md](remote.md) | Remote — a fleet peer's session as a local row you drive directly; adopted `PtyProcess`, attach-as-grant, notifications, `peer_attach` |
| [mqtt-triggers.md](mqtt-triggers.md) | MQTT triggers — broker topic filter → prompt in an existing/spawned/reused session, pinned vs bound (respawn) bindings, topic discovery, rate limit, literal quoted payloads, `mqtt_rule_*`, `mqtt_discover` |
| [cli-hooks.md](cli-hooks.md) | CLI hooks — /hooks + installer (per login folder for second accounts), activity/context alerts, editable hook injections, per-CLI context limits, ranking, reminders |
| [helm-mcp-protocol.md](helm-mcp-protocol.md) | Helm MCP wire protocol |
| [helm-mcp-client-guide.md](helm-mcp-client-guide.md) | Guide for AI clients using the Helm MCP tools |
| [helm-session-info.md](helm-session-info.md) | `session_info` surface |

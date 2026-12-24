# Sandbox mode

A second, fully isolated Helm instance, run from a build **alongside your real install** without touching it.
It exists so a developer or an AI agent can try a new build — UX-review a merged feature, drive it, break it —
while the real Helm keeps running live sessions.

Invariant 4 (config boundary) still holds: every writable path resolves to a per-user dir. Sandbox mode just
points that dir somewhere else.

## Launch

```bash
npm run build && npm run sandbox                  # launch attached to this terminal
npm run sandbox -- --build                        # same, building first
npm run sandbox -- --name=ux-review --mobile      # named sandbox, with its own phone bridge (below)
```

`npm run sandbox` does **not** build unless you pass `--build` (or nothing is built yet): a build writes `dist/` in the checkout, and a real dev Helm run from the same checkout loads that `dist/`. It seeds the sandbox from your real settings the first time its dir is used, then never again.
Close the window to quit. **Only one sandbox runs at a time** (see [One at a time](#one-at-a-time)).

By hand: `electron . --sandbox[=<dir>]`, or set `HELM_SANDBOX_DIR`. Any `--sandbox-*` flag activates sandbox
mode, so a typo can never fall through to starting the real instance.

| Flag / env | Effect |
|---|---|
| `--sandbox` / `--sandbox=<dir>` / `HELM_SANDBOX_DIR` | Activate. Default dir `%LOCALAPPDATA%\helm-sandbox\<name>` |
| `--sandbox-name=<n>` / `HELM_SANDBOX_NAME` | Name (title prefix, badge, default dir). Default `default` |
| `--sandbox-seed` | Copy the real **settings** in on first use of the dir |
| `--sandbox-reseed` | Refresh those copies (overwrites the sandbox's own settings files) |
| `--sandbox-allow-dir=<path>` (repeatable) / `HELM_SANDBOX_ALLOW_DIRS` | Let projects/sessions use this real directory |
| `--sandbox-enable=<svc,…>` | Re-enable an off-by-default service (see below) |
| `--sandbox-mobile` | Run ONLY the LAN phone bridge — shorthand for `--sandbox-enable=mobile-lan` |
| `--sandbox-mobile-host=<ip>` / `--sandbox-mobile-port=<n>` | Bind elsewhere than loopback / fixed port (default: probed) |
| `--sandbox-port=<n>` | Fixed MCP port (default: probed) |
| `--sandbox-debug-port=<n>` | Chromium remote-debugging port, loopback only. Only honoured inside a sandbox |

A sandbox dir may never be, contain, or live inside the real Helm data dir, or be a drive root — the launch is
refused.

## What is isolated, and how

Everything that could collide with the real instance, and how each is handled:

| Collision surface | Handling |
|---|---|
| userData, config, logs, tmp, session-data, profiles, artifacts, attachments | `defaultAppDataBase()` answers with `<sandbox>/appdata`, so every no-arg path helper and every import-time path constant (logger, `persistence-paths`) resolves under the sandbox dir. The bootstrap is the **first import** of `main.ts` for exactly this reason (`tests/sandbox/sandbox-bootstrap-order.test.ts`). Electron `appData`, `userData`, `sessionData`, `logs`, `temp`, `crashDumps` are set explicitly; `TEMP`/`TMP` point at `<sandbox>/tmp` |
| Large-text temp files | Read `%APPDATA%` directly before; now routed through `getTempDir` |
| Single-instance lock | The real Helm takes none. A sandbox takes Electron's lock keyed on its own userData, so a second launch of the **same** dir exits |
| Taskbar grouping / toasts | Windows AUMID is `com.helm.desktop.sandbox.<name>`, not the real id |
| MCP server | Own port (probed from 47600–47699, stable per name; the real port is never chosen) and own bearer token, enforced into the sandbox's `settings.yaml` on **every** start. A seeded/real token is never kept |
| Session tokens | Signed with the sandbox's own secret: valid against the sandbox, rejected by the real Helm and vice versa |
| Ambient `HELM_*` env | A sandbox launched from a Helm session would inherit that session's token/URLs. They are scrubbed at boot, so no sandbox PTY ever sees the real session's credentials |
| CLI hooks | See [Hooks](#hooks) |
| Global CLI MCP registration (Settings → MCP → Global CLI Setup) | Those commands rewrite the user's real `~/.claude.json` / `~/.codex/config.toml` at this instance's port. In a sandbox the Run buttons are disabled and a warning shows |
| CLI → Helm MCP (`401` in a sandbox) | Per-launch `--mcp-config` / `-c mcp_servers.helm.url=…`, see [Hooks](#hooks) |
| Phone bridges | See [Disabled by default](#disabled-by-default) and [Phone bridge](#phone-bridge-for-an-android-emulator) |
| Window marker | Title prefixed `[SANDBOX <name>]` (also on non-main windows and the document title) and a solid **magenta** badge bottom-right — `--sandbox` colour, used nowhere else, not a status colour or an activity dot |
| Global shortcuts, tray, login item, OS protocol handlers | Helm registers none; the `helm-img`/`helm-artifact` schemes are in-process only |
| Gamepad | Shared hardware. Chromium only delivers pad input to the **focused** window, so the focused instance responds |
| ComfyUI tool installer | Writes under `%LOCALAPPDATA%\Helm\tools` — outside any sandbox dir — so it is off |

### Seeding: settings only

`--sandbox-seed` copies, read-only, from the real install:

- `settings.yaml`, reduced to an **allow-list** of keys — `activeProfile`, `hapticFeedback`, `notifications`,
  `onboardingCompleted`, `escProtectionEnabled`, `sorting`, `editorPrefs`, `voice` (tool paths), `suggestionScoring`,
  `reminderDelivery`, `hookInjections`, `hooks`. Everything else — `mcp`, `mobileLan`,
  `fleet`, `operator`, `sessionGroups`, layouts, `sidebar`, `filterPreferences`, and any key added in a later
  release — stays behind until someone reviews it
- `input-config.yaml`, `bindings.yaml`
- profile 1's `cli-types.yaml` (tool settings) and its binding `profiles/*.yaml`

Every copied file is parsed and **scrubbed of secrets**: an `env` entry or object key whose name says
key/token/secret/password/credential/authorization is blanked, a value shaped like a secret (`sk-…`, `ghp_…`, JWT,
`Bearer …`) is blanked whatever its name, and one embedded in a command line is replaced in place. `${VAR}`
references and ordinary values (`CLAUDE_CONFIG_DIR`, base URLs) are kept so tools still resolve. A file that does
not parse is not copied. The marker records how many values were blanked, never the values.

It never copies projects, project dirs, plans, sequences, contexts, memories, sessions, scheduled tasks, MQTT
rules, artifacts, attachments, logs, user-profile registry, hooks, **or any secret/pairing store**. They are
absent by construction (an allow-list), not by a skip list. The source is only ever read; the seeder refuses to
run if source and target overlap. A `seed-manifest.json` marker makes it run once.

### Scratch project and the directory guard

A fresh sandbox knows exactly one project, **Sandbox workspace**, at `<sandbox>/workspace`. Sessions with no
cwd start there, never in your home dir.

`validateProjectDirectory` — which every project create, added folder and PTY spawn passes through — refuses a
directory outside the sandbox dir unless `--sandbox-allow-dir` names it. Paths are resolved through symlinks and
junctions, so a link inside the workspace cannot smuggle a real repo in.

### Disabled by default

Re-enable with `--sandbox-enable=<name>` (comma list). BLE can **never** be re-enabled: the radio is the real
Helm's.

| Service | Off means |
|---|---|
| `mobile-lan` | No phone LAN bridge. (BLE is always off in a sandbox.) `--sandbox-mobile` turns this one on |
| `fleet` | No cross-machine peer transport or discovery |
| `scheduler` | Scheduled tasks and keep-warm pings do not fire. (Auto-freeze of idle sessions still runs: it only flips a local flag and sends nothing) |
| `mqtt` | No broker connection or trigger rules |
| `updater` | No GitHub check, download or installer run (an installer would otherwise replace the **real** install) |
| `voice` | No voice-operator session |
| `comfyui` | Bundled ComfyUI tools not installed |

Telegram no longer exists in Helm. Telephony (Timbre) is a CLI-side MCP server, outside Helm.

### Hooks

`helm-hook` finds its Helm through the **PTY environment**, not a port file: `HELM_HOOK_URL` and a per-session
`HELM_MCP_TOKEN`. A sandbox-spawned CLI therefore reports to the sandbox with **no change to the hook binary**,
and the real Helm never receives it (wrong port, token signed with a different secret).

The sandbox never installs, updates or removes the global hook files (`~/.claude/settings.json`,
`~/.codex/hooks.json`, `~/.copilot/hooks/helm.json`): `hooks:install` / `hooks:uninstall` are refused. Hook status
is read **read-only against the real install's shim path**, so Settings → CLI Integrations reports truthfully and
shows a sandbox note — including when hooks are missing.

**MCP from sandbox CLIs.** Claude and Codex register Helm's MCP once, **globally**, at the real instance's fixed URL
(the token and session id come from the PTY env, the URL does not). Left alone, a sandbox CLI would dial the real
port with a sandbox token and get a `401`. So in a sandbox the spawn path appends, to that one launch only:

| CLI | Appended (last on the line) | Effect |
|---|---|---|
| Claude | `--mcp-config <sandbox>/mcp-claude.json` | The file's `helm` server points at the sandbox port and keeps `${HELM_MCP_TOKEN}` / `${HELM_SESSION_ID}` as per-launch placeholders, so each session authenticates as itself. It overrides the global `helm` entry; `--strict-mcp-config` is **not** used, so your other MCP servers still load |
| Codex | `-c mcp_servers.helm.url=http://127.0.0.1:<port>/mcp` | Overrides only the URL; the `bearer_token_env_var` (`HELM_MCP_TOKEN`) from the global entry still supplies the session token |
| Copilot | `--disable-mcp-server helm --additional-mcp-config @<sandbox>/copilot-mcp/<session>.json` | Copilot's global config bakes the **real** shared token into a literal header, so left alone a sandbox Copilot session would authenticate to the real Helm. The global `helm` entry is switched off by name and a per-session file adds a `helm-sandbox` server carrying that session's own token. (Both flags are documented in `copilot --help`; the precedence of a *same-named* entry is not, which is why it is disabled rather than overridden.) |
| opencode | env `OPENCODE_CONFIG_CONTENT={"mcp":{"helm":{…sandbox url…}}}` | Inline config, highest precedence; the token stays `{env:HELM_MCP_TOKEN}`. opencode has no hook provider, so it is recognised by name. The variable name is confirmed in the opencode binary; precedence follows opencode's documented config order and was not exercised live |
| Plain shells, unmapped tools | nothing | |

The family comes from the CLI type's `provider`, else the words in its name and commands. Resume
commands get it too. `~/.claude.json`, `~/.codex/config.toml`, `~/.copilot/mcp-config.json` and opencode's config are never touched, and a non-sandbox launch is
byte-for-byte what the CLI type says. Claude's `--mcp-config` is variadic, which is why the arguments go last.

Verified end to end: a sandbox Claude session called `session_info`, the **sandbox** answered as that session, and
the real Helm's log recorded nothing. (Claude shows its folder-trust prompt in a new workspace, with the cursor on
*No, exit* — send `{Down}{Enter}`. Helm holds the session's first prompt until that prompt is
answered, so its Enter can no longer pick *No, exit*, and answers it when it shows the session's folder, see
[software-factory.md](software-factory.md#folder-trust-for-new-worktrees).)

Two things a sandbox cannot isolate: your CLI types' own commands run as configured (for example a
`codex-profiles load …` prefix switches the real Codex profile), and Claude itself records folder trust and
transcripts for the workspace path under your real `~/.claude`.

### Testing with real CLIs

A sandbox isolates Helm, not the CLI it starts: a real CLI still uses your real login folder. Prefer the
[mock CLIs](#mock-clis). For testers, people and agents alike:

- A sandbox test must not write to the user's real CLI config. Answering a folder-trust prompt already does.
- Do not copy sign-in files into a sandbox.
- Where a CLI cannot be kept away from the real config, ask the user before starting it.

## Mock CLIs

For tests, start a sandbox that has no real CLI at all:

```bash
npm run sandbox:drive -- launch --mock-clis --name=my-test
```

It needs a **new** sandbox: one that already has other CLI types is refused, and so is `--reseed`. A folder that is, or leads by a link into, a real CLI folder is refused too. Its CLI types are
Mock Claude and Mock Codex (each also as *no hooks* and *unknown question*, Claude also as *no provider*), Mock Copilot, and `cmd`.
`tools/mock-cli/` is development only; the installer does not contain it.

- **What it does:** folder trust, input box with bracketed paste, turns, a permission prompt, hooks (sent to the
  sandbox's own `/hooks`), a conversation id, resume, `/clear` (Codex: `/new`), exit. Codex sends `SessionStart` only
  with its first turn. On Windows a mock needs about a second to start. In a prompt, Enter picks the **marked** answer, as in the real CLI.
- **Steering:** a message containing `mock:permission`, `mock:busy 20` (seconds) or `mock:exit 1` (code).
- **What it received:** `<sandbox>/mock-cli/<type>/logs/<session id>.jsonl` has every read with its raw bytes and time,
  what it meant, and which answer it chose.
- **Its folders:** every mock type sets `CLAUDE_CONFIG_DIR` and `CODEX_HOME` to its folder in the sandbox. Keep that:
  Helm itself writes folder trust for Codex factory sessions, and without `CODEX_HOME` that goes to the real `~/.codex`.
- **It stays a mock sandbox:** `<sandbox>/mock-clis.json` marks it. Every later start, also a direct one without the flag,
  refuses links among its mock folders and never seeds the real CLI types.
- **Its home:** `<sandbox>/mock-cli/home`, made again when missing.
  So Helm's hook status and its other home readers do not look into your real `~/.claude`, `~/.codex` or `~/.copilot`.
- **Screens** (`screens.mjs`) come from recordings: Claude's trust prompts and main screen, the text of Codex's trust
  prompt, and the text of Copilot's permission prompt. Everything else says *MOCK, not recorded*; do not add a screen
  from memory. Such a placeholder shows what Helm does with its input, not that Helm knows the real screen.
- **Not covered:** Copilot hooks, transcripts, status line, MCP calls. A report must say *tested with a mock CLI, not
  the real one*.

## One at a time

Sandbox windows must not pile up. The launcher enforces **one sandbox machine-wide**, from live process command
lines (the exact `--sandbox=<dir>` flag — never the word "sandbox": the real Helm carries
`--disable-gpu-sandbox`):

- the same dir already running → it is **reused** (`reused: true`), nothing new starts
- a different sandbox running → launch **fails**: `already running: a sandbox is up (pid …); use stop first`

`stop` signals only the pid recorded in the sandbox dir (`sandbox.json` / `sandbox.pid`), and only while that
pid's command line still carries `--sandbox=<this dir>`. A recycled pid, or the real Helm, is never signalled; the
stale record is dropped instead. `stop --all` stops every running sandbox, each matched on its own flag.

## Driving the sandbox (for agents)

`scripts/sandbox-drive.mjs` (`npm run sandbox:drive -- <command>`) operates a sandbox over its remote-debugging
port (loopback only; default **9333**, next free port if taken) and its own MCP server. Raw CDP over the `ws`
package Helm already ships — no new dependency. Output is **one JSON object per line**; screenshots are written to
a file and reported by path. Exit code 0/1. Add `--name=<n>` (or `--dir=<path>`) to address a non-default sandbox.

| Command | |
|---|---|
| `launch [--seed] [--build] [--mobile] [--debug-port=N] [--enable=…] [--allow-dir=P]` | Start (guarded, see above) and wait until the MCP endpoint answers. Prints `sandbox.json` (pid, `mcpUrl`, `mcpToken`, `debugPort`, `mobile`). Does not seed unless `--seed`; builds only if `--build` or nothing is built |
| `status` / `list` / `stop [--all]` | Liveness / all running sandboxes / stop |
| `windows` | `{i,title,url}` per window |
| `shot [--window N] [--out f.png] [--selector css]` | Screenshot a window or one element. Default `<sandbox>/shots/shot-<time>.png` |
| `click <css\|text=…>` | `text=Foo` = deepest visible element containing *Foo*; `text="Foo"` = exact; `--nth=N` |
| `type <css> <text> [--clear] [--keys]` | `--keys` sends real key events (use for xterm: `type .xterm-helper-textarea "dir" --keys`) |
| `press <key>` · `hover <css>` · `wait <css> [ms]` | `Enter`, `Escape`, `Control+K`, … |
| `text <css>` | `innerText` — read the DOM without a screenshot (`text .xterm-rows` is the terminal) |
| `eval <js>` | Evaluate in the renderer, return JSON |
| `mcp <tool> [jsonArgs] [--as=<sessionId>]` | Call a tool on the **sandbox's** MCP server. `--as` signs a session token with the sandbox's own secret, for tools that need a caller identity (`session_send_input` needs a *different* live session as the caller) |

The debug port is loopback-only and exists only in a sandbox, but any process of the same user can drive a window
through it — treat it like the sandbox's MCP token.

The window is driven with **emulated focus**: it does not need to be in front, and the driver never raises it or
takes your keyboard focus.

```bash
D="node scripts/sandbox-drive.mjs"
$D launch                                   # {"name":"default","pid":…,"mcpUrl":"http://127.0.0.1:47…/mcp",…}
$D shot                                     # {"ok":true,"shot":"…\\shots\\shot-….png"}
$D mcp tool_list                            # find the shell CLI type id
$D mcp session_create '{"cliType":"<id>","name":"probe","dirPath":"<sandbox>\\workspace"}'
$D click "text=probe"                       # select it in the session list
$D text .xterm-rows                         # read its terminal
$D stop                                     # always end with stop; `list` must then print nothing
```

Every run **ends with `stop`**, followed by a check that no sandbox process remains (`list` exits 1 with no output).

## Phone bridge for an Android emulator

`--sandbox-mobile` runs **only** the LAN phone bridge — its own, separate from the real Helm's:

- **Own ports.** Phones on `N`, first pairings on `N+1`, probed from 47700–47749 (stable per sandbox name). Never the
  real `47475`/`47476` or anything adjacent to the real pair.
- **Loopback only.** Bound to `127.0.0.1`: an Android emulator reaches the host's loopback as **`10.0.2.2`**, and
  nothing else on the network can reach it. `--sandbox-mobile-host=0.0.0.0` exposes it to the LAN for a physical
  phone, only if you ask.
- **Own identity and stores.** Its own `mobile-devices.yaml`, `mobile-secrets.yaml`, chat journal and audit file
  under the sandbox dir, and its own machine id (`<hostname>-sandbox-<name>`), so a phone paired to both keeps two
  separate records. The real Helm's paired phones cannot see the sandbox (no BLE, other port, no shared PSKs), and
  the sandbox knows none of theirs.
- **No BLE.** Never started in a sandbox.

`launch --mobile` prints where to dial in `sandbox.json`:
`"mobile":{"host":"127.0.0.1","port":47746,"pairingPort":47747,"emulatorAddress":"10.0.2.2:47746","emulatorPairingAddress":"10.0.2.2:47747"}`.

### Pairing flow

Nothing is bound until pairing is armed or a phone is paired (same as the real bridge).

1. `mcp mobile_pair_start` — arms pairing; the pairing listener binds on loopback at `pairingPort`.
2. In the emulator's Helm app, pair **over LAN/Wi-Fi** and enter host **`10.0.2.2`**, port **`<pairingPort>`**
   (the `emulatorPairingAddress` above). Settings → Mobile in the sandbox shows the same address.
3. `mcp mobile_pair_status` — wait for `awaiting-sas`; it reports the six digits. Compare them with the emulator's
   screen.
4. `mcp mobile_pair_confirm '{"accepted":true}'` (and confirm on the emulator).
5. `mcp mobile_device_list`; if the new device's allow-list is empty, grant it with `mcp mobile_device_allow`.

After pairing, the emulator reconnects to `10.0.2.2:<port>` (the sandbox advertises that address to it).

## Implementation map

| File | Role |
|---|---|
| `src/utils/sandbox-state.ts` | Leaf: the active-sandbox singleton and the service gate (`isServiceAllowed`) |
| `src/utils/sandbox.ts` | Leaf: flag parsing, dir safety, seed, port picking, settings enforcement, dir guard, env scrub, phone policy |
| `src/electron/sandbox-bootstrap.ts` | First import of `main.ts`: activate before the logger loads |
| `src/electron/sandbox-startup.ts` | `whenReady` half: seed, enforce, scratch project, publish `sandbox.json` |
| `src/utils/app-paths.ts` | `defaultAppDataBase()` honours the sandbox — the one path chokepoint |
| `src/session/validation.ts` | The directory guard (`assertDirAllowedInSandbox`) |
| `src/electron/ipc/handlers.ts`, `profile-runtime-composition.ts`, `update-handlers.ts`, `config-handlers.ts` | Service gates, hook status/install refusal, loopback phone bridge |
| `renderer/components/common/SandboxBadge.vue` | The marker |
| `scripts/sandbox.mjs` | Launcher: guarded `start`, `status`, `call`, `list`, `stop` |
| `scripts/sandbox-drive.mjs` | The agent driver |
| `tools/mock-cli/` | The mock CLIs: script, screens, input parser, CLI types |
| `tests/sandbox/` | Path isolation, seed, enforcement, guard, services, hooks, phone bridge, launcher, single-instance |

# Helm

## Mission

DIY Xbox controller → CLI session manager. Control multiple AI coding CLIs (Claude Code, Copilot CLI, etc.) from a single game controller. Embedded terminals via node-pty + xterm.js — no external windows. Built as an Electron 41 desktop app on Windows.

> **Scope of this file:** orientation and the invariants that constrain code anywhere in the repo. It is deliberately NOT a feature catalogue — per-feature behaviour lives in [`docs/`](docs/README.md). When you add a feature, document it there and link it from [docs/README.md](docs/README.md); do not grow this file.

## System Overview

```mermaid
graph TB
    XC[Gamepad<br/>Xbox USB/BT · Generic/DirectInput]

    subgraph "Electron App"
        subgraph "Renderer Process"
            UI[UI: Sessions / Settings<br/>Vue 3 + Pinia]
            BGA[Browser Gamepad API]
            TV[TerminalManager → xterm.js]
        end

        subgraph "Main Process"
            IPC[IPC Handlers<br/>domain files + orchestrator]
            SM[SessionManager<br/>EventEmitter]
            PTY[PtyManager<br/>node-pty]
            SD[StateDetector<br/>activity + AIAGENT-* keywords]
            CL[ConfigLoader<br/>Profile YAML]
            FEAT[Feature managers<br/>Plans · Drafts · Artifacts · …]
        end

        UI <-->|contextBridge| IPC
        BGA -->|button events| UI
        TV <-->|pty:data / pty:write| PTY
    end

    XC --> BGA
    IPC --> SM & PTY & CL & FEAT
    PTY --> SD
```

Every feature manager follows the same shape: an `EventEmitter` class in `src/session/`, an injected `persist` sink writing YAML/JSON under the user config dir, IPC channels exposed through the preload bridge, and a renderer composable owning the reactive mirror. Match that shape when adding one.

## Data Flow

```
Gamepad → Browser Gamepad API (renderer polling, 16ms)
  → IPC gamepad:event → debounce (250ms)
    → Resolve binding (the CLI type's binding profile)
      → Execute action (keyboard/voice/spawn/switch/context-menu)

D-pad / left stick navigates sessions and auto-selects the terminal.
Keyboard input routes to the active terminal (PTY stdin), blocked while a
selection-mode modal overlay is visible.
```

Full button/key maps, modal-blocking rules, and stick behaviour: [docs/controls.md](docs/controls.md).

## Invariants

These hold repo-wide. Breaking one is a design change, not a refactor.

1. **Browser Gamepad API is the only input source** — a single input path via Chromium, covering Xbox (standard mapping) and generic/DirectInput (axes-based) pads. The XInput/PowerShell path was removed deliberately; do not reintroduce a second source.
2. **CLIs run in embedded PTYs, never external windows** — node-pty + xterm.js. All keyboard, paste, and sequence input reaches a CLI through PTY stdin. API tools (Helm-hosted agent loops, no CLI) are adopted into PtyManager as a `PtyProcess`, so input still takes the same path — see [docs/api-tools.md](docs/api-tools.md).
3. **Context isolation is enforced** — the renderer never touches Node APIs. New capability = a typed channel in `preload.ts` via `contextBridge` plus a handler in the matching `src/electron/ipc/` domain file. See [docs/preload-api-boundary.md](docs/preload-api-boundary.md).
4. **Config boundary: the repo ships defaults only** — all writable config, logs, and temp files resolve to the per-user app-data dir in BOTH dev and packaged mode. Never write to the repo working tree. See [docs/config-boundary.md](docs/config-boundary.md).
5. **Input is expressed as sequence syntax** — `{Enter}`, `{Ctrl+C}`, `{Wait 500}`, plain text — parsed to PTY escape codes rather than simulating keys. One parser serves bindings, initial prompts, chip actions, and plan delivery.
6. **A session's identity survives restarts** — `cliSessionName` (UUID v4) is Helm's own id, used for fresh spawn. The CLI's resume key is `cliThreadId`, the id its hooks report; resume falls back to `cliSessionName` until a hook reports one. Fresh spawn chain `spawnCommand → command`; resume chain `resumeCommand → continueCommand → command`, with `{cliThreadId}` in templates. See [`cli-types.yaml`](src/config/cli-types.yaml). Persistence is an explicit allow-list: a new `SessionInfo` field must be added to `serializeSession` or it will not survive a restart.
7. **PTY errors never kill the PTY** — session state lives in the main process, so the renderer can crash and reload freely. All PTY operations are wrapped in try-catch that logs and continues; the process may still be alive.
8. **Dots reflect activity, not pipeline state** — green/blue/grey are derived from PTY I/O timing, or from hook-reported activity when CLI hooks are installed (hooks are a second producer of the same events; timing stays as the fallback). Colours stay centralized in `renderer/state-colors.ts`. Never hardcode a dot colour. See [docs/terminal-architecture.md](docs/terminal-architecture.md) and [docs/cli-hooks.md](docs/cli-hooks.md).
9. **AI-authored content is untrusted** — anything an AI produces that gets rendered is contained before display: sanitized against an allow-list when it lands in the app DOM, or isolated in an opaque-origin document under its own CSP (artifacts, markdown and HTML alike — see [docs/artifact-viewer.md](docs/artifact-viewer.md)). Remote peers act under a synthetic proxy identity that can never impersonate a local session.
10. **Vue 3 migration is in progress** — new renderer code is Composition API + Pinia; legacy imperative TS modules coexist during the transition. xterm.js stays imperative. Vite builds the renderer; esbuild builds main/preload.

## Architecture Principles

- DRY, YAGNI, KISS
- TDD — tests first, then implement
- Event-driven, non-blocking
- Composition over inheritance
- Clean separation: input → processing → output
- Document **why**, not **how**

## Build & Test

```bash
npm run build    # Vite: renderer (dist/renderer/) + esbuild: electron (dist-electron/main.js) + preload
npm run start    # Build and launch
npm run package  # Build + package portable Windows EXE to release/
npm test         # Vitest suite
npm run typecheck # tsc (main/preload, tsconfig.electron.json) + vue-tsc (renderer incl. .vue, tsconfig.renderer.json) — gates every merge
```

### Release Workflow (two-step)

```bash
python prepareDeploy.py patch   # Bump version, strip configs, build, package EXE → release/YYYYMMDD-vX.Y.Z/
# ... validate the EXE manually ...
python sendDeploy.py            # Commit, tag, push, upload installer via gh CLI
```

## Reference Documentation

Feature docs live in `docs/` — index with one-line summaries: [docs/README.md](docs/README.md). Tech stack and script details: [docs/build-and-test.md](docs/build-and-test.md).

# UAT Review Mode — Proposal, not shipped

An agent runs user-acceptance testing (UAT) on a build, for example a Cyberfile epic from the factory. The user watches from across the room and only steps in when something is wrong or more evidence is needed.

## Why

Manual UAT means running the installer and setup, then walking through every screen by hand. The agent can do the walking. The user's time goes on judging the results and catching cases the agent missed, such as "that's fine with 1 patient, show me 100."

## Other uses

The same mode covers any walkthrough where the agent presents and the user interjects. For example, the agent can explain a tricky problem step by step: each step is one record with its path, intent and outcome, and the user can ask questions, draw, or request more evidence. UAT is the first use, not the only one.

## Who and where

- **Audience:** one person, the user, reviewing the agent's work. This is not a stakeholder demo.
- **Display:** a regular dock pane in the desktop app, like any other pane. Full screen is not a goal. The pane must still read well on a TV or projector.
- **Controls:** all speech arrives as text. There is no speech pipeline specific to this mode.
  - **PC (primary):** a text input. Type on the keyboard, or use any dictation tool that types into it. Doodling and filing feedback both happen in the pane with the mouse or pen.
  - **Phone (optional):** needs a phone paired over Bluetooth or Wi-Fi. It mirrors the controls and the drawing pad, and uses the existing chat speech-to-text (STT) and text-to-speech (TTS). Nothing depends on it.
  - **Narration:** written text only, shown as captions in the pane. Helm adds no speech output. A paired phone may read it aloud with its existing TTS.
  - **Gamepad:** no role in this mode.

## Source material

- **Live app:** the agent drives the running build.
- **Saved screenshots:** the agent presents evidence from a previous run.
- **On-disk plans and mock-ups:** the agent presents design material (plan docs, Markdown/HTML mock-ups, images) as step content, for walkthroughs of a design before it is built.

## Look

The pane can show any of three layouts, and the user can switch between them at any time:

1. The current frame filling the pane, with captions below.
2. One slide per step, showing the screenshot, the check and the verdict.
3. The live app with a step list in a sidebar.

Mock-ups: [docs/mockups/uat-review-mode/](mockups/uat-review-mode/) — `l1`/`l2`/`l3` are the three layouts, `l4` a content step (Markdown + diagram) while the user has seeked back from live, `l5` the end recap (before/after), `phone` the paired-phone controls (HTML source + PNG each). Follow them for look and layout.

**Seeking:** the user can move freely between steps (slides) already published. When the agent is running, seeking only changes what the user views; the live position stays with the agent and the user can jump back to it. When paused, the agent controls whether its position follows the user's seek.

**Keyboard navigation keeps focus:** seek shortcuts (next/previous step, jump to live) work while the pane's text input has focus and never move focus out of it, so a dictation (STT) tool typing into the input keeps working. Use Alt+Left/Right for previous/next and Alt+End for live. Leave plain typing and Ctrl+Left/Right word movement to the input.

## The step record

For every step the agent records:

- **Path:** how it reached this screen.
- **Intent:** what it is about to demonstrate.
- **Outcome:** the result (pass, fail or needs evidence).

- **Content (optional):** a Markdown or HTML body for the step. In a problem-solving walkthrough the agent is encouraged to explain with diagrams or graphs (for example Mermaid) rather than prose alone. The body is AI-authored, so it renders contained like an artifact (opaque-origin document under its own CSP).

This record is what the agent narrates, what drives the slides and sidebar, and what the end recap draws on.

## Interjections

The user can interrupt at any point, through the pane's text input or the paired phone.

- **Extra case** (e.g. "show 100 patients"): the user picks how it runs each time:
  - **Wait:** the run pauses while a fast agent seeds the data, then the new case is demonstrated.
  - **Queue:** the run carries on, and the new case is demonstrated once its data is ready.
- **Drawing:** a stroke in the pane, or on the paired phone, freezes the frame. The ink shows on both live. The annotated frame is also filed as an issue.
- **Issue:** filed straight away, then investigated, then turned into a plan. If a factory exists, it runs the plan as soon as possible. The UAT carries on meanwhile.

## End recap

Once all steps are done, the agent demonstrates again every step that was fixed during the session. Steps where the user chose **wait** were already re-verified live, so they are left out.

## Known limits

- Pausing the agent does not pause the app under test. Timers, background jobs and animations keep running, so a frozen frame is a snapshot, not a stopped app.

## Open

- Whether the checks come from the epic's acceptance criteria (assumed: yes).

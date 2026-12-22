# Walkthroughs in Helm

Ask the **Walkthrough presenter** to “UAT this epic”, “walk me through this design” or “explain this bug”. Select the presenting session and press **Ctrl+Shift+G** to open or focus **Walkthrough**, even while typing in a terminal. Helm supports one active run at a time. The owner publishes the evidence and the reviewer controls what they see.

Agents can load the built-in [Walkthrough presenter guide](../src/mcp/guides/walkthrough-presenter-guide.ts) with `skill_get(type: "walkthrough-presenter")`.

## Review a step

Give each step a short title in `label`. Write 1–3 sentences in `description` (Markdown, up to 2,000 characters) explaining how you got here, what is visible and what to check. Older steps use `path` and `intent` together. The step list and status dropdown show the outcome. A useful failure note says “$8 shown after adding $2 delivery, expected $10”.

Choose **Frame** for a large image with the record underneath, **Slides** for evidence beside the explanation, or **Sidebar** to keep the steps and issues visible. The [original layouts](mockups/uat-review-mode/) remain visual references. The layout switcher stays pinned at the top of the pane. After a run ends it changes only your view.

Use the progress strip or Alt+Left / Alt+Right to revisit a published step. The banner shows the presenter’s live position. Alt+End returns there. Select a frame when the step has several. Reply in the presenting session’s terminal or Helm chat. Typing leaves a paused walkthrough paused.

For presenters, the user replies in this session's terminal/chat. Read `walkthrough_get` immediately and use `userViewedStepId` to identify the step. This keeps terminal keystrokes unchanged. The returned view reflects lookup time, so confirm the step if the reviewer has moved on.

**Pause does not stop the app.** Ask the presenter to stop actions before inspecting time-sensitive state. Seeking alone leaves the presenter free to continue. Drawing freezes the displayed evidence. Timers and requests in the underlying app can still complete.

## Present a run

Read the acceptance criteria first and make one step per observable check. For a design, read the plan and mock-ups. Call `walkthrough_start` with a title, the project directory as `targetDir` and one source. Keep the returned `walkthroughId`.

| Source | Evidence to publish |
| --- | --- |
| `live` | Drive the app and take screenshots yourself. Pass a local PNG or JPEG as `framePath`. |
| `saved` | Replay saved frames in order. Identify the build and when the evidence was recorded. |
| `design` | Pass a plan or mock-up as `contentPath`. Helm takes a snapshot of a UTF-8 .md or .html file inside `targetDir` (up to 1 MiB). |

For an explanation, prefer Markdown with a fenced Mermaid diagram showing where actual behavior diverges. Keep speculation separate from observations. A design step can be as small as this call to `walkthrough_step`.

```json
{
  "label": "Delivery total",
  "description": "From Basket, open Review order. The summary shows delivery separately. Check that the total includes **delivery**.",
  "contentPath": "design/checkout.md"
}
```

Keep the returned `stepId`. Use either `contentPath` or inline `content` on a call. Append related views with `walkthrough_frame_add` (up to 16 frames per step, 16 MiB each). Adding a frame preserves the selected view. Use `walkthrough_narrate` for short plain-text captions. Record `outcome` and `note` with `walkthrough_step_update`. Leave unresolved checks pending, use pass or fail for tests and evidence for illustrative material.

## Respond to the reviewer

- Use `walkthrough_ask` for a question with distinct options. Call `walkthrough_wait_input` once per event instead of polling. One owner wait can be active. It replaces push delivery while pending. Answers queue until read. Match the question ID and treat a timeout as unanswered.
- When paused, inspect `userViewedStepId` and `liveStepId` with `walkthrough_get`. Use `walkthrough_follow_user` with `follow: true` to join the reviewer. Resume clears following. Check the app again before driving it.
- **Wait** holds progress for an extra case. **Queue** lets the presenter continue other checks during setup. The presenter can suggest a mode with `suggestedMode`. Respect the reviewer’s choice. Use the event’s `caseStepId` for updates. Delegate setup to a fast agent when allowed or seed the case yourself. Set `seeding` to false to present it, then record its outcome to release Wait.

## Mark and file an issue

Choose **Pass** or **Fail** from the status pill on a step, including a step you revisit. Reset restores the agent outcome. A reviewer verdict takes precedence in progress, recap and export. Both values remain visible. The presenter receives a `verdict` event with the step ID. Only the reviewer can change it. A verdict does not complete a pending case.

Click the **pencil** on the preview to draw with **Pen** or **Box**. On a document, the first stroke captures it as a frame. **Done** opens **Raise issue**, **Cancel** discards your marks and the pencil puts the tools away without discarding them. Starting a stroke requests **Pause**. Choose **Raise issue** with or without ink and describe the problem. Helm derives a title from the comment and saves a copy of the marked frame with a linked bug plan.

- **Fix now (wait)** holds progress until the presenter fixes and re-demonstrates the case.
- **Add to queue** leaves the case for later. Resume when ready if drawing paused the presentation.
- **Just try this** queues a check without creating a bug. Use it for exploratory requests, including steps without a frame.

**Clear** in the drawing tools removes your own marks and preserves filed attachments. Click a plan number in the pane or recap to open the plan. The chip shows its current status. An available factory can take ready work through normal intake. A **no factory** status still leaves the plan available.

Read comments, strokes and flattened images with `walkthrough_annotations_get`. Avoid filing a second copy of a reviewer’s plan. For a separate agent finding use `walkthrough_issue_file` with the step ID, title, detail and optionally a frame ID from that step.

### Android remote

Both directions require **negotiated protocol v6**. Older links receive no walkthrough state and cannot send walkthrough commands. Check both builds and reconnect if controls are missing. The phone mirrors the viewed step, caption and an optional preview. Use Back and Next, change layout, pause or resume, comment or request a case. Phone comments go to the presenting session through Helm chat. Read aloud is a phone playback option.

Draw directly on the Android preview. Ink maps back to the original frame even when the phone shows a thumbnail. **Undo mine** removes your own stroke while the frame is frozen. If the view changes, check the current frame before retrying. Use the status dropdown to pass, fail or reset the viewed step. **Raise issue** opens the comment field and the same two filing choices. **Clear** removes this device’s marks only. Without a preview, use the desktop to inspect the evidence.

## Close the run

Finish queued cases and call `walkthrough_recap`. A linked plan reaching done marks the issue fixed. Each affected original step needs one re-demo, even with several fixes. Completed Wait cases are exempt. For each outstanding item, repeat the check and publish a new `walkthrough_step` with the original ID in `recapOf` and a fresh `framePath`. Compare Before and After and record the actual result. A repeat failure still warrants attention.

Only the reviewer can choose **Skip**. `walkthrough_end` refuses to close while recap items remain. Once clear, summarize failures, open issues and skips, then end the run. The ended view is read-only. Use `walkthrough_export` with `format` set to `markdown` to create an artifact with frames.

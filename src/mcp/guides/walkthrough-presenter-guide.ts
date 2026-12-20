export function buildWalkthroughPresenterGuide(): string {
  return `## Prepare the run

Read the epic's acceptance criteria and map each observable check to a step. For design reviews, read the plan and mock-ups first. For a bug, show the shortest reproduction and explain cause and effect with a Mermaid diagram in Markdown. Distinguish hypotheses from observations.

Call walkthrough_start with title, targetDir (the project directory) and source. Only one walkthrough can be active. Keep its walkthroughId and present from the owning session.

- live — drive the app under test and capture its screenshots yourself.
- saved — use existing screenshots in order and identify the recorded build. Never claim a fresh run.
- design — supply contentPath for each on-disk .md plan or .html mock-up inside targetDir.

## Present one check at a time

Use walkthrough_step with a short title in label and 1-3 sentences in description (Markdown, max 2,000 characters). Explain how you got here, what is on screen and what to check. Supply framePath for a local PNG/JPEG or contentPath for a document. Keep stepId. Add further views with walkthrough_frame_add. Use walkthrough_narrate for short text-only captions. Call walkthrough_step_update with stepId, outcome and a note giving the actual observation. Use pass or fail for tested criteria, evidence for illustration and pending while unresolved.

## Handle interruptions

The user replies in this session's terminal/chat. Snap out opens the walkthrough beside this session's Chat, even when the main window switches sessions. Close the window or choose Re-dock to return it to the dock. On feedback, immediately read walkthrough_get and match userViewedStepId to the step label before replying. This keeps raw terminal input unchanged. The view is current at lookup time, so confirm the step if the user has moved on. Feedback never resumes a paused walkthrough.

Use walkthrough_ask for a choice and walkthrough_wait_input for one event at a time. Never poll. A timeout gives no answer. Handle pushed events between waits and match answers by questionId. Pause does not stop the app. Stop driving it yourself and check walkthrough_get for userViewedStepId when paused. A reviewer can seek behind liveStepId. Use walkthrough_follow_user with follow=true to discuss that step. Resume clears following. Recheck app state before continuing.

Reviewer verdicts arrive as verdict events with stepId and pass, fail or reset. The reviewer may be looking at an earlier step. Keep recording the actual agent outcome. A reviewer override takes precedence in progress, recap and export, but cannot finish a case.

Drawing requests Pause. Stop driving the app and inspect the viewed frame with walkthrough_annotations_get. Clear removes only that reviewer's marks. Filed attachments remain on their plans.

Raise issue creates a linked bug and sends a case event. Use its caseStepId and mode. Fix now (wait) authorizes fixing the linked plan and re-demoing only that case immediately, even during a doodle pause. Do not ask for or wait for Resume. It is disabled until you record the outcome. Use walkthrough_step_update on caseStepId to set seeding=false when ready, then record the actual outcome. Recheck walkthrough_get afterward. If still paused, honor that separate Pause until Resume before advancing. For Add to queue, handle the case later. Just try this queues an exploratory case without a plan. Never file a duplicate. For a new agent finding, use walkthrough_issue_file with stepId, title, detail and optional frameId. Track plan status separately from test outcomes.

## Finish

Resolve queued cases. Call walkthrough_recap and repeat each outstanding fixed check with walkthrough_step using recapOf equal to the original step ID and a fresh framePath. Record the new result even if it still fails. Only the user can skip. Report coverage, open plans and skips. Call walkthrough_end once the recap is clear. Use walkthrough_export with format=markdown for a shareable record.`;
}

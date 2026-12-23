/**
 * useBroadcast: the state behind the Broadcast window (docs/broadcast.md).
 *
 * A module singleton, because a send outlives the window: it keeps following up after a close, and
 * a reopened window shows how that send stands. A profile switch reloads the renderer, so a follow-up
 * never reaches another profile.
 */
import { computed, reactive } from 'vue';
import type { BroadcastPreview, BroadcastResult } from '../../src/session/broadcast-service.js';
import { chatClient } from '../ipc/clients.js';
import { broadcastModal } from '../stores/modal-bridge.js';
import { isStillSending, reachedNobody } from '../broadcast-view.js';

export const FOLLOW_UP_MS = 2_000;

const idle = () => ({
  text: '',
  preview: null as BroadcastPreview | null,
  previewError: '',
  /** `compose`: the text can be edited and sent. `sending`: a call or a delivery is open. `done`: nothing more to send. */
  phase: 'compose' as 'compose' | 'sending' | 'done',
  result: null as BroadcastResult | null,
  error: '',
});

const state = reactive(idle());

interface Request { requestId: string; text: string }

/**
 * Notices whose outcome is not final, by text. Sending one of them again reuses its id, also after
 * another notice went out in between, so no session gets it twice.
 */
const openRequests = new Map<string, Request>();
/** The notice the window is about; "Try again" follows it up. */
let current: Request | null = null;
/** A send ended while the window was closed, and nobody has seen how. */
let unseen = false;
let previewRun = 0;

const canSend = computed(() =>
  state.phase === 'compose' && state.text.trim() !== '' && (state.preview?.recipients.length ?? 0) > 0);

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

async function loadPreview(): Promise<void> {
  const run = ++previewRun;
  state.preview = null;
  state.previewError = '';
  try {
    const reply = await chatClient.broadcastPreview();
    if (run !== previewRun) return;
    if (reply.ok) state.preview = reply;
    else state.previewError = reply.error;
  } catch (error) {
    if (run === previewRun) state.previewError = errorText(error);
  }
}

function open(): void {
  broadcastModal.visible = true;
  // An unfinished send, or one that needs "Try again", is shown as it stands.
  if (state.phase === 'sending' || state.error) return;
  if (!unseen) {
    const text = state.result && reachedNobody(state.result) ? state.text : '';
    Object.assign(state, idle(), { text });
  }
  unseen = false;
  if (state.phase === 'compose') void loadPreview();
}

function close(): void {
  broadcastModal.visible = false;
}

function setText(text: string): void {
  if (state.phase !== 'compose') return;
  state.text = text;
  state.result = null;
  state.error = '';
}

async function send(): Promise<void> {
  if (!canSend.value) return;
  const { text } = state;
  current = openRequests.get(text) ?? { requestId: crypto.randomUUID(), text };
  openRequests.set(text, current);
  state.result = null;
  await follow(current);
}

/** After an error: ask again about the same notice. */
async function retry(): Promise<void> {
  if (state.phase === 'sending' || !current) return;
  await follow(current);
}

async function follow(request: Request): Promise<void> {
  state.phase = 'sending';
  state.error = '';
  try {
    for (;;) {
      const reply = await chatClient.broadcastSend({ ...request });
      if (!reply.ok) throw new Error(reply.error);
      state.result = reply;
      if (!isStillSending(reply)) break;
      await new Promise(resolve => setTimeout(resolve, FOLLOW_UP_MS));
    }
  } catch (error) {
    state.error = errorText(error);
    // With a partial answer the notice is out: it can be followed up, but no longer edited.
    state.phase = state.result ? 'done' : 'compose';
    return;
  }
  openRequests.delete(request.text); // final: the next send is a new notice
  unseen = !broadcastModal.visible;
  if (reachedNobody(state.result)) {
    state.phase = 'compose';
    void loadPreview();
  } else {
    state.phase = 'done';
  }
}

/** For tests: the state is shared by the whole window. */
export function resetBroadcast(): void {
  previewRun++;
  openRequests.clear();
  current = null;
  unseen = false;
  Object.assign(state, idle());
  broadcastModal.visible = false;
}

export function useBroadcast() {
  return { state, canSend, open, close, setText, send, retry, loadPreview };
}

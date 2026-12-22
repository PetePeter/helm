<script setup lang="ts">
import { PANE_WALKTHROUGH } from '../../dock-types.js';
import { registerKeyHandler } from '../../keyboard/router.js';
import { useChipBarStore } from '../../stores/chip-bar.js';
import { provide, computed, onUnmounted, ref, watch } from 'vue';
import { useAppStore } from '../../stores/app.js';
import { useWalkthroughStore } from '../../stores/walkthrough.js';
import { walkthroughClient } from '../../ipc/clients.js';
import { issueLabel, MAX_ISSUE_TITLE_LENGTH, WALKTHROUGH_COMMENT_LIMIT, waitingForCase, recapRows, type CaseMode, type InkStroke, type WalkthroughLayout } from '../../../src/types/walkthrough.js';
import { stepRows } from './walkthrough/step-rows.js';
import SlideLayout from './walkthrough/SlideLayout.vue';
import SidebarLayout from './walkthrough/SidebarLayout.vue';
import InkOverlay from './walkthrough/InkOverlay.vue';
import StepContent from './walkthrough/StepContent.vue';
import StepCard from './walkthrough/StepCard.vue';

const props = defineProps<{ detached?: boolean }>();
const windowError = ref('');
async function showWindow() {
  windowError.value = '';
  try {
    await walkthroughClient.walkthroughWindow('open', session.value ?? undefined);
  } catch (error) {
    console.error('Cannot open walkthrough window', error);
    windowError.value = 'Could not open the walkthrough window.';
  }
}
function redock() { window.close(); }
const app = useAppStore();
const store = useWalkthroughStore();
const session = computed(() => app.state.activeSessionId);
const detachedHere = computed(() => !!session.value && store.detachedOwner === session.value);
const record = computed(() => session.value ? store.displayed(session.value) : null);
const ended = computed(() => record.value?.status === 'ended');
const step = computed(() => session.value ? store.viewedStep(session.value) : null);
const stepIssues = computed(() => record.value?.issues?.filter(issue => issue.stepId === step.value?.id) ?? []);
const live = computed(() => session.value ? store.currentStep(session.value) : null);

function showDialog(el: unknown) {
  if (el instanceof HTMLDialogElement && !el.open) el.showModal?.();
}
const issueDetail = ref<string | null>(null);
const drawing = ref(false);
const tool = ref<InkStroke['tool']>('pen');
const documentLoaded = ref(false);
const canDraw = computed(() => !ended.value && !!(step.value?.frameAttachmentId || (step.value?.content && documentLoaded.value)));
// Keyed on the step, not its frame: capturing a document gives it a frame mid-drawing.
watch(() => [record.value?.id, step.value?.id, canDraw.value].join('/'), () => { drawing.value = false; });
function finishDrawing() {
  drawing.value = false;
  issueDetail.value = '';
}
async function cancelDrawing() {
  drawing.value = false;
  await clearInk();
}
const chips = useChipBarStore();
function openIssue(planId: string) {
  if (record.value) void chips.openPlan(planId, record.value.sessionId);
}
provide('walkthroughEnded', ended);
provide('reviewStep', async (id: string, value: string) => {
  const active = record.value;
  if (!active || ended.value) return;
  try {
    if (value === 'fail' && step.value?.id === id && step.value.frameAttachmentId) issueDetail.value = '';
    await walkthroughClient.walkthroughInterject(active.sessionId, active.id, id, 'verdict', value);
  } catch {
    if (record.value?.id !== active.id) return;
    const saved = record.value.steps.find(item => item.id === id);
    feedbackError.value = saved && (saved.verdict ?? 'reset') === value
      ? 'Saved, not delivered to presenter' : 'Could not confirm reviewer verdict.';
  }
});

async function clearInk() {
  const active = record.value;
  const viewed = step.value;
  if (!active || !viewed?.frameAttachmentId) return;
  try {
    await walkthroughClient.walkthroughInk(active.sessionId, active.id, viewed.id, viewed.frameAttachmentId, 'clear');
  } catch {
    feedbackError.value = 'Could not clear doodles.';
  }
}

const issueResult = ref('');
watch(() => [record.value?.id, step.value?.id, step.value?.frameAttachmentId].join('/'), () => { issueDetail.value = null; });

async function fileIssue(mode: CaseMode | 'try') {
  const active = record.value;
  const viewed = step.value;
  if (!active || !viewed || !issueDetail.value?.trim() || sendingIssue.value) return;
  const comment = issueDetail.value.trim();
  const sameFrame = () => record.value?.id === active.id && step.value?.id === viewed.id &&
    step.value.frameAttachmentId === viewed.frameAttachmentId;
  sendingIssue.value = true;
  feedbackError.value = '';
  issueResult.value = '';
  try {
    if (mode === 'try') {
      await walkthroughClient.walkthroughInterject(active.sessionId, active.id, viewed.id, 'case', comment, 'queue');
      if (sameFrame()) issueDetail.value = null;
      return;
    }
    if (!viewed.frameAttachmentId) return;
    const notified = await walkthroughClient.walkthroughFileIssue(active.sessionId, active.id, viewed.id,
      viewed.frameAttachmentId, comment.replace(/[\r\n]+/g, ' ').slice(0, MAX_ISSUE_TITLE_LENGTH), comment, mode);
    if (!sameFrame()) return;
    issueDetail.value = null;
    issueResult.value = notified ? 'Issue filed' : 'Issue filed, but presenter notification failed.';
  } catch (error) {
    console.error('Walkthrough issue filing failed', error);
    if (sameFrame()) feedbackError.value = mode === 'try'
      ? 'Could not request the case.' : 'Could not file issue. Check the frame and try again.';
  } finally {
    if (record.value?.id === active.id) sendingIssue.value = false;
  }
}

const captions = ref<HTMLElement>();
watch([() => step.value?.id, () => step.value?.captions?.length], () => {
  if (captions.value) captions.value.scrollTop = captions.value.scrollHeight;
}, { flush: 'post' });

const answering = ref<string>();
const question = computed(() => ended.value ? undefined : record.value?.pendingQuestion);

async function answer(questionId: string, option: string) {
  const active = record.value;
  if (!active || question.value?.id !== questionId || answering.value === questionId) return;
  answering.value = questionId;
  feedbackError.value = '';
  try {
    await walkthroughClient.walkthroughAnswer(active.sessionId, active.id, questionId, option);
  } catch {
    if (question.value?.id === questionId) feedbackError.value = 'Could not send your answer. Try again.';
  } finally {
    if (answering.value === questionId) answering.value = undefined;
  }
}

const modes = ['wait', 'queue'] as const;
const cases = computed(() => stepRows(record.value?.steps ?? []).filter(({ item }) => item.caseMode && item.outcome === 'pending'));
const sendingIssue = ref(false);
const sendingControl = ref(false);
const feedbackError = ref('');
const paused = computed(() => record.value?.status === 'paused');
watch(() => record.value?.id, () => {
  feedbackError.value = '';
  issueResult.value = '';
  sendingIssue.value = false;
  sendingControl.value = false;
});

async function submit(kind: 'pause' | 'resume') {
  const id = record.value?.id;
  if (!id || !session.value || sendingControl.value) return;
  sendingControl.value = true;
  feedbackError.value = '';
  try {
    await store.interject(session.value, kind);
  } catch (error) {
    console.error('Walkthrough delivery failed', error);
    if (record.value?.id === id) feedbackError.value = 'Delivery failed. Check the presenting session.';
  } finally {
    if (record.value?.id === id) sendingControl.value = false;
  }
}

const pickerError = ref('');
watch(() => step.value?.id, () => { pickerError.value = ''; });
async function selectFrame(event: Event) {
  if (!session.value || !record.value || !step.value) return;
  const picker = event.target as HTMLSelectElement;
  const stepId = step.value.id;
  const frame = picker.value;
  picker.value = step.value.frameAttachmentId ?? '';
  pickerError.value = '';
  try {
    await walkthroughClient.walkthroughSelectFrame(session.value, record.value.id, step.value.id, frame);
  } catch (error) {
    console.error('Walkthrough frame selection failed', error);
    if (step.value?.id === stepId) pickerError.value = 'Could not switch frames.';
  }
}

function seek(id: string | null) {
  if (session.value) void store.seek(session.value, id);
}

onUnmounted(registerKeyHandler({
  id: 'walkthrough-seek',
  scope: 'pane',
  allowInEditable: true,
  claims: ctx => !detachedHere.value && ctx.isFocused(PANE_WALKTHROUGH) && ctx.isVisible(PANE_WALKTHROUGH),
  handle({ combo }) {
    if (!record.value || !step.value) return false;
    if (combo === 'alt+end') seek(null);
    else {
      const delta = combo === 'alt+arrowleft' ? -1 : combo === 'alt+arrowright' ? 1 : 0;
      if (!delta) return false;
      const target = record.value.steps[step.value.index - 1 + delta];
      if (target) seek(target.id);
    }
    return true;
  },
}));
const layouts = { frame: 'div', slides: SlideLayout, sidebar: SidebarLayout };
const pendingLayout = ref<WalkthroughLayout>();
const layoutError = ref('');
// An ended record is read-only, so changing its layout is a choice for this view alone.
const endedLayout = ref<WalkthroughLayout>();
const layout = computed(() => (ended.value && endedLayout.value) || record.value?.layout || 'frame');

watch(() => record.value?.id, () => {
  pendingLayout.value = undefined;
  endedLayout.value = undefined;
  layoutError.value = '';
});

async function changeLayout(event: Event) {
  const active = record.value;
  if (!active) return;
  const select = event.target as HTMLSelectElement;
  const next = select.value as WalkthroughLayout;
  if (ended.value) {
    endedLayout.value = next;
    return;
  }
  // The store receives the published record, including any concurrent step updates.
  pendingLayout.value = next;
  layoutError.value = '';
  try {
    await walkthroughClient.walkthroughSetLayout(active.sessionId, active.id, next);
  } catch (error) {
    console.error('Walkthrough layout failed', error);
    if (record.value?.id === active.id) layoutError.value = 'Could not save the layout. Try again.';
  } finally {
    if (record.value?.id === active.id) pendingLayout.value = undefined;
  }
}

const loadMessage = ref('');
const recaps = computed(() => record.value ? recapRows(record.value) : []);
const before = computed(() => recaps.value.find(row => row.demo?.id === step.value?.id)?.original);

async function skipRecap(stepId: string) {
  const active = record.value;
  if (!active) return;
  feedbackError.value = '';
  try {
    await walkthroughClient.walkthroughSkipRecap(active.sessionId, active.id, stepId);
  } catch (error) {
    console.error('Walkthrough recap skip failed', error);
    if (record.value?.id === active.id) feedbackError.value = 'Could not skip this recap item.';
  }
}

watch(session, async (id, _, onCleanup) => {
  let current = true;
  onCleanup(() => { current = false; });
  loadMessage.value = '';
  if (!id) return;
  loadMessage.value = 'Loading walkthrough…';
  try {
    await store.load(id);
    if (current) loadMessage.value = '';
  } catch (error) {
    console.error('Walkthrough load failed', error);
    if (current) loadMessage.value = 'Could not load the walkthrough.';
  }
}, { immediate: true });

function useFrame(frame: () => string | undefined) {
  const image = ref('');
  const frameMessage = ref('');
  watch([() => record.value?.id, frame], async ([id, frameId], _, onCleanup) => {
    let current = true;
    onCleanup(() => { current = false; });
    image.value = '';
    frameMessage.value = 'No frame for this step';
    if (!session.value || !id || !frameId) return;
    frameMessage.value = 'Loading frame…';
    try {
      const data = await walkthroughClient.walkthroughFrame(session.value, id, frameId);
      if (current) image.value = data;
    } catch (error) {
      console.error('Walkthrough frame failed', error);
      if (current) frameMessage.value = 'Could not load this frame.';
    }
  }, { immediate: true });
  return { image, frameMessage };
}
const { image, frameMessage } = useFrame(() => step.value?.frameAttachmentId);
const { image: beforeImage, frameMessage: beforeMessage } = useFrame(() => before.value?.frameAttachmentId);
</script>

<template>
  <section v-if="detachedHere" aria-label="Detached walkthrough">
    <button @click="showWindow">Focus Walkthrough window</button>
    <span v-if="windowError" role="alert">{{ windowError }}</span>
  </section>
  <section v-else class="walkthrough" aria-label="Walkthrough">
    <div v-if="record" class="title-row">
      <strong :title="record.title">{{ record.title }}</strong>
      <button v-if="props.detached" @click="redock">Re-dock</button>
      <button v-else @click="showWindow">Snap out</button>
      <select aria-label="Layout" :value="pendingLayout ?? layout" :disabled="!!pendingLayout" @change="changeLayout">
        <option value="frame">Frame</option>
        <option value="slides">Slides</option>
        <option value="sidebar">Sidebar</option>
      </select>
    </div>
    <header v-if="record">
      <span v-if="windowError" role="alert">{{ windowError }}</span>
      <span class="source">{{ record.source }}</span>
      <span>Step {{ step?.index ?? 0 }} / {{ record.steps.length }}</span>
      <select v-if="!ended && step?.frames && step.frames.length > 1" aria-label="Frame"
              :value="step.frameAttachmentId" @change="selectFrame">
        <option v-for="(frame, index) in step.frames" :key="frame.frameId" :value="frame.frameId">
          {{ index + 1 }} / {{ step.frames.length }} {{ frame.label }}
        </option>
      </select>
      <span v-if="pickerError" role="alert">{{ pickerError }}</span>
      <span v-if="ended">Ended · Read only</span>
      <template v-else>
        <button :disabled="sendingControl || waitingForCase(record)" :aria-label="paused ? 'Resume' : 'Pause'"
                title="Pausing asks the agent to wait. The app under test keeps running."
                @click="submit(paused ? 'resume' : 'pause')">{{ paused ? 'Resume' : 'Pause' }}</button>
        <button v-for="{ item, number } in cases" :key="item.id" :title="item.label" @click="seek(item.id)">
          {{ number }} · {{ item.caseMode }} · {{ item.seeding ? 'seeding' : 'ready' }}
        </button>
        <span v-if="feedbackError" role="alert">{{ feedbackError }}</span>
        <span v-if="layoutError" role="alert">{{ layoutError }}</span>
      </template>
      <section v-if="recaps.length" class="recap" aria-label="Recap">
        <strong>Recap</strong>
        <template v-for="{ original, demo } in recaps" :key="original.id">
          <span>{{ original.verdict ?? original.outcome }}</span>
          <button v-for="issue in record.issues?.filter(i => i.stepId === original.id)" :key="issue.planId"
                  @click="openIssue(issue.planId)">{{ issueLabel(issue) }}</button>
          <button v-if="demo" @click="seek(demo.id)">{{ original.label }} · Re-demo</button>
          <span v-else-if="original.recapSkipped">{{ original.label }} · Skipped</span>
          <template v-else>
            <span>{{ original.label }}</span>
            <button v-if="!ended" :aria-label="'Skip recap for ' + original.label" @click="skipRecap(original.id)">Skip</button>
          </template>
        </template>
      </section>
      <div v-if="step && live" class="navigation">
        <div class="progress" aria-label="Published steps">
          <button v-for="item in record.steps" :key="item.id" :class="{ live: item.id === live.id }" :data-outcome="item.verdict ?? item.outcome"
                  :aria-current="item.id === step.id ? 'step' : undefined"
                  :title="item.index + ' · ' + item.label + ' · ' + (item.verdict ?? item.outcome) + (!ended && item.id === live.id ? ' (live)' : '')"
                  @click="seek(item.id)" />
        </div>
        <small>Alt+← / Alt+→ step · Alt+End {{ ended ? 'final position' : 'live' }}</small>
      </div>
      <div v-if="!ended && step && live && step.id !== live.id" class="seek-banner" role="status">
        Viewing {{ step.index < live.index ? 'an earlier' : 'a later' }} step · Agent on step {{ live.index }}
        <button @click="seek(null)">Jump to live (Alt+End)</button>
      </div>
    </header>
    <div v-if="!record || !step" class="stage empty">
      <span v-if="!session">Select a session to view its walkthrough.</span>
      <span v-else-if="!record">{{ loadMessage || 'No active walkthrough' }}</span>
      <span v-else>Waiting for the first step…</span>
    </div>
    <div v-else class="presentation">
      <div v-if="!ended" class="review-actions">
        <button :disabled="!step.frameAttachmentId" @click="issueDetail = ''">Raise issue</button>
        <button v-if="!step.frameAttachmentId" @click="issueDetail = ''">Just try this</button>
        <span role="status">{{ issueResult }}</span>
        <dialog v-if="issueDetail !== null" :ref="showDialog" @cancel.prevent="!sendingIssue && (issueDetail = null)">
          <strong>{{ step.frameAttachmentId ? 'Raise issue' : 'Just try this' }}</strong>
          <textarea v-model="issueDetail" :disabled="sendingIssue" autofocus aria-label="Issue comment" :maxlength="WALKTHROUGH_COMMENT_LIMIT" />
          <span v-if="step.suggestedMode">Presenter suggests {{ step.suggestedMode }}</span>
          <button v-for="mode in modes" :key="mode" :disabled="!step.frameAttachmentId || sendingIssue || !issueDetail.trim()"
                  @click="fileIssue(mode)">{{ mode === 'wait' ? 'Fix now (wait)' : 'Add to queue' }}</button>
          <button :disabled="sendingIssue || !issueDetail.trim()" @click="fileIssue('try')">Just try this (no issue)</button>
          <button :disabled="sendingIssue" @click="issueDetail = null">Cancel</button>
          <span v-if="feedbackError" role="alert">{{ feedbackError }}</span>
        </dialog>
      </div>
      <component :is="layouts[layout]" :class="{ frame: layout === 'frame' }"
                 v-bind="layout === 'frame' ? {} : { step, steps: record.steps, ...(layout === 'sidebar' ? { issues: record.issues } : {}) }" @jump="seek" @open-issue="openIssue">
        <div class="stage" :class="{ comparison: before }">
          <template v-if="before">
            <strong>Before</strong>
            <strong>After</strong>
            <img v-if="beforeImage" :src="beforeImage" :alt="before.label + ' before'">
            <span v-else>{{ beforeMessage }}</span>
          </template>
          <StepContent :key="step.id + ended" v-model:tool="tool" :drawing="drawing" :content="step.content" :has-frame="!!step.frameAttachmentId" :record="record" :step="step"
                       @done="finishDrawing" @cancel="cancelDrawing" @clear="clearInk" @loaded="documentLoaded = $event">
            <InkOverlay v-if="image" v-model:tool="tool" :drawing="drawing" @done="finishDrawing" @cancel="cancelDrawing" @clear="clearInk" :key="step.id + step.frameAttachmentId" :image="image" :record="record" :step="step" @error="image = ''; frameMessage = 'Could not display this frame.'" />
            <span v-else>{{ frameMessage }}</span>
          </StepContent>
          <!-- Hidden until a document is captured, or it would be part of the capture. -->
          <button v-if="canDraw && (!drawing || step.frameAttachmentId)" class="pencil" :aria-pressed="drawing"
                  aria-label="Draw" title="Draw" @click="drawing = !drawing">✎</button>
        </div>
        <StepCard v-if="layout === 'frame'" :step="step" />
      </component>
    </div>
    <div v-if="layout !== 'sidebar' && stepIssues.length" class="captions" aria-live="polite">
      <button v-for="issue in stepIssues" :key="issue.planId" @click="openIssue(issue.planId)">
        {{ issueLabel(issue) }}
      </button>
    </div>
    <div v-if="step?.captions?.length" :key="step.id" ref="captions" class="captions" role="log" aria-label="Step captions">
      <div v-for="(line, index) in step.captions" :key="index">{{ line }}</div>
    </div>
    <div v-if="question" :key="question.id" class="question" role="group" :aria-label="question.question">
      <strong>{{ question.question }}</strong>
      <button v-for="option in question.options" :key="option" :disabled="answering === question.id"
              @click="answer(question.id, option)">{{ option }}</button>
    </div>
  </section>
</template>

<style scoped>
.presentation { display: flex; flex-direction: column; min-height: 0; }
.presentation > :last-child { flex: 1; min-height: 0; }
.review-actions { display: flex; gap: 6px; padding: 4px; }
dialog { color: var(--text-primary); background: var(--bg-primary); border: 1px solid currentColor; border-radius: 8px; }
dialog textarea { display: block; width: 100%; min-height: 6em; margin-block: 10px; }
.progress [data-outcome="fail"] { border-bottom: 3px solid var(--danger); }
.progress [data-outcome="pass"] { border-bottom: 3px solid var(--status-coding); }
.walkthrough {
  container-type: inline-size;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: auto auto minmax(100px, 1fr);
  height: 100%;
  overflow: auto;
  background: var(--bg-primary);
  color: var(--text-primary);
  overflow-wrap: anywhere;
}
.captions, .question {
  padding: 10px 2%;
  border-top: 1px solid var(--border);
  font-size: clamp(16px, 1.6cqw, 23px);
  max-height: 8em;
  overflow: auto;
}
.captions { white-space: pre-wrap; line-height: 1.5; }
.question { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; background: var(--bg-secondary); }
.question button { border-radius: 1.5em; padding: .4em 1em; cursor: pointer; }
header, .title-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 2%;
  background: var(--bg-secondary);
  font-size: clamp(16px, 1.6cqw, 23px);
}
/* Outside the header so it stays put while the rest of the pane scrolls. */
.title-row { position: sticky; top: 0; z-index: 1; padding-bottom: 0; }
.title-row strong { flex: 1 1 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.title-row > button, .title-row > select { flex: none; }
.pencil {
  position: absolute;
  right: 1.5cqw;
  bottom: 1.5cqw;
  width: 40px;
  height: 40px;
  border: 1px solid var(--border);
  border-radius: 50%;
  background: var(--bg-secondary);
  color: var(--text-primary);
  font-size: 18px;
  cursor: pointer;
}
.pencil[aria-pressed=true] { border-color: var(--accent); color: var(--accent); }
header { flex-wrap: wrap; border-bottom: 1px solid var(--border); }
.navigation, .seek-banner {
  display: flex;
  flex: 1 0 100%;
  min-width: 0;
  gap: 12px;
  align-items: center;
  flex-wrap: wrap;
}
.progress { display: flex; flex: 1 1 12em; gap: 4px; overflow: auto; padding: 4px; }
.progress button {
  flex: 1;
  min-width: 8px;
  padding: 0;
  height: 12px;
  border: none;
  border-radius: 4px;
  background: var(--border);
  color: var(--text-primary);
  cursor: pointer;
}
.progress .live { background: var(--accent); }
.progress [aria-current] { outline: 2px solid currentColor; outline-offset: 2px; }
.seek-banner {
  box-sizing: border-box;
  padding: 8px 12px;
  color: #ffac38;
  background: #ff9f1a14;
  border: 1px solid currentColor;
  border-radius: 8px;
}
.seek-banner button { margin-left: auto; background: transparent; color: var(--accent); cursor: pointer; }
strong { flex: 1 1 12em; }
header select { max-width: min(100%, 18em); }
header span { white-space: nowrap; }
.recap button, header > button, .title-row > button, .question button, select {
  min-width: 0;
  background: var(--bg-tertiary);
  color: inherit;
  font: inherit;
  padding: 6px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
}
.empty { grid-row: 3; }
.frame {
  display: grid;
  grid-template-rows: minmax(100px, 1fr) auto;
  overflow: auto;
}
.stage {
  position: relative;
  min-height: 0;
  display: grid;
  place-items: center;
  grid-template: 100% / 100%;
  min-width: 0;
  padding: 1.5cqw;
  color: var(--text-secondary);
  font-size: 18px;
}
.recap { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; width: 100%; }
.comparison { grid-template: auto minmax(0, 1fr) / repeat(2, minmax(0, 1fr)); gap: 8px; }
.comparison img { width: 100%; height: 100%; object-fit: contain; min-height: 0; }
.source {
  font-weight: bold;
  text-transform: uppercase;
  letter-spacing: .06em;
  color: var(--accent);
  border: 1px solid;
  border-radius: .4em;
  padding: .1em .45em;
  font-size: .85em;
}
</style>

<script setup lang="ts">
import { PANE_WALKTHROUGH } from '../../dock-types.js';
import { registerKeyHandler } from '../../keyboard/router.js';
import { computed, onUnmounted, ref, watch } from 'vue';
import { useAppStore } from '../../stores/app.js';
import { useWalkthroughStore } from '../../stores/walkthrough.js';
import { walkthroughClient } from '../../ipc/clients.js';
import { issueLabel, MAX_ISSUE_TITLE_LENGTH, WALKTHROUGH_COMMENT_LIMIT, waitingForCase, recapRows, type CaseMode, type InterjectionKind, type WalkthroughLayout } from '../../../src/types/walkthrough.js';
import { stepRows } from './walkthrough/step-rows.js';
import SlideLayout from './walkthrough/SlideLayout.vue';
import SidebarLayout from './walkthrough/SidebarLayout.vue';
import InkOverlay from './walkthrough/InkOverlay.vue';
import StepContent from './walkthrough/StepContent.vue';
import StepCard from './walkthrough/StepCard.vue';

const app = useAppStore();
const store = useWalkthroughStore();
const session = computed(() => app.state.activeSessionId);
const record = computed(() => session.value ? store.displayed(session.value) : null);
const ended = computed(() => record.value?.status === 'ended');
const draft = computed({
  get: () => record.value ? store.drafts.get(record.value.sessionId) ?? '' : '',
  set: (value: string) => {
    if (record.value) store.drafts.set(record.value.sessionId, value);
  },
});
const step = computed(() => session.value ? store.viewedStep(session.value) : null);
const stepIssues = computed(() => record.value?.issues?.filter(issue => issue.stepId === step.value?.id) ?? []);
const live = computed(() => session.value ? store.currentStep(session.value) : null);

const canFile = computed(() => record.value?.frozen && record.value.annotations?.some(a =>
  a.stepId === step.value?.id && a.frameAttachmentId === step.value?.frameAttachmentId && a.strokes.length));
const issueTitle = ref<string | null>(null);
const issueResult = ref('');
watch(() => [record.value?.id, step.value?.id, step.value?.frameAttachmentId].join('/'), () => { issueTitle.value = null; });

async function fileIssue() {
  const active = record.value;
  const viewed = step.value;
  if (!active || !viewed?.frameAttachmentId || !issueTitle.value?.trim() || sendingComment.value) return;
  const comment = draft.value;
  sendingComment.value = true;
  feedbackError.value = '';
  issueResult.value = '';
  try {
    const notified = await walkthroughClient.walkthroughFileIssue(active.sessionId, active.id, viewed.id,
      viewed.frameAttachmentId, issueTitle.value, comment);
    if (record.value?.id !== active.id) return;
    issueTitle.value = null;
    if (draft.value === comment) draft.value = '';
    issueResult.value = notified ? 'Issue filed' : 'Issue filed, but presenter notification failed.';
  } catch (error) {
    console.error('Walkthrough issue filing failed', error);
    if (record.value?.id === active.id) feedbackError.value = 'Could not file issue. Check the frame and try again.';
  } finally {
    if (record.value?.id === active.id) sendingComment.value = false;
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
const sendingComment = ref(false);
const sendingControl = ref(false);
const feedbackError = ref('');
const paused = computed(() => record.value?.status === 'paused');
watch(() => record.value?.id, () => {
  feedbackError.value = '';
  issueResult.value = '';
  sendingComment.value = false;
  sendingControl.value = false;
});

async function submit(kind: InterjectionKind, mode?: CaseMode) {
  const id = record.value?.id;
  if (canFile.value && issueTitle.value !== null && (kind === 'comment' || kind === 'case')) return;
  const hasText = kind === 'comment' || kind === 'case';
  const sending = hasText ? sendingComment : sendingControl;
  const text = hasText ? draft.value : '';
  if (!id || !session.value || sending.value || (hasText && !text.trim())) return;
  sending.value = true;
  feedbackError.value = '';
  try {
    await store.interject(session.value, kind, text, mode);
  } catch (error) {
    console.error('Walkthrough delivery failed', error);
    if (record.value?.id === id) feedbackError.value = 'Delivery failed. Check the presenting session.';
  } finally {
    if (record.value?.id === id) sending.value = false;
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
  claims: ctx => ctx.isFocused(PANE_WALKTHROUGH) && ctx.isVisible(PANE_WALKTHROUGH),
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

watch(() => record.value?.id, () => {
  pendingLayout.value = undefined;
  layoutError.value = '';
});

async function changeLayout(event: Event) {
  const active = record.value;
  if (!active) return;
  const select = event.target as HTMLSelectElement;
  const layout = select.value as WalkthroughLayout;
  // The store receives the published record, including any concurrent step updates.
  pendingLayout.value = layout;
  layoutError.value = '';
  try {
    await walkthroughClient.walkthroughSetLayout(active.sessionId, active.id, layout);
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
  <section class="walkthrough" aria-label="Walkthrough">
    <header v-if="record">
      <strong>{{ record.title }}</strong>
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
        <input :key="record.id" v-model="draft" :maxlength="WALKTHROUGH_COMMENT_LIMIT" aria-label="Walkthrough input" placeholder="Type or dictate…"
               @keydown.enter.stop="!$event.isComposing && submit('comment')">
        <button v-if="!canFile || issueTitle === null" :disabled="sendingComment || !draft.trim()" @click="submit('comment')">Send</button>
        <template v-if="canFile">
          <button v-if="issueTitle === null" :disabled="sendingComment" @click="issueTitle = ''">File issue</button>
          <template v-else>
            <input v-model="issueTitle" :maxlength="MAX_ISSUE_TITLE_LENGTH" aria-label="Issue title" placeholder="Issue title"
                   :disabled="sendingComment" @keydown.enter.stop="!$event.isComposing && fileIssue()">
            <button :disabled="sendingComment || !issueTitle.trim()" @click="fileIssue">File with annotation</button>
            <button :disabled="sendingComment" @click="issueTitle = null">Cancel</button>
          </template>
        </template>
        <span v-if="issueResult" role="status">{{ issueResult }}</span>
        <template v-if="step && draft.trim() && (!canFile || issueTitle === null)">
          <span>Extra case</span>
          <button v-for="mode in modes" :key="mode" :disabled="sendingControl || sendingComment"
                  @click="submit('case', mode)">{{ mode === 'wait' ? 'Wait' : 'Queue' }}{{ step.suggestedMode === mode ? ' (suggested)' : '' }}</button>
        </template>
        <button :disabled="sendingControl || waitingForCase(record)" :aria-label="paused ? 'Resume' : 'Pause'"
                title="Pausing asks the agent to wait. The app under test keeps running."
                @click="submit(paused ? 'resume' : 'pause')">{{ paused ? 'Resume' : 'Pause' }}</button>
        <button v-for="{ item, number } in cases" :key="item.id" :title="item.label" @click="seek(item.id)">
          {{ number }} · {{ item.caseMode }} · {{ item.seeding ? 'seeding' : 'ready' }}
        </button>
        <span v-if="feedbackError" role="alert">{{ feedbackError }}</span>
        <select aria-label="Layout" :value="pendingLayout ?? record.layout" :disabled="!!pendingLayout" @change="changeLayout">
          <option value="frame">Frame</option>
          <option value="slides">Slides</option>
          <option value="sidebar">Sidebar</option>
        </select>
        <span v-if="layoutError" role="alert">{{ layoutError }}</span>
      </template>
      <section v-if="recaps.length" class="recap" aria-label="Recap">
        <strong>Recap</strong>
        <template v-for="{ original, demo } in recaps" :key="original.id">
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
          <button v-for="item in record.steps" :key="item.id" :class="{ live: item.id === live.id }"
                  :aria-current="item.id === step.id ? 'step' : undefined"
                  :title="item.index + ' · ' + item.label + (!ended && item.id === live.id ? ' (live)' : '')"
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
    <component v-else :is="layouts[record.layout]" :class="{ frame: record.layout === 'frame' }"
               v-bind="record.layout === 'frame' ? {} : { step, steps: record.steps, ...(record.layout === 'sidebar' ? { issues: record.issues } : {}) }" @jump="seek">
      <div class="stage" :class="{ comparison: before }">
        <template v-if="before">
          <strong>Before</strong>
          <strong>After</strong>
          <img v-if="beforeImage" :src="beforeImage" :alt="before.label + ' before'">
          <span v-else>{{ beforeMessage }}</span>
        </template>
        <StepContent :key="step.id + ended" :content="step.content" :has-frame="!!step.frameAttachmentId" :record="record" :step="step">
          <InkOverlay v-if="image" :key="step.id + step.frameAttachmentId" :image="image" :record="record" :step="step" @error="image = ''; frameMessage = 'Could not display this frame.'" />
          <span v-else>{{ frameMessage }}</span>
        </StepContent>
      </div>
      <StepCard v-if="record.layout === 'frame'" :step="step" />
    </component>
    <div v-if="record?.layout !== 'sidebar' && stepIssues.length" class="captions" aria-live="polite">
      <div v-for="issue in stepIssues" :key="issue.planId">
        {{ issueLabel(issue) }}
      </div>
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
.walkthrough {
  container-type: inline-size;
  display: grid;
  grid-template-rows: auto minmax(100px, 1fr);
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
header {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 2%;
  background: var(--bg-secondary);
  font-size: clamp(16px, 1.6cqw, 23px);
}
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
.recap button, header > button, .question button, input, select {
  min-width: 0;
  background: var(--bg-tertiary);
  color: inherit;
  font: inherit;
  padding: 6px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
}
input { flex: 1 1 14em; }
.empty { grid-row: 2; }
.frame {
  display: grid;
  grid-template-rows: minmax(100px, 1fr) auto;
  overflow: auto;
}
.stage {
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

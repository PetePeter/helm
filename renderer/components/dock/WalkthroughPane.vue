<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useAppStore } from '../../stores/app.js';
import { useWalkthroughStore } from '../../stores/walkthrough.js';
import { walkthroughClient } from '../../ipc/clients.js';

const app = useAppStore();
const store = useWalkthroughStore();
const session = computed(() => app.state.activeSessionId);
const record = computed(() => session.value ? store.active(session.value) : null);
const step = computed(() => record.value?.steps.at(-1));
const loadMessage = ref('');
const frameMessage = ref('');
const image = ref('');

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

watch([() => record.value?.id, () => step.value?.frameAttachmentId], async ([id, frameId], _, onCleanup) => {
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
</script>

<template>
  <section class="walkthrough" aria-label="Walkthrough">
    <header v-if="record">
      <strong>{{ record.title }}</strong>
      <span class="source">{{ record.source }}</span>
      <span>Step {{ step?.index ?? 0 }} / {{ record.steps.length }}</span>
      <input :key="record.id" aria-label="Walkthrough input" placeholder="Type or dictate…">
      <select aria-label="Layout">
        <option>Frame</option>
        <option disabled>Slides</option>
        <option disabled>Sidebar</option>
      </select>
    </header>
    <div class="stage">
      <span v-if="!session">Select a session to view its walkthrough.</span>
      <span v-else-if="!record">{{ loadMessage || 'No active walkthrough' }}</span>
      <span v-else-if="!step">Waiting for the first step…</span>
      <img v-else-if="image" :src="image" :alt="step.label" @error="image = ''; frameMessage = 'Could not display this frame.'">
      <span v-else>{{ frameMessage }}</span>
    </div>
    <footer v-if="step" aria-live="polite">
      <div><small>How I got here</small>{{ step.path }}</div>
      <div><small>What I'm showing</small><b>{{ step.label }}</b> {{ step.intent }}</div>
      <div><small>Outcome</small><b class="badge" :class="step.outcome">{{ step.outcome }}</b> {{ step.note }}</div>
    </footer>
  </section>
</template>

<style scoped>
.walkthrough {
  container-type: inline-size;
  display: grid;
  grid-template-rows: auto minmax(100px, 1fr) auto;
  height: 100%;
  overflow: auto;
  background: var(--bg-primary);
  color: var(--text-primary);
  overflow-wrap: anywhere;
}
header, footer {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 2%;
  background: var(--bg-secondary);
  font-size: clamp(16px, 1.6cqw, 23px);
}
header { flex-wrap: wrap; border-bottom: 1px solid var(--border); }
strong { flex: 1 1 12em; }
header span { white-space: nowrap; }
input, select {
  min-width: 0;
  background: var(--bg-tertiary);
  color: inherit;
  font: inherit;
  padding: 6px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
}
input { flex: 1 1 14em; }
.stage {
  grid-row: 2;
  display: grid;
  place-items: center;
  grid-template: 100% / 100%;
  min-width: 0;
  padding: 1.5cqw;
  color: var(--text-secondary);
  font-size: 18px;
}
img { width: 100%; height: 100%; object-fit: contain; }
footer {
  display: grid;
  grid-template-columns: 1fr 1.3fr 1fr;
  align-items: start;
  gap: 2cqw;
  padding: 1em 3%;
  line-height: 1.4;
  font-size: clamp(18px, 2cqw, 32px);
  border-top: 1px solid var(--border);
}
small, .source, .badge {
  font-weight: bold;
  text-transform: uppercase;
  letter-spacing: .06em;
  color: var(--accent);
}
small { display: block; font-size: .75em; margin-bottom: .4em; }
.source, .badge { border: 1px solid; border-radius: .4em; padding: .1em .45em; font-size: .85em; }
.pass { color: var(--status-coding); }
.fail { color: var(--danger); }
.pending { color: var(--status-blocked); }
.evidence { color: var(--status-review); }
@container (max-width: 600px) {
  footer { grid-template-columns: 1fr; }
}
</style>

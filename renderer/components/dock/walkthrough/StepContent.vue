<script setup lang="ts">
import { ref, watch } from 'vue';
import InkOverlay from './InkOverlay.vue';
import type { InkStroke, Walkthrough, WalkthroughStep } from '../../../../src/types/walkthrough.js';
import { buildArtifactDocument, buildMarkdownDocument } from '../../../artifacts/build-artifact-document.js';
import { artifactsClient } from '../../../ipc/clients.js';

const props = defineProps<{ content?: WalkthroughStep['content']; hasFrame: boolean; record?: Walkthrough; step?: WalkthroughStep; drawing?: boolean }>();
const emit = defineEmits<{ done: []; cancel: []; clear: []; loaded: [ready: boolean] }>();
const tool = defineModel<InkStroke['tool']>('tool', { default: 'pen' });
// Outlives hasFrame turning true: the stroke that captured the document is still being saved.
const capturing = ref(false);
const loaded = ref(false);
watch(loaded, ready => emit('loaded', ready), { immediate: true });
const showFrame = ref(false);
const inkError = ref('');
const src = ref('');
const failed = ref(false);

watch(() => props.hasFrame, () => { if (!capturing.value && !props.drawing) showFrame.value = false; });
watch(() => props.drawing, on => {
  capturing.value = !!on && !props.hasFrame;
  if (on && props.hasFrame) showFrame.value = true;
});
function captured(message: string) {
  capturing.value = false;
  showFrame.value = true;
  inkError.value = message;
}
watch([() => props.content?.format, () => props.content?.body], async ([format, body], _, onCleanup) => {
  let current = true;
  onCleanup(() => { current = false; });
  src.value = '';
  failed.value = false;
  showFrame.value = (!!props.drawing && props.hasFrame) || !!props.record?.annotations?.some(a => a.stepId === props.step?.id);
  inkError.value = '';
  loaded.value = false;
  capturing.value = !!props.drawing && !props.hasFrame;
  if (!format || body === undefined) return;
  try {
    const doc = format === 'html' ? buildArtifactDocument(body) : buildMarkdownDocument(body, false);
    const nonce = await artifactsClient.artifactPrepareRender(doc);
    if (current) src.value = `helm-artifact://doc/?k=${encodeURIComponent(nonce)}`;
  } catch (error) {
    console.error('Walkthrough content failed', error);
    if (current) failed.value = true;
  }
}, { immediate: true });
</script>

<template>
  <slot v-if="!content" />
  <div v-else class="content">
    <button v-if="hasFrame && !drawing" type="button" :aria-label="showFrame ? 'Show content' : 'Show frame'"
            @click="showFrame = !showFrame">{{ showFrame ? 'Show content' : 'Show frame' }}</button>
    <span v-if="inkError" role="alert">{{ inkError }}</span>
    <div class="media" :class="{ capturing }">
      <iframe v-if="src" v-show="!showFrame" title="Step content" @load="loaded = true" sandbox="allow-scripts"
              referrerpolicy="no-referrer" :src="src"></iframe>
      <span v-else-if="!showFrame && failed" role="alert">Could not load step content.</span>
      <span v-else-if="!showFrame">Loading content…</span>
      <InkOverlay v-if="capturing && loaded && record && step" v-model:tool="tool" drawing :record="record" :step="step"
                  @captured="captured" @done="emit('done')" @cancel="emit('cancel')" @clear="emit('clear')" />
      <slot v-if="showFrame" />
    </div>
  </div>
</template>

<style scoped>
.content { display: flex; flex-direction: column; gap: 6px; }
.content, iframe { width: 100%; height: 100%; border: 0; }
.media { position: relative; display: grid; grid-template: 100% / 100%; place-items: center; flex: 1; min-height: 0; }
.media.capturing { margin-top: 42px; }
button {
  align-self: end;
  background: var(--bg-secondary);
  color: var(--text-primary);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 5px 12px;
  cursor: pointer;
}
</style>

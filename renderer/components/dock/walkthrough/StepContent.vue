<script setup lang="ts">
import { ref, watch } from 'vue';
import InkOverlay from './InkOverlay.vue';
import type { Walkthrough, WalkthroughStep } from '../../../../src/types/walkthrough.js';
import { buildArtifactDocument, buildMarkdownDocument } from '../../../artifacts/build-artifact-document.js';
import { artifactsClient } from '../../../ipc/clients.js';

const props = defineProps<{ content?: WalkthroughStep['content']; hasFrame: boolean; record?: Walkthrough; step?: WalkthroughStep }>();
const drawing = ref(false);
const loaded = ref(false);
const showFrame = ref(false);
const inkError = ref('');
const src = ref('');
const failed = ref(false);

watch(() => props.hasFrame, () => { if (!drawing.value) showFrame.value = false; });
watch([() => props.content?.format, () => props.content?.body], async ([format, body], _, onCleanup) => {
  let current = true;
  onCleanup(() => { current = false; });
  src.value = '';
  failed.value = false;
  showFrame.value = !!props.record?.annotations?.some(a => a.stepId === props.step?.id);
  inkError.value = '';
  loaded.value = drawing.value = false;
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
    <button v-if="!hasFrame && loaded && !drawing && record?.status !== 'ended'" aria-label="Draw on content" @click="drawing = true">Draw</button>
    <button v-else-if="hasFrame && !drawing" type="button" :aria-label="showFrame ? 'Show content' : 'Show frame'"
            @click="showFrame = !showFrame">{{ showFrame ? 'Show content' : 'Show frame' }}</button>
    <span v-if="inkError" role="alert">{{ inkError }}</span>
    <div class="media" :class="{ drawing }">
      <iframe v-if="src" v-show="!showFrame" title="Step content" @load="loaded = true" sandbox="allow-scripts"
              referrerpolicy="no-referrer" :src="src"></iframe>
      <span v-else-if="!showFrame && failed" role="alert">Could not load step content.</span>
      <span v-else-if="!showFrame">Loading content…</span>
      <InkOverlay v-if="drawing && record && step" :record="record" :step="step"
                  @captured="drawing = false; showFrame = true; inkError = $event" @cancel="drawing = false" />
      <slot v-if="showFrame" />
    </div>
  </div>
</template>

<style scoped>
.content { display: flex; flex-direction: column; gap: 6px; }
.content, iframe { width: 100%; height: 100%; border: 0; }
.media { position: relative; display: grid; grid-template: 100% / 100%; place-items: center; flex: 1; min-height: 0; }
.media.drawing { margin-top: 42px; }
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

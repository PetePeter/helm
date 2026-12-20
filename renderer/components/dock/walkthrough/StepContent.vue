<script setup lang="ts">
import { ref, watch } from 'vue';
import type { WalkthroughStep } from '../../../../src/types/walkthrough.js';
import { buildArtifactDocument, buildMarkdownDocument } from '../../../artifacts/build-artifact-document.js';
import { artifactsClient } from '../../../ipc/clients.js';

const props = defineProps<{ content?: WalkthroughStep['content']; hasFrame: boolean }>();
const showFrame = ref(false);
const src = ref('');
const failed = ref(false);

watch(() => props.hasFrame, () => { showFrame.value = false; });
watch([() => props.content?.format, () => props.content?.body], async ([format, body], _, onCleanup) => {
  let current = true;
  onCleanup(() => { current = false; });
  src.value = '';
  failed.value = false;
  showFrame.value = false;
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
    <button v-if="hasFrame" type="button" :aria-label="showFrame ? 'Show content' : 'Show frame'"
            @click="showFrame = !showFrame">{{ showFrame ? 'Show content' : 'Show frame' }}</button>
    <div class="media">
      <iframe v-if="src" v-show="!showFrame" title="Step content" sandbox="allow-scripts"
              referrerpolicy="no-referrer" :src="src"></iframe>
      <span v-else-if="!showFrame && failed" role="alert">Could not load step content.</span>
      <span v-else-if="!showFrame">Loading content…</span>
      <slot v-if="showFrame" />
    </div>
  </div>
</template>

<style scoped>
.content { display: flex; flex-direction: column; gap: 6px; }
.content, iframe { width: 100%; height: 100%; border: 0; }
.media { display: grid; grid-template: 100% / 100%; place-items: center; flex: 1; min-height: 0; }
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

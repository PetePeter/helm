<script setup lang="ts">
/**
 * SandboxBadge.vue — the "this is NOT your real Helm" marker.
 *
 * Renders only in a sandbox build (docs/sandbox-mode.md). Its colour is the
 * dedicated --sandbox token — deliberately none of the activity-dot colours
 * (green/blue/grey, invariant 8), not the lime accent and not a tint like every
 * other badge: a solid fill, so it can never be read as a session state or as the
 * app's normal chrome.
 */
import { onMounted, onUnmounted, ref } from 'vue';
import { appClient } from '../../ipc/clients.js';
import { withSandboxPrefix } from '../../sandbox-title.js';

// Inline: sits in its host's own layout (the grid footer) instead of floating over
// the bottom-right corner, where it would cover that host's text.
defineProps<{ inline?: boolean }>();

const name = ref('');
const dir = ref('');
let titleObserver: MutationObserver | null = null;

onMounted(async () => {
  try {
    const info = await appClient.appGetSandbox();
    if (info?.active) {
      name.value = info.name;
      dir.value = info.dir;
      // The OS title already carries the prefix; the document title (what a debugger, a
      // window list or the sandbox driver reports) must too — including titles a window
      // sets later (the grid window retitles itself as its set changes).
      const prefix = `[SANDBOX ${info.name}]`;
      const apply = (): void => {
        const next = withSandboxPrefix(document.title, prefix);
        if (next !== document.title) document.title = next;
      };
      apply();
      const titleEl = document.querySelector('title');
      if (titleEl) {
        titleObserver = new MutationObserver(apply);
        titleObserver.observe(titleEl, { childList: true, characterData: true, subtree: true });
      }
    }
  } catch {
    // An older main process without the channel: no badge, nothing to break.
  }
});

onUnmounted(() => titleObserver?.disconnect());
</script>

<template>
  <div
    v-if="name"
    class="sandbox-badge"
    :class="{ 'sandbox-badge--inline': inline }"
    data-testid="sandbox-badge"
    role="status"
    :title="`Sandbox instance — isolated from your real Helm. Data: ${dir}`"
  >
    SANDBOX {{ name }}
  </div>
</template>

<style scoped>
.sandbox-badge {
  position: fixed;
  right: var(--spacing-sm);
  bottom: var(--spacing-sm);
  z-index: 10000;
  padding: var(--spacing-xs) var(--spacing-sm);
  border: 1px solid var(--sandbox);
  border-radius: var(--radius-sm);
  background: var(--sandbox);
  color: var(--bg-primary);
  font-family: var(--font-mono);
  font-size: var(--font-size-sm);
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  pointer-events: none;
  user-select: none;
}
.sandbox-badge--inline {
  position: static;
  display: inline-block;
  margin-left: var(--spacing-sm);
  padding: 0 var(--spacing-xs);
  line-height: 18px;
  vertical-align: middle;
}
</style>

<script setup lang="ts">
import { onUnmounted, ref } from 'vue';
import { PANE_CHAT, PANE_WALKTHROUGH, type PaneId } from '../dock-types.js';
import { eventsClient, toolsClient } from '../ipc/clients.js';
import { installKeyRouter } from '../keyboard/router.js';
import { loadStoredSessions } from '../session-store.js';
import { useAppStore } from '../stores/app.js';
import ChatPane from './dock/ChatPane.vue';
import WalkthroughPane from './dock/WalkthroughPane.vue';

const props = defineProps<{ sessionId: string }>();
const app = useAppStore();
document.title = 'Walkthrough · Helm';
void toolsClient.toolsGetAll().then(tools => {
  app.state.cliToolsCache = tools?.cliTypes ?? {};
}).catch(error => console.warn('Cannot load presenter CLI details', error));
// This renderer owns its own Pinia instance. Never change the main session or PTY routing.
app.setSessions([]);
app.setActiveSessionId(props.sessionId);
const focused = ref<PaneId>(PANE_WALKTHROUGH);
onUnmounted(installKeyRouter({
  getActiveSessionId: () => props.sessionId,
  getFocusedPane: () => focused.value,
  isPaneVisible: pane => pane === PANE_WALKTHROUGH || pane === PANE_CHAT,
  isModalOpen: () => !!document.querySelector('dialog[open]'),
}));

const loadFailed = ref(false);
let generation = 0;
async function refreshOwner() {
  const request = ++generation;
  try {
    const sessions = await loadStoredSessions();
    if (request !== generation) return;
    app.setSessions(sessions.filter(session => session.id === props.sessionId));
    loadFailed.value = false;
  } catch (error) {
    console.error('Cannot load presenter chat', error);
    if (request === generation) loadFailed.value = true;
  }
}
onUnmounted(eventsClient.onSessionUpdated(session => {
  if (session.id === props.sessionId) void refreshOwner();
}));
void refreshOwner();
</script>

<template>
  <main>
    <WalkthroughPane detached @pointerdown="focused = PANE_WALKTHROUGH" @focusin="focused = PANE_WALKTHROUGH" />
    <div v-if="loadFailed" role="alert">
      Cannot load presenter chat. <button @click="refreshOwner">Retry</button>
    </div>
    <ChatPane v-else pane-active @pointerdown="focused = PANE_CHAT" @focusin="focused = PANE_CHAT" />
  </main>
</template>

<style scoped>
main {
  display: grid;
  grid-template-columns: minmax(0, 1fr) clamp(320px, 30vw, 540px);
  grid-template-rows: minmax(0, 1fr);
  height: 100vh;
  gap: 1px;
  background: var(--border);
}
</style>

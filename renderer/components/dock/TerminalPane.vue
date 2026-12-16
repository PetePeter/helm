<script setup lang="ts">
import AppButton from '../common/AppButton.vue';
/**
 * TerminalPane — the `terminal` view.
 *
 * Owns the xterm container element plus the chip bar that belongs to the
 * session at the prompt. TerminalManager mounts and switches xterm instances
 * inside the container imperatively. The element ref lives on the pane context
 * so the shell's bootstrap still receives a live node (children mount before
 * the parent's onMounted), and so the element can be adopted into a new
 * position without remounting xterm.
 *
 * The chips sit below the terminal and inside the pane: their visibility is
 * simply "this pane is rendered", which the dock already decides, rather than a
 * separate view flag.
 *
 * Chat lives in its own dock pane. The terminal owns only the PTY surface,
 * keeping chat state and terminal adoption independent.
 */
import { computed, onBeforeUnmount } from 'vue';
import { useHelmPaneContext } from '../../dock-pane-context.js';
import TerminalChips from '../chips/TerminalChips.vue';
import MissionBar from './MissionBar.vue';
import PromptCacheBanner from './PromptCacheBanner.vue';
import { setSessionFrozen } from '../../screens/sessions.js';
import { useHandover } from '../../composables/useHandover.js';

const handover = useHandover();

function thaw(sessionId: string): void {
  void setSessionFrozen(sessionId, false);
}
import { useAppStore } from '../../stores/app.js';
import { state } from '../../state.js';
import { gridClient } from '../../ipc/clients.js';

const pane = useHelmPaneContext();
/** The mission bar follows the session at the prompt, like the chips below. */
const appStore = useAppStore();
const isOperator = computed(() => appStore.activeSession?.role === 'operator');

/**
 * The active session's terminal lives in a grid window, so this pane shows a
 * placeholder instead (one place at a time). Clicking it brings that grid
 * forward; "Take it back" returns the terminal here.
 */
const gridNumber = computed(() => {
  const id = appStore.state.activeSessionId;
  return id !== null && state.gridSessions.has(id) ? state.gridNumbers.get(id) ?? 0 : null;
});

function showInGrid(): void {
  const id = appStore.state.activeSessionId;
  if (id) void gridClient.gridFocusSession(id);
}

function takeBack(): void {
  const id = appStore.state.activeSessionId;
  if (id) void gridClient.gridPullToMain(id);
}

function setContainer(el: unknown): void {
  pane.terminalContainerRef.value = (el as HTMLElement | null) ?? null;
}

// The container is no longer this component's root element, and Vue's teardown
// order for nested element refs is not something the terminal host should
// depend on: release it explicitly so the manager never adopts a detached node.
onBeforeUnmount(() => { pane.terminalContainerRef.value = null; });
</script>

<template>
  <div class="terminal-view">
    <MissionBar
      v-if="appStore.activeSession"
      :session-id="appStore.activeSession.id"
      :mission="appStore.activeSession.mission"
      :height="appStore.activeSession.missionBarHeight"
    />
    <PromptCacheBanner
      v-if="appStore.activeSession && !isOperator"
      :frozen="appStore.activeSession.frozen"
      :cli-type="appStore.activeSession.cliType"
      :last-prompt-at="appStore.activeSession.lastPromptAt"
    />
    <div v-if="appStore.activeSession?.frozen" class="terminal-view__frozen-bar">
      <span>Scroll and select text to read. Input and paste are disabled.</span>
      <AppButton variant="primary" size="sm" class="focusable" type="button" @click="thaw(appStore.activeSession.id)">Unfreeze</AppButton>
    </div>
    <!-- Typing would reset the silence the handover paste waits on; the rest of the app stays usable. -->
    <div v-else-if="handover.isPending(appStore.activeSession?.id)" class="terminal-view__frozen-bar">
      <span>Compacting. The handover note pastes back once it falls quiet; messages wait until then.</span>
      <AppButton variant="secondary" size="sm" class="focusable" type="button" @click="handover.sendNow(appStore.activeSession!.id)">Send now</AppButton>
      <AppButton variant="secondary" size="sm" class="focusable" type="button" @click="handover.cancel(appStore.activeSession!.id)">Cancel handover</AppButton>
    </div>
    <div class="terminal-view__stage">
      <div class="terminal-container" id="terminalContainer" :ref="setContainer">
        <!-- xterm.js terminals rendered by TerminalManager -->
      </div>
      <div v-if="gridNumber !== null" class="terminal-grid-placeholder" role="button" tabindex="0" @click="showInGrid" @keydown.enter="showInGrid">
        <svg class="terminal-grid-placeholder__icon" viewBox="0 0 12 12" width="34" height="34" aria-hidden="true"><rect x="1.5" y="1.5" width="3.6" height="3.6" rx=".6" /><rect x="6.9" y="1.5" width="3.6" height="3.6" rx=".6" /><rect x="1.5" y="6.9" width="3.6" height="3.6" rx=".6" /><rect x="6.9" y="6.9" width="3.6" height="3.6" rx=".6" /></svg>
        <b>{{ appStore.activeSession?.name }} is in <template v-if="gridNumber">Grid {{ gridNumber }}</template><template v-else>a grid window</template></b>
        <span>Its terminal is shown in the grid window.</span>
        <div class="terminal-grid-placeholder__buttons">
          <AppButton variant="primary" size="sm" class="focusable" type="button" @click.stop="showInGrid">Show in grid</AppButton>
          <AppButton variant="secondary" size="sm" class="focusable" type="button" @click.stop="takeBack">Take it back</AppButton>
        </div>
        <i>Clicking anywhere here brings the grid forward and focuses the tile.</i>
      </div>
    </div>
    <!-- Repeated under the terminal, where the eyes are while typing. -->
    <PromptCacheBanner
      v-if="appStore.activeSession && !isOperator && !appStore.activeSession.frozen"
      placement="bottom"
      :frozen="appStore.activeSession.frozen"
      :cli-type="appStore.activeSession.cliType"
      :last-prompt-at="appStore.activeSession.lastPromptAt"
    />
    <TerminalChips v-if="!isOperator" />
  </div>
</template>

<style scoped>
.terminal-view__stage {
  position: relative;
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
}

.terminal-grid-placeholder {
  position: absolute;
  inset: 0;
  z-index: 5;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  text-align: center;
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
  cursor: pointer;
  background: repeating-linear-gradient(135deg, var(--bg-primary) 0 10px, #0e0e0e 10px 20px);
}
.terminal-grid-placeholder b { font-size: var(--font-size-lg); color: var(--text-primary); }
.terminal-grid-placeholder i { font-style: normal; color: var(--text-dim); }
.terminal-grid-placeholder__icon { color: var(--accent); fill: none; stroke: currentColor; stroke-width: 1; stroke-linejoin: round; }
.terminal-grid-placeholder__buttons { display: flex; gap: 8px; margin-top: 4px; }

.terminal-view__frozen-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--spacing-md);
  padding: 4px 10px;
  color: #8cbcff;
  background: var(--bg-secondary);
  border-bottom: 1px solid #8cbcff;
}

</style>

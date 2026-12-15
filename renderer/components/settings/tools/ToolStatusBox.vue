<script setup lang="ts">
/**
 * ToolStatusBox.vue — always above the tool editor's tabs: Hooks (with Install /
 * Update for this tool's login folder), Account, role Enforcement and Prompt cache.
 * Each cell is a shortcut to the tab or page that owns it (four gamepad stops).
 */
import Badge from '../../common/Badge.vue';
import type { RoleEnforcement } from '../../../../src/types/factory.js';
import type { ToolHookView } from './tool-status-view.js';
import { ENFORCEMENT_LABELS, ENFORCEMENT_TONES } from './enforcement-view.js';

defineProps<{
  hook: ToolHookView;
  busy?: boolean;
  /** Short reading: "5h 42% · Week 61%"; empty when there is no account. */
  accountLine: string;
  accountDetail: string;
  accountBadge?: 'fresh' | 'stale' | null;
  enforcement: RoleEnforcement | null;
  cacheLine: string;
  cacheDetail: string;
}>();
const emit = defineEmits<{ jump: [tab: 'hooks' | 'basics' | 'cache']; 'open-roles': []; 'hook-action': [] }>();

const HOOK_TONE: Record<ToolHookView['state'], 'ok' | 'warn' | 'error' | 'neutral'> = {
  installed: 'ok', outdated: 'warn', 'not-installed': 'warn', 'interpreter-missing': 'error', 'not-installable': 'warn', unmapped: 'neutral', 'not-applicable': 'neutral',
};
</script>

<template>
  <div class="tool-status" role="group" aria-label="Tool status">
    <div class="tool-status__cell">
      <span class="tool-status__title">Hooks</span>
      <Badge :tone="HOOK_TONE[hook.state]">{{ hook.label }}</Badge>
      <span class="tool-status__detail" :title="hook.detail">{{ hook.detail }}</span>
      <button v-if="hook.action === 'install' || hook.action === 'update'" type="button" class="tool-status__btn focusable" :disabled="busy" @click="emit('hook-action')">
        {{ hook.action === 'install' ? `Install into ${hook.folder?.dir}` : `Update ${hook.folder?.dir}` }}
      </button>
      <button v-else type="button" class="tool-status__btn focusable" @click="emit('jump', 'hooks')">Details</button>
    </div>
    <div class="tool-status__cell">
      <span class="tool-status__title">Account</span>
      <span class="tool-status__value">{{ accountLine || 'None' }}</span>
      <span class="tool-status__detail">{{ accountDetail }}</span>
      <Badge v-if="accountBadge" :tone="accountBadge === 'fresh' ? 'ok' : 'warn'">{{ accountBadge }}</Badge>
      <button type="button" class="tool-status__btn focusable" @click="emit('jump', 'basics')">Account</button>
    </div>
    <div class="tool-status__cell">
      <span class="tool-status__title">Enforcement</span>
      <Badge v-if="enforcement" :tone="ENFORCEMENT_TONES[enforcement.level]">{{ ENFORCEMENT_LABELS[enforcement.level] }}</Badge>
      <span class="tool-status__detail" :title="enforcement?.reason">{{ enforcement?.reason ?? 'No restricted roles' }}</span>
      <button type="button" class="tool-status__btn focusable" @click="emit('open-roles')">Roles</button>
    </div>
    <div class="tool-status__cell">
      <span class="tool-status__title">Prompt cache</span>
      <span class="tool-status__value">{{ cacheLine }}</span>
      <span class="tool-status__detail">{{ cacheDetail }}</span>
      <button type="button" class="tool-status__btn focusable" @click="emit('jump', 'cache')">Edit</button>
    </div>
  </div>
</template>

<style scoped>
.tool-status {
  display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--spacing-sm);
  padding: var(--spacing-sm) 22px; border-bottom: 1px solid var(--border);
}
.tool-status__cell {
  display: flex; flex-direction: column; align-items: flex-start; gap: 4px; min-width: 0;
  padding: var(--spacing-sm); border: 1px solid var(--border); border-radius: 10px; background: var(--bg-primary);
}
.tool-status__title { font-size: 11px; letter-spacing: 0.06em; text-transform: uppercase; color: var(--text-dim); }
.tool-status__value { font-size: var(--font-size-sm); color: var(--text-primary); }
.tool-status__detail { font-size: var(--font-size-sm); color: var(--text-dim); max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tool-status__btn {
  margin-top: auto; padding: 2px 10px; border: 1px solid var(--border); border-radius: 999px; background: transparent;
  color: var(--text-secondary); font: inherit; font-size: var(--font-size-sm); cursor: pointer;
  max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.tool-status__btn:hover { background: var(--bg-hover); }
.tool-status__btn:focus { outline: none; box-shadow: var(--focus-ring); }
.tool-status__btn:disabled { color: var(--text-dim); cursor: default; }
/* Narrow: the box is 2 x 2 (docs/tools-and-roles.md, "Gamepad and narrow"); .tool-editor is the container. */
@container tool-editor (max-width: 760px) { .tool-status { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
</style>

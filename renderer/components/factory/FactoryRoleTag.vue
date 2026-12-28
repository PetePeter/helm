<script setup lang="ts">
/**
 * A factory member's role badge (FM / SM / W / R / I / ADHOC). One component so the
 * Factory pane and the Session List tree can never disagree on how a role looks.
 */
import type { FactoryRoleInfo } from '../../factory/factory-roles.js';

defineProps<{ role: FactoryRoleInfo }>();
</script>

<template>
  <span class="factory-role" :class="`factory-role--${role.tone}`" :title="role.label">{{ role.tag }}</span>
</template>

<style scoped>
.factory-role {
  flex: none;
  padding: 0 var(--spacing-xs);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  color: var(--text-secondary);
  font-size: var(--font-size-xs);
  letter-spacing: 0.3px;
}
.factory-role--fm { color: var(--status-suggested); border-color: color-mix(in srgb, var(--status-suggested) 40%, transparent); }
.factory-role--sm { color: var(--info); border-color: color-mix(in srgb, var(--info) 40%, transparent); }
.factory-role--worker { color: var(--status-coding); border-color: color-mix(in srgb, var(--status-coding) 40%, transparent); }
.factory-role--reviewer { color: var(--status-blocked); border-color: color-mix(in srgb, var(--status-blocked) 40%, transparent); }
.factory-role--investigator { color: var(--status-ready); border-color: color-mix(in srgb, var(--status-ready) 40%, transparent); }
.factory-role--adhoc { color: var(--text-primary); border-color: color-mix(in srgb, var(--text-primary) 30%, transparent); }
</style>

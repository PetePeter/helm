<script setup lang="ts">
/**
 * ProfileChip.vue — "Profile: Main" in the Tools and Roles page headers: these pages
 * edit the active Helm profile's tools, roles and accounts. A profile switch reloads
 * the window (profile-reload.ts), so reading it once on mount is enough.
 */
import { onMounted, ref } from 'vue';
import { profileClient } from '../../../ipc/clients.js';

const name = ref('');
onMounted(async () => {
  try { name.value = (await profileClient.profileActive()).name; } catch { name.value = ''; }
});
</script>

<template>
  <span v-if="name" class="profile-chip" :title="`Edits the tools, roles and accounts of profile ${name}`">Profile: {{ name }}</span>
</template>

<style scoped>
.profile-chip {
  padding: 2px 10px; border: 1px solid var(--border); border-radius: 999px;
  color: var(--text-secondary); font-size: var(--font-size-sm); white-space: nowrap;
}
</style>

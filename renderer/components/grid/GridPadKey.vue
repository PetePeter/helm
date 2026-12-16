<script setup lang="ts">
/** A controller button drawn as a small chip: round for the face buttons (A B X Y), a pill for LB, RB and the D-pad. */
defineProps<{ label: string }>();
</script>

<template>
  <span class="grid-gp" :class="{ 'grid-gp--face': label.length === 1 }">{{ label }}</span>
</template>

<style scoped>
.grid-gp {
  display: inline-grid; place-items: center; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 9px;
  border: 1px solid #444; background: var(--bg-tertiary); font: 700 10px var(--font-mono); color: var(--text-primary);
  vertical-align: middle; flex: none;
}
.grid-gp--face { width: 18px; padding: 0; border-radius: 50%; }
</style>

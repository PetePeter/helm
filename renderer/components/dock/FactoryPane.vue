<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useFactories } from '../../stores/factories.js';
import FactoryFloor from './FactoryFloor.vue';

const store = useFactories();
const stacked = computed(() => store.showAll && store.factories.length > 1);
const floors = computed(() => stacked.value ? store.factories : [store.selected]);
const now = ref(Date.now());
let clock: ReturnType<typeof setInterval> | undefined;
onMounted(() => {
  store.start();
  clock = setInterval(() => { now.value = Date.now(); }, 30_000);
});
onBeforeUnmount(() => { if (clock) clearInterval(clock); });
</script>

<template>
  <section class="factory-pane" :class="{ 'factory-pane--all': stacked }" aria-label="Factory">
    <FactoryFloor
      v-for="(item, index) in floors"
      :key="(stacked ? 'all:' : 'one:') + item?.id"
      :factory-id="item?.id"
      :stacked="stacked"
      :first="index === 0"
      :now="now"
    />
  </section>
</template>

<style scoped>
.factory-pane {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
.factory-pane--all { overflow-y: auto; }
.factory-pane--all > .factory-floor {
  flex: none;
  overflow: visible;
}
.factory-pane--all > .factory-floor + .factory-floor {
  border-top: 2px solid var(--border);
  margin-top: var(--spacing-md);
}
</style>

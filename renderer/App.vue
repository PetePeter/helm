<script setup lang="ts">
/**
 * App.vue -- minimal runtime shell router.
 *
 * Keep this file free of main-window controller imports so planner pop-out and
 * grid windows do not evaluate main-window-only settings/sidebar code.
 */

import { computed, defineAsyncComponent } from 'vue';
import { currentWindowIdentity } from './window-identity.js';
import SandboxBadge from './components/common/SandboxBadge.vue';

const MainWindowApp = defineAsyncComponent(() => import('./MainWindowApp.vue'));
const PlannerPopOutWindow = defineAsyncComponent(() => import('./components/PlannerPopOutWindow.vue'));
const WalkthroughWindow = defineAsyncComponent(() => import('./components/WalkthroughWindow.vue'));
const GridWindow = defineAsyncComponent(() => import('./components/grid/GridWindow.vue'));

// One parser for the whole renderer, so the shell and every window-keyed
// registry can never disagree about which window this is.
const identity = computed(() => currentWindowIdentity());
const isGrid = computed(() => identity.value.kind === 'grid');
const isPlannerPopOut = computed(() => identity.value.kind === 'planner');
const plannerPopOutDirPath = computed(() => identity.value.kind === 'planner' ? identity.value.dirPath : '');
</script>

<template>
  <!-- The grid draws its own badge inside its footer, which a floating one would cover. -->
  <SandboxBadge v-if="!isGrid" />
  <GridWindow v-if="isGrid" />
  <PlannerPopOutWindow
    v-else-if="isPlannerPopOut"
    :dir-path="plannerPopOutDirPath"
  />
  <WalkthroughWindow v-else-if="identity.kind === 'walkthrough'" :session-id="identity.sessionId" />
  <MainWindowApp v-else />
</template>

<script setup lang="ts">
/** Text of a session or the user. Always text, never markup: only http and https addresses become links. */
import { computed } from 'vue';
import { splitChatLinks } from '../../chat-view.js';
import { systemClient } from '../../ipc/clients.js';

const props = defineProps<{ text: string }>();
const segments = computed(() => splitChatLinks(props.text));
</script>

<template>
  <span class="plan-chat-text"><template v-for="(segment, index) in segments" :key="index"><a v-if="segment.href" :href="segment.href" @click.prevent="systemClient.systemOpenExternalUrl(segment.href)">{{ segment.text }}</a><template v-else>{{ segment.text }}</template></template></span>
</template>

<style scoped>
.plan-chat-text { overflow-wrap: anywhere; white-space: pre-wrap; }
.plan-chat-text a { color: inherit; text-decoration: underline; }
</style>

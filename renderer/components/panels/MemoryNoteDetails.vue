<script setup lang="ts">
/** What a note is, why it is believed, and the plans that wrote and last verified it. */
import { computed, ref, watch } from 'vue';
import { readKind, type MemoryRecord } from '../../../src/types/memory.js';
import { useAppStore } from '../../stores/app.js';
import { plansClient } from '../../ipc/clients.js';
import { MEMORY_KIND_LABELS } from '../../memories/memory-kinds.js';

const props = defineProps<{ record: MemoryRecord }>();
const emit = defineEmits<{ openPlan: [planId: string] }>();

interface PlanLink { id: string; label: string; found: boolean }

const plans = ref<Record<string, PlanLink>>({});
const kindLabel = computed(() => MEMORY_KIND_LABELS[readKind(props.record)].one);
const appState = useAppStore().state;
const sessionName = (id: string): string => appState.sessions.find((session) => session.id === id)?.name ?? `Session ${id}`;
const createdPlan = computed(() => planLink(props.record.planId));
const verifiedPlan = computed(() => planLink(props.record.verifiedByPlanId));

function planLink(id: string | undefined): PlanLink | null {
  return id ? plans.value[id] ?? { id, label: 'Loading plan…', found: false } : null;
}

watch(() => [props.record.planId, props.record.verifiedByPlanId], async (ids) => {
  const wanted = [...new Set(ids.filter((id): id is string => !!id && !plans.value[id]?.found))];
  const links = await Promise.all(wanted.map(async (id): Promise<PlanLink> => {
    const plan = await plansClient.planGetItem(id).catch(() => null);
    return plan
      ? { id, label: [plan.humanId, plan.title].filter(Boolean).join(' '), found: true }
      : { id, label: 'Plan no longer exists', found: false };
  }));
  plans.value = { ...plans.value, ...Object.fromEntries(links.map((link) => [link.id, link])) };
}, { immediate: true });
</script>

<template>
  <dl class="memory-note">
    <div><dt>Kind</dt><dd class="memory-note-kind">{{ kindLabel }}</dd></div>
    <div v-if="record.evidence">
      <dt>Evidence</dt>
      <dd class="memory-note-evidence">
        <q>{{ record.evidence.quote }}</q>
        <span class="memory-note-source">{{ record.evidence.source }}</span>
      </dd>
    </div>
    <div v-if="record.scope"><dt>Applies to</dt><dd>{{ record.scope }}</dd></div>
    <div v-if="record.revisitWhen"><dt>Try again when</dt><dd>{{ record.revisitWhen }}</dd></div>
    <div v-if="record.files"><dt>Files</dt><dd><span v-for="file in record.files" :key="file" class="memory-note-file">{{ file }}</span></dd></div>
    <div v-if="record.taken"><dt>Taken by</dt><dd>{{ sessionName(record.taken.sessionId) }}, since {{ new Date(record.taken.at).toLocaleString() }}</dd></div>
    <div v-if="record.answeredBy"><dt>Answered by</dt><dd>{{ record.answeredBy }}</dd></div>
    <div v-if="record.tried">
      <dt>Tried</dt>
      <dd><span v-for="(attempt, index) in record.tried" :key="index" class="memory-note-tried">{{ sessionName(attempt.sessionId) }}: {{ attempt.text }}</span></dd>
    </div>
    <div v-if="record.verifiedAt !== undefined"><dt>Last verified</dt><dd>{{ new Date(record.verifiedAt).toLocaleString() }}</dd></div>
    <div v-if="!record.verifiedByPlanId && record.verifiedBySessionId"><dt>Verified by</dt><dd>Session {{ record.verifiedBySessionId }}</dd></div>
    <template v-for="row in [{ name: 'Verified by', plan: verifiedPlan }, { name: 'Created by', plan: createdPlan }]" :key="row.name">
      <div v-if="row.plan">
        <dt>{{ row.name }}</dt>
        <dd>
          <button v-if="row.plan.found" type="button" class="memory-note-plan" @click="emit('openPlan', row.plan.id)">{{ row.plan.label }}</button>
          <span v-else>{{ row.plan.label }}</span>
        </dd>
      </div>
    </template>
  </dl>
</template>

<style scoped>
.memory-note { display: grid; gap: 4px; margin: 0 0 12px; color: var(--text-secondary); font-size: 11px; }
.memory-note > div { display: flex; gap: 6px; }
.memory-note dt { flex: 0 0 84px; }
.memory-note dd { min-width: 0; margin: 0; overflow-wrap: anywhere; }
.memory-note-kind, .memory-note-evidence q { color: var(--text-primary); }
.memory-note-evidence q { white-space: pre-wrap; }
.memory-note-source, .memory-note-file, .memory-note-tried { display: block; }
.memory-note-plan { padding: 0; border: 0; background: transparent; color: var(--accent); font: inherit; text-align: left; text-decoration: underline; cursor: pointer; }
</style>

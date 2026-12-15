<script setup lang="ts">
/**
 * Factory pane: one factory at a time, as a board of its sequences' plans
 * (see docs/factory-pane.md, Board).
 *
 * Presentation only. The board model lives in factory-board.ts, member rows in
 * factory-tree.ts; the data arrives through the factories store and the plans
 * store's per-directory mirror; opening a
 * session goes through the shell's navigator. The members are ordinary Helm
 * sessions, so their rows reuse the session menu rather than a factory one.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import AppButton from '../common/AppButton.vue';
import Badge from '../common/Badge.vue';
import EmptyState from '../common/EmptyState.vue';
import FactoryBoard from '../factory/FactoryBoard.vue';
import FactoryMemberRow from '../factory/FactoryMemberRow.vue';
import FactorySettingsForm from '../factory/FactorySettingsForm.vue';
import { useAppStore } from '../../stores/app.js';
import { useFactories } from '../../stores/factories.js';
import { getFactoryNavigator, type FactorySessionView } from '../../factory/factory-navigator.js';
import { buildFactoryBoard, heldPlanIds, memberRow, selectFactoryPlans, type BoardLane } from '../../factory/factory-board.js';
import { usePlansStore } from '../../stores/plans.js';
import {
  allMembers,
  factoryQuotaGroups,
  indexSessions,
  joinMemberSession,
  selectPendingBanner,
} from '../../factory/factory-tree.js';
import { formatQuotaResetIn } from '../../session-context-usage.js';
import { getCliDisplayName } from '../../utils.js';

const appStore = useAppStore();
const store = useFactories();
const plansStore = usePlansStore();

const factory = computed(() => store.selected);
const settingsOpen = ref(false);

// ETA and quota freshness are clock-relative; a slow tick keeps them honest
// without re-rendering the tree on every animation frame.
const now = ref(Date.now());
let clock: ReturnType<typeof setInterval> | undefined;
onMounted(() => {
  store.start();
  clock = setInterval(() => { now.value = Date.now(); }, 30_000);
});
onBeforeUnmount(() => { if (clock) clearInterval(clock); });

// The plans store mirrors the directories of the plans members hold (one
// plan:changed subscription for the whole renderer mirror); the board only selects.
const heldIds = computed(() => heldPlanIds(factory.value?.members ?? []));
watch(() => heldIds.value.join('|'), () => { void plansStore.trackPlans(heldIds.value); }, { immediate: true });
const mirrored = computed(() => [...plansStore.byDir.values()]);

const sessionIndex = computed(() => indexSessions(appStore.state.sessions));
const board = computed(() => {
  if (!factory.value) return null;
  const plans = selectFactoryPlans(factory.value.members, mirrored.value.flatMap(dir => dir.items));
  return buildFactoryBoard(factory.value, plans, mirrored.value.flatMap(dir => dir.sequences));
});
/** The factory manager heads the floor; its row opens Chat like everywhere else. */
const managers = computed(() => (factory.value?.members ?? []).filter(m => m.roleId === 'factory-manager').map(memberRow));
const views = computed(() => new Map(allMembers(factory.value?.members ?? []).map(member => [
  member.sessionId,
  joinMemberSession(member, sessionIndex.value, appStore.state.sessionActivityLevels, now.value),
])));
const banner = computed(() => selectPendingBanner(factory.value, sessionIndex.value));
/** Only a banner whose asker is running can take focus or be opened. */
const bannerOpenable = computed(() => banner.value?.askerLive === true);
const quotaGroups = computed(() => factoryQuotaGroups(factory.value?.members ?? [], sessionIndex.value, now.value));

function open(sessionId: string, view: FactorySessionView): void {
  void getFactoryNavigator()?.openSession(sessionId, view);
}

/** Queued / Done counters open Helm's existing plan mode on the lane's plans directory. */
async function openPlans(lane: BoardLane): Promise<void> {
  if (!lane.dirPath) return;
  const { showPlanScreen } = await import('../../plans/plan-screen.js');
  await showPlanScreen(lane.dirPath);
}

function meterTitle(group: { cliType: string }, meter: { label: string; usedPercent: number; resetsAtEpochMs: number }): string {
  const reset = formatQuotaResetIn(meter.resetsAtEpochMs, now.value);
  return `${getCliDisplayName(group.cliType)} ${meter.label} ${meter.usedPercent}% used${reset ? ` · ${reset}` : ''}`;
}
</script>

<template>
  <section class="factory-pane" aria-label="Factory">
    <EmptyState
      v-if="!factory"
      title="No factory yet"
      hint="A factory appears here once the backend reports one."
      icon="🏭"
    />
    <template v-else>
      <header class="factory-head">
        <select
          v-if="store.factories.length > 1"
          class="factory-head__switch focusable"
          aria-label="Factory"
          :value="factory.id"
          @change="store.select(($event.target as HTMLSelectElement).value)"
        >
          <option v-for="item in store.factories" :key="item.id" :value="item.id">🏭 {{ item.name }}</option>
        </select>
        <h2 v-else class="factory-head__title">🏭 {{ factory.name }}</h2>

        <span class="factory-kv">Target <b>{{ factory.targetBranch || '—' }}</b></span>
        <span class="factory-kv">Workers <b>{{ factory.workerCount }}/{{ factory.maxWorkers }}</b></span>
        <span class="factory-kv">Push <b>{{ factory.pushToRemote ? 'on' : 'off' }}</b></span>
        <Badge v-if="factory.paused" tone="warn" title="New work is held until you resume the factory">⏸ Paused by you</Badge>
        <span v-if="factory.intakeCount > 0" class="factory-chip" title="Plans waiting for allocation">📥 {{ factory.intakeCount }}</span>
        <span v-if="factory.readyCount > 0" class="factory-chip factory-chip--ready" title="Plans that can be started now">{{ factory.readyCount }} ready to start</span>

        <span v-for="group in quotaGroups" :key="group.cliType" class="factory-quota">
          <span class="factory-quota__cli">{{ getCliDisplayName(group.cliType) }}</span>
          <span
            v-for="meter in group.meters"
            :key="meter.key"
            class="factory-quota__meter"
            :class="[`factory-quota__meter--${meter.key}`, `level-${meter.level}`]"
            :title="meterTitle(group, meter)"
          >
            <span class="factory-quota__label">{{ meter.label }}</span>
            <span class="factory-quota__bar"><span class="factory-quota__fill" :style="{ width: `${Math.min(meter.usedPercent, 100)}%` }" /></span>
            <span class="factory-quota__pct">{{ meter.usedPercent }}%</span>
          </span>
        </span>

        <span class="factory-head__spacer" />
        <AppButton
          variant="secondary"
          size="sm"
          class="focusable"
          :aria-expanded="settingsOpen"
          @click="settingsOpen = !settingsOpen"
        >⚙ Settings</AppButton>
      </header>

      <FactorySettingsForm v-if="settingsOpen" :key="factory.id" :factory="factory" @close="settingsOpen = false" />

      <button
        v-if="banner"
        type="button"
        class="factory-ask focusable"
        :data-autofocus="bannerOpenable ? '' : undefined"
        data-focus-id="factory-pending"
        :disabled="!bannerOpenable"
        @click="open(banner.sessionId, 'chat')"
      >
        <span class="factory-ask__icon" aria-hidden="true">⚠</span>
        <span class="factory-ask__who">{{ banner.roleTag }} {{ banner.who }}</span>
        <span class="factory-ask__text">asks: “{{ banner.question }}”</span>
        <span class="factory-ask__open">{{ bannerOpenable ? 'open chat ›' : 'asker not running' }}</span>
      </button>

      <div v-if="managers.length" class="factory-managers">
        <template v-for="(row, index) in managers" :key="row.member.sessionId">
          <FactoryMemberRow
            v-if="views.get(row.member.sessionId)"
            :row="row"
            :view="views.get(row.member.sessionId)!"
            :active="row.member.sessionId === appStore.state.activeSessionId"
            :autofocus="!bannerOpenable && index === 0"
            @open="open"
          />
        </template>
      </div>

      <FactoryBoard
        v-if="board"
        :board="board"
        :views="views"
        :active-session-id="appStore.state.activeSessionId"
        @open="open"
        @open-plans="openPlans"
      />
    </template>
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
  background: var(--bg-primary);
}

.factory-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--spacing-sm) var(--spacing-md);
  padding: var(--spacing-sm) var(--spacing-md);
  border-bottom: 1px solid var(--border);
}
.factory-head__title {
  font-size: var(--font-size-lg);
  font-weight: 600;
}
.factory-head__switch {
  padding: var(--spacing-xs) var(--spacing-sm);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-secondary);
  color: var(--text-primary);
  font: inherit;
  font-size: var(--font-size-lg);
  font-weight: 600;
}
.factory-head__switch:focus-visible { outline: none; box-shadow: var(--focus-ring); }
.factory-head__spacer { flex: 1; }

.factory-kv {
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
}
.factory-kv b { color: var(--text-primary); font-weight: 500; }

.factory-chip {
  padding: 0 var(--spacing-sm);
  border: 1px solid var(--border);
  border-radius: 9px;
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
}
.factory-chip--ready {
  color: var(--status-ready);
  border-color: color-mix(in srgb, var(--status-ready) 55%, transparent);
}

.factory-quota {
  display: inline-flex;
  align-items: center;
  gap: var(--spacing-sm);
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
}
.factory-quota__cli { color: var(--text-primary); }
.factory-quota__meter {
  --quota-color: var(--quota-5h);
  display: inline-flex;
  align-items: center;
  gap: var(--spacing-xs);
}
.factory-quota__meter--weekly { --quota-color: var(--quota-week); }
.factory-quota__meter.level-warn { --quota-color: var(--status-blocked); }
.factory-quota__meter.level-hot { --quota-color: var(--danger); }
.factory-quota__bar {
  display: inline-block;
  width: 56px;
  height: 6px;
  border-radius: 3px;
  background: var(--bg-tertiary);
  overflow: hidden;
}
.factory-quota__fill { display: block; height: 100%; background: var(--quota-color); }
.factory-quota__pct { min-width: 3ch; text-align: right; }

.factory-ask {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  margin: var(--spacing-sm) var(--spacing-md) 0;
  padding: var(--spacing-sm) var(--spacing-md);
  border: 1px solid var(--status-blocked);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--status-blocked) 9%, transparent);
  color: var(--text-primary);
  font-size: var(--font-size-md);
  text-align: left;
}
.factory-ask:hover:not(:disabled) { background: color-mix(in srgb, var(--status-blocked) 16%, transparent); }
.factory-ask:disabled { cursor: default; }
.factory-ask:focus-visible { outline: none; box-shadow: var(--focus-ring); }
.factory-ask__icon { color: var(--status-blocked); }
.factory-ask__who { flex: none; font-weight: 600; color: var(--status-blocked); }
.factory-ask__text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.factory-ask__open { flex: none; color: var(--text-secondary); font-size: var(--font-size-sm); }

.factory-managers {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-xs);
  padding: var(--spacing-sm) var(--spacing-md) 0;
}
</style>

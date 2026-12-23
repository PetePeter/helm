<script setup lang="ts">
/**
 * One factory floor, as a board of its sequences' plans
 * (see docs/factory-pane.md, Board).
 *
 * Presentation only. The board model lives in factory-board.ts, member rows in
 * factory-tree.ts; the data arrives through the factories store and the plans
 * store's per-directory mirror; opening a
 * session goes through the shell's navigator. The members are ordinary Helm
 * sessions, so their rows reuse the session menu rather than a factory one.
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import AppButton from '../common/AppButton.vue';
import Badge from '../common/Badge.vue';
import EmptyState from '../common/EmptyState.vue';
import FactoryBoard from '../factory/FactoryBoard.vue';
import FactoryMemberRow from '../factory/FactoryMemberRow.vue';
import FactorySettingsForm from '../factory/FactorySettingsForm.vue';
import FactoryCloseDialog from '../factory/FactoryCloseDialog.vue';
import { useAppStore } from '../../stores/app.js';
import { useFactories } from '../../stores/factories.js';
import { getFactoryNavigator, openNewFactory, type FactorySessionView } from '../../factory/factory-navigator.js';
import { buildFactoryBoard, EVENT_TAG, heldPlanIds, memberRow, recentMerges, selectFactoryPlans, selectPushFailure, type BoardLane } from '../../factory/factory-board.js';
import { usePlansStore } from '../../stores/plans.js';
import {
  allMembers,
  factoryQuotaGroups,
  indexSessions,
  joinMemberSession,
  selectAskRail,
  selectPendingBanner,
  factoryCapView,
} from '../../factory/factory-tree.js';
import { cleanBridgeError } from '../../factory/factory-source.js';
import { withinLimit } from '../../composables/usePushWatch.js';
import { factoryClient } from '../../ipc/clients.js';
import { formatElapsed } from '../../../src/utils/time-parser.js';
import { formatQuotaResetIn } from '../../session-context-usage.js';
import { getCliDisplayName, toDirection } from '../../utils.js';
import { floorFocusId, floorRows, nextFloorStop } from '../../factory/factory-floor-nav.js';
import { PANE_FACTORY } from '../../factory/factory-pane.js';
import { registerPanePadHandler } from '../../input/pane-pad-handlers.js';

const appStore = useAppStore();
const store = useFactories();
const plansStore = usePlansStore();

const props = defineProps<{ factoryId?: string; stacked: boolean; first: boolean; now: number }>();
const factory = computed(() => store.factories.find(item => item.id === props.factoryId));
function switchFactory(event: Event): void {
  const id = (event.target as HTMLSelectElement).value;
  if (id) store.select(id);
  else store.showAll = true;
}
const settingsOpen = ref(false);
/** The Close factory dialog (docs/software-factory.md, Closing a factory). */
const closeOpen = ref(false);
/** The sequence the close dialog removes (P-2597); none: it closes the factory. */
const removing = ref<{ id: string; title: string } | null>(null);
const removeOpen = computed({ get: () => removing.value !== null, set: open => { if (!open) removing.value = null; } });
/** New factory is open: the store holds it so the context menu can open it too. */
const creating = computed(() => props.first && store.createFor !== null);

/** New factory starts on the active session's project; the form falls back from there. */
function newFactory(): void {
  settingsOpen.value = false;
  const active = appStore.state.sessions.find(s => s.id === appStore.state.activeSessionId);
  void openNewFactory(active?.projectId ?? null);
}

// The plans store mirrors the directories of the plans members hold (one
// plan:changed subscription for the whole renderer mirror); the board only selects.
const heldIds = computed(() => heldPlanIds(factory.value?.members ?? []));
watch(() => heldIds.value.join('|'), () => { void plansStore.trackPlans(heldIds.value); }, { immediate: true });
// Listed sequences outlive their members, so the project's plans are mirrored too.
watch(() => factory.value?.projectDir, dir => { if (dir) void plansStore.trackDir(dir); }, { immediate: true });
const mirrored = computed(() => [...plansStore.byDir.values()]);

/** The factory's listed sequences, by title, for the remove actions behind Settings. */
const listedSequences = computed(() => {
  const titles = new Map(mirrored.value.flatMap(dir => dir.sequences).map(sequence => [sequence.id, sequence.title]));
  return (factory.value?.sequenceIds ?? []).map(id => ({ id, title: titles.get(id) ?? id }));
});

/**
 * The project's open sequences the factory does not build yet: the picker the user hands work from.
 * Sequences, never loose plans — the factory manager allocates plans, the user picks sequences.
 */
const availableSequences = computed(() => {
  const dir = factory.value?.projectDir;
  const mirror = dir ? plansStore.byDir.get(dir) : undefined;
  if (!factory.value || !mirror) return [];
  const taken = new Set([...factory.value.sequenceIds, ...(board.value?.lanes.map(lane => lane.sequenceId) ?? [])]);
  return mirror.sequences
    .filter(sequence => !taken.has(sequence.id))
    .map(sequence => {
      const members = mirror.items.filter(plan => plan.sequenceId === sequence.id && plan.status !== 'suggested');
      return { id: sequence.id, title: sequence.title, done: members.filter(plan => plan.status === 'done').length, total: members.length };
    })
    .filter(sequence => sequence.total === 0 || sequence.done < sequence.total)
    .sort((a, b) => a.title.localeCompare(b.title));
});
const fmTool = ref(appStore.state.cliTypes[0] ?? '');
const startingFm = ref(false);
const startFmFailure = ref('');
/** The user starts a factory's manager: session:create-with-role, the same path New factory uses. */
async function startManager(): Promise<void> {
  if (!factory.value?.projectDir || !fmTool.value) return;
  startingFm.value = true;
  startFmFailure.value = '';
  try {
    await factoryClient.createSessionWithRole({ cliType: fmTool.value, dirPath: factory.value.projectDir, roleId: 'factory-manager', factoryId: factory.value.id });
  } catch (error) {
    startFmFailure.value = error instanceof Error ? error.message : String(error);
  } finally {
    startingFm.value = false;
  }
}
const handing = ref<string | null>(null);
const handFailure = ref('');
async function handSequence(sequenceId: string): Promise<void> {
  if (!factory.value) return;
  handing.value = sequenceId;
  handFailure.value = '';
  try {
    await factoryClient.factoryAddSequence(factory.value.id, sequenceId);
  } catch (error) {
    handFailure.value = error instanceof Error ? error.message : String(error);
  } finally {
    handing.value = null;
  }
}

const sessionIndex = computed(() => indexSessions(appStore.state.sessions));
const board = computed(() => {
  if (!factory.value) return null;
  const plans = selectFactoryPlans(factory.value, mirrored.value.flatMap(dir => dir.items));
  return buildFactoryBoard(factory.value, plans, mirrored.value.flatMap(dir => dir.sequences));
});
/** The factory manager heads the floor; its row opens Chat like everywhere else. */
const managers = computed(() => (factory.value?.members ?? []).filter(m => m.roleId === 'factory-manager').map(memberRow));
const views = computed(() => new Map(allMembers(factory.value?.members ?? []).map(member => [
  member.sessionId,
  joinMemberSession(member, sessionIndex.value, appStore.state.sessionActivityLevels, props.now),
])));
const banner = computed(() => selectPendingBanner(factory.value, sessionIndex.value));
/** Only a banner whose asker is running can take focus or be opened. */
const bannerOpenable = computed(() => banner.value?.askerLive === true);
const rail = computed(() => selectAskRail(factory.value, sessionIndex.value));
const merges = computed(() => recentMerges(factory.value));
/** Shown only: retrying is the factory manager's job (factory_push), never a button here. */
const pushFailure = computed(() => selectPushFailure(factory.value));
const railVisible = computed(() => rail.value.open.length > 0 || rail.value.settled.length > 0 || merges.value.length > 0);
const settledOpen = ref(false);
/** Newest first, built backend-side (session/factory-event-log.ts). Rows are display only; the toggle is the one stop. */
const events = computed(() => factory.value?.events ?? []);
const logOpen = ref(false);
const pausing = ref(false);
const pauseFailure = ref('');
/** Longest the button stays disabled for one call. */
const PAUSE_LIMIT_MS = 10_000;
const capView = computed(() => factory.value ? factoryCapView(factory.value.cap, props.now) : null);
const quotaGroups = computed(() => factoryQuotaGroups(factory.value?.members ?? [], sessionIndex.value, props.now));

function open(sessionId: string, view: FactorySessionView): void {
  void getFactoryNavigator()?.openSession(sessionId, view);
}

/** A lane's Queued / Done counters open its plans directory. */
async function openPlans(lane: BoardLane): Promise<void> {
  if (lane.dirPath) await openPlanDir(lane.dirPath);
}

/** Queued / Done counters and intake items open Helm's existing plan mode. */
async function openPlanDir(dirPath: string): Promise<void> {
  const { showPlanScreen } = await import('../../plans/plan-screen.js');
  await showPlanScreen(dirPath);
}

/**
 * Pause holds spawns and merges only. The press itself brings the new state in: the
 * factory push can be late or lost, and an old label would send the same request again.
 */
async function togglePaused(): Promise<void> {
  if (!factory.value || pausing.value) return;
  const { id } = factory.value;
  const paused = !factory.value.paused;
  let reread = Promise.resolve();
  // Also runs when the answer comes after the limit: the notice is then no longer true.
  const change = async (): Promise<void> => {
    await factoryClient.factorySetPaused(id, paused);
    pauseFailure.value = '';
    reread = store.confirmPaused(id, paused);
  };
  pausing.value = true;
  pauseFailure.value = '';
  try {
    await withinLimit(change(), PAUSE_LIMIT_MS);
  } catch (error) {
    pauseFailure.value = `Could not ${paused ? 'pause' : 'resume'} the factory: ${cleanBridgeError(error)}`;
    reread = store.refresh();
  }
  try {
    await withinLimit(reread, PAUSE_LIMIT_MS);
  } catch (error) {
    console.warn('[FactoryPane] no factory status after a pause or resume:', error);
  } finally {
    pausing.value = false;
  }
}

/**
 * The D-pad walks the floor's rows of stops (factory-floor-nav.ts) instead of
 * the dock's flat focus order. A, B and every other button, and the D-pad
 * while the settings form is open, fall through to the generic pane path,
 * so A still clicks the focused stop: the one primary-view rule of its row.
 */
const paneRoot = ref<HTMLElement | null>(null);
const floor = computed(() => floorRows({
  board: board.value,
  managers: managers.value,
  hasSwitcher: store.factories.length > 1,
  bannerOpenable: bannerOpenable.value,
  available: availableSequences.value,
  rail: railVisible.value ? rail.value : undefined,
  log: events.value.length > 0,
}));

function currentStop(root: HTMLElement): string | null {
  const ids = new Set(floor.value.flat().map(stop => stop.id));
  for (let el = document.activeElement; el && root.contains(el); el = el.parentElement) {
    const id = (el as HTMLElement).dataset?.focusId;
    if (id && ids.has(id)) return id;
  }
  return null;
}

/** Scroll the stop into view, clear of the sticky SM head when it is a card. */
function reveal(el: HTMLElement): void {
  el.focus({ preventScroll: true });
  el.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  const head = el.closest('.factory-lane')?.querySelector<HTMLElement>('.factory-lane__head');
  const scroller = el.closest<HTMLElement>('.factory-board');
  if (!head || !scroller || head.contains(el)) return;
  const hidden = head.getBoundingClientRect().right - el.getBoundingClientRect().left;
  if (hidden > 0) scroller.scrollLeft -= hidden;
}

function onPad(button: string): boolean {
  const direction = toDirection(button);
  const root = paneRoot.value;
  if (!direction || !root || settingsOpen.value || creating.value) return false;
  const next = nextFloorStop(floor.value, currentStop(root), direction);
  const el = next ? [...root.querySelectorAll<HTMLElement>('[data-focus-id]')].find(node => node.dataset.focusId === next) : null;
  if (!el) return false;
  reveal(el);
  return true;
}
// Stacked floors use normal dock navigation across sections.
if (!props.stacked) onBeforeUnmount(registerPanePadHandler(PANE_FACTORY, onPad));

function ago(at: number): string {
  // An event newer than the pane's ticking clock is "just now", not a blank age.
  const elapsed = formatElapsed(Math.max(0, props.now - at));
  return elapsed === 'just now' ? elapsed : `${elapsed} ago`;
}

function meterTitle(group: { cliType: string }, meter: { label: string; usedPercent: number; resetsAtEpochMs: number }): string {
  const reset = formatQuotaResetIn(meter.resetsAtEpochMs, props.now);
  return `${getCliDisplayName(group.cliType)} ${meter.label} ${meter.usedPercent}% used${reset ? ` · ${reset}` : ''}`;
}
</script>

<template>
  <section ref="paneRoot" class="factory-floor" :aria-label="factory?.name || 'Factory'">
    <FactorySettingsForm
      v-if="creating && !factory"
      :project-id="store.createFor?.projectId"
      @close="store.closeCreate()"
    />
    <EmptyState
      v-if="!factory && !creating"
      title="No factory yet"
      hint="A factory runs a team of sessions on one project: a manager plans the work and workers build it."
      icon="🏭"
    >
      <template #action>
        <AppButton class="focusable" data-autofocus @click="newFactory">＋ New factory</AppButton>
      </template>
    </EmptyState>
    <template v-else-if="factory">
      <header class="factory-head">
        <select
          v-if="first && store.factories.length > 1"
          class="factory-head__switch focusable"
          :data-focus-id="floorFocusId.switcher"
          aria-label="Factory"
          :value="stacked ? '' : factory.id"
          @change="switchFactory"
        >
          <option value="">All factories</option>
          <option v-for="item in store.factories" :key="item.id" :value="item.id">🏭 {{ item.name }}</option>
        </select>
        <h2 v-if="stacked || store.factories.length === 1" class="factory-head__title">🏭 {{ factory.name }}</h2>
        <AppButton
          v-if="first"
          variant="ghost"
          size="sm"
          class="focusable"
          :data-focus-id="floorFocusId.newFactory"
          :aria-expanded="creating"
          title="Create another factory and start its factory manager"
          @click="creating ? store.closeCreate() : newFactory()"
        >＋ New factory</AppButton>

        <span class="factory-kv">Target <b>{{ factory.targetBranch || '—' }}</b></span>
        <span class="factory-kv">Workers <b>{{ factory.workerCount }}/{{ factory.maxWorkers }}</b></span>
        <span class="factory-kv">Push <b>{{ factory.pushToRemote ? 'on' : 'off' }}</b></span>
        <Badge v-if="factory.paused" tone="warn" title="No new spawns or merges until you resume; running workers carry on">⏸ Paused by you</Badge>
        <Badge v-if="capView" :tone="capView.tone" :title="capView.banner">{{ capView.label }}</Badge>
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
          :variant="factory.paused ? 'primary' : 'secondary'"
          size="sm"
          class="focusable"
          :data-focus-id="floorFocusId.pause"
          :disabled="pausing"
          :title="factory.paused
            ? 'Resume: managers may spawn workers and merge again'
            : 'Pause: stops new spawns and merges only; running workers carry on'"
          @click="togglePaused"
        >{{ factory.paused ? '▶ Resume factory' : '⏸ Pause factory' }}</AppButton>
        <AppButton
          variant="secondary"
          size="sm"
          class="focusable"
          :data-focus-id="floorFocusId.settings"
          :aria-expanded="settingsOpen"
          @click="settingsOpen = !settingsOpen; store.closeCreate()"
        >⚙ Settings</AppButton>
      </header>

      <p v-if="pauseFailure" class="factory-cap factory-cap--error" role="alert">
        <span aria-hidden="true">⚠</span> {{ pauseFailure }}
      </p>
      <p v-if="capView" class="factory-cap" :class="`factory-cap--${capView.tone}`" role="status">
        <span aria-hidden="true">⚠</span> {{ capView.banner }}
      </p>

      <FactorySettingsForm v-if="creating" :project-id="store.createFor?.projectId" @close="store.closeCreate()" />
      <template v-else-if="settingsOpen">
        <FactorySettingsForm :key="factory.id" :factory="factory" @close="settingsOpen = false" />
        <!-- Behind Settings, apart from Pause and Save, so a pad press cannot reach it by accident. -->
        <div class="factory-danger">
          <span>Close this factory: its manager stops; plans, sequences and branches stay.</span>
          <AppButton variant="danger" size="sm" class="focusable" @click="closeOpen = true">Close factory…</AppButton>
        </div>
        <div v-for="sequence in listedSequences" :key="sequence.id" class="factory-danger" :data-sequence="sequence.id">
          <span>Remove sequence {{ sequence.title }}: its manager stops; its plans stay.</span>
          <AppButton variant="danger" size="sm" class="focusable" @click="removing = sequence">Remove sequence…</AppButton>
        </div>
      </template>
      <FactoryCloseDialog v-if="closeOpen" v-model:visible="closeOpen" :factory="factory" @closed="settingsOpen = false" />
      <FactoryCloseDialog v-if="removing" v-model:visible="removeOpen" :factory="factory" :sequence="removing" />

      <button
        v-if="banner"
        type="button"
        class="factory-ask focusable"
        :data-autofocus="bannerOpenable ? '' : undefined"
        :data-focus-id="floorFocusId.banner"
        :disabled="!bannerOpenable"
        @click="open(banner.sessionId, 'chat')"
      >
        <span class="factory-ask__icon" aria-hidden="true">⚠</span>
        <span class="factory-ask__who">{{ banner.roleTag }} {{ banner.who }}</span>
        <span class="factory-ask__text">asks: “{{ banner.question }}”</span>
        <span class="factory-ask__open">{{ bannerOpenable ? 'open chat ›' : 'asker not running' }}</span>
      </button>

      <div v-if="pushFailure" class="factory-push-failed" role="status" :title="pushFailure.error">
        <span class="factory-ask__icon" aria-hidden="true">⚠</span>
        <span class="factory-ask__who">Push failed</span>
        <span class="factory-ask__text">{{ pushFailure.count }} merge{{ pushFailure.count === 1 ? '' : 's' }} not on the remote yet: the factory manager brings in the remote and retries.</span>
      </div>

      <div class="factory-body">
        <div class="factory-main">
          <!-- A factory made without one (or whose manager closed) needs its manager started here. -->
          <div v-if="!managers.length && factory.projectDir" class="factory-managers factory-start-fm">
            <span>No factory manager is running.</span>
            <select v-model="fmTool" class="focusable" aria-label="Factory manager tool">
              <option v-for="tool in appStore.state.cliTypes" :key="tool" :value="tool">{{ getCliDisplayName(tool) }}</option>
            </select>
            <AppButton variant="primary" size="sm" class="focusable" :disabled="!fmTool || startingFm" @click="startManager">Start factory manager</AppButton>
            <span v-if="startFmFailure" class="factory-cap factory-cap--warn" role="status">{{ startFmFailure }}</span>
          </div>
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

          <div v-if="availableSequences.length" class="factory-intake" aria-label="Sequences to hand to this factory">
            <AppButton
              v-for="sequence in availableSequences"
              :key="sequence.id"
              variant="ghost"
              size="sm"
              class="focusable"
              :data-focus-id="floorFocusId.pickSequence(sequence.id)"
              :disabled="handing === sequence.id"
              title="Hand this sequence to the factory: its manager is told and it gets a band"
              @click="handSequence(sequence.id)"
            >＋ {{ sequence.title }} {{ sequence.done }}/{{ sequence.total }}</AppButton>
          </div>
          <p v-if="handFailure" class="factory-cap factory-cap--warn" role="status">{{ handFailure }}</p>

          <FactoryBoard
            v-if="board"
            :board="board"
            :views="views"
            :active-session-id="appStore.state.activeSessionId"
            @open="open"
            @open-plans="openPlans"
          />
        </div>

        <aside v-if="railVisible" class="factory-rail" aria-label="Asks and recent merges">
          <h3 class="factory-rail__head">Asks <span class="factory-chip">{{ rail.open.length }}</span></h3>
          <p v-if="!rail.open.length" class="factory-rail__empty">Nobody is waiting on you.</p>
          <button
            v-for="ask in rail.open"
            :key="ask.sessionId"
            type="button"
            class="factory-rail__ask focusable"
            :data-focus-id="floorFocusId.railAsk(ask.sessionId)"
            :disabled="!ask.askerLive"
            :title="ask.askerLive ? 'Answer in Chat' : 'Asker not running'"
            @click="open(ask.sessionId, 'chat')"
          >
            <span class="factory-rail__meta">
              <span class="factory-rail__who">{{ ask.roleTag }} {{ ask.who }}</span>
              <span class="factory-rail__age">{{ ago(ask.at) }}</span>
            </span>
            <span class="factory-rail__question">{{ ask.question }}</span>
          </button>

          <template v-if="rail.settled.length">
            <button
              type="button"
              class="factory-rail__toggle focusable"
              :data-focus-id="floorFocusId.railSettled"
              :aria-expanded="settledOpen"
              @click="settledOpen = !settledOpen"
            >{{ settledOpen ? '▾' : '▸' }} Settled ({{ rail.settled.length }})</button>
            <template v-if="settledOpen">
              <div v-for="ask in rail.settled" :key="`${ask.sessionId}-${ask.settledAt}`" class="factory-rail__settled">
                <span class="factory-rail__meta">
                  <span>{{ ask.roleTag }} {{ ask.who }}</span>
                  <span class="factory-rail__age">settled {{ ago(ask.settledAt) }}</span>
                </span>
                <span class="factory-rail__question">{{ ask.question }}<b v-if="ask.answer"> → {{ ask.answer }}</b></span>
              </div>
            </template>
          </template>

          <template v-if="merges.length">
            <h3 class="factory-rail__head">Recent merges</h3>
            <div v-for="merge in merges" :key="merge.key" class="factory-rail__settled">
              <span class="factory-rail__meta">
                <span class="factory-rail__question">{{ merge.from }} → {{ merge.into }}</span>
                <Badge :tone="merge.badge.tone" :title="merge.badge.title">{{ merge.badge.label }}</Badge>
              </span>
              <span class="factory-rail__meta">
                <code v-if="merge.shortSha">{{ merge.shortSha }}</code>
                <span class="factory-rail__age">{{ ago(merge.at) }}</span>
              </span>
            </div>
          </template>
        </aside>
      </div>

      <footer v-if="events.length" class="factory-log" aria-label="Event log">
        <ol v-if="logOpen" class="factory-log__list">
          <li v-for="event in events" :key="`${event.kind}-${event.at}-${event.text}`" class="factory-log__row" :title="event.detail">
            <span class="factory-log__age">{{ ago(event.at) }}</span>
            <Badge :tone="EVENT_TAG[event.kind].tone">{{ EVENT_TAG[event.kind].label }}</Badge>
            <span class="factory-log__text">{{ event.text }}</span>
          </li>
        </ol>
        <div class="factory-log__bar">
          <button
            type="button"
            class="factory-rail__toggle focusable"
            :data-focus-id="floorFocusId.log"
            :aria-expanded="logOpen"
            @click="logOpen = !logOpen"
          >{{ logOpen ? '▾' : '▴' }} Log ({{ events.length }})</button>
          <template v-if="!logOpen">
            <span v-for="event in events.slice(0, 3)" :key="`${event.kind}-${event.at}-${event.text}`" class="factory-log__tick" :title="event.detail">
              <Badge :tone="EVENT_TAG[event.kind].tone">{{ EVENT_TAG[event.kind].label }}</Badge>
              <span class="factory-log__text">{{ event.text }}</span>
            </span>
          </template>
        </div>
      </footer>
    </template>
  </section>
</template>

<style scoped>
.factory-floor {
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
.factory-danger {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--spacing-md);
  margin: var(--spacing-sm) var(--spacing-md) 0;
  padding: var(--spacing-sm) var(--spacing-md);
  border: 1px solid var(--danger-border);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--danger) 6%, transparent);
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
}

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

.factory-cap {
  --cap-color: var(--status-blocked);
  margin: var(--spacing-sm) var(--spacing-md) 0;
  padding: var(--spacing-sm) var(--spacing-md);
  border: 1px solid var(--cap-color);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--cap-color) 9%, transparent);
  color: var(--text-primary);
  font-size: var(--font-size-md);
}
.factory-cap--error { --cap-color: var(--danger); }
.factory-ask, .factory-push-failed {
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

.factory-body {
  display: flex;
  flex: 1;
  min-height: 0;
}
.factory-main {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
}

.factory-rail {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-sm);
  flex: none;
  width: 320px;
  padding: var(--spacing-sm) var(--spacing-md);
  border-left: 1px solid var(--border);
  overflow-y: auto;
}
.factory-rail__head {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  font-size: var(--font-size-md);
  font-weight: 600;
}
.factory-rail__empty { color: var(--text-secondary); font-size: var(--font-size-sm); }
.factory-rail__ask,
.factory-rail__settled {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-xs);
  padding: var(--spacing-sm);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  color: var(--text-primary);
  font-size: var(--font-size-sm);
  text-align: left;
}
.factory-rail__ask {
  border-color: var(--status-blocked);
  background: color-mix(in srgb, var(--status-blocked) 9%, transparent);
}
.factory-rail__ask:hover:not(:disabled) { background: color-mix(in srgb, var(--status-blocked) 16%, transparent); }
.factory-rail__ask:disabled { cursor: default; opacity: 0.7; }
.factory-rail__ask:focus-visible,
.factory-rail__toggle:focus-visible { outline: none; box-shadow: var(--focus-ring); }
.factory-rail__meta { display: flex; justify-content: space-between; gap: var(--spacing-sm); }
.factory-rail__who { font-weight: 600; color: var(--status-blocked); }
.factory-rail__age { flex: none; color: var(--text-secondary); }
.factory-rail__question { overflow-wrap: anywhere; }
.factory-rail__settled b { font-weight: 500; }
.factory-rail__toggle {
  align-self: flex-start;
  padding: 0;
  border: none;
  background: none;
  color: var(--text-secondary);
  font: inherit;
  font-size: var(--font-size-sm);
}

.factory-log {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-xs);
  padding: var(--spacing-xs) var(--spacing-md);
  border-top: 1px solid var(--border);
  font-size: var(--font-size-sm);
}
.factory-log__bar {
  display: flex;
  align-items: center;
  gap: var(--spacing-md);
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
}
.factory-log__tick {
  display: inline-flex;
  align-items: center;
  gap: var(--spacing-xs);
  min-width: 0;
}
.factory-log__list {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-xs);
  max-height: 30vh;
  margin: 0;
  padding: 0;
  overflow-y: auto;
  list-style: none;
}
.factory-log__row {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
}
.factory-log__age { flex: none; min-width: 7em; color: var(--text-secondary); }
.factory-log__text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-primary); }

.factory-managers {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-xs);
  padding: var(--spacing-sm) var(--spacing-md) 0;
}

.factory-start-fm { flex-direction: row; align-items: center; gap: var(--spacing-sm); }
.factory-intake {
  display: flex;
  flex-wrap: wrap;
  gap: var(--spacing-xs);
  padding: var(--spacing-xs) var(--spacing-md) 0;
}
</style>

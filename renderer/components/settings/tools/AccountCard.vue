<script setup lang="ts">
/**
 * AccountCard.vue — Tools → Basics: the subscription account this tool bills to.
 * Derived and read only: provider, profile and login folder, the latest 5h / weekly
 * reading (a stale one is kept and badged, never blanked), the CLI types sharing it,
 * and the factory's per-account quota cap, read from the same rule factory_spawn uses.
 */
import { computed } from 'vue';
import Badge from '../../common/Badge.vue';
import type { QuotaAccountView } from '../../../../src/types/factory.js';
import { accountCardView, QUOTA_CAP_RULES } from './account-view.js';

const props = defineProps<{
  account: QuotaAccountView | null;
  /** Provider label, e.g. "Claude"; empty when the tool is not mapped. */
  providerLabel: string;
  profileName?: string;
  /** Login folder the tool bills to, when known. */
  folder?: string;
  /** Names of every CLI type on this account. */
  sharedBy: string[];
  /** Folder has no Helm hooks: the readings there come without injections or role policy. */
  hooksMissing?: boolean;
  isApiKey?: boolean;
}>();
const emit = defineEmits<{ install: [] }>();

const view = computed(() => props.account ? accountCardView(props.account.reading, props.account.cap) : null);
const title = computed(() => [props.providerLabel, props.profileName ? `profile ${props.profileName}` : '', props.isApiKey ? 'API key (billed per token)' : props.folder ?? '']
  .filter(Boolean).join(' · '));
const BADGE_TONE = { fresh: 'ok', stale: 'warn', none: 'neutral' } as const;
</script>

<template>
  <fieldset class="te-section account-card">
    <legend class="te-section__legend">Account</legend>
    <div class="account-card__head">
      <span class="account-card__title">{{ title || 'No subscription account' }}</span>
      <span class="te-section__hint">derived, read only</span>
    </div>

    <template v-if="!providerLabel">
      <p class="te-section__hint">No provider is set, so there is no account to meter.</p>
    </template>
    <template v-else-if="isApiKey || !account || !view">
      <p class="te-section__hint">{{ isApiKey ? 'An API key is set in Environment, so this tool bills per token: there is no subscription quota to read.' : `${providerLabel} has no subscription quota Helm can read.` }}</p>
      <p class="te-section__hint">Factory quota cap: not applicable.</p>
    </template>
    <template v-else>
      <div v-for="w in view.windows" :key="w.label" class="account-card__row">
        <span class="account-card__label">{{ w.label }}</span>
        <div class="account-card__bar" role="meter" :aria-valuenow="w.percent ?? undefined" aria-valuemin="0" aria-valuemax="100" :aria-label="`${w.label} quota used`">
          <div class="account-card__fill" :class="`account-card__fill--${w.tone}`" :style="{ width: `${w.percent ?? 0}%` }"></div>
        </div>
        <span class="account-card__value">{{ w.percent === null ? '–' : `${w.percent}%` }}</span>
        <span class="te-section__hint">{{ w.resets }}{{ !account.reading?.fresh && w.percent !== null ? ' · last known' : '' }}</span>
      </div>
      <p class="account-card__fresh"><Badge :tone="BADGE_TONE[view.freshness.badge]">{{ view.freshness.badge === 'none' ? 'no reading' : view.freshness.badge }}</Badge> <span class="te-section__hint">{{ view.freshness.text }}</span></p>
      <p class="te-section__hint">Bars turn amber at 75% and red at 90%.</p>
      <p class="te-section__hint">Shared by {{ sharedBy.length }} CLI type{{ sharedBy.length === 1 ? '' : 's' }}: {{ sharedBy.join(', ') }}. To use another login, set the folder variable in Environment.</p>
      <p v-if="hooksMissing" class="te-warn">No Helm hooks in {{ folder }}: sessions here run without injections, role policy or thread-id resume. <button type="button" class="te-link focusable" @click="emit('install')">Install into this folder</button></p>
      <div class="account-card__cap">
        <span class="te-label">Factory quota cap</span>
        <Badge :tone="account.cap.state === 'allowed' ? 'ok' : account.cap.state === 'paused' ? 'error' : 'warn'">{{ view.cap.label }}</Badge>
      </div>
      <p class="te-section__hint">{{ view.cap.detail }}</p>
      <p class="te-section__hint">{{ QUOTA_CAP_RULES }}. The cap is per account: every CLI type listed above counts toward it.</p>
    </template>
  </fieldset>
</template>

<style scoped>
.account-card__head { display: flex; justify-content: space-between; gap: var(--spacing-sm); align-items: baseline; }
.account-card__title { font-size: var(--font-size-md); color: var(--text-primary); font-weight: 500; }
.account-card__row { display: grid; grid-template-columns: 44px minmax(80px, 1fr) 44px auto; gap: var(--spacing-sm); align-items: center; }
.account-card__label, .account-card__value { font-size: var(--font-size-sm); color: var(--text-secondary); }
.account-card__value { text-align: right; font-variant-numeric: tabular-nums; }
.account-card__bar { height: 6px; border-radius: 999px; background: var(--bg-hover); overflow: hidden; }
.account-card__fill { height: 100%; border-radius: 999px; background: var(--accent); }
.account-card__fill--warn { background: var(--warning); }
.account-card__fill--danger { background: var(--danger); }
.account-card__fresh { margin: 0; display: flex; gap: var(--spacing-xs); align-items: center; }
.account-card__cap { display: flex; gap: var(--spacing-sm); align-items: center; }
</style>

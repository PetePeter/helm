/** Safe renderer/main-process read model for project-scoped suggestion feedback. */

export const UNATTRIBUTED_SCOPE_ID = 'unattributed-legacy';

export interface SuggestionUsagePartition {
  /** item key (type/id) → term → co-occurrence count */
  weights: Record<string, Record<string, number>>;
  /** Bounded log of learning events, for inspection. IDs and times only. */
  recent: Array<{ at: number; key: string }>;
}

export interface SuggestionUsageState {
  version: 2;
  /** New feedback is isolated by the project's stable id. */
  projects: Record<string, SuggestionUsagePartition>;
  /** Version-1 global feedback remains inspectable and is never scored. */
  legacy: SuggestionUsagePartition;
  /**
   * item key → hint counters, across all projects: `sent` per hint that named
   * it, `fetched` once per hint the agent then fetched. Absent in older files.
   */
  hits: Record<string, SuggestionHitCounts>;
}

export interface SuggestionHitCounts {
  sent: number;
  fetched: number;
}

/** One hinted item's hit rate; `hitRate` = fetched / sent. */
export interface SuggestionHitSummary extends SuggestionHitCounts {
  key: string;
  name: string;
  hitRate: number;
}

/** One learnt skill or memory, merged across every project that learnt it. */
export interface SuggestionUsageItemSummary {
  /** The item key; one row per item, however many projects learnt it. */
  id: string;
  key: string;
  type: string;
  itemId: string;
  name: string;
  /** The item's live text (skill body or memory content), when it still exists. */
  body?: string;
  /** Projects that learnt it, heaviest first. */
  projects: Array<{ id: string; name: string; weight: number }>;
  weight: number;
  topTerms: Array<{ term: string; count: number }>;
  recent: number[];
}

export interface SuggestionUsageSummary {
  /** All learned items across projects and the visible legacy partition. */
  items: SuggestionUsageItemSummary[];
  /** Known projects plus any project IDs retained after project deletion. */
  projects: Array<{ id: string; name: string; items: number; totalWeight: number }>;
  /** Σ of all co-occurrence counts across items. */
  totalWeight: number;
  /** Per hinted item, most sent first. */
  hits: SuggestionHitSummary[];
  sent: number;
  fetched: number;
  /** fetched / sent; null before any hint was sent. */
  hitRate: number | null;
}

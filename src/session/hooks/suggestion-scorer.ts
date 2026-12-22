/**
 * SuggestionScorer — the hint-only suggester used by UserPromptSubmit and SubagentStart.
 *
 * DESIGN (decided; do not re-derive — see plans P-0785/P-0786 and the
 * "scoring is on demand" decision):
 * - POINTERS ONLY. The whole payload is `possibly related: skill/x (Name)` —
 *   id is the address, name is the label (G7: a bare UUID forces
 *   a fetch to judge relevance, the exact cost pointers exist to avoid).
 *   The agent fetches what it wants via skill_get, or ignores it.
 *   A miss costs nothing; a hit costs ~15 tokens. There is no "inject body"
 *   tier to tune and there never will be one.
 * - NO MODEL. BM25 over name + description + declared triggers, via
 *   MiniSearch — the engine memory_search uses, so hints and search agree on
 *   what a word is (stop words dropped; prefix slack on long words in the name only). SemIf / Qwen / WebGPU / a Python sidecar
 *   were all considered and rejected.
 * - SCORE ON DEMAND. The candidate list is built when a prompt arrives and
 *   thrown away. No index, no worker, no re-indexing. The interface stays
 *   async anyway — that Promise is the seam for a future worker; do not
 *   "tidy" it to sync.
 * - BELOW THRESHOLD SENDS NOTHING. That is the common case and it must be
 *   free. The threshold is BM25's job ALONE: G5's signals (scope and usage
 *   feedback — `BoostedSuggestionScorer`) REORDER
 *   PASSERS ONLY. Nothing may cross MIN_SCORE except on base score, or a
 *   suggestion→fetch→weight→suggestion loop could drift the ranking toward
 *   whatever was suggested early. See docs/cli-hooks.md, G5.
 *
 * Known, accepted weakness: BM25 misses oblique phrasing. Declared triggers
 * cover anticipated phrasings; the rest is an un-suggested pointer. Revisit
 * only with evidence from real use — e.g. relevant items consistently sitting
 * just below the line would be evidence for a bounded rescue signal.
 */

import MiniSearch from 'minisearch';
import { processSearchTerm } from '../search-terms.js';
import { logger } from '../../utils/logger.js';
import { usageTerms } from './suggestion-usage-store.js';

export type SuggestionType = 'skill';

/** One scoreable skill reduced to its pointer text. */
export interface SuggestionCandidate {
  type: SuggestionType;
  /** The id the agent passes to skill_get. */
  id: string;
  name: string;
  description: string;
  /**
   * Explicit trigger phrases for pre-parsed sources. When absent they are
   * parsed out of the description's `Trigger:` lines — the shape real skill
   * descriptions actually use (e.g. graphify's `Trigger: /graphify`).
   */
  triggers?: string[];
  // -- G5 signal inputs (optional; absent means the signal is unavailable,
  //    not zero — the scorer never guesses) -----------------------------------
  /** True when the candidate is global (all projects) — scope boost is 0. */
  allProjects?: boolean;
}

export interface ScoredSuggestion {
  type: SuggestionType;
  id: string;
  name: string;
  score: number;
}

/** Per-call scoring context; optional so 2-arg implementations stay valid. */
export interface SuggestionScoreContext {
  sessionId?: string;
  projectId?: string | null;
  /** Raise the base-score floor for a caller without letting boosts rescue a passer. */
  minimumScore?: number;
}

/**
 * The one-method scorer interface. G4's BM25 and G5's boosted composition are
 * alternative implementations of exactly this shape.
 */
export interface SuggestionScorer {
  score(
    prompt: string,
    candidates: readonly SuggestionCandidate[],
    ctx?: SuggestionScoreContext,
  ): Promise<ScoredSuggestion[]>;
}

/**
 * Extract `Trigger:` / `Triggers:` phrases from a description, splitting
 * lists on commas. An author knows their triggers better than any classifier
 * infers them; exact match beats probability. The phrase may sit mid-line —
 * real descriptions read "… an audit report. Trigger: /graphify".
 */
export function declaredTriggers(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(/triggers?\s*:\s*([^\n]+)/gi)) {
    for (const part of match[1].split(',')) {
      const phrase = part.trim().replace(/^`|`$/g, '');
      if (phrase) out.push(phrase);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// BM25 via MiniSearch (the same engine memory_search ranks with). Over ~100
// candidates an index built per prompt is sub-millisecond, deterministic, and
// explainable; nothing is kept between prompts.
// ---------------------------------------------------------------------------

/** A declared trigger phrase found verbatim in the prompt clears any doubt. */
const TRIGGER_SCORE = 10;
/** Minimum score to surface a candidate at all. */
export const MIN_SCORE = 3.5;

/** Usable query terms at or below this count score unscaled; longer queries are damped. */
const QUERY_LENGTH_PIVOT = 8;
/** Distinct query terms a candidate must match — one shared word is coincidence. */
const MIN_MATCHED_TERMS = 2;

function tokenize(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length > 1);
}

/** Explicit triggers win; otherwise the description's `Trigger:` lines are the declaration. */
function triggersOf(candidate: SuggestionCandidate): string[] {
  return candidate.triggers ?? declaredTriggers(candidate.description);
}

/**
 * True when `phrase` occurs in `text` bounded by non-alphanumerics on both
 * sides — "deploy" is in "please deploy" but not in "redeployment". Every
 * occurrence is checked, not just the first. Both inputs must be lowercase.
 */
export function containsWholePhrase(text: string, phrase: string): boolean {
  if (!phrase) return false;
  for (let at = text.indexOf(phrase); at !== -1; at = text.indexOf(phrase, at + 1)) {
    const before = at === 0 ? '' : text.charAt(at - 1);
    const after = text.charAt(at + phrase.length);
    if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) return true;
  }
  return false;
}

/**
 * Raw scores (plus the declared-trigger override) for every candidate, aligned
 * with the input order — no threshold applied. The threshold is applied by
 * the scorer that ranks: bare scores here, and the same rule in the boosted
 * composition (G5 may reorder passers but never decides a crossing).
 *
 * Names are intent (weight 3); declared triggers also index as terms (weight 2).
 * Hit-rate rules (each one closed a measured source of false hints):
 * - EVIDENCE: a candidate needs ${MIN_MATCHED_TERMS}+ distinct query terms, at
 *   least one of them in its name or triggers. OR-ed BM25 otherwise lets a
 *   long query clear the floor on scattered single-word coincidences.
 * - NORMALIZED BY QUERY LENGTH: past QUERY_LENGTH_PIVOT usable terms the score
 *   is scaled by sqrt(pivot / terms), so a 2KB query cannot outscore a
 *   focused prompt by sheer volume of partial matches.
 * - NO FUZZY, PREFIX ON NAME ONLY: typo slack matched unrelated words
 *   ("shared" → "share"); a stem on the name is still intent.
 * - TRIGGERS ARE WHOLE WORDS: "deploy" never fires inside "redeployment".
 */
export function bm25RawScores(prompt: string, candidates: readonly SuggestionCandidate[]): number[] {
  const usableTerms = new Set(tokenize(prompt).map(processSearchTerm).filter((term) => term !== null));
  if (usableTerms.size === 0 || candidates.length === 0) {
    return candidates.map(() => 0);
  }

  const index = new MiniSearch<{ id: number; name: string; description: string; triggers: string }>({
    fields: ['name', 'description', 'triggers'],
    tokenize,
    processTerm: processSearchTerm,
  });
  index.addAll(candidates.map((candidate, i) => ({
    id: i,
    name: candidate.name,
    description: candidate.description,
    triggers: triggersOf(candidate).join(' '),
  })));
  const scores = candidates.map(() => 0);
  const matchedTerms = candidates.map(() => new Set<string>());
  const intent = candidates.map(() => false);
  // Two searches, merged here: MiniSearch's nested-query OR keeps only one
  // side's per-field match info, and the intent check needs both.
  const nameHits = index.search(prompt, { fields: ['name'], boost: { name: 3 }, prefix: (term) => term.length > 4 });
  const bodyHits = index.search(prompt, { fields: ['description', 'triggers'], boost: { triggers: 2 } });
  for (const hit of [...nameHits, ...bodyHits]) {
    const i = hit.id as number;
    scores[i] += hit.score;
    for (const term of hit.queryTerms) matchedTerms[i]!.add(term);
    intent[i] ||= Object.values(hit.match).some((fields) => fields.includes('name') || fields.includes('triggers'));
  }
  const lengthDamping = Math.min(1, Math.sqrt(QUERY_LENGTH_PIVOT / usableTerms.size));
  const normalized = scores.map((score, i) =>
    matchedTerms[i]!.size >= MIN_MATCHED_TERMS && intent[i] ? score * lengthDamping : 0,
  );

  const promptLower = prompt.toLowerCase();
  return candidates.map((candidate, i) => {
    // A declared trigger phrase present as whole words wins outright — the
    // author said "this is when", and the prompt said exactly that.
    const triggerHit = triggersOf(candidate).some(
      (phrase) => phrase.length > 1 && containsWholePhrase(promptLower, phrase.toLowerCase()),
    );
    return triggerHit ? Math.max(normalized[i]!, TRIGGER_SCORE) : normalized[i]!;
  });
}

/**
 * Rank candidates against a prompt. Pure, synchronous inside — the async
 * signature is the future-worker seam, not a lie about today's cost.
 */
export class Bm25SuggestionScorer implements SuggestionScorer {
  async score(
    prompt: string,
    candidates: readonly SuggestionCandidate[],
    ctx?: SuggestionScoreContext,
  ): Promise<ScoredSuggestion[]> {
    const scores = bm25RawScores(prompt, candidates);
    const scored: ScoredSuggestion[] = [];
    candidates.forEach((candidate, i) => {
      if (scores[i]! >= (ctx?.minimumScore ?? MIN_SCORE)) {
        scored.push({ type: candidate.type, id: candidate.id, name: candidate.name, score: scores[i]! });
      }
    });
    scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return scored;
  }
}

// ---------------------------------------------------------------------------
// G5 — BoostedSuggestionScorer: scope and usage
// feedback, composed EXPLICITLY on top of the base scorer.
// ---------------------------------------------------------------------------

/**
 * The signal weights. Configuration, not magic constants: shipped defaults
 * live here, overrides come from the `suggestionScoring` section of the
 * user's settings.yaml.
 */
export interface SuggestionScoringWeights {
  /** Flat boost for a project-scoped (non-global) skill. */
  scope: number;
  /** Added per recorded co-occurrence, capped at `usageMax`. */
  usagePerCooccurrence: number;
  usageMax: number;
}

export const DEFAULT_SUGGESTION_SCORING: SuggestionScoringWeights = {
  scope: 0.75,
  usagePerCooccurrence: 1.0,
  usageMax: 2.0,
};

export interface SuggestionSignalDeps {
  /** Co-occurrence weight of a skill for the prompt's terms (usage feedback). */
  usageBoost(key: string, promptTerms: readonly string[], projectId: string | null): number;
}

/**
 * The G5 composition: final = base + scope + usage,
 * with EVERY contribution on the log line — explainability is the entire
 * reason this exists instead of a model, so there is no opaque blend.
 *
 * THE RULE (decided, do not "improve" it back): the threshold is BM25's job.
 * The base decides who passes; the signals reorder passers only. No usage
 * weight, not a hundred recorded fetches, may lift a candidate over
 * MIN_SCORE, because a usage signal that could decide would make the ranking
 * drift toward whatever was suggested early: suggested → fetched → weighted
 * → suggested again, forever plausibly, never relevantly.
 */
export class BoostedSuggestionScorer implements SuggestionScorer {
  private readonly weights: SuggestionScoringWeights;

  constructor(
    private readonly base: SuggestionScorer = new Bm25SuggestionScorer(),
    private readonly deps: SuggestionSignalDeps,
    weights: Partial<SuggestionScoringWeights> = {},
  ) {
    this.weights = { ...DEFAULT_SUGGESTION_SCORING, ...weights };
  }

  async score(
    prompt: string,
    candidates: readonly SuggestionCandidate[],
    ctx?: SuggestionScoreContext,
  ): Promise<ScoredSuggestion[]> {
    const passers = await this.base.score(prompt, candidates, ctx);
    if (passers.length === 0) return [];

    const byKey = new Map(candidates.map((candidate) => [`${candidate.type}/${candidate.id}`, candidate]));
    const promptTerms = usageTerms(prompt);

    const ranked: ScoredSuggestion[] = [];
    for (const passer of passers) {
      const candidate = byKey.get(`${passer.type}/${passer.id}`);
      if (!candidate) continue;

      // Absent `allProjects` is UNKNOWN, not
      // scoped — the scorer never guesses, so it boosts nothing.
      const scope = candidate.allProjects === false ? this.weights.scope : 0;
      const usage = Math.min(
        this.deps.usageBoost(`${passer.type}/${passer.id}`, promptTerms, ctx?.projectId ?? null) * this.weights.usagePerCooccurrence,
        this.weights.usageMax,
      );

      const final = passer.score + scope + usage;
      logger.debug(
        `[HookSuggestSignals] ${passer.type}/${passer.id} base=${passer.score.toFixed(2)} ` +
        `scope=${scope.toFixed(2)} usage=${usage.toFixed(2)} final=${final.toFixed(2)}`,
      );
      ranked.push({ type: passer.type, id: passer.id, name: passer.name, score: final });
    }

    ranked.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return ranked;
  }
}

// ---------------------------------------------------------------------------
// SuggestionService — caps, once-per-item-per-session, and the payload format.
// ---------------------------------------------------------------------------

export interface SuggestionServiceDeps {
  /**
   * Live read of the skills visible to the session's project.
   */
  getCandidates: (projectId: string | null, sessionId: string) => SuggestionCandidate[];
  /** Swap the skill-only backend for tests. Defaults to BM25. */
  scorer?: SuggestionScorer;
  /**
   * G5 usage feedback: called with the tuples actually sent and the prompt's
   * usable terms, for the usage store to correlate with a later fetch.
   * Absent (G4 wiring) means nothing is recorded.
   */
  onSuggested?: (sessionId: string, keys: readonly string[], promptTerms: readonly string[], projectId: string | null) => void;
  /** Monotonic clock seam for deterministic budget tests; defaults to performance.now. */
  now?: () => number;
}

export interface SuggestionServiceOptions {
  /** Maximum tuples in one payload. */
  topK?: number;
  /** Maximum payload length in bytes; tuples are dropped whole, never split. */
  maxBytes?: number;
}

/** One pointer per prompt: a second-best hint is usually noise. */
const DEFAULT_TOP_K = 1;
const DEFAULT_MAX_BYTES = 400;
const PAYLOAD_PREFIX = 'possibly related: ';

/** A prompt that NAMES a candidate matches it without consulting the scorer. */
function explicitlyNamed(prompt: string, candidates: readonly SuggestionCandidate[]): SuggestionCandidate[] {
  const promptLower = prompt.toLowerCase();
  return candidates.filter((candidate) => {
    const name = candidate.name.toLowerCase();
    return name.length >= 3 && containsWholePhrase(promptLower, name);
  });
}

export class SuggestionService {
  private readonly deps: SuggestionServiceDeps;
  private readonly topK: number;
  private readonly maxBytes: number;
  private readonly scorer: SuggestionScorer;
  private readonly now: () => number;
  /** Per-session ledger of already-suggested items — one pointer, ever. */
  private readonly suggested = new Map<string, Set<string>>();

  constructor(deps: SuggestionServiceDeps, options: SuggestionServiceOptions = {}) {
    this.deps = deps;
    this.topK = options.topK ?? DEFAULT_TOP_K;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.scorer = deps.scorer ?? new Bm25SuggestionScorer();
    this.now = deps.now ?? (() => performance.now());
  }

  /**
   * Build the one-line pointer payload for a prompt, or null when there is
   * nothing worth saying. Null is the common case and costs nothing.
   */
  async suggest(sessionId: string, prompt: string, projectId: string | null): Promise<string | null> {
    if (!prompt.trim()) return null;
    const startedAt = this.now();

    const candidates = this.deps.getCandidates(projectId, sessionId);
    if (candidates.length === 0) return null;

    const seen = this.suggested.get(sessionId);
    const fresh = candidates.filter((candidate) => !seen?.has(this.key(candidate)));

    // An explicit mention bypasses scoring: the prompt already knows.
    const named = explicitlyNamed(prompt, fresh);
    const ranked = named.length > 0
      ? named.map((candidate) => ({ ...candidate, score: TRIGGER_SCORE }))
      : await this.scorer.score(prompt, fresh, { sessionId, projectId });

    const stillFresh = ranked.filter((item) => !this.suggested.get(sessionId)?.has(this.key(item)));
    const { chosen, payload } = this.format(stillFresh, this.topK);
    if (chosen.length === 0) return null;

    // Record AFTER deciding: only what was actually sent counts as suggested.
    this.remember(sessionId, chosen);

    const elapsedMs = this.now() - startedAt;
    logger.info(`[HookSuggest] session=${sessionId} "${payload}"`);
    logger.debug(`[HookSuggest] scored ${candidates.length} candidates in ${elapsedMs.toFixed(2)}ms`);
    // G5 usage feedback: what was sent, and the prompt's usable terms, for the
    // usage store to correlate with a fetch of one of these items.
    this.deps.onSuggested?.(sessionId, chosen.map((item) => this.key(item)), usageTerms(prompt), projectId);
    return payload;
  }

  /** A session that closed takes its ledger with it. */
  forgetSession(sessionId: string): void {
    this.resetSuggestions(sessionId);
  }

  /** Compaction and clear start a new context, so prior pointers may be useful again. */
  resetSuggestions(sessionId: string): void {
    this.suggested.delete(sessionId);
  }

  private remember(sessionId: string, chosen: readonly ScoredSuggestion[]): void {
    let ledger = this.suggested.get(sessionId);
    if (!ledger) {
      ledger = new Set();
      this.suggested.set(sessionId, ledger);
    }
    for (const item of chosen) ledger.add(this.key(item));
  }

  private format(ranked: readonly ScoredSuggestion[], limit: number): { chosen: ScoredSuggestion[]; payload: string } {
    const chosen: ScoredSuggestion[] = [];
    let payload = '';
    for (const item of ranked.slice(0, limit)) {
      const next = chosen.length === 0
        ? PAYLOAD_PREFIX + this.tuple(item)
        : payload + ', ' + this.tuple(item);
      if (next.length > this.maxBytes && chosen.length > 0) break;
      payload = next;
      chosen.push(item);
    }
    return { chosen, payload };
  }

  private key(candidate: { type: SuggestionType; id: string }): string {
    return `${candidate.type}/${candidate.id}`;
  }

  /**
   * One pointer: `skill/id (name)`. The id is the ADDRESS — it is what
   * skill_get takes, and names are not unique. The name is the
   * LABEL — what lets the recipient judge relevance WITHOUT fetching, which
   * a bare UUID never can. It is appended only when it adds information the
   * id lacks (never `skill/graphify (graphify)`) and never carries the
   * characters that build the line format (comma, parens, newline), so a
   * hostile or accident-prone name cannot forge another tuple.
   */
  private tuple(item: { type: SuggestionType; id: string; name?: string }): string {
    const name = (item.name ?? '')
      .replace(/[,()\r\n]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!name || name.toLowerCase() === item.id.toLowerCase()) return `${item.type}/${item.id}`;
    return `${item.type}/${item.id} (${name})`;
  }
}

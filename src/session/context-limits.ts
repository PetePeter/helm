/**
 * When a session's context turns amber or red. One rule for the desktop row
 * graph, MCP and the phone: a CLI type's manual token counts when set,
 * otherwise a fixed share of the context window.
 */

export interface ContextLimits { amber: number; red: number }
export type ContextLevel = 'ok' | 'warn' | 'hot';

export const AUTO_AMBER_FILL = 0.75;
export const AUTO_RED_FILL = 0.9;

export interface ContextLimitsConfig { contextLimits?: ContextLimits }

/** Manual limits count only when both are positive and red sits above amber. */
export const isValidContextLimits = (l: ContextLimits | null | undefined): l is ContextLimits =>
  !!l && l.amber > 0 && l.red > l.amber;

export function resolveContextLimits(
  cli: ContextLimitsConfig | null | undefined,
  window: number | undefined,
  /** A factory's own limits for the session's role and tool; wins over the CLI type's. */
  override?: ContextLimits | null,
): ContextLimits | undefined {
  if (isValidContextLimits(override)) return { amber: override.amber, red: override.red };
  if (isValidContextLimits(cli?.contextLimits)) return { amber: cli.contextLimits.amber, red: cli.contextLimits.red };
  if (!window || window <= 0) return undefined;
  return { amber: Math.round(window * AUTO_AMBER_FILL), red: Math.round(window * AUTO_RED_FILL) };
}

type FactoryLimitsMap = Partial<Record<string, Partial<Record<string, ContextLimits>>>>;
interface FactoryMember { factoryRoleId?: string; cliType?: string }

/** The factory's limits for this member's role and tool, if the user set any. */
export function factoryContextLimitsFor(
  factory: { contextLimits?: FactoryLimitsMap } | null | undefined,
  member: FactoryMember,
): ContextLimits | undefined {
  if (!member.factoryRoleId || !member.cliType) return undefined;
  const limits = factory?.contextLimits?.[member.factoryRoleId]?.[member.cliType];
  return isValidContextLimits(limits) ? limits : undefined;
}

/** Stored form: only valid rows, empty roles dropped, undefined when nothing is left. */
export function normalizeFactoryContextLimits(value: unknown): FactoryLimitsMap | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const out: FactoryLimitsMap = {};
  for (const [role, tools] of Object.entries(value as Record<string, unknown>)) {
    if (!tools || typeof tools !== 'object') continue;
    const kept: Record<string, ContextLimits> = {};
    for (const [cli, l] of Object.entries(tools as Record<string, ContextLimits>)) {
      if (isValidContextLimits(l)) kept[cli] = { amber: l.amber, red: l.red };
    }
    if (Object.keys(kept).length) out[role] = kept;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Where red sits on the context ring, as a share of the circle (the auto rule's red/window). */
export const RING_RED_AT = AUTO_RED_FILL;

export interface ContextRing {
  /** 0..1 of the circle; capped, so a session past the circle is `overflow`, not a bigger fill. */
  fill: number;
  amberAt: number;
  redAt: number;
  level: ContextLevel;
  overflow: boolean;
}

/**
 * The ring draws red at a fixed point of the circle and scales everything else
 * from the limits, so a user limit and the auto window share one picture: with
 * auto limits the circle is exactly the window. Undefined without limits — the
 * caller draws a plain dot.
 */
export function contextRing(tokens: number, limits: ContextLimits | undefined): ContextRing | undefined {
  if (!limits || limits.red <= 0) return undefined;
  const full = limits.red / RING_RED_AT;
  return {
    fill: Math.min(Math.max(tokens / full, 0), 1),
    amberAt: limits.amber / full,
    redAt: RING_RED_AT,
    level: contextLevel(tokens, limits),
    overflow: tokens > full,
  };
}

export function contextLevel(tokens: number, limits: ContextLimits | undefined): ContextLevel {
  if (!limits) return 'ok';
  return tokens > limits.red ? 'hot' : tokens > limits.amber ? 'warn' : 'ok';
}

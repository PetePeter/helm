/**
 * UAT rounds: every `uatEvery` plans landed in a sequence, its sequence manager runs one wider UAT
 * round, an ordinary worker plan it marked as the round (factory_spawn uatRound). Until the round
 * lands, Helm refuses new workers in that sequence: the user's call, so untested work cannot pile up.
 * Each plan still carries its own unit tests and scoped UAT; the round checks how they fit together.
 */
import { DEFAULT_UAT_EVERY, type Factory, type FactoryUatRound } from '../types/factory.js';

export function uatEveryOf(factory: Pick<Factory, 'uatEvery'>): number {
  return factory.uatEvery ?? DEFAULT_UAT_EVERY;
}

export function uatRoundOf(factory: Pick<Factory, 'uatRounds'>, sequenceId: string): FactoryUatRound {
  return { landed: 0, ...factory.uatRounds?.[sequenceId] };
}

/** Why a worker on `planId` may not start now, or null. The round itself, and anything with rounds off or not yet due, may. */
export function uatSpawnRefusal(factory: Factory, sequenceId: string, planId: string, isRound: boolean): string | null {
  const every = uatEveryOf(factory);
  const round = uatRoundOf(factory, sequenceId);
  if (!every || isRound || round.planId === planId || round.landed < every) return null;
  return `This sequence is due a UAT round: ${round.landed} plans have landed since the last one (every ${every}). `
    + 'No new worker starts in it until the round lands. Put what to check into your UAT round plan, then start it with '
    + 'factory_spawn (roleId worker, planId <the round plan>, uatRound true).';
}

/** The sequence's state after `planId` lands: the round landing starts the count again; `due` is true on the landing that reaches the cadence. */
export function uatAfterLanding(factory: Factory, sequenceId: string, planId: string): { round: FactoryUatRound; due: boolean } {
  const round = uatRoundOf(factory, sequenceId);
  if (round.planId === planId) return { round: { landed: 0 }, due: false };
  const landed = round.landed + 1;
  const every = uatEveryOf(factory);
  return { round: { ...round, landed }, due: every > 0 && landed === every };
}

/** The user's project instructions, when set, after Helm's own. */
function withProjectPrompt(factory: Factory, text: string): string {
  return factory.uatPrompt ? `${text}\nProject UAT instructions from the user:\n${factory.uatPrompt}` : text;
}

/** To the sequence manager, on the landing that makes a round due. */
export function uatDueNotice(factory: Factory, sequenceTitle: string, landed: number): string {
  return withProjectPrompt(factory, `[Helm] UAT round due for sequence "${sequenceTitle}": ${landed} plans landed since the last round. `
    + 'Helm now refuses new workers in this sequence except the round. Make sure your UAT round plan lists what to check from those plans '
    + '(plan_update), then start it: factory_spawn roleId worker, planId <round plan>, uatRound true. Review and land it as usual; then open the next round plan.');
}

/** Added to the brief of the worker that runs a round. */
export function uatWorkerBrief(factory: Factory): string {
  return withProjectPrompt(factory, 'This plan is a UAT round. Build and run the product as a user would and exercise every item the plan lists, '
    + 'plus how the recent plans work together. Record pass or fail with evidence (commands, output, screenshots) in your report. '
    + 'Fix small failures in this worktree with factory_commit; report larger ones to your parent as new plans. Do not skip an item: say why it could not be checked.');
}

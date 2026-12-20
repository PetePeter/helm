import type { WalkthroughStep } from '../../../../src/types/walkthrough.js';

function suffix(index: number): string {
  return (index >= 26 ? suffix(Math.floor(index / 26) - 1) : '') + String.fromCharCode(97 + index % 26);
}

// Subcases may arrive after later main steps have already been published.
export function stepRows(steps: WalkthroughStep[]) {
  const groups = new Map<string | undefined, WalkthroughStep[]>();
  for (const step of steps) {
    const siblings = groups.get(step.parentStepId) ?? [];
    siblings.push(step);
    groups.set(step.parentStepId, siblings);
  }
  const result: { item: WalkthroughStep; number: string }[] = [];
  function visit(parent?: string, prefix = '') {
    groups.get(parent)?.forEach((item, index) => {
      const number = prefix ? prefix + suffix(index) : String(index + 1);
      result.push({ item, number });
      visit(item.id, number);
    });
  }
  visit();
  return result;
}

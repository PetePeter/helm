import type { MemoryReadKind } from '../../src/types/memory.js';

/** How the window names each kind; a new kind does not compile without its names here. */
export const MEMORY_KIND_LABELS: Readonly<Record<MemoryReadKind, { one: string; many: string }>> = {
  fact: { one: 'Fact', many: 'Facts' },
  guess: { one: 'Guess', many: 'Guesses' },
  idea: { one: 'Idea', many: 'Ideas' },
  question: { one: 'Question', many: 'Questions' },
  deadend: { one: 'Dead end', many: 'Dead ends' },
  unchecked: { one: 'Unchecked', many: 'Unchecked' },
};

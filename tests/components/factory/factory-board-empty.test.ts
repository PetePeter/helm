/**
 * FactoryBoard.vue empty-floor copy: unstarted vs clear (UAT U26).
 *
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import FactoryBoard from '../../../renderer/components/factory/FactoryBoard.vue';
import { buildFactoryBoard } from '../../../renderer/factory/factory-board.js';
import type { FactoryMerge, FactoryNode } from '../../../src/types/factory.js';
import { factory } from '../../factory-test-data.js';

const landed = (into: string): FactoryMerge => ({ state: 'merged', from: 'feat/x', into, sha: 'abc', push: 'off', at: 1 });

function emptyStateText(node: FactoryNode): string {
  const board = buildFactoryBoard(node, [], []);
  const wrapper = mount(FactoryBoard, { props: { board, views: new Map(), activeSessionId: null } });
  const text = wrapper.text();
  wrapper.unmount();
  return text;
}

describe('FactoryBoard empty floor (UAT U26)', () => {
  it('a fresh factory says nothing is on the floor yet', () => {
    expect(emptyStateText(factory('f'))).toContain('Nothing on the floor yet');
  });

  it('events alone (the FM start trust event) do not make the floor clear', () => {
    const text = emptyStateText(factory('f', [], { events: [{ at: 1, kind: 'trust', text: 'Folder trusted' }] }));
    expect(text).toContain('Nothing on the floor yet');
    expect(text).not.toContain('Floor clear');
  });

  it('a merge into another branch does not make the floor clear', () => {
    expect(emptyStateText(factory('f', [], { merges: [landed('feat/sm')] }))).toContain('Nothing on the floor yet');
  });

  it('once a run has landed on the target branch, an empty floor is clear', () => {
    const text = emptyStateText(factory('f', [], { merges: [landed('master')] }));
    expect(text).toContain('Floor clear');
    expect(text).toContain('Every sequence has landed.');
    expect(text).not.toContain('Nothing on the floor yet');
  });
});

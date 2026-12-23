// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest';
import {
  getActiveInputContext,
  getEditableOwner,
  isArtifactTargetFromEvent,
  isEditableElement,
  isTerminalElement,
} from '../renderer/input/input-ownership.js';

describe('input ownership helper', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('detects contenteditable targets and descendants', () => {
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    const child = document.createElement('span');
    editor.appendChild(child);
    document.body.appendChild(editor);

    expect(isEditableElement(editor)).toBe(true);
    expect(getEditableOwner(child)).toBe(editor);
  });

  it('detects artifact-pane targets from keyboard events', () => {
    const panel = document.createElement('div');
    panel.className = 'artifact-panel';
    const button = document.createElement('button');
    panel.appendChild(button);
    document.body.appendChild(panel);
    const event = new KeyboardEvent('keydown', { key: 'v', bubbles: true });
    Object.defineProperty(event, 'target', { configurable: true, value: button });

    expect(isArtifactTargetFromEvent(event)).toBe(true);
  });

  it('classifies editable, terminal, modal-navigation, and app-navigation contexts', () => {
    const modal = document.createElement('div');
    modal.className = 'modal-overlay modal--visible';
    const button = document.createElement('button');
    modal.appendChild(button);

    const terminal = document.createElement('div');
    terminal.className = 'xterm';

    const input = document.createElement('input');
    document.body.append(modal, terminal, input);

    expect(getActiveInputContext({ activeElement: input, modalNavigationSelectors: '.modal-overlay.modal--visible' })).toBe('editable-field');
    expect(getActiveInputContext({ activeElement: terminal, modalNavigationSelectors: '.modal-overlay.modal--visible' })).toBe('terminal');
    expect(getActiveInputContext({ activeElement: button, modalNavigationSelectors: '.modal-overlay.modal--visible' })).toBe('modal-navigation');
    expect(getActiveInputContext({ activeElement: document.body, modalNavigationSelectors: '.modal-overlay.modal--visible' })).toBe('app-navigation');
  });

  it('classifies xterm hosted textareas as terminal input', () => {
    const terminal = document.createElement('div');
    terminal.className = 'xterm';
    const hiddenTextarea = document.createElement('textarea');
    terminal.appendChild(hiddenTextarea);
    document.body.appendChild(terminal);

    expect(isEditableElement(hiddenTextarea)).toBe(true);
    expect(isTerminalElement(hiddenTextarea)).toBe(true);
    expect(getActiveInputContext({ activeElement: hiddenTextarea })).toBe('terminal');
  });
});

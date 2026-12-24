/**
 * Closing a directory (project/folder) group must ask first.
 *
 * Runtime groups already opened a 3-way dialog, but the folder header's ✕ went
 * straight to closing every session in that folder — an unrecoverable action
 * one stray click away.
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  closeConfirm,
  showFolderCloseConfirm,
  getCloseConfirmCallback,
  setCloseConfirmCallback,
  setCloseConfirmCancelCallback,
} from '../../../renderer/stores/modal-bridge.js';

beforeEach(() => {
  document.body.innerHTML = '';
  closeConfirm.visible = false;
  closeConfirm.mode = 'session';
  setCloseConfirmCallback(null);
  setCloseConfirmCancelCallback(null);
});

describe('showFolderCloseConfirm', () => {
  it('runs the close only once confirmed', () => {
    const onConfirm = vi.fn();
    showFolderCloseConfirm('gamepad-cli-hub', 2, onConfirm);

    getCloseConfirmCallback()!('');

    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});

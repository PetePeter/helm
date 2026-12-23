// @vitest-environment jsdom
// Spread the real module: a bare stub breaks any transitive import that needs
// another Vue export (modal-bridge pulls in composables that call `ref`).
vi.mock('vue', async () => {
  const actual = await vi.importActual<typeof import('vue')>('vue');
  return { ...actual, reactive: (obj: any) => obj };
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { attachModalKeyboard, hasAttachedModal } from '../renderer/modals/modal-base.js';
import { installKeyRouter } from '../renderer/keyboard/router.js';

describe('modal-base', () => {
  // Modal keys now reach the shared keyboard router rather than a private
  // document listener, so the suite installs the router that dispatches to them.
  let uninstallRouter: () => void;

  beforeEach(() => {
    uninstallRouter = installKeyRouter({
      getActiveSessionId: () => null,
      getFocusedPane: () => null,
      isPaneVisible: () => true,
      isModalOpen: hasAttachedModal,
    });
  });

  afterEach(() => uninstallRouter());

  describe('attachModalKeyboard', () => {
    let onAccept: ReturnType<typeof vi.fn>;
    let onCancel: ReturnType<typeof vi.fn>;
    let cleanup: () => void;

    beforeEach(() => {
      onAccept = vi.fn();
      onCancel = vi.fn();
      cleanup = attachModalKeyboard({ onAccept, onCancel });
    });

    afterEach(() => {
      cleanup();
    });

    it('calls onCancel when ESC is pressed', () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(onCancel).toHaveBeenCalledOnce();
      expect(onAccept).not.toHaveBeenCalled();
    });

    it('does NOT call onAccept when Enter is pressed in a modal-internal textarea', () => {
      // Create modal structure with textarea inside
      const overlay = document.createElement('div');
      overlay.className = 'modal-overlay modal--visible';
      const modal = document.createElement('div');
      modal.className = 'modal';
      const textarea = document.createElement('textarea');
      modal.appendChild(textarea);
      overlay.appendChild(modal);
      document.body.appendChild(overlay);

      textarea.focus();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      expect(onAccept).not.toHaveBeenCalled();
      document.body.removeChild(overlay);
    });
  });

  describe('selection mode', () => {
    let onAccept: ReturnType<typeof vi.fn>;
    let onCancel: ReturnType<typeof vi.fn>;
    let cleanup: () => void;

    beforeEach(() => {
      onAccept = vi.fn();
      onCancel = vi.fn();
      cleanup = attachModalKeyboard({ mode: 'selection', onAccept, onCancel });
    });

    afterEach(() => {
      cleanup();
    });

    it('calls onAccept on Enter even when a textarea is focused (xterm fix)', () => {
      const textarea = document.createElement('textarea');
      document.body.appendChild(textarea);
      textarea.focus();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      expect(onAccept).toHaveBeenCalledOnce();
      document.body.removeChild(textarea);
    });

    it('blocks printable keys from propagating', () => {
      const e = new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true });
      document.dispatchEvent(e);
      expect(e.defaultPrevented).toBe(true);
      expect(onAccept).not.toHaveBeenCalled();
      expect(onCancel).not.toHaveBeenCalled();
    });

    it('prevents event from reaching child element listeners', () => {
      const child = document.createElement('div');
      document.body.appendChild(child);
      const childHandler = vi.fn();
      child.addEventListener('keydown', childHandler);

      const e = new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true });
      child.dispatchEvent(e);

      expect(childHandler).not.toHaveBeenCalled();
      child.removeEventListener('keydown', childHandler);
      document.body.removeChild(child);
    });
  });

  describe('arrow key navigation', () => {
    let cleanup: () => void;
    let container: HTMLDivElement;

    beforeEach(() => {
      // Create a mock modal structure
      container = document.createElement('div');
      container.className = 'modal';
      const overlay = document.createElement('div');
      overlay.className = 'modal-overlay modal--visible';
      overlay.appendChild(container);
      document.body.appendChild(overlay);

      // Add focusable elements
      for (let i = 0; i < 3; i++) {
        const input = document.createElement('input');
        input.id = `field-${i}`;
        container.appendChild(input);
      }

      cleanup = attachModalKeyboard({
        onAccept: vi.fn(),
        onCancel: vi.fn(),
        container,
      });
    });

    afterEach(() => {
      cleanup();
      document.body.innerHTML = '';
    });

    it('ArrowDown wraps from last to first', () => {
      const fields = container.querySelectorAll('input');
      (fields[2] as HTMLElement).focus();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      expect(document.activeElement).toBe(fields[0]);
    });
  });

  describe('custom arrow callbacks (selection mode)', () => {
    let cleanup: () => void;
    let onArrowUp: ReturnType<typeof vi.fn>;
    let onArrowDown: ReturnType<typeof vi.fn>;
    let onArrowLeft: ReturnType<typeof vi.fn>;
    let onArrowRight: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      onArrowUp = vi.fn();
      onArrowDown = vi.fn();
      onArrowLeft = vi.fn();
      onArrowRight = vi.fn();
      cleanup = attachModalKeyboard({
        mode: 'selection',
        onAccept: vi.fn(),
        onCancel: vi.fn(),
        onArrowUp,
        onArrowDown,
        onArrowLeft,
        onArrowRight,
      });
    });

    afterEach(() => {
      cleanup();
    });

    it('custom onArrowUp suppresses default focus cycling', () => {
      const container = document.createElement('div');
      container.className = 'modal';
      const overlay = document.createElement('div');
      overlay.className = 'modal-overlay modal--visible';
      overlay.appendChild(container);
      document.body.appendChild(overlay);

      const input1 = document.createElement('input');
      const input2 = document.createElement('input');
      container.appendChild(input1);
      container.appendChild(input2);

      input2.focus();

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
      expect(onArrowUp).toHaveBeenCalledOnce();
      // Focus stays on input2 — selection mode uses callbacks, not DOM cycling
      expect(document.activeElement).toBe(input2);

      document.body.removeChild(overlay);
    });
  });

  describe('Tab cycling in form mode', () => {
    let cleanup: () => void;

    afterEach(() => { cleanup(); });

    it('Tab cycles even when textarea is focused (unlike ArrowDown)', () => {
      const overlay = document.createElement('div');
      overlay.className = 'modal-overlay modal--visible';
      const modal = document.createElement('div');
      modal.className = 'modal';
      overlay.appendChild(modal);
      const textarea = document.createElement('textarea');
      const input = document.createElement('input');
      modal.appendChild(textarea);
      modal.appendChild(input);
      document.body.appendChild(overlay);

      textarea.focus();
      cleanup = attachModalKeyboard({ onAccept: vi.fn(), onCancel: vi.fn() });

      // ArrowDown should NOT cycle when in textarea
      const arrowE = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
      document.dispatchEvent(arrowE);
      expect(document.activeElement).toBe(textarea); // stays in textarea

      // Tab SHOULD cycle even from textarea
      const tabE = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
      document.dispatchEvent(tabE);
      expect(document.activeElement).toBe(input);

      document.body.removeChild(overlay);
    });
  });
});

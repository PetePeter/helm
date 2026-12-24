/**
 * ArtifactViewer component tests — exercise real selection, version switching,
 * and delete wiring against the (mocked) artifacts IPC client.
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import type { Artifact } from '../../../src/types/artifact.js';

// --- Mock the IPC clients the composable talks to ---------------------------
const artifactList = vi.fn();
const artifactDelete = vi.fn().mockResolvedValue(true);
const artifactDeleteAll = vi.fn().mockResolvedValue(true);
const artifactExport = vi.fn().mockResolvedValue('/tmp/out.md');
const artifactOpenExternal = vi.fn().mockResolvedValue({ success: true, path: '/tmp/a.md' });
const artifactPrepareRender = vi.fn().mockResolvedValue('nonce-1');
const artifactCreateText = vi.fn();
const artifactCreateWithFile = vi.fn();
const artifactSetIntent = vi.fn();
const systemOpenExternalUrl = vi.fn().mockResolvedValue(true);

vi.mock('../../../renderer/ipc/clients.js', () => ({
  configClient: {},
  artifactsClient: {
    artifactList: (...a: unknown[]) => artifactList(...a),
    artifactDelete: (...a: unknown[]) => artifactDelete(...a),
    artifactDeleteAll: (...a: unknown[]) => artifactDeleteAll(...a),
    artifactExport: (...a: unknown[]) => artifactExport(...a),
    artifactOpenExternal: (...a: unknown[]) => artifactOpenExternal(...a),
    artifactPrepareRender: (...a: unknown[]) => artifactPrepareRender(...a),
    artifactCreateText: (...a: unknown[]) => artifactCreateText(...a),
    artifactCreateWithFile: (...a: unknown[]) => artifactCreateWithFile(...a),
    artifactSetIntent: (...a: unknown[]) => artifactSetIntent(...a),
  },
  systemClient: {
    systemOpenExternalUrl: (...a: unknown[]) => systemOpenExternalUrl(...a),
  },
  // No-op event subscriptions — return undefined (composable guards with ?.).
  eventsClient: {
    onArtifactChanged: vi.fn(),
    onArtifactReveal: vi.fn(),
  },
}));

import ArtifactViewer from '../../../renderer/components/panels/ArtifactViewer.vue';
import { useArtifactViewer } from '../../../renderer/composables/useArtifactViewer.js';
import { resetKeyHandlers } from '../../../renderer/keyboard/router.js';

const originalClipboard = navigator.clipboard;

afterEach(() => {
  Object.assign(navigator, { clipboard: originalClipboard });
  resetKeyHandlers();
});

function makeArtifact(over: Partial<Artifact> = {}): Artifact {
  const now = Date.now();
  return {
    id: 'a1',
    sessionId: 'sess-1',
    title: 'Auth Flow Audit',
    kind: 'markdown',
    versions: [
      { version: 1, content: '# v1 body', createdAt: now - 2000 },
      { version: 2, content: '# v2 body', createdAt: now - 1000 },
      { version: 3, content: '## Latest\n\nNewest content', createdAt: now },
    ],
    createdAt: now - 2000,
    updatedAt: now,
    ...over,
  };
}

async function mountWith(list: Artifact[]) {
  artifactList.mockResolvedValue(list);
  const viewer = useArtifactViewer();
  // Force a clean session binding so module-singleton state resets between tests.
  await viewer.setActiveSession(null);
  const w = mount(ArtifactViewer, { props: { sessionId: 'sess-1' } });
  await flushPromises();
  return { w, viewer };
}

beforeEach(() => {
  vi.clearAllMocks();
  artifactDelete.mockResolvedValue(true);
  artifactDeleteAll.mockResolvedValue(true);
  artifactExport.mockResolvedValue('/tmp/out.md');
  artifactOpenExternal.mockResolvedValue({ success: true, path: '/tmp/a.md' });
  artifactPrepareRender.mockResolvedValue('nonce-1');
  artifactCreateText.mockResolvedValue(makeArtifact({ id: 'text-note' }));
  artifactCreateWithFile.mockResolvedValue({ artifact: makeArtifact({ id: 'pasted-file' }) });
  artifactSetIntent.mockResolvedValue(true);
  systemOpenExternalUrl.mockResolvedValue(true);
});

/** The document most recently staged for the artifact frame. */
function lastPreparedDocument(): string {
  return String(artifactPrepareRender.mock.calls.at(-1)?.[0] ?? '');
}

describe('ArtifactViewer — html vs markdown render path', () => {
  const htmlArtifact = () => makeArtifact({
    kind: 'html',
    versions: [{ version: 1, content: '<style>p{color:red}</style><p>styled</p>', createdAt: Date.now() }],
  });

  it('renders an HTML artifact in a sandboxed frame, not inline', async () => {
    const { w } = await mountWith([htmlArtifact()]);

    const frame = w.find('iframe.ap-frame');
    expect(frame.exists()).toBe(true);
    expect(frame.attributes('sandbox')).toBe('allow-scripts');
    expect(frame.attributes('src')).toContain('helm-artifact://');
  });

  // Markdown is AI-authored too: it must never be injected into the app DOM.
  it('renders a markdown artifact in the same sandboxed frame, not inline', async () => {
    const { w } = await mountWith([makeArtifact()]);

    const frame = w.find('iframe.ap-frame');
    expect(frame.attributes('sandbox')).toBe('allow-scripts');
    expect(frame.attributes('src')).toContain('helm-artifact://');
    expect(lastPreparedDocument()).toContain('Newest content');
    expect(w.text()).not.toContain('Newest content');
  });
});

describe('ArtifactViewer — artifact frame link bridge', () => {
  // Each mount registers a window message listener, so leaked mounts would
  // answer every dispatch and make call counts meaningless.
  const mounted: Array<{ unmount: () => void }> = [];
  afterEach(() => {
    while (mounted.length) mounted.pop()!.unmount();
  });

  /**
   * jsdom never loads the frame, so its contentWindow is null — which would
   * make the identity gate vacuously true. Stub a distinct window per frame so
   * the check under test is the real one.
   */
  async function mountHtml(): Promise<{ w: ReturnType<typeof mount>; frameWindow: object }> {
    const { w } = await mountWith([makeArtifact({
      kind: 'html',
      versions: [{ version: 1, content: '<a href="https://example.com">go</a>', createdAt: Date.now() }],
    })]);
    mounted.push(w);
    const frameWindow = {};
    Object.defineProperty(w.find('iframe.ap-frame').element, 'contentWindow', { value: frameWindow });
    return { w, frameWindow };
  }

  function post(source: unknown, url: string): void {
    window.dispatchEvent(new MessageEvent('message', {
      source: source as MessageEventSource,
      data: { type: 'helm-artifact-open-url', url },
    }));
  }

  function postShortcut(source: unknown, payload: Record<string, unknown>): void {
    window.dispatchEvent(new MessageEvent('message', {
      source: source as MessageEventSource,
      data: { type: 'helm-artifact-shortcut', ...payload },
    }));
  }

  function markFrameActive(frame: HTMLIFrameElement): () => void {
    // jsdom cannot focus a sandboxed iframe; model the browser's active frame.
    const previous = Object.getOwnPropertyDescriptor(document, 'activeElement');
    Object.defineProperty(document, 'activeElement', { configurable: true, value: frame });
    return () => {
      if (previous) Object.defineProperty(document, 'activeElement', previous);
      else Reflect.deleteProperty(document, 'activeElement');
    };
  }

  it('opens an https link externally, once', async () => {
    const { frameWindow } = await mountHtml();
    post(frameWindow, 'https://example.com/docs');
    expect(systemOpenExternalUrl).toHaveBeenCalledTimes(1);
    expect(systemOpenExternalUrl).toHaveBeenCalledWith('https://example.com/docs');
  });

  it('drops a javascript: url', async () => {
    const { frameWindow } = await mountHtml();
    post(frameWindow, 'javascript:alert(1)');
    expect(systemOpenExternalUrl).not.toHaveBeenCalled();
  });

  // The frame has an opaque origin, so event.origin is the useless string
  // "null" — sender identity is the only gate that actually holds.
  it('drops a message from a window that is not the artifact frame', async () => {
    await mountHtml();
    post(window, 'https://evil.example');
    expect(systemOpenExternalUrl).not.toHaveBeenCalled();
  });

  it('does not route a shortcut while the artifact frame is not focused', async () => {
    const keydowns: KeyboardEvent[] = [];
    const capture = (event: KeyboardEvent) => keydowns.push(event);
    window.addEventListener('keydown', capture);

    try {
      const { frameWindow } = await mountHtml();
      postShortcut(frameWindow, {
        key: 'g', code: 'KeyG', ctrlKey: true, altKey: false, metaKey: false, shiftKey: false,
      });
      expect(keydowns).toHaveLength(0);
    } finally {
      window.removeEventListener('keydown', capture);
    }
  });

  it('drops malformed shortcut messages and messages from another window', async () => {
    const keydowns: KeyboardEvent[] = [];
    const capture = (event: KeyboardEvent) => keydowns.push(event);
    window.addEventListener('keydown', capture);

    try {
      const { w, frameWindow } = await mountHtml();
      const restoreFocus = markFrameActive(w.get('iframe.ap-frame').element as HTMLIFrameElement);
      try {
        const valid = { key: 'g', code: 'KeyG', ctrlKey: true, altKey: false, metaKey: false, shiftKey: false };
        postShortcut(window, valid);
        postShortcut(frameWindow, { ...valid, ctrlKey: 'true' });
        postShortcut(frameWindow, { key: 'g', code: 'KeyG', ctrlKey: false, altKey: false, metaKey: false, shiftKey: true });

        expect(keydowns).toHaveLength(0);
      } finally {
        restoreFocus();
      }
    } finally {
      window.removeEventListener('keydown', capture);
    }
  });
});

describe('ArtifactViewer', () => {
  it('creates and selects a distinct artifact for each pasted text note', async () => {
    const notes: Artifact[] = [];
    let nextId = 1;
    artifactCreateText.mockImplementation(async (_sessionId: string, title: string, content: string) => {
      const artifact = makeArtifact({
        id: `text-${nextId++}`,
        title,
        versions: [{ version: 1, content, createdAt: Date.now() }],
      });
      notes.unshift(artifact);
      return artifact;
    });
    Object.assign(navigator, {
      clipboard: {
        read: vi.fn().mockResolvedValue([{
          types: ['text/plain'],
          getType: async () => new Blob(['first\nline'], { type: 'text/plain' }),
        }]),
      },
    });

    const { w, viewer } = await mountWith([]);
    artifactList.mockImplementation(async () => [...notes]);
    for (let i = 0; i < 2; i++) {
      await w.find('.ap-create-button').trigger('click');
      await w.findAll('.dropdown-item')[1].trigger('click');
      await flushPromises();
      await w.find('.ap-primary-action').trigger('click');
      await flushPromises();
    }

    expect(artifactCreateText).toHaveBeenCalledTimes(2);
    expect(notes).toHaveLength(2);
    expect(viewer.selectedId.value).toBe('text-2');
    expect(w.findAll('.ap-card')).toHaveLength(2);
  });

  it('switches to an older version and shows the jump-to-latest banner', async () => {
    const { w } = await mountWith([makeArtifact()]);

    // Step back one version (v3 -> v2).
    const olderBtn = w.findAll('.ap-v-step').find((b) => b.attributes('title') === 'Older');
    await olderBtn!.trigger('click');
    await flushPromises();

    expect(w.find('.ap-v-old').exists()).toBe(true);
    expect(lastPreparedDocument()).toContain('v2 body');

    // Jump to latest clears the banner and restores v3.
    await w.find('.ap-restore').trigger('click');
    await flushPromises();
    expect(w.find('.ap-v-old').exists()).toBe(false);
    expect(lastPreparedDocument()).toContain('Newest content');
  });

  function footBtn(w: ReturnType<typeof mount>, text: string) {
    return w.findAll('.app-button').find((b) => b.text().includes(text));
  }

  it('deletes the selected artifact from the footer after confirm', async () => {
    const { w } = await mountWith([makeArtifact()]);

    // First click arms the inline confirm — nothing is deleted yet.
    await footBtn(w, 'Delete')!.trigger('click');
    await flushPromises();
    expect(artifactDelete).not.toHaveBeenCalled();
    expect(w.text()).toContain('Delete?');

    // Confirm actually deletes; the list is empty on reload.
    artifactList.mockResolvedValue([]);
    await footBtn(w, 'Yes')!.trigger('click');
    await flushPromises();

    expect(artifactDelete).toHaveBeenCalledWith('a1');
    expect(w.findAll('.ap-card')).toHaveLength(0);
    expect(w.find('.ap-detail-empty').exists()).toBe(true);
  });

  it('opens the version currently on screen, not just the latest', async () => {
    const { w } = await mountWith([makeArtifact()]);

    // Pin an older version (v3 -> v2), then open externally.
    const olderBtn = w.findAll('.ap-v-step').find((b) => b.attributes('title') === 'Older');
    await olderBtn!.trigger('click');
    await flushPromises();

    await footBtn(w, 'Open externally')!.trigger('click');
    await flushPromises();

    expect(artifactOpenExternal).toHaveBeenCalledWith('a1', 2);
  });
});

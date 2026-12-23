// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import {
  buildArtifactDocument,
  buildMarkdownDocument,
  READY_MESSAGE,
} from '../renderer/artifacts/build-artifact-document.js';

describe('buildArtifactDocument — author fidelity', () => {
  // This is the bug being fixed: the DOMPurify path strips author styling and
  // script, which is why AI-authored HTML arrives as unstyled prose.

  it('preserves a <style> block verbatim', () => {
    const out = buildArtifactDocument('<style>.card{display:grid;gap:8px}</style><div class="card">x</div>');
    expect(out).toContain('.card{display:grid;gap:8px}');
  });

  // The tripwire for the srcdoc trap. A local-scheme document (about:srcdoc,
  // blob:, data:) INHERITS the embedding page's CSP — and this app's renderer
  // CSP is `script-src 'self'`, so inline artifact scripts would silently never
  // run. The document is therefore served over helm-artifact:// via `src`, which
  // does not inherit and carries its own CSP response header. If this ever gets
  // "simplified" back to srcdoc, every other test here still passes and only
  // this one plus the manual check will catch it.
  it('preserves <script> bodies verbatim', () => {
    const out = buildArtifactDocument('<script>document.title="ran"</script>');
    expect(out).toContain('document.title="ran"');
  });
});

describe('buildArtifactDocument — document shape', () => {
  const shapes: Array<[string, string]> = [
    ['a bare fragment', '<p>hello</p>'],
    ['a full document', '<!doctype html><html><head><title>T</title></head><body><p>hello</p></body></html>'],
  ];

  for (const [label, html] of shapes) {
    it(`normalises ${label} into a single well-formed document`, () => {
      const out = buildArtifactDocument(html);
      expect(out.startsWith('<!doctype html>')).toBe(true);
      expect(out.match(/<html/gi)?.length).toBe(1);
      expect(out.match(/<body/gi)?.length).toBe(1);
      expect(out).toContain('hello');
    });
  }

  it('forwards modified shortcuts but preserves document copy, select, and find', () => {
    const out = buildArtifactDocument('<p>hello</p>');
    const doc = new DOMParser().parseFromString(out, 'text/html');
    const bridge = Array.from(doc.scripts).find(script => script.textContent?.includes('helm-artifact-shortcut'));

    expect(bridge?.textContent).toContain('event.ctrlKey || event.metaKey || event.altKey');
    expect(bridge?.textContent).toContain('parent.postMessage');

    const posted: unknown[] = [];
    let onKeyDown: ((event: any) => void) | undefined;
    const documentStub = {
      addEventListener: (type: string, listener: (event: any) => void) => {
        if (type === 'keydown') onKeyDown = listener;
      },
    };
    new Function(
      'document', 'parent', 'addEventListener', 'setTimeout', 'scrollY', 'scrollTo',
      bridge?.textContent ?? '',
    )(
      documentStub,
      { postMessage: (message: unknown) => posted.push(message) },
      () => {},
      () => 0,
      0,
      () => {},
    );

    const forwarded = { key: 'j', code: 'KeyJ', ctrlKey: true, metaKey: false, altKey: false, shiftKey: true, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {} };
    onKeyDown?.(forwarded);
    expect(forwarded.prevented).toBe(true);
    expect(posted).toContainEqual({
      type: 'helm-artifact-shortcut', key: 'j', code: 'KeyJ',
      ctrlKey: true, altKey: false, metaKey: false, shiftKey: true,
    });

    const altShortcut = { key: 'ArrowLeft', code: 'ArrowLeft', ctrlKey: false, metaKey: false, altKey: true, shiftKey: false, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {} };
    onKeyDown?.(altShortcut);
    const metaShortcut = { key: 'k', code: 'KeyK', ctrlKey: false, metaKey: true, altKey: false, shiftKey: false, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {} };
    onKeyDown?.(metaShortcut);
    expect(posted).toContainEqual({
      type: 'helm-artifact-shortcut', key: 'ArrowLeft', code: 'ArrowLeft',
      ctrlKey: false, altKey: true, metaKey: false, shiftKey: false,
    });
    expect(posted).toContainEqual({
      type: 'helm-artifact-shortcut', key: 'k', code: 'KeyK',
      ctrlKey: false, altKey: false, metaKey: true, shiftKey: false,
    });

    const plain = { key: 'j', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {} };
    onKeyDown?.(plain);
    expect(plain.prevented).toBe(false);
    expect(posted).toHaveLength(3);

    const shiftOnly = { key: 'Z', ctrlKey: false, metaKey: false, altKey: false, shiftKey: true, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {} };
    onKeyDown?.(shiftOnly);
    expect(shiftOnly.prevented).toBe(false);

    for (const key of ['c', 'a', 'f']) {
      const documentShortcut = { key, code: `Key${key.toUpperCase()}`, ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {} };
      onKeyDown?.(documentShortcut);
      expect(documentShortcut.prevented).toBe(false);
    }
    expect(posted).toHaveLength(3);
    const metaCopy = { key: 'c', code: 'KeyC', ctrlKey: false, metaKey: true, altKey: false, shiftKey: false, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {} };
    onKeyDown?.(metaCopy);
    expect(metaCopy.prevented).toBe(false);
    expect(posted).toHaveLength(3);
  });
});

describe('buildMarkdownDocument', () => {
  // Markdown is prose: unlike an HTML artifact it never gets to run its own
  // script, sandbox or not. The only scripts in the document are Helm's.
  it('strips author scripts and inline handlers', () => {
    const out = buildMarkdownDocument('<script>window.pwned=1</script>\n\n<p onclick="pwn()">hi</p>');
    expect(out).not.toContain('pwned');
    expect(out).not.toContain('onclick');
    expect(out).toContain('hi');
  });

  it('keeps attachment links and injects the bridge that reports them', () => {
    const out = buildMarkdownDocument('[file](helm-attachment://art-1/att-1)');
    expect(out).toContain('href="helm-attachment://art-1/att-1"');
    expect(out).toContain('helm-artifact-open-url');
    expect(out).toContain(READY_MESSAGE);
  });
});

describe('buildArtifactDocument — mermaid CDN rewrite', () => {
  const CDN_SRCS = [
    'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js',
    'https://cdn.jsdelivr.net/npm/mermaid/dist/mermaid.min.js',
    'https://unpkg.com/mermaid@12.0.0/dist/mermaid.min.js',
  ];

  for (const src of CDN_SRCS) {
    it(`rewrites ${new URL(src).host} mermaid to the local asset`, () => {
      const out = buildArtifactDocument(`<script src="${src}"></script><div class="mermaid">graph TD; A-->B</div>`);
      expect(out).toContain('src="helm-artifact://asset/mermaid.js"');
      expect(out).not.toContain(src);
    });
  }

  it('leaves non-mermaid remote scripts untouched (the CSP still blocks them)', () => {
    const out = buildArtifactDocument('<script src="https://cdn.example.com/chart.js"></script>');
    expect(out).toContain('https://cdn.example.com/chart.js');
    expect(out).not.toContain('helm-artifact://asset/mermaid.js');
  });
});

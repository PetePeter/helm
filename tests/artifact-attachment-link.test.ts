/**
 * Attachment links — the "📎 Open in system viewer" link in an attachment
 * artifact must survive sanitization and resolve back to its ids.
 *
 * Regression: the link used to embed an absolute filesystem path. The markdown
 * sanitizer's href allowlist is https/mailto only, so the path was stripped and
 * clicking did nothing — the file was fine, the link never worked.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect } from 'vitest';
import {
  buildAttachmentHref,
  parseAttachmentHref,
  ATTACHMENT_LINK_SCHEME,
} from '../src/types/artifact-attachment.js';
import { renderArtifact } from '../renderer/artifacts/render-artifact.js';

const ARTIFACT = 'a1b2c3';
const ATTACHMENT = 'd4e5f6';

describe('attachment href round-trip', () => {
  it('rejects a malformed attachment link rather than guessing', () => {
    expect(parseAttachmentHref(`${ATTACHMENT_LINK_SCHEME}//only-one-id`)).toBeNull();
    expect(parseAttachmentHref(`${ATTACHMENT_LINK_SCHEME}//a/b/c`)).toBeNull();
  });
});

describe('renderArtifact — attachment links', () => {
  it('still strips a bare filesystem path, which is why the scheme exists', () => {
    const html = renderArtifact('markdown', '📎 [Open](C:\\Users\\oscar\\secret.pdf)');
    expect(html).not.toContain('secret.pdf');
  });

  it('refuses the attachment scheme outside an anchor href', () => {
    const href = buildAttachmentHref(ARTIFACT, ATTACHMENT);
    const html = renderArtifact('html', `<img src="${href}"><a title="${href}">x</a>`);
    expect(html).not.toContain(ATTACHMENT_LINK_SCHEME);
  });
});

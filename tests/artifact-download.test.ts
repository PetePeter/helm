/**
 * buildArtifactDownload / buildArtifactRead — the bounded envelopes a phone
 * receives for one artifact, as a file or inline.
 *
 * A real ArtifactManager produces the artifacts; what is under test is the
 * envelope: the filename a phone can save under, the ONE version an inline read
 * carries, and the wire budget that keeps a big report from being pushed into a
 * 128KiB SecureChannel frame a chunk at a time. The budget is checked on the
 * ENCODED bytes — a decoded-only cap once let a boundary-size body encode past
 * the frame ceiling and tear the link instead of refusing. The inline read
 * needed the same lesson a second time: its body is a plain JSON string, so
 * JSON ESCAPING inflates it after the decoded count — a frame-full of quotes
 * escaped to ~1.5 frames past an unchanged decoded cap.
 */

import { describe, expect, it } from 'vitest';
import { ArtifactManager } from '../src/session/artifact-manager.js';
import type { ArtifactKind } from '../src/types/artifact.js';
import {
  ARTIFACT_DOWNLOAD_MAX_DECODED_BYTES,
  ARTIFACT_INLINE_MAX_ESCAPED_BYTES,
  DOWNLOAD_WRAPPER_HEADROOM_BYTES,
  buildArtifactDownload,
  buildArtifactRead,
} from '../src/session/artifact-download.js';
import { MAX_FRAME_BYTES } from '../src/mobile/secure-channel.js';

function managerWith(kind: ArtifactKind, content: string, title = 'Q3 report') {
  const manager = new ArtifactManager(undefined, () => 1700000000000);
  const artifact = manager.create('s1', title, kind, content);
  return { manager, artifact };
}

/**
 * A control character from the worst JSON escape class — 1 byte becomes a
 * 6-byte \u00XX escape on the wire (unlike \n, whose escape costs 2). Built via
 * fromCharCode so no escape-sequence literal has to survive this file.
 */
const ESCAPE6 = String.fromCharCode(1);

describe('buildArtifactDownload', () => {
  it('refuses content past the cap and points at the desktop', () => {
    const big = 'x'.repeat(ARTIFACT_DOWNLOAD_MAX_DECODED_BYTES + 1);
    const { artifact } = managerWith('markdown', big);
    expect(() => buildArtifactDownload(artifact)).toThrow('fetch it on the desktop instead');
  });

  it('never lets an accepted download encode past the wire budget', () => {
    // The property the old decoded-only cap broke: everything that passes the
    // pre-check must still fit the frame ceiling once base64d.
    const atCap = 'x'.repeat(ARTIFACT_DOWNLOAD_MAX_DECODED_BYTES);
    const { artifact } = managerWith('markdown', atCap);
    const { base64 } = buildArtifactDownload(artifact);
    expect(base64.length + DOWNLOAD_WRAPPER_HEADROOM_BYTES).toBeLessThanOrEqual(MAX_FRAME_BYTES);
  });
});

describe('buildArtifactRead', () => {
  it('carries metadata plus exactly ONE version, never the whole history', () => {
    const manager = new ArtifactManager(undefined, () => 1700000000000);
    const created = manager.create('s1', 'report', 'markdown', 'v1', undefined, 'a-fixed-id');
    manager.update(created.id, 'v2');
    manager.update(created.id, 'v3');

    const read = buildArtifactRead(manager.get(created.id)!);

    expect(read).toEqual({
      id: 'a-fixed-id',
      title: 'report',
      kind: 'markdown',
      intent: 'normal',
      versionCount: 3,
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
      requestedVersion: 3,
      requestedVersionContent: 'v3',
    });
  });

  it('refuses content whose JSON-escaped form cannot ride a frame', () => {
    // Control characters are the worst escape class: one UTF-8 byte becomes a
    // 6-byte \u00XX escape. Decoded, this body is under the download cap;
    // escaped, it is half again past the frame.
    const over = ESCAPE6.repeat(Math.floor((ARTIFACT_INLINE_MAX_ESCAPED_BYTES - 2) / 6) + 1);
    expect(Buffer.byteLength(over, 'utf8')).toBeLessThan(ARTIFACT_DOWNLOAD_MAX_DECODED_BYTES);
    const { artifact } = managerWith('markdown', over);
    expect(() => buildArtifactRead(artifact)).toThrow('fetch it on the desktop instead');
  });

  it('refuses quote-heavy content a decoded-only cap would have let tear the link', () => {
    // THE REGRESSION: every quote doubles on its way into the JSON record, so
    // this body — exactly the size the OLD decoded cap accepted — escapes to
    // ~189KiB, and the sealed frame burst in writeFrame instead of refusing
    // here.
    const quotes = '"'.repeat(ARTIFACT_DOWNLOAD_MAX_DECODED_BYTES);
    const { artifact } = managerWith('markdown', quotes);
    expect(Buffer.byteLength(JSON.stringify(quotes), 'utf8')).toBeGreaterThan(MAX_FRAME_BYTES);
    expect(() => buildArtifactRead(artifact)).toThrow('past the');
  });

  it('never lets an accepted read escape past the frame with the wrapper aboard', () => {
    // The end-to-end property the bug broke: the worst escape class at the
    // largest size the budget accepts, wrapped in the result record the mobile
    // link actually sends, plus the sealed frame's type byte, 8-byte sequence
    // and 16-byte tag, must still fit MAX_FRAME_BYTES.
    const atCap = ESCAPE6.repeat(Math.floor((ARTIFACT_INLINE_MAX_ESCAPED_BYTES - 2) / 6));
    const { artifact } = managerWith('markdown', atCap);
    const read = buildArtifactRead(artifact);

    const record = JSON.stringify({ v: 1, t: 'result', id: 'x'.repeat(64), result: read });
    const sealedFrameOverheadBytes = 1 + 8 + 16;
    expect(Buffer.byteLength(record, 'utf8') + sealedFrameOverheadBytes).toBeLessThanOrEqual(MAX_FRAME_BYTES);
  });
});

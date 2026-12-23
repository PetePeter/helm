import { describe, it, expect } from 'vitest';
import {
  encodeHelmImgUrl,
  decodeHelmImgUrl,
  mimeForPath,
  parseByteRange,
} from '../src/electron/helm-img-protocol.js';

describe('encodeHelmImgUrl / decodeHelmImgUrl', () => {
  // Simulate Chromium case-folding the authority: the decoder must ignore the
  // host entirely and read the untouched query value, preserving path case.
  const foldHost = (url: string, transform: (host: string) => string): string =>
    url.replace(/^(helm-img:\/\/)([^/?]+)/, (_m, scheme, host) => scheme + transform(host));

  it('survives host case-folding for a mixed-case Windows path (spaces + unicode)', () => {
    const p = 'C:\\Users\\Ôscar\\My Images\\Cat.PNG';
    const encoded = encodeHelmImgUrl(p);
    expect(decodeHelmImgUrl(foldHost(encoded, (h) => h.toUpperCase()))).toBe(p);
    expect(decodeHelmImgUrl(foldHost(encoded, (h) => h.toLowerCase()))).toBe(p);
  });

  it('survives host case-folding for a POSIX path', () => {
    const p = '/home/User/Images/Cat.png';
    const encoded = encodeHelmImgUrl(p);
    expect(decodeHelmImgUrl(foldHost(encoded, (h) => h.toUpperCase()))).toBe(p);
    expect(decodeHelmImgUrl(foldHost(encoded, (h) => h.toLowerCase()))).toBe(p);
  });
});

describe('mimeForPath', () => {
  it('returns null for .svg (intentionally refused)', () => {
    expect(mimeForPath('icon.svg')).toBeNull();
  });
});

describe('parseByteRange', () => {
  it('rejects out-of-bounds and multi-range requests', () => {
    expect(parseByteRange('bytes=10-', 10)).toBeNull();
    expect(parseByteRange('bytes=5-2', 10)).toBeNull();
    expect(parseByteRange('bytes=0-1,4-5', 10)).toBeNull();
  });
});


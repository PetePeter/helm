/**
 * Self-update decision logic — version comparison, installer asset picking,
 * latest-release parsing, and the detached update script. All pure; no
 * mocking, no Electron.
 */

import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import {
  compareVersions,
  isRepoDownloadUrl,
  pickInstallerAsset,
  parseLatestRelease,
  buildUpdateScript,
  parseReleaseList,
  normalizeReleaseVersion,
} from '../src/session/update-checker.js';

describe('compareVersions', () => {
  const cases: Array<[string, string, number, string]> = [
    ['3.11.1', '3.11.1', 0, 'equal'],
    ['3.11.2', '3.11.1', 1, 'patch newer'],
    ['3.12.0', '3.11.9', 1, 'minor newer'],
    ['4.0.0', '3.99.99', 1, 'major newer'],
    ['v3.12.0', '3.11.1', 1, 'leading v tolerated'],
    ['3.12', '3.11.9', 1, 'shorter version padded'],
    ['3.12', '3.12.0', 0, 'shorter version equal when padded'],
    ['3.11.1', '3.11.2', -1, 'negative when remote is older'],
    ['nightly', '3.11.1', -1, 'a non-numeric tag is never newer'],
  ];

  for (const [a, b, expected, label] of cases) {
    it(`${label}: ${a} vs ${b} -> ${expected}`, () => {
      expect(Math.sign(compareVersions(a, b))).toBe(expected);
    });
  }
});

describe('pickInstallerAsset', () => {

  // Regression: v4.2.4 shipped "Helm Setup 4.2.4.exe"; GitHub renamed it to
  // "Helm.Setup.4.2.4.exe" on upload, so every client reported "up to date".
  it('matches the name package.json builds, which must survive GitHub upload unchanged', () => {
    const artifactName: string = JSON.parse(readFileSync('package.json', 'utf8')).build.nsis.artifactName;
    const built = artifactName.replace('${version}', '4.2.5').replace('${ext}', 'exe');
    expect(built).not.toMatch(/\s/);
    expect(pickInstallerAsset([{ name: built, browser_download_url: 'u' }])?.name).toBe(built);
  });
});

describe('parseLatestRelease', () => {
  const release = (tag: string, assets: Array<{ name: string; browser_download_url: string; size?: number }>) => ({
    tag_name: tag,
    html_url: `https://github.com/PetePeter/helm/releases/tag/${tag}`,
    assets,
  });
  const installer = { name: 'Helm-Setup-3.12.0.exe', browser_download_url: 'https://github.com/PetePeter/helm/releases/download/v3.12.0/Helm-Setup-3.12.0.exe', size: 150 };

  it('returns null when the release has no installer asset', () => {
    expect(parseLatestRelease(release('v3.12.0', [{ name: 'helm-3.12.0.apk', browser_download_url: 'u' }]), '3.11.1')).toBeNull();
  });

  // compareVersions used to return NaN for a non-numeric tag, and NaN <= 0 is false,
  // so a stray "nightly" release would have been offered as an update.
  it('never offers a release whose tag is not a version', () => {
    expect(parseLatestRelease(release('nightly', [installer]), '3.11.1')).toBeNull();
  });

  it('returns null for malformed payloads — never a phantom update', () => {
    expect(parseLatestRelease(null, '3.11.1')).toBeNull();
    expect(parseLatestRelease({}, '3.11.1')).toBeNull();
    expect(parseLatestRelease({ tag_name: 'v4.0.0' }, '3.11.1')).toBeNull(); // no assets array
    expect(parseLatestRelease({ tag_name: 4, assets: [] }, '3.11.1')).toBeNull();
  });
});

describe('isRepoDownloadUrl', () => {
  const base = 'https://github.com/PetePeter/helm/releases/download';
  const good = `${base}/v3.12.0/Helm-Setup-3.12.0.exe`;

  it('accepts exactly a Helm installer asset of our own release downloads', () => {
    expect(isRepoDownloadUrl(good)).toBe(true);
  });

  it('refuses another repo, host, scheme or file URL', () => {
    expect(isRepoDownloadUrl('https://github.com/evil/helm/releases/download/v3.12.0/Helm-Setup-3.12.0.exe')).toBe(false);
    expect(isRepoDownloadUrl('http://github.com/PetePeter/helm/releases/download/v3.12.0/Helm-Setup-3.12.0.exe')).toBe(false);
    expect(isRepoDownloadUrl('file:///C:/Helm-Setup-3.12.0.exe')).toBe(false);
    expect(isRepoDownloadUrl('')).toBe(false);
    expect(isRepoDownloadUrl(undefined as unknown as string)).toBe(false);
  });

  // The old check was a bare startsWith: every one of these begins with the
  // release-download prefix yet resolves somewhere else once the URL is parsed.
  it('refuses dot-segment escapes however they are spelled', () => {
    const escapes = [
      `${base}/../../../../evil/repo/raw/main/Helm-Setup-3.12.0.exe`,
      `${base}/%2e%2e/%2e%2e/%2e%2e/%2e%2e/evil/Helm-Setup-3.12.0.exe`,
      `${base}/%2E%2E/%2E%2E/%2E%2E/%2E%2E/evil/Helm-Setup-3.12.0.exe`,
      `${base}/.%2e/.%2e/.%2e/.%2e/evil/Helm-Setup-3.12.0.exe`,
      `${base}/..\\..\\..\\..\\evil\\Helm-Setup-3.12.0.exe`,
      `${base}/v3.12.0/../../../../../evil/Helm-Setup-3.12.0.exe`,
    ];
    for (const url of escapes) expect(isRepoDownloadUrl(url), url).toBe(false);
  });

  it('refuses encoded separators and extra path segments', () => {
    expect(isRepoDownloadUrl(`${base}/v3.12.0%2f..%2f..%2fx/Helm-Setup-3.12.0.exe`)).toBe(false);
    expect(isRepoDownloadUrl(`${base}/v3.12.0/extra/Helm-Setup-3.12.0.exe`)).toBe(false);
    expect(isRepoDownloadUrl(`${base}/Helm-Setup-3.12.0.exe`)).toBe(false);
    expect(isRepoDownloadUrl(`${base}/v3.12.0/Helm-Setup-3.12.0%2eexe`)).toBe(false);
  });

  it('refuses a host that merely starts with github.com, or smuggles one in userinfo', () => {
    expect(isRepoDownloadUrl('https://github.com.evil.example/PetePeter/helm/releases/download/v3.12.0/Helm-Setup-3.12.0.exe')).toBe(false);
    expect(isRepoDownloadUrl('https://github.com@evil.example/PetePeter/helm/releases/download/v3.12.0/Helm-Setup-3.12.0.exe')).toBe(false);
    expect(isRepoDownloadUrl('https://github.com:8443/PetePeter/helm/releases/download/v3.12.0/Helm-Setup-3.12.0.exe')).toBe(false);
  });

  it('refuses assets that are not the Windows installer — the APK, the blockmap, a checksum', () => {
    expect(isRepoDownloadUrl(`${base}/v3.12.0/helm-3.12.0.apk`)).toBe(false);
    expect(isRepoDownloadUrl(`${base}/v3.12.0/Helm-Setup-3.12.0.exe.blockmap`)).toBe(false);
    expect(isRepoDownloadUrl(`${base}/v3.12.0/latest.yml`)).toBe(false);
    expect(isRepoDownloadUrl(`${base}/v3.12.0/x.exe`)).toBe(false);
  });

  it('refuses a query string or fragment on the asset URL', () => {
    expect(isRepoDownloadUrl(`${good}?token=1`)).toBe(false);
    expect(isRepoDownloadUrl(`${good}#frag`)).toBe(false);
  });
});

describe('parseLatestRelease — hardened asset URL', () => {
  it('offers no update whose installer URL escapes the repo', () => {
    const evil = 'https://github.com/PetePeter/helm/releases/download/%2e%2e/%2e%2e/%2e%2e/%2e%2e/evil/Helm-Setup-9.9.9.exe';
    const payload = { tag_name: 'v9.9.9', assets: [{ name: 'Helm-Setup-9.9.9.exe', browser_download_url: evil }] };
    expect(parseLatestRelease(payload, '3.11.1')).toBeNull();
  });
});

describe('buildUpdateScript', () => {
  const script = buildUpdateScript('C:\\Helm Data\\helm-update-3.12.0.exe', 'C:\\Program Files\\Helm\\Helm.exe');

  it('waits for the silent installer to finish — NSIS is GUI-subsystem, so a bare call would return instantly', () => {
    expect(script).toContain('start /wait "" "C:\\Helm Data\\helm-update-3.12.0.exe" /S');
  });
});

describe('parseReleaseList', () => {
  const dl = (tag: string, file: string) => `https://github.com/PetePeter/helm/releases/download/${tag}/${file}`;
  const installerFor = (v: string, size = 100) => ({
    name: `Helm-Setup-${v}.exe`,
    browser_download_url: dl(`v${v}`, `Helm-Setup-${v}.exe`),
    size,
  });
  const apkFor = (v: string) => ({ name: `helm-${v}.apk`, browser_download_url: dl(`v${v}`, `helm-${v}.apk`), size: 5 });
  const release = (v: string, extra: Record<string, unknown> = {}) => ({
    tag_name: `v${v}`,
    html_url: `https://github.com/PetePeter/helm/releases/tag/v${v}`,
    draft: false,
    prerelease: false,
    published_at: '2026-12-01T10:00:00Z',
    body: `notes for ${v}`,
    assets: [apkFor(v), installerFor(v)],
    ...extra,
  });

  it('excludes prereleases, and tags that are not plain X.Y.Z', () => {
    const list = parseReleaseList([
      release('4.1.0-beta.1', { prerelease: true }),
      release('4.0.5', { prerelease: true }),
      release('4.0.1-rc1'),
      release('4.0.0'),
    ], '4.0.0');
    expect(list.map(r => r.version)).toEqual(['4.0.0']);
  });

  it('selects the Windows installer and ignores the APK', () => {
    const [item] = parseReleaseList([release('4.0.0')], '3.0.0');
    expect(item).toMatchObject({
      version: '4.0.0',
      tag: 'v4.0.0',
      installerUrl: dl('v4.0.0', 'Helm-Setup-4.0.0.exe'),
      installerSize: 100,
      releaseUrl: 'https://github.com/PetePeter/helm/releases/tag/v4.0.0',
      publishedAt: '2026-12-01T10:00:00Z',
      notes: 'notes for 4.0.0',
    });
  });

  it('does not list a release whose installer URL climbs out of the repo', () => {
    const climbing = { name: 'Helm-Setup-4.0.0.exe', browser_download_url: `${dl('v4.0.0', 'x').replace('/x', '')}/%2e%2e/%2e%2e/%2e%2e/%2e%2e/evil/Helm-Setup-4.0.0.exe` };
    expect(parseReleaseList([release('4.0.0', { assets: [climbing] })], '3.0.0')).toEqual([]);
  });

  it('skips entries it cannot version or that are not objects, and tolerates a non-array payload', () => {
    const list = parseReleaseList([null, 'x', { tag_name: 'nightly', assets: [] }, { assets: [] }, release('4.0.0')], '4.0.0');
    expect(list.map(r => r.version)).toEqual(['4.0.0']);
    expect(parseReleaseList({ message: 'rate limited' }, '4.0.0')).toEqual([]);
    expect(parseReleaseList(null, '4.0.0')).toEqual([]);
  });
});

describe('normalizeReleaseVersion', () => {

  it('refuses everything else — URLs, paths, suffixes, padding, non-strings', () => {
    for (const input of ['https://github.com/PetePeter/helm/releases/download/v1.0.0/Helm-Setup-1.0.0.exe', '../1.0.0', '1.0.0/..', '1.0', '1.0.0-beta.1', ' 1.0.0', '1.0.0\n', '', null, undefined, 1, {}]) {
      expect(normalizeReleaseVersion(input), String(input)).toBeNull();
    }
  });
});

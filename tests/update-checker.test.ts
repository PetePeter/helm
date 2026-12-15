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
  defaultReleaseVersion,
  downgradeConfirmMessage,
  RELEASES_LIST_API_URL,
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
    ['4.15.0-beta.1', '4.15.0', -1, 'a prerelease sorts before its own release'],
    ['4.15.0', '4.15.0-rc.3', 1, 'a release sorts after its own prereleases'],
    ['4.15.0-beta.1', '4.14.9', 1, 'a prerelease of a higher core still beats the older release'],
    ['4.15.0-beta.2', '4.15.0-beta.1', 1, 'prerelease numbers compare numerically'],
    ['4.15.0-beta.10', '4.15.0-beta.2', 1, 'beta.10 is newer than beta.2, not lexically older'],
    ['4.15.0-rc.1', '4.15.0-beta.9', 1, 'alphabetic identifiers compare lexically'],
    ['4.15.0-beta', '4.15.0-beta.1', -1, 'a shorter prerelease is lower when otherwise equal'],
    ['4.15.0-beta.1', '4.15.0-beta.1', 0, 'identical prereleases are equal'],
  ];

  for (const [a, b, expected, label] of cases) {
    it(`${label}: ${a} vs ${b} -> ${expected}`, () => {
      expect(Math.sign(compareVersions(a, b))).toBe(expected);
    });
  }
});

describe('pickInstallerAsset', () => {
  const assets = [
    { name: 'helm-3.12.0.apk', browser_download_url: 'https://github.com/x/helm-3.12.0.apk', size: 1 },
    { name: 'Helm-Setup-3.12.0.exe', browser_download_url: 'https://github.com/x/Helm-Setup-3.12.0.exe', size: 2 },
    { name: 'Helm-Setup-3.12.0.exe.blockmap', browser_download_url: 'https://github.com/x/bm', size: 3 },
    { name: 'latest.yml', browser_download_url: 'https://github.com/x/latest.yml', size: 4 },
  ];

  it('picks the NSIS installer and nothing else', () => {
    expect(pickInstallerAsset(assets)?.name).toBe('Helm-Setup-3.12.0.exe');
  });

  // Regression: v4.2.4 shipped "Helm Setup 4.2.4.exe"; GitHub renamed it to
  // "Helm.Setup.4.2.4.exe" on upload, so every client reported "up to date".
  it('matches the name package.json builds, which must survive GitHub upload unchanged', () => {
    const artifactName: string = JSON.parse(readFileSync('package.json', 'utf8')).build.nsis.artifactName;
    const built = artifactName.replace('${version}', '4.2.5').replace('${ext}', 'exe');
    expect(built).not.toMatch(/\s/);
    expect(pickInstallerAsset([{ name: built, browser_download_url: 'u' }])?.name).toBe(built);
  });

  it('returns undefined when the release carries no installer', () => {
    expect(pickInstallerAsset(assets.slice(0, 1))).toBeUndefined();
  });
});

describe('parseLatestRelease', () => {
  const release = (tag: string, assets: Array<{ name: string; browser_download_url: string; size?: number }>) => ({
    tag_name: tag,
    html_url: `https://github.com/PetePeter/helm/releases/tag/${tag}`,
    assets,
  });
  const installer = { name: 'Helm-Setup-3.12.0.exe', browser_download_url: 'https://github.com/PetePeter/helm/releases/download/v3.12.0/Helm-Setup-3.12.0.exe', size: 150 };

  it('returns update info when the release is newer', () => {
    const info = parseLatestRelease(release('v3.12.0', [installer]), '3.11.1');
    expect(info).toEqual({
      version: '3.12.0',
      releaseUrl: 'https://github.com/PetePeter/helm/releases/tag/v3.12.0',
      installerUrl: installer.browser_download_url,
      installerSize: 150,
    });
  });

  it('returns null for the same version', () => {
    expect(parseLatestRelease(release('v3.11.1', [installer]), '3.11.1')).toBeNull();
  });

  it('returns null for an older release', () => {
    expect(parseLatestRelease(release('v3.10.0', [installer]), '3.11.1')).toBeNull();
  });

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
  it('accepts only our own release download URLs', () => {
    expect(isRepoDownloadUrl('https://github.com/PetePeter/helm/releases/download/v3.12.0/x.exe')).toBe(true);
    expect(isRepoDownloadUrl('https://github.com/evil/helm/releases/download/v3.12.0/x.exe')).toBe(false);
    expect(isRepoDownloadUrl('http://github.com/PetePeter/helm/releases/download/v3.12.0/x.exe')).toBe(false);
    expect(isRepoDownloadUrl('file:///C:/evil.exe')).toBe(false);
  });
});

describe('buildUpdateScript', () => {
  const script = buildUpdateScript('C:\\Helm Data\\helm-update-3.12.0.exe', 'C:\\Program Files\\Helm\\Helm.exe');

  it('waits for the silent installer to finish — NSIS is GUI-subsystem, so a bare call would return instantly', () => {
    expect(script).toContain('start /wait "" "C:\\Helm Data\\helm-update-3.12.0.exe" /S');
  });

  it('relaunches the app from the install directory', () => {
    expect(script).toContain('start "" "C:\\Program Files\\Helm\\Helm.exe"');
  });

  it('waits for the app to exit before installing (quit cleanup can take up to its 5 s cap)', () => {
    const wait = script.match(/timeout \/t (\d+) /);
    expect(wait).not.toBeNull();
    expect(Number(wait![1])).toBeGreaterThanOrEqual(8);
  });

  it('cleans up the installer and itself', () => {
    expect(script).toContain('del "C:\\Helm Data\\helm-update-3.12.0.exe"');
    expect(script).toContain('del "%~f0"');
  });

  it('uses CRLF line endings — cmd.exe parses .cmd files with them', () => {
    expect(script).not.toMatch(/(?<!\r)\n/);
  });
});


describe('pickInstallerAsset — prerelease installers', () => {
  it('matches a prerelease installer name but never its blockmap', () => {
    const assets = [
      { name: 'Helm-Setup-4.15.0-beta.1.exe.blockmap', browser_download_url: 'bm' },
      { name: 'Helm-Setup-4.15.0-beta.1.exe', browser_download_url: 'exe' },
    ];
    expect(pickInstallerAsset(assets)?.browser_download_url).toBe('exe');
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

  it('targets the list endpoint, 100 per page', () => {
    expect(RELEASES_LIST_API_URL).toBe('https://api.github.com/repos/PetePeter/helm/releases?per_page=100');
  });

  it('drops drafts', () => {
    const list = parseReleaseList([release('4.0.0'), release('4.1.0', { draft: true })], '4.0.0');
    expect(list.map(r => r.version)).toEqual(['4.0.0']);
  });

  it('keeps prereleases and marks them', () => {
    const list = parseReleaseList([release('4.1.0-beta.1', { prerelease: true }), release('4.0.0')], '4.0.0');
    expect(list.map(r => [r.version, r.prerelease])).toEqual([['4.1.0-beta.1', true], ['4.0.0', false]]);
  });

  it('sorts newest first whatever order GitHub returned', () => {
    const list = parseReleaseList([release('4.0.0'), release('4.2.0'), release('4.10.0'), release('4.1.0-beta.1', { prerelease: true })], '4.0.0');
    expect(list.map(r => r.version)).toEqual(['4.10.0', '4.2.0', '4.1.0-beta.1', '4.0.0']);
  });

  it('selects the Windows installer and ignores the APK', () => {
    const [item] = parseReleaseList([release('4.0.0')], '3.0.0');
    expect(item).toMatchObject({
      version: '4.0.0',
      tag: 'v4.0.0',
      hasInstaller: true,
      installerUrl: dl('v4.0.0', 'Helm-Setup-4.0.0.exe'),
      installerSize: 100,
      releaseUrl: 'https://github.com/PetePeter/helm/releases/tag/v4.0.0',
      publishedAt: '2026-12-01T10:00:00Z',
      notes: 'notes for 4.0.0',
    });
  });

  it('lists a release with no installer but marks it unselectable', () => {
    const [item] = parseReleaseList([release('4.0.0', { assets: [apkFor('4.0.0')] })], '3.0.0');
    expect(item).toMatchObject({ version: '4.0.0', hasInstaller: false, installerUrl: null });
  });

  it('refuses an installer whose URL is outside the Helm release downloads', () => {
    const evil = { name: 'Helm-Setup-4.0.0.exe', browser_download_url: 'https://evil.example.com/Helm-Setup-4.0.0.exe' };
    const [item] = parseReleaseList([release('4.0.0', { assets: [evil] })], '3.0.0');
    expect(item).toMatchObject({ hasInstaller: false, installerUrl: null });
  });

  it('flags the running version and relates every entry to it', () => {
    const list = parseReleaseList([release('4.2.0'), release('4.1.0'), release('4.0.0')], 'v4.1.0');
    expect(list.map(r => [r.version, r.relation, r.isCurrent])).toEqual([
      ['4.2.0', 'newer', false],
      ['4.1.0', 'current', true],
      ['4.0.0', 'older', false],
    ]);
  });

  it('skips entries it cannot version or that are not objects, and tolerates a non-array payload', () => {
    const list = parseReleaseList([null, 'x', { tag_name: 'nightly', assets: [] }, { assets: [] }, release('4.0.0')], '4.0.0');
    expect(list.map(r => r.version)).toEqual(['4.0.0']);
    expect(parseReleaseList({ message: 'rate limited' }, '4.0.0')).toEqual([]);
    expect(parseReleaseList(null, '4.0.0')).toEqual([]);
  });

  it('survives missing optional fields', () => {
    const [item] = parseReleaseList([{ tag_name: 'v4.0.0', assets: [] }], '3.0.0');
    expect(item).toMatchObject({ publishedAt: '', notes: '', releaseUrl: '', prerelease: false, hasInstaller: false });
  });

  it('bounds release notes so 100 releases cannot bloat the IPC payload', () => {
    const [item] = parseReleaseList([release('4.0.0', { body: 'x'.repeat(50_000) })], '3.0.0');
    expect(item.notes.length).toBeLessThan(10_000);
    expect(item.notes.endsWith('…')).toBe(true);
  });
});

describe('defaultReleaseVersion', () => {
  const item = (version: string, over: Record<string, unknown> = {}) => ({
    version, tag: `v${version}`, publishedAt: '', prerelease: false, releaseUrl: '', notes: '',
    installerUrl: 'u', hasInstaller: true, isCurrent: false, relation: 'older' as const, ...over,
  });

  it('is the newest stable release with an installer', () => {
    const list = [
      item('4.3.0-beta.1', { prerelease: true }),
      item('4.2.0', { hasInstaller: false, installerUrl: null }),
      item('4.1.0'),
      item('4.0.0'),
    ];
    expect(defaultReleaseVersion(list)).toBe('4.1.0');
  });

  it('falls back to null when nothing is installable', () => {
    expect(defaultReleaseVersion([item('4.0.0', { hasInstaller: false, installerUrl: null })])).toBeNull();
    expect(defaultReleaseVersion([])).toBeNull();
  });
});

describe('downgradeConfirmMessage', () => {
  it('names the target version and warns about newer settings', () => {
    expect(downgradeConfirmMessage('4.10.2')).toBe('Downgrade to v4.10.2? Settings written by newer versions may not be read.');
  });
});

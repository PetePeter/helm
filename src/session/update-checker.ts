/**
 * Self-update — pure decision logic for the launch-time GitHub check.
 *
 * The main process owns the network and the install; this module owns every
 * decision that is worth unit-testing: is the published release newer, which
 * release asset is the Windows installer, and what exactly does the detached
 * update script do. The repo is the same one the phone APK ships from
 * (src/mobile/apk-release.ts) — one public repo carries every artifact.
 */

import { APK_REPO } from '../mobile/apk-release.js';

/** `https://api.github.com/repos/PetePeter/helm/releases/latest` */
export const LATEST_RELEASE_API_URL = `https://api.github.com/repos/${APK_REPO}/releases/latest`;

/**
 * `https://api.github.com/repos/PetePeter/helm/releases?per_page=100` — the
 * first page of the list behind the version picker. 100 is GitHub's page cap
 * and the repo already has about as many releases, so ReleaseListCache follows
 * `Link: rel="next"` for the rest (src/session/release-list.ts).
 */
export const RELEASES_LIST_API_URL = `https://api.github.com/repos/${APK_REPO}/releases?per_page=100`;

/** The NSIS installer name (package.json nsis.artifactName). No spaces: GitHub rewrites them to dots on upload. */
const INSTALLER_ASSET_RE = /^Helm-Setup-[\d.]+\.exe$/i;

const DOWNLOAD_PATH_PREFIX = `/${APK_REPO}/releases/download/`;

/**
 * Only the Windows installer of one of our own releases is ever fetched and
 * run. The URL is PARSED, not prefix-matched: a `startsWith` check passes
 * `.../releases/download/../../../evil/x.exe` and its `%2e%2e` spelling, which
 * the HTTP client then resolves out of the repo. After normalisation the origin
 * must be exactly https://github.com (no port, no userinfo), the path must be
 * `/PetePeter/helm/releases/download/<tag>/<installer>`, and the file must
 * match the installer name — so the APK, blockmap and checksums are refused
 * too. No query or fragment: real asset URLs carry neither.
 */
export function isRepoDownloadUrl(url: string): boolean {
  if (typeof url !== 'string') return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.origin !== 'https://github.com') return false;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
  if (!parsed.pathname.startsWith(DOWNLOAD_PATH_PREFIX)) return false;
  const [tag, file, ...extra] = parsed.pathname.slice(DOWNLOAD_PATH_PREFIX.length).split('/');
  return extra.length === 0
    && /^v?\d+\.\d+\.\d+$/.test(tag ?? '')
    && INSTALLER_ASSET_RE.test(file ?? '');
}

/** A tag Helm can compare and install: plain X.Y.Z, which is all prepareDeploy.py writes. */
const RELEASE_VERSION_RE = /^\d+\.\d+\.\d+$/;

/** Release notes are shown in a collapsible; cap them so a hundred releases stay a small IPC payload. */
const MAX_NOTES_CHARS = 4000;

export interface ReleaseAsset {
  name: string;
  browser_download_url: string;
  size?: number;
}

export interface UpdateInfo {
  version: string;
  /** The release page, opened in the browser when the user wants details. */
  releaseUrl: string;
  installerUrl: string;
  installerSize?: number;
}

/**
 * Numeric comparison of dotted versions (`v` prefix tolerated, prerelease
 * suffixes ignored — prepareDeploy.py only ever writes plain `X.Y.Z` tags).
 * A non-numeric part counts as 0, so a junk tag can never compare as newer
 * (it used to yield NaN, and `NaN <= 0` is false).
 * Returns >0 when `a` is newer, 0 when equal, <0 when `b` is newer.
 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => v.trim().replace(/^v/i, '').split('-')[0].split('.').map(part => Number(part) || 0);
  const [pa, pb] = [parse(a), parse(b)];
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da - db;
  }
  return 0;
}

/**
 * Pick the x64 NSIS installer out of a release's assets. Everything else on
 * the release (APK, blockmap, checksums, the Mac build) must be ignored.
 */
export function pickInstallerAsset(assets: ReleaseAsset[]): ReleaseAsset | undefined {
  return assets.find(asset => typeof asset?.name === 'string' && INSTALLER_ASSET_RE.test(asset.name));
}

/** A minimal shape of the GitHub `releases/latest` response this code reads. */
interface GithubReleasePayload {
  tag_name?: unknown;
  html_url?: unknown;
  assets?: unknown;
}

/**
 * Decide whether a fetched `releases/latest` payload represents an update for
 * `currentVersion`. Returns null when the release is not newer, carries no
 * installer asset, or the payload is malformed — a failed check must never
 * look like "update available".
 */
export function parseLatestRelease(payload: unknown, currentVersion: string): UpdateInfo | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const release = payload as GithubReleasePayload;
  if (typeof release.tag_name !== 'string') return null;

  const version = release.tag_name.replace(/^v/i, '');
  if (compareVersions(version, currentVersion) <= 0) return null;

  if (!Array.isArray(release.assets)) return null;
  const installer = pickInstallerAsset(release.assets as ReleaseAsset[]);
  if (!installer || !isRepoDownloadUrl(installer.browser_download_url)) return null;

  return {
    version,
    releaseUrl: typeof release.html_url === 'string' ? release.html_url : '',
    installerUrl: installer.browser_download_url,
    installerSize: typeof installer.size === 'number' ? installer.size : undefined,
  };
}

/** How a listed release sits against the running version. */
export type ReleaseRelation = 'newer' | 'current' | 'older';

/** One row of the version picker. */
export interface ReleaseListItem {
  /** Bare version, no `v` (`4.14.5`). */
  version: string;
  tag: string;
  /** ISO timestamp, '' when GitHub did not say. */
  publishedAt: string;
  releaseUrl: string;
  /** Markdown source, length-capped. Rendered as plain text — it is untrusted. */
  notes: string;
  /** The release's Windows installer, already checked by isRepoDownloadUrl. */
  installerUrl: string;
  installerSize?: number;
  isCurrent: boolean;
  relation: ReleaseRelation;
}

interface GithubListedRelease extends GithubReleasePayload {
  draft?: unknown;
  prerelease?: unknown;
  published_at?: unknown;
  created_at?: unknown;
  body?: unknown;
}

/**
 * Turn the raw `/releases` array into picker rows, newest first. Only
 * releases Helm can actually install are listed: drafts and prereleases are
 * excluded, and so is any release without a Windows installer asset (an
 * APK-only or mac-only release is not a version to move to). Entries that are
 * not objects or whose tag is not a plain X.Y.Z version are skipped, and a
 * non-array payload (rate-limit error body, HTML from a captive portal)
 * yields an empty list.
 */
export function parseReleaseList(payload: unknown, currentVersion: string): ReleaseListItem[] {
  if (!Array.isArray(payload)) return [];
  const seen = new Set<string>();
  const items: ReleaseListItem[] = [];

  for (const entry of payload) {
    if (typeof entry !== 'object' || entry === null) continue;
    const release = entry as GithubListedRelease;
    if (release.draft === true || release.prerelease === true) continue;
    if (typeof release.tag_name !== 'string') continue;
    const version = release.tag_name.replace(/^v/i, '');
    if (!RELEASE_VERSION_RE.test(version) || seen.has(version)) continue;

    const installer = Array.isArray(release.assets) ? pickInstallerAsset(release.assets as ReleaseAsset[]) : undefined;
    // The same check install applies, so a listed row is always one install accepts.
    if (!installer || !isRepoDownloadUrl(installer.browser_download_url)) continue;
    seen.add(version);

    const compared = compareVersions(version, currentVersion);
    const relation: ReleaseRelation = compared > 0 ? 'newer' : compared < 0 ? 'older' : 'current';
    const body = typeof release.body === 'string' ? release.body : '';
    const publishedAt = typeof release.published_at === 'string' ? release.published_at
      : typeof release.created_at === 'string' ? release.created_at : '';

    items.push({
      version,
      tag: release.tag_name,
      publishedAt,
      releaseUrl: typeof release.html_url === 'string' ? release.html_url : '',
      notes: body.length > MAX_NOTES_CHARS ? `${body.slice(0, MAX_NOTES_CHARS).trimEnd()}…` : body,
      installerUrl: installer.browser_download_url,
      installerSize: typeof installer.size === 'number' ? installer.size : undefined,
      isCurrent: relation === 'current',
      relation,
    });
  }

  return items.sort((a, b) => compareVersions(b.version, a.version));
}

/**
 * The bare `X.Y.Z` of a version the renderer asks to install, or null for
 * anything else. This is the whole vocabulary `update:install` accepts: a
 * version name, never a URL or a path.
 */
export function normalizeReleaseVersion(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const bare = input.replace(/^v/i, '');
  return RELEASE_VERSION_RE.test(bare) ? bare : null;
}

/** What the picker preselects: the newest listed release (every listed release is installable). */
export function defaultReleaseVersion(items: ReleaseListItem[]): string | null {
  return items[0]?.version ?? null;
}

/** The confirm shown before installing a version older than the running one. */
export function downgradeConfirmMessage(version: string): string {
  return `Downgrade to v${version}? Settings written by newer versions may not be read.`;
}

/**
 * The .cmd the update flow leaves behind, detached. Sequence:
 * wait for the app to fully exit (before-quit cleanup can take up to its
 * 5 s cap, plus quit itself), wait for the silent NSIS install to FINISH,
 * relaunch the same exe path, then delete the installer and itself.
 *
 * `start /wait` is load-bearing: NSIS installers are GUI-subsystem
 * executables, so a bare `"installer" /S` returns control to cmd.exe
 * immediately and the relaunch would race a half-written install.
 * `/S` installs over the previous directory the installer remembers in the
 * registry. If the app is somehow still alive when the installer starts,
 * the silent electron-builder NSIS installer kills it — the initial wait is
 * the polite path, not the only one.
 */
export function buildUpdateScript(installerPath: string, appExePath: string): string {
  return [
    '@echo off',
    'rem Written by Helm self-update. Do not edit while an update is in flight.',
    `timeout /t 8 /nobreak >nul`,
    `start /wait "" "${installerPath}" /S`,
    `timeout /t 2 /nobreak >nul`,
    `start "" "${appExePath}"`,
    `del "${installerPath}"`,
    'del "%~f0"',
  ].join('\r\n');
}

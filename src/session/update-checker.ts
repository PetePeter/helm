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
 * full list behind the version picker. 100 is GitHub's page cap; Helm has far
 * fewer releases than that, so one request is the whole history.
 */
export const RELEASES_LIST_API_URL = `https://api.github.com/repos/${APK_REPO}/releases?per_page=100`;

/** Only installer URLs from our own release downloads are ever fetched. */
export function isRepoDownloadUrl(url: string): boolean {
  return typeof url === 'string' && url.startsWith(`https://github.com/${APK_REPO}/releases/download/`);
}

/** The NSIS installer name (package.json nsis.artifactName). No spaces: GitHub rewrites them to dots on upload. */
const INSTALLER_ASSET_RE = /^Helm-Setup-[\d.]+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?\.exe$/i;

/** A tag Helm can compare and install: X.Y.Z with an optional prerelease suffix. */
const RELEASE_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$/;

/** Release notes are shown in a collapsible; cap them so 100 releases stay a small IPC payload. */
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
 * Semver-style comparison of Helm versions (`v` prefix and `+build` tolerated).
 * The numeric core decides first; on a tie a prerelease sorts BEFORE its own
 * release (`4.15.0-beta.1 < 4.15.0`) and prerelease identifiers compare per
 * semver (numeric < alphabetic, numbers numerically). Unparseable parts count
 * as 0 so a junk tag can never compare as "newer".
 * Returns >0 when `a` is newer, 0 when equal, <0 when `b` is newer.
 */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  const len = Math.max(pa.core.length, pb.core.length);
  for (let i = 0; i < len; i++) {
    const da = pa.core[i] ?? 0;
    const db = pb.core[i] ?? 0;
    if (da !== db) return da - db;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const preLen = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < preLen; i++) {
    const ia = pa.pre[i];
    const ib = pb.pre[i];
    if (ia === undefined) return -1; // fewer identifiers = lower precedence
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    const na = /^\d+$/.test(ia);
    const nb = /^\d+$/.test(ib);
    if (na && nb) return Number(ia) - Number(ib);
    if (na) return -1;
    if (nb) return 1;
    return ia < ib ? -1 : 1;
  }
  return 0;
}

function parseVersion(version: string): { core: number[]; pre: string[] } {
  const bare = version.trim().replace(/^v/i, '').split('+')[0];
  const dash = bare.indexOf('-');
  const core = (dash === -1 ? bare : bare.slice(0, dash)).split('.').map(part => Number(part) || 0);
  const pre = dash === -1 ? [] : bare.slice(dash + 1).split('.');
  return { core, pre };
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
  if (!installer) return null;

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
  /** Bare version, no `v` (`4.14.5`, `4.15.0-beta.1`). */
  version: string;
  tag: string;
  /** ISO timestamp, '' when GitHub did not say. */
  publishedAt: string;
  prerelease: boolean;
  releaseUrl: string;
  /** Markdown source, length-capped. Rendered as plain text — it is untrusted. */
  notes: string;
  /** Null when the release carries no Windows installer; such a row is not selectable. */
  installerUrl: string | null;
  installerSize?: number;
  hasInstaller: boolean;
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
 * Turn the raw `/releases` array into picker rows, newest first. Drafts are
 * dropped (GitHub only shows them to push-access tokens, and they have no
 * public assets); prereleases stay, marked. Entries that are not objects or
 * whose tag is not a comparable version are skipped, and a non-array payload
 * (rate-limit error body, HTML from a captive portal) yields an empty list.
 */
export function parseReleaseList(payload: unknown, currentVersion: string): ReleaseListItem[] {
  if (!Array.isArray(payload)) return [];
  const seen = new Set<string>();
  const items: ReleaseListItem[] = [];

  for (const entry of payload) {
    if (typeof entry !== 'object' || entry === null) continue;
    const release = entry as GithubListedRelease;
    if (release.draft === true) continue;
    if (typeof release.tag_name !== 'string') continue;
    const version = release.tag_name.replace(/^v/i, '');
    if (!RELEASE_VERSION_RE.test(version) || seen.has(version)) continue;
    seen.add(version);

    const picked = Array.isArray(release.assets) ? pickInstallerAsset(release.assets as ReleaseAsset[]) : undefined;
    // Mirror the install-time check so a row is only selectable if install would accept it.
    const installer = picked && isRepoDownloadUrl(picked.browser_download_url) ? picked : undefined;

    const compared = compareVersions(version, currentVersion);
    const relation: ReleaseRelation = compared > 0 ? 'newer' : compared < 0 ? 'older' : 'current';
    const body = typeof release.body === 'string' ? release.body : '';
    const publishedAt = typeof release.published_at === 'string' ? release.published_at
      : typeof release.created_at === 'string' ? release.created_at : '';

    items.push({
      version,
      tag: release.tag_name,
      publishedAt,
      prerelease: release.prerelease === true,
      releaseUrl: typeof release.html_url === 'string' ? release.html_url : '',
      notes: body.length > MAX_NOTES_CHARS ? `${body.slice(0, MAX_NOTES_CHARS).trimEnd()}…` : body,
      installerUrl: installer ? installer.browser_download_url : null,
      installerSize: installer && typeof installer.size === 'number' ? installer.size : undefined,
      hasInstaller: installer !== undefined,
      isCurrent: relation === 'current',
      relation,
    });
  }

  return items.sort((a, b) => compareVersions(b.version, a.version));
}

/** What the picker preselects: the newest stable release that can actually be installed. */
export function defaultReleaseVersion(items: ReleaseListItem[]): string | null {
  return items.find(item => !item.prerelease && item.hasInstaller)?.version ?? null;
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

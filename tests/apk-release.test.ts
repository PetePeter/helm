/**
 * The Android APK's download address, as Settings -> Mobile shows it.
 *
 * The value under test is not string formatting — it is that the URL points at
 * the tag of the Helm that is RUNNING. A `latest` URL looks identical in the UI
 * and hands the user an APK from a different release, which protocol-version
 * negotiation would then refuse. That failure is invisible from here, so it is
 * pinned by a test instead.
 */
import { describe, it, expect } from 'vitest';
import {
  apkReleaseUrl,
} from '../src/mobile/apk-release.js';

describe('apk-release URL derivation', () => {
  it.each(['', '  ', 'latest', '2.7', 'v2.7.3', '2.7.3 ; rm -rf /'])(
    'refuses the unusable version %p instead of composing a broken URL',
    (version) => {
      // A half-formed URL behind a QR code is unreadable as a fault: the user
      // sees a code, scans it, and gets a 404 with nothing to report.
      expect(() => apkReleaseUrl(version)).toThrow(/version/i);
    },
  );
});


import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import {
  PRELOAD_API_DOMAINS,
} from '../src/electron/preload-api-contract';
import { preloadDomainBuilders } from '../src/electron/preload/domain-builders';

function extractPreloadMethodImplementations(): string[] {
  const preloadPath = path.resolve(__dirname, '../src/electron/preload/domain-api.ts');
  const source = fs.readFileSync(preloadPath, 'utf8');
  const match = source.match(/export const PRELOAD_METHOD_IMPLEMENTATIONS = \{([\s\S]*?)\n\} as const;/);

  if (!match) {
    throw new Error('Unable to find PRELOAD_METHOD_IMPLEMENTATIONS object in preload/domain-api.ts');
  }

  return Array.from(match[1].matchAll(/^  ([A-Za-z_$][\w$]*):/gm), ([, method]) => method).sort();
}

describe('preload API boundary contract', () => {
  it('maps every preload method implementation to one target domain', () => {
    const currentMethods = extractPreloadMethodImplementations();
    const mappedEntries = Object.entries(PRELOAD_API_DOMAINS).flatMap(([domain, methods]) =>
      methods.map((method) => ({ domain, method })),
    );
    const mappedMethods = mappedEntries.map(({ method }) => method).sort();
    const duplicateMethods = mappedMethods.filter((method, index) => mappedMethods.indexOf(method) !== index);

    expect(duplicateMethods).toEqual([]);
    expect(mappedMethods).toEqual(currentMethods);
  });

  it('has a preload domain builder for every target domain', () => {
    expect(Object.keys(preloadDomainBuilders).sort()).toEqual(Object.keys(PRELOAD_API_DOMAINS).sort());
  });
});

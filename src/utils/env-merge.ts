/**
 * Merge environment layers, later layers winning.
 *
 * Windows environment names ignore case, but a spread object does not: `{ Path, PATH }` would hand
 * a child both spellings and leave the winner to chance. There, a later layer replaces any earlier
 * spelling of its names. Elsewhere `Path` and `PATH` are two variables and stay two.
 */
export function mergeEnv(
  layers: ReadonlyArray<Record<string, string | undefined> | undefined>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const merged: Record<string, string> = {};
  const spelling = new Map<string, string>();
  for (const layer of layers) {
    for (const [name, value] of Object.entries(layer ?? {})) {
      if (value === undefined) continue;
      if (platform === 'win32') {
        const key = name.toUpperCase();
        const earlier = spelling.get(key);
        if (earlier !== undefined && earlier !== name) delete merged[earlier];
        spelling.set(key, name);
      }
      merged[name] = value;
    }
  }
  return merged;
}

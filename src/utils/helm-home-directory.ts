/** Resolve the configured home override used by both legacy migration and backup discovery. */
export function resolveConfiguredHomeDirectory(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.HOME || env.USERPROFILE || undefined;
}

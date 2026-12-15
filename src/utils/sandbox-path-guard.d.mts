export const HELM_DIR_NAME: string;
export function realAppDataBase(platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv): string;
export function canonicalizeWindowsPath(input: string, localNames?: string[]): string;
export function resolveThroughLinks(target: string): string;
export function canonicalPath(target: string, platform?: NodeJS.Platform): string;
export function isPathInside(root: string, candidate: string, caseInsensitive?: boolean): boolean;
export function pathsOverlap(a: string, b: string): boolean;
export function assertSafeSandboxDir(dir: string, realBase: string): void;
export function assertSafeAllowDir(dir: string, realBase: string): void;

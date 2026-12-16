/** The document title with the sandbox prefix, added once: idempotent, so re-applying on every title change is safe. */
export function withSandboxPrefix(title: string, prefix: string): string {
  return title.startsWith(prefix) ? title : `${prefix} ${title}`;
}

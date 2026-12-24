/**
 * Listeners on one profile's managers, held for as long as the profile exists.
 *
 * Bound per runtime, not once at start: profiles are added and removed while Helm runs, and a
 * profile's phones only hear of their own profile. add() is idempotent and remove() safe for an id
 * that was never added, so the profile rollback path may call either.
 */
export abstract class ProfileBindings<Runtime extends { userProfileId: string }> {
  private readonly unbind = new Map<string, () => void>();

  /** Attach this profile's listeners; the returned function detaches them. */
  protected abstract bind(runtime: Runtime): () => void;

  add(runtime: Runtime): void {
    if (this.unbind.has(runtime.userProfileId)) return;
    this.unbind.set(runtime.userProfileId, this.bind(runtime));
  }

  remove(userProfileId: string): void {
    this.unbind.get(userProfileId)?.();
    this.unbind.delete(userProfileId);
  }

  dispose(): void {
    for (const id of [...this.unbind.keys()]) this.remove(id);
  }
}

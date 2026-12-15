/**
 * Keeps a terminal's answers to REPLAYED queries out of the live CLI.
 *
 * When a terminal is rebuilt from a replay (a session moving to or from a grid),
 * the replay still contains the queries the CLI asked long ago (cursor position,
 * device attributes, colour). A real xterm answers each one through `onData`,
 * and those answers would be typed into the CLI as if they were input. So `onData`
 * is dropped for as long as a replay write is draining; live output written after
 * it is answered as normal.
 */

export interface ReplayGate {
  /** Wrap the `onData` sink so nothing reaches it while a replay drains. */
  guard(sink: (data: string) => void): (data: string) => void;
  /**
   * Run a replay write. `write` must call its `done` once xterm has parsed the
   * data (xterm's write callback); the gate stays closed until then.
   */
  replay(write: (data: string, done: () => void) => void, data: string, done?: () => void): void;
}

export function createReplayGate(): ReplayGate {
  let draining = 0;
  return {
    guard: (sink) => (data) => { if (draining === 0) sink(data); },
    replay: (write, data, done) => {
      draining++;
      write(data, () => {
        draining--;
        done?.();
      });
    },
  };
}

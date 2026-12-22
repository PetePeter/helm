export interface RuntimeStartupWindow {
  waitForStartupWindow(): Promise<void>;
}

export async function startRuntimeAfterGate<T extends RuntimeStartupWindow>(
  loadRuntime: () => Promise<T>,
  signal: AbortSignal,
  closeGate: () => void,
): Promise<T> {
  throwIfAborted(signal);
  const runtime = await loadRuntime();
  await waitForRuntimeWindow(runtime.waitForStartupWindow(), signal);
  throwIfAborted(signal);
  closeGate();
  return runtime;
}

export class StartupGateCloseController {
  private closeAllowed = false;
  private closeTask: Promise<void> | undefined;

  constructor(
    private readonly cancelStartup: () => void,
    private readonly waitForStartupToStop: () => Promise<void>,
    private readonly quitApp: () => void,
  ) {}

  allowClose(): void {
    this.closeAllowed = true;
  }

  handleWindowClose(event: { preventDefault(): void }): Promise<void> | undefined {
    if (this.closeAllowed) return undefined;
    event.preventDefault();
    if (this.closeTask) return this.closeTask;

    this.cancelStartup();
    this.closeTask = this.waitForStartupToStop()
      .catch(() => undefined)
      .then(() => {
        this.closeAllowed = true;
        this.quitApp();
      });
    return this.closeTask;
  }
}

function waitForRuntimeWindow(runtimeReady: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(startupCancelled());
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener('abort', onAbort);
      reject(startupCancelled());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    runtimeReady.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw startupCancelled();
}

function startupCancelled(): Error {
  const error = new Error('Helm startup was cancelled');
  error.name = 'AbortError';
  return error;
}

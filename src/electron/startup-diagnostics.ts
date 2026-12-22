export type StartupDiagnosticLevel = 'warn' | 'error';

export interface StartupDiagnostic {
  level: StartupDiagnosticLevel;
  message: string;
}

export interface StartupDiagnosticLogger {
  warn(message: string): void;
  error(message: string): void;
}

export class StartupDiagnosticBuffer {
  private readonly messages: StartupDiagnostic[] = [];

  push(level: StartupDiagnosticLevel, message: string): void {
    this.messages.push({ level, message });
  }

  drain(): StartupDiagnostic[] {
    return this.messages.splice(0);
  }
}

export function writeStartupDiagnostics(
  messages: readonly StartupDiagnostic[],
  logger: StartupDiagnosticLogger,
): void {
  for (const message of messages) logger[message.level](message.message);
}

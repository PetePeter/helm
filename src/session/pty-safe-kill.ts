/**
 * Keeps node-pty 1.1.0 from ending a process that is not ours when a terminal closes (Windows).
 *
 * Its kill() closes the console and also ends, by bare pid, what a helper lists on that console. A normal
 * shell is gone before the helper looks, so no list comes and 5 s later node-pty kills the shell's old pid,
 * which Windows may have given to another process by then.
 */
import { logger } from '../utils/logger.js';

/** The part of node-pty's private WindowsPtyAgent this relies on. */
interface ConsoleAgent {
  readonly innerPid: number;
  /** Undefined until the shell's exit is reported. */
  readonly exitCode: number | undefined;
  _getConsoleProcessList(): Promise<number[]>;
}

let warned = false;

function isConsoleAgent(agent: unknown): agent is ConsoleAgent {
  return typeof agent === 'object' && agent !== null && 'exitCode' in agent
    && typeof (agent as ConsoleAgent).innerPid === 'number'
    && typeof (agent as ConsoleAgent)._getConsoleProcessList === 'function';
}

/**
 * Use node-pty's list only while the shell's exit is unreported. node-pty holds the shell's handle while it
 * runs, so its pid, and the console found through it, are ours. Not airtight: the handle closes just before the
 * exit is queued, and a listed process can end before the kill. That leaves a few ms for a reused pid, not 5 s.
 * Without a list the closed console still ends its processes; one that ignores the close takes Windows about 5 s.
 */
export function guardPidKill(pty: object): void {
  if (process.platform !== 'win32') return;
  const agent = (pty as { _agent?: unknown })._agent;
  if (!isConsoleAgent(agent)) {
    if (!warned) logger.warn('[PTY] node-pty has changed inside: closing a terminal may end an unrelated process 5 s later');
    warned = true;
    return;
  }
  const list = agent._getConsoleProcessList.bind(agent);
  agent._getConsoleProcessList = async () => {
    try {
      const pids = await list();
      // Lets an exit that is already queued be reported first.
      await new Promise(resolve => setImmediate(resolve));
      return agent.exitCode === undefined && pids.includes(agent.innerPid) ? pids : [];
    } catch (error) {
      logger.warn(`[PTY] No process list for the console of shell ${agent.innerPid}: ${error}`);
      return [];
    }
  };
}

import { spawn } from 'node:child_process';

/**
 * A live process whose cwd is `dir`: Windows will not delete the directory until it exits.
 * The hold begins only when the process runs, so await `held` where the next step is a delete.
 */
export function holdDir(dir: string): { held: Promise<void>; release(): Promise<void> } {
  const child = spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] });
  const held = new Promise<void>((done, fail) => { child.stdout.once('data', () => done()); child.once('error', fail); });
  return { held, release: () => new Promise(done => { if (child.exitCode !== null || child.signalCode !== null) return done(); child.once('exit', () => done()); child.kill(); }) };
}

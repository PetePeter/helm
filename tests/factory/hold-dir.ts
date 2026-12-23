import { spawn } from 'node:child_process';

/** A live process whose cwd is `dir`: Windows will not delete the directory until it exits. */
export function holdDir(dir: string): { release(): Promise<void> } {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: dir, stdio: 'ignore' });
  return { release: () => new Promise(done => { if (child.exitCode !== null || child.signalCode !== null) return done(); child.once('exit', () => done()); child.kill(); }) };
}

/**
 * Does node-pty crash its process when several terminals end at the same moment? (Windows)
 *
 *   node scripts/pty-exit-stress.mjs --pty <folder of a node-pty copy> [--seconds 60] [--modes exit,close,end] [--sizes 2,8]
 *
 * This process only counts. The terminals live in child processes, one at a time, so a native crash is a
 * child's exit code. The seconds are shared out evenly over the mode and size pairs.
 *   exit   "exit" is typed into every shell: CLIs that end together by themselves
 *   close  kill() on every terminal in one tick: Helm closes several sessions
 *   end    the shells are terminated in one tick: the closest together, an upper bound
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { writeSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** A child is replaced after this many rounds: a terminal that ends by itself leaves a worker and a console behind. */
const ROUNDS_PER_CHILD = 10;
const ROUND_LIMIT_MS = 8_000;
const STUCK = 42;
const SETUP_FAILED = 43;

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? fallback : process.argv[at + 1];
};
const sleep = ms => new Promise(done => setTimeout(done, ms));
const say = text => writeSync(1, `${text}\n`);

async function until(done, what) {
  const end = Date.now() + ROUND_LIMIT_MS;
  while (!done()) {
    if (Date.now() > end) {
      say(`stuck ${what()}`);
      process.exit(STUCK);
    }
    await sleep(2);
  }
}

async function child() {
  const pty = createRequire(import.meta.url)(resolve(arg('pty')));
  const size = Number(arg('size'));
  const mode = arg('mode');
  const end = Date.now() + Number(arg('ms'));
  for (let round = 0; round < ROUNDS_PER_CHILD && Date.now() < end; round++) {
    const terminals = Array.from({ length: size }, () => {
      const terminal = pty.spawn('cmd.exe', ['/d', '/q'], { cols: 80, rows: 24 });
      const agent = terminal._agent;
      if (typeof agent?._getConsoleProcessList !== 'function') {
        say('node-pty has changed inside: its kill by bare pid cannot be switched off');
        process.exit(SETUP_FAILED);
      }
      // kill() would end these pids up to 5 s later, when Windows may have given them to a stranger's process.
      agent._getConsoleProcessList = async () => [];
      const state = { terminal, agent, ready: false };
      terminal.onData(() => { state.ready = true; });
      return state;
    });
    await until(() => terminals.every(t => t.ready), () => `starting, ${terminals.filter(t => !t.ready).length} of ${size} silent`);
    await sleep(30);
    say('armed');
    if (mode === 'exit') for (const t of terminals) t.terminal.write('exit\r');
    if (mode === 'close') for (const t of terminals) t.terminal.kill();
    // Our own shells, still running: node-pty holds their handles, so the pids are theirs.
    if (mode === 'end') for (const t of terminals) if (t.agent.exitCode === undefined) process.kill(t.agent.innerPid);
    await until(() => terminals.every(t => t.agent.exitCode !== undefined),
      () => `ending, ${terminals.filter(t => t.agent.exitCode === undefined).length} of ${size} without an exit`);
    say('ended');
  }
  // A crash after this line is the shutdown's, not the race's. Late exit callbacks are all in by now.
  say('finished');
  process.exit(0);
}

function runChild(mode, size, ms) {
  return new Promise(done => {
    const started = spawn(process.execPath, [fileURLToPath(import.meta.url), '--child',
      '--pty', arg('pty'), '--mode', mode, '--size', String(size), '--ms', String(ms)], { windowsHide: true });
    let out = '';
    let err = '';
    started.stdout.on('data', data => { out += data; });
    started.stderr.on('data', data => { err += data; });
    started.on('close', (code, signal) => {
      const count = word => out.split(/\r?\n/).filter(line => line === word).length;
      done({
        armed: count('armed'), ended: count('ended'), finished: count('finished') > 0,
        code: signal ?? (code > 255 ? `0x${code.toString(16)}` : code),
        note: [/^(stuck|node-pty has).*$/m.exec(out)?.[0], err.trim().slice(0, 300)].filter(Boolean).join(' | '),
      });
    });
  });
}

async function main() {
  const modes = arg('modes', 'exit,close,end').split(',');
  const sizes = arg('sizes', '2,8').split(',').map(Number);
  const share = Number(arg('seconds', '60')) * 1000 / (modes.length * sizes.length);
  const rows = [];
  for (const mode of modes) for (const size of sizes) {
    const row = { mode, size, rounds: 0, terminals: 0, crashes: 0, stuck: 0, shutdownCrashes: 0 };
    rows.push(row);
    const end = Date.now() + share;
    while (Date.now() < end) {
      const run = await runChild(mode, size, end - Date.now());
      row.rounds += run.armed;
      row.terminals += run.armed * size;
      if (run.code === SETUP_FAILED || (run.armed === 0 && !run.finished && run.code !== STUCK)) {
        throw new Error(`The child did not get to its first round: ${run.code} ${run.note}`);
      }
      if (run.code === 0) continue;
      if (run.code === STUCK) row.stuck++;
      else if (run.finished) row.shutdownCrashes++;
      else row.crashes++;
      console.log(`${mode} x${size}: child ended with ${run.code} in round ${run.armed} (${run.ended} complete) ${run.note}`);
    }
  }
  console.table(rows);
  process.exitCode = rows.some(row => row.crashes + row.stuck > 0) ? 1 : 0;
}

if (process.argv.includes('--child')) await child();
else await main();

import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

// Commands that go on while the model does other things, such as a server that is being tested.
const RUNNING = 5; // for each person
const KEEP = 10; // that have ended, for each person
const OUTPUT = 100_000; // characters kept of each command
const PART = 15_000; // characters the model gets at a time
const jobs = new Map(); // number -> job
let next = 1;

const of = (userId) => [...jobs.values()].filter((j) => j.userId === userId);
function mine(number, userId) {
  const job = jobs.get(Number(number));
  if (job?.userId !== userId) throw new Error('There is no command with that number. Use list_commands to see them.');
  return job;
}
const state = (j) => (!j.ended ? 'still running' : j.stopped ? 'stopped' : `ended with code ${j.code}`);
const unread = (j) => j.out.slice(Math.max(0, j.out.length - (j.total - j.read)));

// `shell` gives what spawn needs to run a script, and `stopTree` stops a program with all it started. Both are in tools.js.
export function makeJobs(shell, stopTree) {
  async function read(job, { words, seconds }, signal) {
    const wanted = String(words ?? '').toLowerCase();
    const wait = Number(seconds) || (wanted ? 30 : 0);
    const enough = () => job.ended || (wanted ? unread(job).toLowerCase().includes(wanted) : job.total > job.read);
    for (const end = Date.now() + Math.min(wait, 60) * 1000; !enough() && Date.now() < end;) await sleep(100, null, { signal });
    const fresh = unread(job);
    const lost = job.total - job.read > Math.min(fresh.length, PART);
    const missing = wanted && !fresh.toLowerCase().includes(wanted) ? ' The words did not appear.' : '';
    job.read = job.total;
    return `Command ${job.number} ${state(job)}.${missing}\n${lost ? '(Earlier output is left out.)\n' : ''}${fresh.slice(-PART).trim() || 'No new output.'}`;
  }

  return {
    async start({ command }, signal, { userId }) {
      if (typeof command !== 'string' || !command.trim()) throw new Error('The command is missing.');
      if (of(userId).filter((j) => !j.ended).length >= RUNNING) throw new Error(`${RUNNING} commands are running already. Stop one with stop_command first.`);
      // Programs also write normal messages where errors go, and that must not stop them.
      const [program, args, options] = shell("$ErrorActionPreference='Continue'; & ([scriptblock]::Create($v.command)) 2>&1 | ForEach-Object { if($_ -is [Management.Automation.ErrorRecord]){\"$_\"}else{$_} } | Out-String -Stream; exit $LASTEXITCODE", { command });
      const proc = spawn(program, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
      const job = { number: next++, userId, command, proc, out: '', total: 0, read: 0, ended: false, stopped: false, code: null };
      jobs.set(job.number, job);
      const add = (text) => { job.out = (job.out + text).slice(-OUTPUT); job.total += text.length; };
      const end = () => {
        job.ended = true;
        for (const old of of(userId).filter((j) => j.ended).slice(0, -KEEP)) jobs.delete(old.number);
      };
      for (const pipe of [proc.stdout, proc.stderr]) pipe.setEncoding('utf8').on('data', add);
      proc.on('error', (e) => { add(e.message); end(); });
      proc.on('exit', (code) => { job.code = code; setTimeout(end, 500).unref(); }); // a program it left behind can hold the output open
      proc.on('close', end);
      return read(job, { seconds: 2 }, signal);
    },
    read: (a, signal, { userId }) => read(mine(a.number, userId), a, signal),
    async stop({ number }, signal, { userId }) {
      const job = mine(number, userId);
      if (job.ended) return `Command ${job.number} had already ended.`;
      job.stopped = true;
      stopTree(job.proc);
      for (let i = 0; i < 100 && !job.ended; i++) await sleep(100, null, { signal });
      if (!job.ended) { job.stopped = false; throw new Error('The command could not be stopped.'); }
      return `Command ${job.number} is stopped.`;
    },
    list: (a, signal, { userId }) => of(userId).map((j) => `${j.number}. ${state(j)}: ${j.command.slice(0, 200)}`).join('\n') || 'No commands were started.',
  };
}

// Nothing can be waited for here, and stopping only the shell would leave what it started.
process.on('exit', () => {
  for (const { proc, ended } of jobs.values()) {
    if (ended) continue;
    if (process.platform === 'win32') spawnSync(join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/T', '/F', '/PID', String(proc.pid)], { windowsHide: true, timeout: 5000 });
    else proc.kill();
  }
});

#!/usr/bin/env node
// One look at the run's background work. The orchestrator runs it every 15 minutes (reference/watchdog.md).
//
//   node watchdog.mjs start <ledger> [--tasks <dir>]   begin, or begin again after a resume: keeps what earlier looks
//       saw, so an agent that died before it is still listed; kills nothing
//   node watchdog.mjs status <ledger> [--tasks <dir>]  what is alive right now; kills and saves nothing
//   node watchdog.mjs dismiss <ledger> <agent id>      never list that agent again (it is gone)
//   node watchdog.mjs stop-hook                        Stop hook of dev-build and dev-review (input on stdin): blocks
//       the turn of the session whose run is open and has no watchdog job
//   node watchdog.mjs tick  <ledger> [--tasks <dir>]   compare with the last look, kill hung shells, report
//   node watchdog.mjs check <ledger> <agent id> [--tasks <dir>]   the last look before an agent is killed: prints
//       `<id>: WORKING|WAITING|FINISHED|IDLE|UNKNOWN`; kills and saves nothing
//
// <dir> is the folder where the harness keeps `<id>.output` per task: a shell's output (b…) or a link to a subagent's
// transcript (a…). Left out, it is found from this command's own output file, so do not pipe or redirect the command.
//
// A shell is hung when neither its output nor any file its processes hold open (a redirected log) changed since the
// last look. Not hung: one waiting for the machine lock, or a bare wait loop (only shells and sleep) while another shell
// still works. An agent is idle when its transcript did not change, it does not wait for a live shell, a detached
// job's growing log, or an agent that works or waits itself (its transcript names the id or the log), and its last message is not a final reply (`LEDGER:` line). Agents are only reported, never killed here.
// An agent is finished as soon as its turn ended with its final reply, however fresh its transcript is. An agent that
// another agent spawned owes no `LEDGER:` line: its reply went to that agent, so the end of its turn is enough.
// A run is STALLED when its ledger is not at `Phase done` and no shell runs and no agent works or waits.
// Every start and tick also appends the pod's memory: the output of `shared-scripts/mem-guard.sh tick` (used, max, peak and
// the top processes), or one line saying why there is none. MEM_GUARD overrides the guard's path.
// Exit: 0 ok, 2 bad arguments, 3 no tasks folder.
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIN_MS = Number(process.env.WATCHDOG_MIN_SECONDS ?? 600) * 1000; // a second look sooner than this kills nothing
const GRACE_MS = Number(process.env.WATCHDOG_GRACE_MS ?? 5000); // between SIGTERM and SIGKILL
const now = Date.now();

const fail = (code, message) => {
  console.error(`watchdog: ${message}`);
  process.exit(code);
};
const attempt = (fn, fallback) => {
  try {
    return fn();
  } catch {
    return fallback;
  }
};

// The value of the ledger's `## Now` phase line, '' when there is none.
const phaseOf = (path) => /^## Now\n(.*)$/m.exec(attempt(() => readFileSync(path, 'utf8'), ''))?.[1] ?? '';
const isOpen = (path) => phaseOf(path) !== '' && phaseOf(path) !== 'Phase done';
const here = dirname(realpathSync(fileURLToPath(import.meta.url)));

// --- Stop hook. It runs in every turn of a session that used one of the two skills, so any doubt lets the turn end. ---
if (process.argv[2] === 'stop-hook') {
  const input = attempt(() => JSON.parse(readFileSync(0, 'utf8')), null);
  const session = input?.session_id;
  if (input?.stop_hook_active === true || !/^[A-Za-z0-9_-]+$/.test(session ?? '')) process.exit(0);
  const watched = [...(input.session_crons ?? []), ...(input.background_tasks ?? [])];
  if (watched.some((job) => JSON.stringify(job).includes('watchdog'))) process.exit(0);
  const git = spawnSync('git', ['-C', here, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
    encoding: 'utf8',
  });
  const runs = process.env.DEV_RUN_STATE_DIR || (git.status === 0 ? join(git.stdout.trim(), 'dev-build', 'runs') : '');
  for (const repo of attempt(() => readdirSync(runs), [])) {
    for (const name of attempt(() => readdirSync(join(runs, repo)), [])) {
      if (!name.endsWith('.watchdog.json')) continue;
      const path = join(runs, repo, name.slice(0, -'.watchdog.json'.length));
      const state = attempt(() => JSON.parse(readFileSync(join(runs, repo, name), 'utf8')), null);
      // The tasks folder of a run holds its session id.
      if (!state?.tasks?.split('/').includes(session) || !isOpen(path)) continue;
      const reason =
        `The run of ${path} is not finished and has no watchdog job. Do not end the turn yet: start the watchdog ` +
        '(.agent/skills/dev-build/reference/watchdog.md, "Start") and go on with the ledger\'s next step. If the run ' +
        'really ends here (done, or blocked on a question the Advisor passed to a human), follow that end of the skill, ' +
        'which sets the ledger to `Phase done`. Never declare needs_input only to get past this.';
      console.log(JSON.stringify({ decision: 'block', reason }));
      process.exit(0);
    }
  }
  process.exit(0);
}

const [mode, ledger, ...rest] = process.argv.slice(2);
const needsId = mode === 'check' || mode === 'dismiss';
const checkId = needsId ? rest.shift() : undefined;
const [flag, tasksArg] = rest;
if (
  !['start', 'tick', 'check', 'status', 'dismiss'].includes(mode) ||
  !ledger ||
  (needsId && !/^[A-Za-z0-9_-]+$/.test(checkId ?? '')) ||
  (checkId ?? '').startsWith('--') ||
  (flag && (flag !== '--tasks' || !tasksArg))
)
  fail(
    2,
    'usage: watchdog.mjs <start|tick|status> <ledger> | <check|dismiss> <ledger> <agent id>, then [--tasks <dir>]',
  );

const stateFile = `${ledger}.watchdog.json`;
const saved = attempt(() => JSON.parse(readFileSync(stateFile, 'utf8')), null);
if (mode === 'dismiss') {
  const state = saved ?? { startedAt: now, ticks: 0, shells: {}, agents: {}, logs: {} };
  state.dismissed = [...new Set([...(state.dismissed ?? []), checkId])];
  writeFileSync(stateFile, JSON.stringify(state));
  console.log(`${checkId}: dismissed`);
  process.exit(0);
}

// --- Processes and their open files: /proc on Linux (a runner pod may have no lsof), ps and lsof elsewhere. ---
const linux = existsSync('/proc/self/fd');
const procs = new Map(); // pid -> { ppid, cmd, files: Map(fd -> path) }
if (linux) {
  for (const name of readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
    const stat = attempt(() => readFileSync(`/proc/${name}/stat`, 'utf8'), null);
    if (!stat) continue;
    const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    const cmd = attempt(() => readFileSync(`/proc/${name}/cmdline`, 'utf8').replaceAll('\0', ' ').trim(), '');
    const files = new Map();
    for (const fd of attempt(() => readdirSync(`/proc/${name}/fd`), []))
      attempt(() => files.set(fd, readlinkSync(`/proc/${name}/fd/${fd}`)));
    procs.set(Number(name), { ppid, cmd, files });
  }
} else {
  const ps = spawnSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 1 << 28 });
  for (const line of ps.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) procs.set(Number(m[1]), { ppid: Number(m[2]), cmd: m[3], files: new Map() });
  }
  const lsof = spawnSync('lsof', ['-nPw', '-u', String(process.getuid()), '-Ffn'], {
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  });
  if (lsof.error) fail(3, 'lsof is missing');
  let pid, fd;
  for (const line of lsof.stdout.split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1));
    if (line[0] === 'f') fd = line.slice(1);
    if (line[0] === 'n' && /^\d+$/.test(fd)) procs.get(pid)?.files.set(fd, line.slice(1));
  }
}

// Never touched: this command and what started it (the harness itself).
const own = new Set();
for (let pid = process.pid; pid > 0 && !own.has(pid); pid = procs.get(pid)?.ppid ?? 0) own.add(pid);
const spared = (pid) => own.has(pid) || pid <= 1;

const findTasks = () => {
  for (const pid of own)
    for (const fd of ['1', '2']) {
      const path = procs.get(pid)?.files.get(fd) ?? '';
      if (/\/tasks\/[^/]+\.output$/.test(path)) return dirname(path);
    }
  return null;
};
const tasks = tasksArg ?? findTasks();
if (!tasks || !existsSync(tasks))
  fail(3, 'no tasks folder: run again with --tasks <folder of the .output files your background tasks print>');

// --- State of the last look. ---
const fresh = { startedAt: now, ticks: 0, shells: {}, agents: {}, logs: {} };
const last = saved ?? fresh;
const next = {
  startedAt: last.startedAt,
  ticks: mode === 'start' ? 0 : last.ticks + 1,
  tasks,
  dismissed: last.dismissed ?? [],
  shells: {},
  agents: {},
  logs: {},
};

// Records a mark for one task; true when it has not changed for long enough. `since` dates a first sighting.
const unchanged = (kind, id, mark, since) => {
  const seen = last[kind]?.[id];
  const same = seen ? seen.mark === mark : since !== undefined;
  const from = seen ? (same ? seen.since : now) : Math.min(since ?? now, now);
  next[kind][id] = { mark, since: from };
  return same && now - from >= MIN_MS;
};

// --- Shells. ---
const outputs = readdirSync(tasks)
  .filter((f) => f.endsWith('.output'))
  .map((f) => ({ id: f.slice(0, -7), file: join(tasks, f) }));
const agentLike = (id, file) => id.startsWith('a') || lstatSync(file).isSymbolicLink();

const size = (path) => attempt(() => (statSync(path).isFile() ? statSync(path).size : null), null);
const tree = (roots) => {
  const all = new Set(roots);
  for (let before = -1; before !== all.size;) {
    before = all.size;
    for (const [pid, p] of procs) if (all.has(p.ppid) && !own.has(pid)) all.add(pid);
  }
  return [...all];
};
const lockDir = process.env.VERIFY_LOCK_DIR ?? join(process.env.TMPDIR ?? tmpdir(), 'agentdesk-verify.lock');
const lockHolder = Number(attempt(() => readFileSync(join(lockDir, 'pid'), 'utf8'), '0'));
const program = (cmd) => basename(cmd.split(' ')[0]).replace(/^-/, '');

const shells = [];
// The output of the shell this command runs in: an ancestor's own stdout or stderr.
const ownOutputs = new Set([...own].flatMap((pid) => ['1', '2'].map((fd) => procs.get(pid)?.files.get(fd))));
for (const { id, file } of outputs) {
  if (agentLike(id, file)) continue;
  const holders = [...procs]
    .filter(([pid, p]) => !spared(pid) && [...p.files.values()].includes(file))
    .map(([pid]) => pid);
  if (!holders.length || ownOutputs.has(file)) continue;
  const pids = tree(holders).filter((pid) => !spared(pid));
  const files = new Set([file, ...pids.flatMap((pid) => [...procs.get(pid).files.values()])]);
  const mark = [...files]
    .map((path) => [path, size(path)])
    .filter(([, s]) => s !== null)
    .map(([path, s]) => `${path}:${s}`)
    .sort()
    .join('|');
  const cmds = pids.map((pid) => procs.get(pid).cmd);
  shells.push({
    id,
    file,
    pids,
    cmds,
    quiet: unchanged('shells', id, mark),
    onLock:
      procs.has(lockHolder) && !pids.includes(lockHolder) && cmds.some((c) => /(pod-lock|verify|pr-gates)\.sh/.test(c)),
    waitLoop: cmds.every((c) => /^(ba|z|da)?sh$|^sleep$/.test(program(c))),
  });
}
const works = (s) => !s.quiet || s.onLock;
const someoneWorks = shells.some(works);
const hung = mode === 'tick' ? shells.filter((s) => !works(s) && !(s.waitLoop && someoneWorks)) : [];

const signal = (pids, name) => pids.forEach((pid) => attempt(() => process.kill(pid, name)));
if (hung.length) {
  const pids = hung.flatMap((s) => s.pids);
  signal(pids, 'SIGTERM');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, GRACE_MS);
  signal(pids, 'SIGKILL');
  for (const s of hung) delete next.shells[s.id];
}

// --- Subagents of this run. ---
const lastMessage = (text) => {
  for (const line of text.trimEnd().split('\n').reverse()) {
    const m = attempt(() => JSON.parse(line).message, null);
    if (m?.role) return m;
  }
  return null;
};
const isFinal = (m, parent) =>
  m?.role === 'assistant' &&
  Array.isArray(m.content) &&
  !m.content.some((c) => c.type === 'tool_use') &&
  m.content.some((c) => c.type === 'text' && (parent ? m.stop_reason === 'end_turn' : /^LEDGER:/m.test(c.text)));

// What the harness wrote about a subagent beside its transcript: description, parentAgentId (spawned by another agent).
const metaOf = (file) =>
  attempt(() => {
    const transcript = lstatSync(file).isSymbolicLink() ? readlinkSync(file) : file;
    return JSON.parse(readFileSync(transcript.replace(/\.jsonl$/, '.meta.json'), 'utf8')) ?? {};
  }, {});

// Logs any process holds open that grew, for jobs an agent started detached (nohup … > x.log &). Unknown ones count as
// growing, and `check`, seconds after a tick, also trusts what that tick saw: a doubt never makes an agent idle.
for (const [pid, p] of procs) {
  if (own.has(pid)) continue;
  for (const path of p.files.values()) {
    const bytes = /\.(log|out|txt)$/.test(path) ? size(path) : null;
    if (bytes === null) continue;
    const seen = last.logs[path];
    next.logs[path] = { bytes, grew: seen?.bytes !== bytes || (mode === 'check' && seen.grew) };
  }
}
const growingLogs = Object.keys(next.logs)
  .filter((path) => next.logs[path].grew)
  .map((path) => basename(path));

const agents = [];
for (const { id, file } of outputs) {
  if (!agentLike(id, file)) continue;
  const stat = attempt(() => statSync(file), null);
  if (!stat || stat.mtimeMs < last.startedAt - 1000 || next.dismissed.includes(id)) continue;
  const text = attempt(() => readFileSync(file, 'utf8'), '');
  const { parentAgentId: parent, description } = metaOf(file);
  const message = lastMessage(text);
  const final = isFinal(message, parent);
  // A transcript that just grew may be the final reply itself: a turn that ended with it is over now, not in 10 minutes.
  const quiet =
    unchanged('agents', id, String(stat.size), stat.mtimeMs) || (final && message.stop_reason === 'end_turn');
  const name = `"${String(description ?? 'no name')
    .replace(/\s+/g, ' ')
    .slice(0, 60)}"`;
  const label = parent ? `${name} (spawned by ${parent})` : name;
  agents.push({ id, file, quiet, final, label, mtimeMs: stat.mtimeMs, text });
}
const working = agents.filter((a) => !a.quiet);
// Waiting spreads: an agent that waits for a waiting agent is alive too.
const busy = new Set([...shells, ...working].map((x) => x.id).concat(growingLogs));
const waiting = new Set();
for (let before = -1; before !== waiting.size;) {
  before = waiting.size;
  for (const a of agents)
    if (a.quiet && !waiting.has(a) && [...busy].some((name) => name !== a.id && a.text.includes(name))) {
      waiting.add(a);
      busy.add(a.id);
    }
}
const finished = agents.filter((a) => a.quiet && !waiting.has(a) && a.final);
const idle = agents.filter((a) => a.quiet && !waiting.has(a) && !finished.includes(a));

if (mode === 'check') {
  const a = agents.find((x) => x.id === checkId);
  let verdict = 'IDLE';
  if (!a) verdict = 'UNKNOWN (no such agent in this run)';
  else if (!a.quiet) verdict = 'WORKING: do not kill it';
  else if (waiting.has(a)) verdict = 'WAITING: do not kill it';
  else if (finished.includes(a)) verdict = 'FINISHED';
  console.log(`${checkId}: ${verdict}`);
  process.exit(0);
}

const stalled = isOpen(ledger) && shells.length === hung.length && !working.length && !waiting.size;
const stalledLine = 'STALLED: the run is not finished and nothing is working on it';
const programs = (s) => [...new Set(s.cmds.map(program))].join(', ');

if (mode === 'status') {
  const out = shells.map((s) => `SHELL: ${s.id} (${programs(s)})`);
  for (const a of agents) {
    let verdict = 'idle';
    if (!a.quiet) verdict = 'working';
    else if (waiting.has(a)) verdict = 'waiting';
    else if (finished.includes(a)) verdict = 'finished';
    const age = Math.floor((now - a.mtimeMs) / 60_000);
    out.push(`AGENT: ${a.id} ${a.label}, last output ${age} min ago, ${verdict}`);
  }
  if (!out.length) out.push('NOTHING: no shell and no agent of this session');
  if (stalled) out.push(stalledLine);
  console.log(out.join('\n'));
  process.exit(0);
}

writeFileSync(stateFile, JSON.stringify(next));

// --- Report. A command line may hold a secret, so only program names are printed. ---
const out = [`WATCHDOG: ${mode === 'start' ? 'started' : `tick ${next.ticks}`}`];
for (const s of hung) out.push(`KILLED: ${s.id} (${programs(s)}), log ${s.file}`);
for (const a of idle) out.push(`IDLE: ${a.id} ${a.label}, transcript ${a.file}`);
out.push(`SHELLS: ${shells.length - hung.length} running, ${hung.length} killed`);
out.push(
  `AGENTS: ${working.length} working, ${waiting.size} waiting, ${finished.length} finished, ${idle.length} idle`,
);

const sections = {};
let section = '';
for (const line of attempt(() => readFileSync(ledger, 'utf8'), '').split('\n')) {
  if (line.startsWith('## ')) section = line.split(' ')[1];
  else if (line && line !== '- (none yet)') (sections[section] ??= []).push(line);
}
const taskIds = (mark) =>
  (sections.Tasks ?? [])
    .filter((l) => l.startsWith(`- [${mark}] `))
    .map((l) => l.split(' ').slice(mark === ' ' ? 3 : 2)[0])
    .join(', ') || 'none';
out.push(`NOW: ${(sections.Now ?? ['-']).join(' · ')}`);
out.push(`DONE: ${taskIds('x')}`, `NOT DONE: ${taskIds(' ')}`, `BLOCKED: ${taskIds('!')}`);
const checks = (sections.Checks ?? []).map((l) => `${l.slice(6)} (${l.startsWith('- [x]') ? 'ok' : 'open'})`);
out.push(`CHECKS: ${checks.join(', ') || 'none'}`);

// --- Memory: the pod's limit is fixed, so the orchestrator needs to see how close the run gets to it. ---
const guard = process.env.MEM_GUARD ?? join(here, '..', '..', 'shared-scripts', 'mem-guard.sh');
if (!existsSync(guard)) out.push('MEMORY: unavailable (shared-scripts/mem-guard.sh not found)');
else {
  const tick = spawnSync('bash', [guard, 'tick'], { encoding: 'utf8', timeout: 15_000, maxBuffer: 1 << 20 });
  const lines = (tick.stdout ?? '').trimEnd().split('\n').filter(Boolean).slice(0, 12);
  if (tick.status !== 0 || !lines.length)
    out.push(`MEMORY: unavailable (mem-guard.sh tick ${tick.error ? 'did not finish' : `exit ${tick.status}`})`);
  else out.push(`MEMORY: ${lines[0]}`, ...lines.slice(1).map((l) => `  ${l}`));
}
if (stalled && mode === 'tick') out.push(stalledLine);
if (mode === 'tick') {
  const steps = [];
  if (idle.length) steps.push('ask the Advisor about each IDLE agent (reference/watchdog.md)');
  if (stalled) steps.push("do the ledger's next step (re-spawn what is lost)");
  steps.push('send the user the progress summary, at most 10 lines');
  out.push(`DO NOW: ${steps.join(', then ')}.`);
}
console.log(out.join('\n'));

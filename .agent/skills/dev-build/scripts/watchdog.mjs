#!/usr/bin/env node
// One look at the run's background work. The orchestrator runs it every 15 minutes (reference/watchdog.md).
//
//   node watchdog.mjs start <ledger> [--tasks <dir>]   take the baseline; kills nothing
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
// Each report also has a read-only look at the pod's memory when it has a cgroup v2 limit: a `MEM:` line (used and limit
// in MiB, the peak, how often the limit was hit and how many processes the kernel killed) and a `TOP:` line (the 5
// largest processes by resident memory). It only reads: nothing is stopped or restarted for memory here.
// Exit: 0 ok, 2 bad arguments, 3 no tasks folder.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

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

const [mode, ledger, ...rest] = process.argv.slice(2);
const checkId = mode === 'check' ? rest.shift() : undefined;
const [flag, tasksArg] = rest;
if (
  !['start', 'tick', 'check'].includes(mode) ||
  !ledger ||
  (mode === 'check' && !/^[A-Za-z0-9_-]+$/.test(checkId ?? '')) ||
  (checkId ?? '').startsWith('--') ||
  (flag && (flag !== '--tasks' || !tasksArg))
)
  fail(2, 'usage: watchdog.mjs <start|tick> <ledger> | check <ledger> <agent id>, then [--tasks <dir>]');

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

// Never touched: this command, what started it (the harness itself), and Serena, which every later role needs.
const own = new Set();
for (let pid = process.pid; pid > 0 && !own.has(pid); pid = procs.get(pid)?.ppid ?? 0) own.add(pid);
const spared = (pid) => own.has(pid) || pid <= 1 || /serena.*start-mcp-server/.test(procs.get(pid)?.cmd ?? '');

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
const stateFile = `${ledger}.watchdog.json`;
const fresh = { startedAt: now, ticks: 0, shells: {}, agents: {}, logs: {} };
const last = mode === 'start' ? fresh : attempt(() => JSON.parse(readFileSync(stateFile, 'utf8')), fresh);
const next = {
  startedAt: last.startedAt,
  ticks: mode === 'start' ? 0 : last.ticks + 1,
  shells: {},
  agents: {},
  logs: {},
};

// Records a mark for one task; true when it has not changed for long enough.
const unchanged = (kind, id, mark) => {
  const seen = last[kind][id];
  const same = seen?.mark === mark;
  next[kind][id] = { mark, since: same ? seen.since : now };
  return same && now - seen.since >= MIN_MS;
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
const isFinal = (m) =>
  m?.role === 'assistant' &&
  Array.isArray(m.content) &&
  !m.content.some((c) => c.type === 'tool_use') &&
  m.content.some((c) => c.type === 'text' && /^LEDGER:/m.test(c.text));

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
  if (!stat || stat.mtimeMs < last.startedAt - 1000) continue;
  const quiet = unchanged('agents', id, String(stat.size));
  agents.push({ id, file, quiet, text: quiet ? readFileSync(file, 'utf8') : '' });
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
const finished = agents.filter((a) => a.quiet && !waiting.has(a) && isFinal(lastMessage(a.text)));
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

const label = (file) =>
  attempt(() => {
    const transcript = lstatSync(file).isSymbolicLink() ? readlinkSync(file) : file;
    const { description } = JSON.parse(readFileSync(transcript.replace(/\.jsonl$/, '.meta.json'), 'utf8'));
    return String(description).replace(/\s+/g, ' ').slice(0, 60);
  }, 'no name');

writeFileSync(stateFile, JSON.stringify(next));

// --- Report. A command line may hold a secret, so only program names are printed. ---
const out = [`WATCHDOG: ${mode === 'start' ? 'started' : `tick ${next.ticks}`}`];
for (const s of hung) out.push(`KILLED: ${s.id} (${[...new Set(s.cmds.map(program))].join(', ')}), log ${s.file}`);
for (const a of idle) out.push(`IDLE: ${a.id} "${label(a.file)}", transcript ${a.file}`);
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

// --- Memory: read-only. The folders are the ones scripts/mem-guard.sh reads (the env names are its test seams). ---
const cgroup = process.env.MEM_GUARD_CGROUP_DIR ?? '/sys/fs/cgroup';
const procDir = process.env.MEM_GUARD_PROC_DIR ?? '/proc';
const cgroupText = (file) => attempt(() => readFileSync(join(cgroup, file), 'utf8'), '');
const field = (text, key) => {
  const m = new RegExp(`^${key} (\\d+)$`, 'm').exec(text);
  return m ? Number(m[1]) : null;
};
const whole = (file) => (/^\d+\s*$/.test(cgroupText(file)) ? Number(cgroupText(file)) : null);
const mib = (bytes) => (bytes === null ? 'n/a' : String(Math.round(bytes / 1048576)));
const current = whole('memory.current');
if (current !== null) {
  // Used = current minus cold page cache, as the kubelet counts it; the limit is "max" when the pod has none.
  const used = current - Math.min(current, field(cgroupText('memory.stat'), 'inactive_file') ?? 0);
  const limit = whole('memory.max');
  const events = cgroupText('memory.events');
  const share = limit ? ` (${Math.round((used * 100) / limit)}%)` : '';
  out.push(
    `MEM: ${mib(used)}/${limit === null ? 'no limit' : mib(limit)} MiB used${share}, peak ${mib(whole('memory.peak'))} MiB, ` +
      `memory.events max=${field(events, 'max') ?? 'n/a'} oom_kill=${field(events, 'oom_kill') ?? 'n/a'}`,
  );
  // Program names only, as above: for an interpreter also the script's file name, never its arguments.
  const top = attempt(() => readdirSync(procDir), [])
    .filter((n) => /^\d+$/.test(n))
    .map((pid) => {
      const kb = /^VmRSS:\s+(\d+) kB$/m.exec(attempt(() => readFileSync(join(procDir, pid, 'status'), 'utf8'), ''));
      const argv = attempt(() => readFileSync(join(procDir, pid, 'cmdline'), 'utf8'), '').split('\0');
      const script = /^(node|bun|deno|python[\d.]*)$/.test(basename(argv[0]))
        ? argv.slice(1).find((a) => !a.startsWith('-'))
        : '';
      return {
        pid,
        kb: kb ? Number(kb[1]) : 0,
        name: `${basename(argv[0]) || '?'}${script ? `(${basename(script)})` : ''}`,
      };
    })
    .filter((p) => p.kb > 0)
    .sort((a, b) => b.kb - a.kb)
    .slice(0, 5);
  if (top.length)
    out.push(`TOP: ${top.map((p) => `${p.name} ${Math.round(p.kb / 1024)} MiB (pid ${p.pid})`).join(', ')}`);
}
if (mode === 'tick')
  out.push(
    `DO NOW: ${idle.length ? 'ask the Advisor about each IDLE agent (reference/watchdog.md), then ' : ''}send the user the progress summary, at most 10 lines.`,
  );
console.log(out.join('\n'));

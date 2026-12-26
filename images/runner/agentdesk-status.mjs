#!/usr/bin/env node
// Agent-neutral declare command: `agentdesk-status <done|needs_input> "<summary>"`.
// Records the agent's declaration for the current turn; the per-agent adapter
// turns it into a protocol line when the turn ends. Never writes protocol lines.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const STATES = ['done', 'needs_input'];
const stateDir = process.env.AGENTDESK_STATE_DIR || '/home/runner/.agentdesk';
const [state, summary, ...extra] = process.argv.slice(2);

if (!STATES.includes(state) || typeof summary !== 'string' || extra.length > 0) {
  process.stderr.write('usage: agentdesk-status <done|needs_input> "<one line summary>"\n');
  process.exit(2);
}

// Branches the agent has pushed: remote-tracking refs of origin that are new or moved since the clone and whose reflog
// has an "update by push" entry (offline; a fetch moves these refs too, and is not a push). The entrypoint records "<sha> <branch>" for every origin branch once, right after the clone; a branch
// that is in that baseline with the same sha was not pushed by the agent. With no baseline (nothing to compare with)
// nothing is reported. The cap applies after that filter, only plain ref names are kept, and a failure reports none.
const PUSHED_MAX = 20;
const parseRefs = (text) => {
  const refs = new Map();
  for (const line of text.split('\n')) {
    const i = line.indexOf(' ');
    if (i > 0) refs.set(line.slice(i + 1), line.slice(0, i));
  }
  return refs;
};
const wasPushed = (branch) => {
  const r = spawnSync('git', ['log', '-g', '--format=%gs', `refs/remotes/origin/${branch}`, '--'], {
    encoding: 'utf8',
    timeout: 5000,
  });
  return r.status === 0 && typeof r.stdout === 'string' && r.stdout.split('\n').includes('update by push');
};
const pushedBranches = () => {
  try {
    const baseline = parseRefs(readFileSync(join(stateDir, 'branches-baseline'), 'utf8'));
    const r = spawnSync('git', ['for-each-ref', '--format=%(objectname) %(refname:lstrip=3)', 'refs/remotes/origin'], {
      encoding: 'utf8',
      timeout: 5000,
    });
    if (r.status !== 0 || typeof r.stdout !== 'string') return [];
    const moved = [...parseRefs(r.stdout)]
      .filter(([b, sha]) => b !== 'HEAD' && b.length <= 200 && /^[A-Za-z0-9._/-]+$/.test(b) && baseline.get(b) !== sha)
      .map(([b]) => b)
      .sort();
    const pushed = [];
    for (const b of moved) {
      if (pushed.length === PUSHED_MAX) break;
      if (wasPushed(b)) pushed.push(b);
    }
    return pushed;
  } catch {
    return [];
  }
};

const file = join(stateDir, 'state.json');
let current = {};
try {
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) current = parsed;
} catch {
  // missing or unreadable state starts fresh
}
mkdirSync(stateDir, { recursive: true });
const pushed = pushedBranches();
const tmp = `${file}.${process.pid}.tmp`;
writeFileSync(
  tmp,
  JSON.stringify({
    ...current,
    declared: { state, summary, ...(pushed.length > 0 ? { pushedBranches: pushed } : {}) },
  }),
);
renameSync(tmp, file);
process.stdout.write(`status recorded: ${state}\n`);

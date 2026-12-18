#!/usr/bin/env node
// Puts the pod's memory caps into every shell the agent opens, not only the ones that source scripts/runner-env.sh.
//
//   . scripts/runner-env.sh && node scripts/runner-agent-env.mjs [<settings file>]     (scripts/runner-setup.sh runs this)
//
// An agent's shell starts fresh for every tool call, so a bare `pnpm` there had no NODE_OPTIONS, VITEST_MAX_WORKERS,
// E2E_WORKERS or CHECK_CONCURRENCY. Claude Code applies the `env` of .claude/settings.local.json (untracked) to every
// command it runs, so the caps are copied there from this process's environment. AGENTDESK_CAPS marks them as derived:
// runner-env.sh derives them again when the pod's limit has changed since. A key a person set (present while
// AGENTDESK_CAPS is not) is kept. An empty file counts as {}; anything that is not a JSON object stops with exit 1 and
// the file untouched.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const KEYS = ['NODE_OPTIONS', 'VITEST_MAX_WORKERS', 'E2E_WORKERS', 'CHECK_CONCURRENCY'];
const file = process.argv[2] ?? join(process.cwd(), '.claude', 'settings.local.json');
const stop = (reason) => {
  console.error(`runner-agent-env: ${file} is not valid, left unchanged: ${reason}`);
  process.exit(1);
};
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

const caps = process.env.AGENTDESK_CAPS;
if (!caps || KEYS.some((key) => !process.env[key])) {
  console.error('runner-agent-env: the caps are not set: source scripts/runner-env.sh first');
  process.exit(1);
}

let text = '';
try {
  text = readFileSync(file, 'utf8');
} catch {
  // no file yet
}
let settings = {};
if (text.trim()) {
  try {
    settings = JSON.parse(text);
  } catch (e) {
    stop(e.message);
  }
}
if (!isObject(settings)) stop('not a JSON object');
const env = settings.env ?? {};
if (!isObject(env)) stop('"env" is not an object');

const ours = typeof env.AGENTDESK_CAPS === 'string';
for (const key of KEYS) if (ours || env[key] === undefined) env[key] = process.env[key];
env.AGENTDESK_CAPS = caps;
settings.env = env;
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
console.log(`runner-agent-env: caps for every agent shell: ${KEYS.map((key) => `${key}=${env[key]}`).join(' ')}`);

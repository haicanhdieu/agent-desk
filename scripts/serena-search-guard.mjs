#!/usr/bin/env node
// Claude Code PreToolUse hook (matcher "Bash|Grep"): while Serena is on, deny reading or searching TypeScript code
// of this checkout with shell tools, so agents call Serena instead. Denied: Bash cat/head/tail/sed/awk/grep/rg/...
// that names a .ts/.tsx file, a recursive grep/rg over a code folder, and the Grep tool over TypeScript. Allowed:
// writes (redirects, sed -i), anything outside this checkout (a run worktree, /tmp), docs and config, the Read tool
// (Edit needs it), and any command that carries the marker `serena-fallback` (use it only after a Serena call failed
// or returned nothing). Unparseable input is allowed (no output, exit 0). Registered by scripts/runner-serena.sh.
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = posix.resolve(posix.dirname(fileURLToPath(import.meta.url)), '..');
const CODE_DIRS = new Set(['apps', 'packages', 'scripts', 'images']);
const READERS = new Set([
  'cat',
  'head',
  'tail',
  'sed',
  'awk',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'ag',
  'nl',
  'less',
  'more',
  'bat',
]);
const TS_FILE = /\.(ts|tsx|mts|cts)$/;
const FALLBACK = 'serena-fallback';

const REASON =
  'Serena is on for this checkout: read and search TypeScript with its tools, not the shell. ' +
  'mcp__serena__get_symbols_overview (relative_path=<file>) lists a file; mcp__serena__find_symbol ' +
  '(name_path_pattern, relative_path=<file or folder>, include_body=true) reads one symbol; ' +
  'mcp__serena__find_referencing_symbols finds callers. ' +
  `If a Serena call failed or returned nothing, retry the same command with "# ${FALLBACK}: <what failed>" appended.`;

const under = (p) => p === ROOT || p.startsWith(`${ROOT}/`);
const unquote = (t) => t.replace(/^['"]|['"]$/g, '');
const codeDir = (p) => {
  if (!under(p)) return false;
  const rel = posix.relative(ROOT, p);
  return rel === '' || CODE_DIRS.has(rel.split('/')[0]);
};

/** True when this Bash segment (already split on ; && || | newline) reads TypeScript under the checkout. */
function readsCode(tokens, cwd) {
  const cmd = tokens[0];
  if (!READERS.has(cmd)) return false;
  const args = tokens.slice(1);
  if (args.some((t) => t === '>' || t === '>>' || /^\d?>>?/.test(t))) return false; // a write, not a read
  if (cmd === 'sed' && args.some((t) => t === '--in-place' || /^-[a-zA-Z]*i/.test(t))) return false;
  const words = args.filter((t) => !t.startsWith('-')).map(unquote);
  if (words.some((w) => TS_FILE.test(w) && under(posix.resolve(cwd, w)))) return true;
  const recursive =
    cmd === 'rg' ||
    cmd === 'ag' ||
    (/^e?f?grep$/.test(cmd) && args.some((t) => t === '--recursive' || /^-[a-zA-Z]*[rR]/.test(t)));
  if (!recursive) return false;
  const limit = args.find((t) => /^--include=|^--glob=|^-g$|^--type=|^-t$/.test(t));
  if (limit && !/ts/.test(args.join(' '))) return false; // restricted to other file types
  const paths = words.slice(1); // words[0] is the pattern
  return paths.length === 0 ? codeDir(cwd) : paths.some((w) => codeDir(posix.resolve(cwd, w)));
}

function bashDenied(command, cwdIn) {
  if (command.includes(FALLBACK)) return false;
  let cwd = typeof cwdIn === 'string' && cwdIn !== '' ? posix.resolve(cwdIn) : ROOT;
  for (const segment of command.split(/&&|\|\||[;|\n]/)) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    while (tokens.length > 0 && /^\w+=/.test(tokens[0])) tokens.shift();
    if (tokens[0] === 'cd' && tokens[1] !== undefined) cwd = posix.resolve(cwd, unquote(tokens[1]));
    else if (readsCode(tokens, cwd)) return true;
  }
  return false;
}

function grepDenied(input, cwdIn) {
  const cwd = typeof cwdIn === 'string' && cwdIn !== '' ? posix.resolve(cwdIn) : ROOT;
  const path = posix.resolve(cwd, typeof input?.path === 'string' ? input.path : '.');
  if (!under(path)) return false;
  const glob = typeof input?.glob === 'string' ? input.glob : '';
  const type = typeof input?.type === 'string' ? input.type : '';
  if (glob !== '' || type !== '') return /\bts\b|tsx|\.ts|\*ts/.test(`${glob} ${type}`) || /^(ts|js)$/.test(type);
  return TS_FILE.test(path) || codeDir(path);
}

try {
  const event = JSON.parse(readFileSync(0, 'utf8'));
  const tool = event?.tool_name;
  const input = event?.tool_input;
  const denied =
    (tool === 'Bash' && typeof input?.command === 'string' && bashDenied(input.command, event.cwd)) ||
    (tool === 'Grep' && grepDenied(input, event.cwd));
  if (denied) {
    process.stdout.write(
      `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: REASON,
        },
      })}\n`,
    );
  }
} catch {
  // Unreadable or invalid input: allow the call.
}

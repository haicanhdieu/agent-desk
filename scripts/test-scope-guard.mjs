#!/usr/bin/env node
// Claude Code PreToolUse hook: deny a test command that runs more than named cases. A vitest or playwright run needs its
// test files and a name filter (-t / -g); package test scripts, `turbo run test` and `devbox run check|test|e2e-*` run
// whole suites. In a runner pod it also denies a bare typecheck, lint or tsc (`pnpm … typecheck|lint`, `turbo run
// typecheck|lint`, `tsc`): there they run only under pod-lock.sh (or pod-run.sh … run), or in a shell that already holds
// the lock (AGENTDESK_LOCK_HELD=1 in the hook's own environment; typing it in front of the command does not count).
// It reads the command an agent typed, so it cannot see inside a script (verify.sh and pr-gates.sh pick their own cases
// and take the lock themselves) or a disguised command. Anything it cannot parse is allowed. Registered in
// .claude/settings.json.
import { readFileSync } from 'node:fs';

const RULE =
  'Run only test cases, never a whole suite, folder or file: ' +
  'pnpm --filter <pkg> exec vitest run <file> -t "<case name>", or ' +
  'pnpm --filter @agentdesk/web exec playwright test <spec> -g "<case name>". ' +
  "For a branch gate run verify.sh or pr-gates.sh, which pick the cases. Full suites are CI's job.";
const HEAVY =
  'In a runner pod, typecheck, lint and tsc run one at a time under the pod lock and its memory guard, never bare: ' +
  'bash <main checkout>/.agent/skills/dev-build/scripts/pod-lock.sh <command>. ' +
  "A dev-build builder does not run them at all: the Gate verifier's verify.sh does. " +
  'One tsc can need 2 GiB, and a pod that runs out of memory is killed whole.';
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?(:\d+)?$/;

/** The simple commands of a shell line, each as words. Heredoc bodies are prose, not commands. */
function commands(line) {
  const text = line.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\n|$)/g, ' $3');
  const all = [[]];
  let word = null;
  let quote = null;
  const end = () => {
    if (word !== null) all[all.length - 1].push(word);
    word = null;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && '"\\$`'.includes(text[i + 1])) word += text[++i];
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      word ??= '';
    } else if (c === '\\') {
      if (text[i + 1] !== '\n') word = (word ?? '') + (text[i + 1] ?? '');
      i++;
    } else if (';|()\n'.includes(c) || (c === '&' && text[i - 1] !== '>' && text[i + 1] !== '>')) {
      end();
      all.push([]);
    } else if (c === '>' || c === '<') {
      // a redirection and its target are not arguments
      if (word !== null && /^[\d&]$/.test(word)) word = null;
      end();
      const rest = /^[<>]*&?\s*[^\s;|&()<>]*/.exec(text.slice(i))[0];
      i += rest.length - 1;
    } else if (c === ' ' || c === '\t') end();
    else word = (word ?? '') + c;
  }
  end();
  return all.filter((words) => words.length > 0);
}

/** True when the value of one of `flags` is given: `-t x`, `-t=x` or `--grep=x`. */
const has = (args, flags) =>
  args.some((a, i) =>
    flags.some((f) => (a === f && args[i + 1]) || (a.startsWith(`${f}=`) && a.length > f.length + 1)),
  );

/** A runner's arguments name test files (never a folder) and a case filter. */
function namesCases(args, filterFlags) {
  const paths = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('-')) {
      if (!args[i].includes('=') && /^--?(t|g|testNamePattern|grep|grep-invert|root|project|config|c)$/.test(args[i]))
        i++;
    } else paths.push(args[i]);
  }
  return paths.length > 0 && paths.every((p) => TEST_FILE.test(p)) && has(args, filterFlags);
}

const SHELLS = new Set(['bash', 'sh', 'zsh']);
const PREFIXES = new Set(['env', 'time', 'timeout', 'nohup', 'nice', 'exec', 'npx', 'then', 'do', 'if', 'while', '!']);

// A runner pod, as scripts/detect-env.sh sees it. TEST_SCOPE_GUARD_POD=yes|no overrides (tests).
function inPod() {
  const forced = process.env.TEST_SCOPE_GUARD_POD;
  if (forced === 'yes' || forced === 'no') return forced === 'yes';
  const e = process.env;
  if (e.AGENTDESK_TOKEN_FILE || e.AGENTDESK_GIT_HOST || e.AGENTDESK_GIT_USERNAME || e.AGENTDESK_REPO_DIR) return true;
  return process.getuid?.() === 10001 && `${process.cwd()}/`.startsWith('/workspace/');
}
// Heavy commands are only this hook's business in a pod whose shell does not hold the pod lock already.
const guardHeavy = inPod() && process.env.AGENTDESK_LOCK_HELD !== '1';

/** Why a simple command is denied: 'scope' (more than named cases), 'heavy' (see HEAVY), or null. */
function verdict(words, depth = 0, locked = false) {
  let i = 0;
  while (i < words.length && (/^\w+=/.test(words[i]) || PREFIXES.has(words[i]) || /^-?\d+[smh]?$/.test(words[i]))) i++;
  const [cmd = '', ...args] = words.slice(i);
  const name = cmd.split('/').pop();
  const heavy = guardHeavy && !locked ? 'heavy' : null;
  if (SHELLS.has(name)) {
    const c = args.findIndex((a) => /^-\w*c$/.test(a));
    if (c >= 0) return depth < 3 ? lineVerdict(args[c + 1] ?? '', depth + 1, locked) : null;
    // wrapper scripts that take the command as their arguments
    const script = args[0] ?? '';
    if (script.endsWith('pod-lock.sh')) return verdict(args.slice(1), depth, true);
    if (script.endsWith('pod-run.sh') && args[2] === 'run') return verdict(args.slice(3), depth, true);
    if (script.endsWith('mem-guard.sh') && args[1] === 'run') return verdict(args.slice(3), depth, locked);
    return null;
  }
  if (name === 'pnpm' || name === 'npm' || name === 'yarn') {
    let j = 0;
    while (j < args.length && args[j].startsWith('-')) j += /^(--filter|-F|--dir|-C)$/.test(args[j]) ? 2 : 1;
    if (args[j] === 'exec' || args[j] === 'dlx') return verdict(args.slice(j + 1), depth, locked);
    if (args[j] === 'run') j++;
    const script = args[j] ?? '';
    if (/^(vitest|playwright|turbo|tsc)$/.test(script)) return verdict(args.slice(j), depth, locked);
    if (/^(t|test)(:|$)/.test(script)) return 'scope';
    return /^(typecheck|lint)(:|$)/.test(script) ? heavy : null;
  }
  if (name === 'turbo') {
    if (args.some((a) => /^test(:|$)/.test(a))) return 'scope';
    return args.some((a) => /^(typecheck|lint)(:|$)/.test(a)) ? heavy : null;
  }
  if (name === 'tsc') return args.some((a) => /^(--version|-v|--help|-h|--all)$/.test(a)) ? null : heavy;
  if (name === 'devbox') {
    if (args[0] !== 'run') return null;
    if (args[1] === '--') return verdict(args.slice(2), depth, locked);
    return /^(check|test|e2e)(-|:|$)/.test(args[1] ?? '') ? 'scope' : null;
  }
  if (name === 'vitest') {
    const rest = args[0] === 'run' || args[0] === 'watch' || args[0] === 'related' ? args.slice(1) : args;
    if (args[0] === 'list' || args.includes('--version') || args.includes('--help')) return null;
    return namesCases(rest, ['-t', '--testNamePattern']) ? null : 'scope';
  }
  if (name === 'playwright' && args[0] === 'test')
    return args.includes('--list') || args.includes('--help') || namesCases(args.slice(1), ['-g', '--grep'])
      ? null
      : 'scope';
  return null;
}

/** The first reason any simple command of a shell line is denied for, or null. */
function lineVerdict(line, depth = 0, locked = false) {
  for (const words of commands(line)) {
    const why = verdict(words, depth, locked);
    if (why) return why;
  }
  return null;
}

try {
  const event = JSON.parse(readFileSync(0, 'utf8'));
  const why =
    event?.tool_name === 'Bash' && typeof event.tool_input?.command === 'string'
      ? lineVerdict(event.tool_input.command)
      : null;
  if (why) {
    process.stdout.write(
      `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: why === 'heavy' ? HEAVY : RULE,
        },
      })}\n`,
    );
  }
} catch {
  // Unreadable or invalid input: allow the call.
}

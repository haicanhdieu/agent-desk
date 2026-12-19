#!/usr/bin/env node
// Claude Code PreToolUse hook: deny a test command that runs more than named cases. A vitest or playwright run needs its
// test files and a name filter (-t / -g); package test scripts, `turbo run test` and `devbox run check|test|e2e-*` run
// whole suites. It reads the command an agent typed, so it cannot see inside a script (verify.sh and pr-gates.sh pick
// their own cases) or a disguised command. Anything it cannot parse is allowed. Registered in .claude/settings.json.
//
// In a pod with a memory limit under 8 GiB it also denies a bare `tsc` or typecheck (`pnpm typecheck`, `pnpm --filter x
// typecheck`, `turbo run typecheck`): one tsc needs about 2 GiB, and a pod that goes over its limit is OOM-killed whole,
// the agent included. Run through .agent/skills/shared-scripts/mem-guard.sh it is allowed. The hook cannot tell a builder from any other
// agent (its input has no such marker), so this rule follows the pod's limit, not the caller. The limit is read like
// mem-guard.sh does (MEM_GUARD_LIMIT_MB, else the cgroup under MEM_GUARD_CGROUP_DIR), never /proc/meminfo: no cgroup
// limit (a laptop) means no rule.
import { readFileSync } from 'node:fs';

const RULE =
  'Run only test cases, never a whole suite, folder or file: ' +
  'pnpm --filter <pkg> exec vitest run <file> -t "<case name>", or ' +
  'pnpm --filter @agentdesk/web exec playwright test <spec> -g "<case name>". ' +
  "For a branch gate run verify.sh or pr-gates.sh, which pick the cases. Full suites are CI's job.";
const GUARD_RULE =
  'This pod has a memory limit under 8 GiB, and a bare tsc or typecheck can get the whole pod OOM-killed, the agent ' +
  'included. Run it through the memory guard, which waits for room and stops only that command when memory runs out ' +
  '(exit 76: retry it): bash .agent/skills/shared-scripts/mem-guard.sh run --label typecheck --headroom 2200 -- pnpm typecheck ' +
  '(the same for pnpm --filter <pkg> typecheck or tsc). Or use verify.sh, which picks the checks.';
const GUARD_BELOW_MIB = 8192;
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

/** The command after `mem-guard.sh run [options] --`, or null. */
const guardedCommand = (args) => (args[0] === 'run' && args.includes('--') ? args.slice(args.indexOf('--') + 1) : null);

const TSC_INFO = new Set(['--version', '-v', '--help', '-h', '--all', '--init', '--showConfig']);

/**
 * What is wrong with one simple command: 'scope' (a test run wider than named cases), 'heavy' (a typecheck outside the
 * memory guard; only denied in a small pod) or false. `guarded`: it runs under .agent/skills/shared-scripts/mem-guard.sh run.
 */
function tooWide(words, depth = 0, guarded = false) {
  let i = 0;
  while (i < words.length && (/^\w+=/.test(words[i]) || PREFIXES.has(words[i]) || /^-?\d+[smh]?$/.test(words[i]))) i++;
  const [cmd = '', ...args] = words.slice(i);
  const name = cmd.split('/').pop();
  const heavy = guarded ? false : 'heavy';
  if (SHELLS.has(name)) {
    const c = args.findIndex((a) => /^-\w*c$/.test(a));
    if (c >= 0) return depth < 3 && verdict(args[c + 1] ?? '', depth + 1, guarded);
    // a wrapper script that takes the command as its arguments
    if (args[0]?.endsWith('pod-lock.sh')) return tooWide(args.slice(1), depth, guarded);
    if (args[0]?.endsWith('mem-guard.sh')) {
      const inner = guardedCommand(args.slice(1));
      return inner ? tooWide(inner, depth, true) : false;
    }
    return false;
  }
  if (name === 'pod-lock.sh') return tooWide(args, depth, guarded);
  if (name === 'mem-guard.sh') {
    const inner = guardedCommand(args);
    return inner ? tooWide(inner, depth, true) : false;
  }
  if (name === 'pnpm' || name === 'npm' || name === 'yarn') {
    let j = 0;
    while (j < args.length && args[j].startsWith('-')) j += /^(--filter|-F|--dir|-C)$/.test(args[j]) ? 2 : 1;
    if (args[j] === 'exec' || args[j] === 'dlx') return tooWide(args.slice(j + 1), depth, guarded);
    if (args[j] === 'run') j++;
    const script = args[j] ?? '';
    if (/^(vitest|playwright|turbo|tsc)$/.test(script)) return tooWide(args.slice(j), depth, guarded);
    if (/^(t|test)(:|$)/.test(script)) return 'scope';
    return /^typecheck(:|$)/.test(script) ? heavy : false;
  }
  if (name === 'turbo') {
    if (args.some((a) => /^test(:|$)/.test(a))) return 'scope';
    return args.some((a) => /^typecheck(:|$)/.test(a)) ? heavy : false;
  }
  if (name === 'devbox') {
    if (args[0] !== 'run') return false;
    if (args[1] === '--') return tooWide(args.slice(2), depth, guarded);
    return /^(check|test|e2e)(-|:|$)/.test(args[1] ?? '') && 'scope';
  }
  if (name === 'tsc' || (name === 'node' && /(^|\/)tsc$/.test(args[0] ?? ''))) {
    const rest = name === 'tsc' ? args : args.slice(1);
    return rest.some((a) => TSC_INFO.has(a)) ? false : heavy;
  }
  if (name === 'vitest') {
    const rest = args[0] === 'run' || args[0] === 'watch' || args[0] === 'related' ? args.slice(1) : args;
    if (args[0] === 'list' || args.includes('--version') || args.includes('--help')) return false;
    return !namesCases(rest, ['-t', '--testNamePattern']) && 'scope';
  }
  if (name === 'playwright' && args[0] === 'test')
    return (
      !(args.includes('--list') || args.includes('--help') || namesCases(args.slice(1), ['-g', '--grep'])) && 'scope'
    );
  return false;
}

/** The worst finding of a shell line: 'scope' before 'heavy'. */
function verdict(line, depth = 0, guarded = false) {
  const found = commands(line).map((words) => tooWide(words, depth, guarded));
  return found.includes('scope') ? 'scope' : found.includes('heavy') ? 'heavy' : false;
}

/** The pod's memory limit in MiB, or null when there is none (read like .agent/skills/shared-scripts/mem-guard.sh limit, minus meminfo). */
function podLimitMib() {
  const override = process.env.MEM_GUARD_LIMIT_MB ?? '';
  if (/^\d+$/.test(override)) return Number(override);
  const cg = process.env.MEM_GUARD_CGROUP_DIR || '/sys/fs/cgroup';
  for (const file of [`${cg}/memory.max`, `${cg}/memory/memory.limit_in_bytes`]) {
    try {
      const v = readFileSync(file, 'utf8').trim();
      // v1 says "no limit" with a 19-digit number, v2 with "max"
      if (/^\d{1,15}$/.test(v)) return Math.floor(Number(v) / 1048576);
    } catch {
      // no such file: try the next
    }
  }
  return null;
}

/** The reason to deny a shell line, or null to allow it. */
function denial(line) {
  const found = verdict(line);
  if (found === 'scope') return RULE;
  if (found === 'heavy') {
    const limit = podLimitMib();
    if (limit !== null && limit < GUARD_BELOW_MIB) return GUARD_RULE;
  }
  return null;
}

try {
  const event = JSON.parse(readFileSync(0, 'utf8'));
  const reason =
    event?.tool_name === 'Bash' && typeof event.tool_input?.command === 'string'
      ? denial(event.tool_input.command)
      : null;
  if (reason) {
    process.stdout.write(
      `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: reason,
        },
      })}\n`,
    );
  }
} catch {
  // Unreadable or invalid input: allow the call.
}

#!/usr/bin/env node
// Claude Code PreToolUse hook: deny a test command that runs more than named cases. A vitest or playwright run needs its
// test files and a name filter (-t / -g); package test scripts, `turbo run test` and `devbox run check|test|e2e-*` run
// whole suites. It reads the command an agent typed, so it cannot see inside a script (verify.sh and pr-gates.sh pick
// their own cases) or a disguised command. Anything it cannot parse is allowed. Registered in .claude/settings.json.
import { readFileSync } from 'node:fs';

const RULE =
  'Run only test cases, never a whole suite, folder or file: ' +
  'pnpm --filter <pkg> exec vitest run <file> -t "<case name>", or ' +
  'pnpm --filter @agentdesk/web exec playwright test <spec> -g "<case name>". ' +
  "For a branch gate run verify.sh or pr-gates.sh, which pick the cases. Full suites are CI's job.";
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

function tooWide(words, depth = 0) {
  let i = 0;
  while (i < words.length && (/^\w+=/.test(words[i]) || PREFIXES.has(words[i]) || /^-?\d+[smh]?$/.test(words[i]))) i++;
  const [cmd = '', ...args] = words.slice(i);
  const name = cmd.split('/').pop();
  if (SHELLS.has(name)) {
    const c = args.findIndex((a) => /^-\w*c$/.test(a));
    if (c >= 0) return depth < 3 && denies(args[c + 1] ?? '', depth + 1);
    // a wrapper script that takes the command as its arguments
    return args[0]?.endsWith('pod-lock.sh') ? tooWide(args.slice(1), depth) : false;
  }
  if (name === 'pnpm' || name === 'npm' || name === 'yarn') {
    let j = 0;
    while (j < args.length && args[j].startsWith('-')) j += /^(--filter|-F|--dir|-C)$/.test(args[j]) ? 2 : 1;
    if (args[j] === 'exec' || args[j] === 'dlx') return tooWide(args.slice(j + 1), depth);
    if (args[j] === 'run') j++;
    const script = args[j] ?? '';
    if (/^(vitest|playwright|turbo)$/.test(script)) return tooWide(args.slice(j), depth);
    return /^(t|test)(:|$)/.test(script);
  }
  if (name === 'turbo') return args.some((a) => /^test(:|$)/.test(a));
  if (name === 'devbox') {
    if (args[0] !== 'run') return false;
    if (args[1] === '--') return tooWide(args.slice(2), depth);
    return /^(check|test|e2e)(-|:|$)/.test(args[1] ?? '');
  }
  if (name === 'vitest') {
    const rest = args[0] === 'run' || args[0] === 'watch' || args[0] === 'related' ? args.slice(1) : args;
    if (args[0] === 'list' || args.includes('--version') || args.includes('--help')) return false;
    return !namesCases(rest, ['-t', '--testNamePattern']);
  }
  if (name === 'playwright' && args[0] === 'test')
    return !(args.includes('--list') || args.includes('--help') || namesCases(args.slice(1), ['-g', '--grep']));
  return false;
}

function denies(line, depth = 0) {
  return commands(line).some((words) => tooWide(words, depth));
}

try {
  const event = JSON.parse(readFileSync(0, 'utf8'));
  if (
    event?.tool_name === 'Bash' &&
    typeof event.tool_input?.command === 'string' &&
    denies(event.tool_input.command)
  ) {
    process.stdout.write(
      `${JSON.stringify({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: RULE },
      })}\n`,
    );
  }
} catch {
  // Unreadable or invalid input: allow the call.
}

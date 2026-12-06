#!/usr/bin/env node
// Claude Code PreToolUse hook (matcher "Bash|Grep"): while Serena is on, deny reading or searching TypeScript code
// of this checkout with shell tools, so agents call Serena instead. Every command of a compound line is judged on its
// own (split on ; && || | & newline, subshells and $( ) or backticks). Denied: cat/head/tail/sed/awk/grep/rg/perl/... on
// a .ts/.tsx file (stdin redirects included), a recursive grep/rg over a code folder, `git grep` over code,
// `xargs <reader>` and `find -exec <reader>` over code, and the Grep tool over TypeScript. Allowed: output redirects
// (`2>/dev/null`, `> file`) are not reads, sed -i and perl -i, anything outside this checkout (a run worktree, /tmp), docs and
// config, a recursive search that excludes *.ts and *.tsx or covers no TypeScript, git diff/show/log and `git grep` of another named ref (code-tools.md reads refs with git), the Read tool (Edit needs it), and any command that
// contains the shell comment `# serena-fallback: <what failed>` (a real comment with a non-empty reason; a bare word,
// an echo, a quoted string or a heredoc body does not count; use it only after a Serena call failed, never in advance). Unparseable
// input is allowed (no output, exit 0). Registered by scripts/runner-serena.sh.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = posix.resolve(posix.dirname(fileURLToPath(import.meta.url)), '..');
const CODE_DIRS = new Set(['apps', 'packages', 'scripts', 'images']);
const READERS = new Set([
  ...[
    'cat',
    'head',
    'tail',
    'tac',
    'nl',
    'less',
    'more',
    'bat',
    'cut',
    'sort',
    'uniq',
    'diff',
    'cmp',
    'strings',
    'xxd',
  ],
  ...['sed', 'awk', 'perl', 'python', 'python3', 'ruby', 'grep', 'egrep', 'fgrep', 'rg', 'ag'],
]);
const WRAPPERS = new Set(['time', 'timeout', 'nice', 'nohup', 'sudo', 'command', 'env', 'builtin']);
const TS_FILE = /\.(ts|tsx|mts|cts)$/;
const FALLBACK = 'serena-fallback';

const REASON =
  'Serena is on for this checkout: read and search TypeScript with its tools, not the shell. ' +
  'mcp__serena__get_symbols_overview (relative_path=<file>) lists a file; mcp__serena__find_symbol ' +
  '(name_path_pattern, relative_path=<file or folder>, include_body=true) reads one symbol; ' +
  'mcp__serena__find_referencing_symbols finds callers. Use these first: Serena denies a run of grep-like calls, ' +
  'and mcp__serena__search_for_pattern (relative_path=<file or folder>) counts as one. Keep it as a last resort, ' +
  'for text that is not code or a symbol. Edit with mcp__serena__replace_content, mcp__serena__replace_symbol_body, ' +
  'mcp__serena__insert_after_symbol or mcp__serena__insert_before_symbol (the Write tool is for new files). The whole command line was blocked and nothing in it ran: ' +
  'rerun the parts that are not the TypeScript read or search. ' +
  'A resume or an earlier disconnect is not a failure: call a Serena tool now. ' +
  `Only if that call fails or returns nothing, or Serena has no tool for the job (for example creating a file), retry the same command with the shell comment "# ${FALLBACK}: <what failed>" appended; never add it in advance.`;

const under = (p) => p === ROOT || p.startsWith(`${ROOT}/`);
const unquote = (t) => t.replace(/^['"]|['"]$/g, '');
const codeDir = (p) => {
  if (!under(p)) return false;
  const rel = posix.relative(ROOT, p);
  return rel === '' || CODE_DIRS.has(rel.split('/')[0]);
};
const stripQuotes = (t) => t.replace(/^['"]+|['"]+$/g, '');
const INTERPRETER = /(^|\/)(python[\d.]*|perl|ruby)$/;
const SHELL = /(^|\/)(ba|z|da)?sh$/;

/**
 * The command a segment runs, after env assignments and wrappers and through one `sh -c` / `bash -c` wrapper:
 * `{ name, rest }` with the name's quotes stripped, or null.
 */
function commandOf(tokens) {
  let i = 0;
  while (i < tokens.length && (/^\w+=/.test(tokens[i]) || WRAPPERS.has(tokens[i]) || /^\d+$/.test(tokens[i]))) i++;
  if (i < tokens.length && SHELL.test(stripQuotes(tokens[i]))) {
    const c = tokens.findIndex((t, j) => j > i && /^-\w*c$/.test(t));
    if (c >= 0) i = c + 1;
  }
  return i < tokens.length ? { name: stripQuotes(tokens[i]), rest: tokens.slice(i + 1) } : null;
}

/** In-place Perl (`-i`, `-pi`, `-0pi`, `-i.bak`): a write, like `sed -i`. Only perl's own flags count, up to the first non-flag or `--`. */
function perlInPlace(tokens) {
  const call = commandOf(tokens);
  if (call === null || !/(^|\/)perl$/.test(call.name)) return false;
  for (const t of call.rest) {
    if (t === '--' || !t.startsWith('-')) return false;
    if (/^-[0-9pnlaswW]*i/.test(t)) return true;
  }
  return false;
}
const tsWord = (w, cwd) => TS_FILE.test(w) && under(posix.resolve(cwd, w));
const limitsToOtherTypes = (args) =>
  args.some((t) => /^--include=|^--glob=|^-g$|^--type=|^-t$/.test(t)) && !/(^|[=*.,{ ])tsx?\b/.test(args.join(' '));

/** True when grep's --exclude globs drop both .ts and .tsx files (one alone, or a narrower glob, is not enough). */
function excludesTypeScript(args) {
  const words = args.map((t) => t.replace(/['"]/g, ''));
  return words.includes('--exclude=*.ts') && words.includes('--exclude=*.tsx');
}

/** False only when a recursive search of this path finds no TypeScript. A path that cannot be read counts as code. */
function holdsTypeScript(path) {
  try {
    if (!statSync(path).isDirectory()) return TS_FILE.test(path);
    return readdirSync(path, { withFileTypes: true }).some((e) => {
      if (!e.isDirectory()) return TS_FILE.test(e.name);
      return e.name !== 'node_modules' && e.name !== '.git' && holdsTypeScript(posix.join(path, e.name));
    });
  } catch (e) {
    return e?.code !== 'ENOENT'; // a missing path holds nothing
  }
}

/** Words of a segment without redirections: output targets (`2>&1`, `>/dev/null`, `> file`) are not read, `< file` is. */
function wordsOf(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    let m;
    if (/^<<</.test(t) || /^\d*<<-?/.test(t)) continue; // here-string, heredoc (its body is cut before)
    if ((m = /^(?:\d*|&)>>?(.*)$/.exec(t))) {
      if (m[1] === '') i++; // the target is the next token
      continue;
    }
    if ((m = /^\d*<(.*)$/.exec(t))) {
      if (m[1] !== '') out.push(unquote(m[1]));
      else if (tokens[i + 1] !== undefined) out.push(unquote(tokens[++i]));
      continue;
    }
    out.push(unquote(t));
  }
  return out;
}

// A ref that is not the checkout's own tree. Bare HEAD is left out on purpose: it is the checkout's own code.
const OTHER_REF =
  /^(?:(?:origin|upstream|refs)\/[\w./-]+|main|master|HEAD(?=[~^])|[0-9a-f]{7,40})(?:[~^]\d*)*(?::.*)?$/;
const GREP_VALUE_FLAGS = new Set(['-A', '-B', '-C', '-m', '--max-depth', '--max-count', '--threads']);

/**
 * True when a `git grep` segment names another ref before `--`. Quotes keep a word whole, so a pattern such as
 * "see origin/main" is never taken for a ref, and the first plain word is the pattern unless -e or -f gave it.
 */
function namesAnotherRef(segment) {
  const words = segment.match(/(?:[^\s'"]+|'[^']*'|"[^"]*")+/g) ?? [];
  const plain = [];
  let patternGiven = false;
  for (let i = words.indexOf('grep') + 1; i > 0 && i < words.length && words[i] !== '--'; i++) {
    if (words[i] === '-e' || words[i] === '-f') {
      patternGiven = true;
      i++;
    } else if (GREP_VALUE_FLAGS.has(words[i])) i++;
    else if (!words[i].startsWith('-')) plain.push(words[i]);
  }
  return plain.slice(patternGiven ? 0 : 1).some((w) => OTHER_REF.test(unquote(w)));
}

/** True when this command (one segment of the line) dumps or searches TypeScript of the checkout. */
function readsCode(tokensIn, cwd, whole, raw) {
  const tokens = wordsOf(tokensIn);
  while (tokens.length > 0 && (/^\w+=/.test(tokens[0]) || WRAPPERS.has(tokens[0]) || /^\d+$/.test(tokens[0]))) {
    tokens.shift();
  }
  if (tokens[0] === 'xargs') {
    const cmd = tokens.slice(1).find((t) => !t.startsWith('-'));
    // The files come from a pipe we cannot see: deny unless the line is clearly about docs or config.
    const docsOnly =
      /\b(docs|\.agent|\.github)\b|\.(md|json|sh|ya?ml|sql)\b/.test(whole) &&
      !/\.tsx?\b|\b(apps|packages)\b/.test(whole);
    return READERS.has(cmd) && under(cwd) && !docsOnly;
  }
  if (tokens[0] === 'find') {
    const at = tokens.findIndex((t) => t === '-exec' || t === '-execdir' || t === '-ok');
    if (at < 0 || !READERS.has(tokens[at + 1])) return false;
    const paths = tokens.slice(1, at).filter((t) => !t.startsWith('-') && !t.startsWith('(') && !t.startsWith('!'));
    const tsPattern = tokens.some((t) => /\.tsx?$/.test(t));
    return tsPattern || (paths.length === 0 ? codeDir(cwd) : paths.some((p) => codeDir(posix.resolve(cwd, p))));
  }
  if (tokens[0] === 'git') {
    let i = 1;
    while (i < tokens.length && tokens[i].startsWith('-')) i += tokens[i] === '-C' || tokens[i] === '-c' ? 2 : 1;
    if (tokens[i] !== 'grep') return false; // diff, show and log are how code-tools.md says to read refs
    if (namesAnotherRef(raw)) return false; // Serena cannot read another ref, so git is the way
    const rest = tokens.slice(i + 1);
    const dash = rest.indexOf('--');
    // Pathspecs: everything after `--`, else the words that look like paths (the pattern and a ref do not).
    const specs = dash >= 0 ? rest.slice(dash + 1) : rest.filter((t) => !t.startsWith('-') && t.includes('/'));
    if (specs.length === 0) return under(cwd); // no pathspec: the whole tree
    return specs.some((s) => tsWord(s, cwd) || codeDir(posix.resolve(cwd, s)) || /\*\.tsx?$/.test(s));
  }
  const cmd = tokens[0];
  if (cmd === 'perl' && perlInPlace(tokens)) return false; // a write
  if (!READERS.has(cmd)) return false;
  const args = tokens.slice(1);
  if (cmd === 'sed' && args.some((t) => t === '--in-place' || /^-[a-zA-Z]*i/.test(t))) return false; // a write
  const plain = args.filter((t) => !t.startsWith('-'));
  if (plain.some((w) => tsWord(w, cwd))) return true;
  const recursive =
    cmd === 'rg' ||
    cmd === 'ag' ||
    (/^e?f?grep$/.test(cmd) && args.some((t) => t === '--recursive' || /^-[a-zA-Z]*[rR]/.test(t)));
  if (!recursive || limitsToOtherTypes(args) || (/grep$/.test(cmd) && excludesTypeScript(args))) return false;
  const paths = plain.slice(1); // plain[0] is the pattern
  return (paths.length === 0 ? ['.'] : paths).some((w) => {
    const path = posix.resolve(cwd, w);
    // A glob or a variable is expanded by the shell, so what it names cannot be checked here: it counts as code.
    return codeDir(path) && (/[*?[\]{}$]/.test(w) || holdsTypeScript(path));
  });
}

/** Cuts heredoc bodies: they are file content, not commands. */
function withoutHeredocs(command) {
  const lines = command.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    out.push(lines[i]);
    const m = /<<-?\s*(['"]?)(\w+)\1/.exec(lines[i]);
    if (m) {
      i++;
      while (i < lines.length && lines[i].trim() !== m[2]) i++;
    }
  }
  return out.join('\n');
}

/**
 * Splits a line into commands on ; && || | & newline ( ) and backticks outside quotes (a quoted `\|` or `;` is part of
 * an argument). Inside double quotes only `$(` and backticks still start a command.
 */
function splitCommands(command) {
  const parts = [];
  let cur = '';
  let quote = '';
  const cut = () => {
    parts.push(cur);
    cur = '';
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote === "'") {
      if (c === "'") quote = '';
      cur += c;
    } else if (quote === '"') {
      if (c === '"') quote = '';
      else if (c === '`' || (c === '$' && command[i + 1] === '(')) {
        cut();
        if (c === '$') i++;
        continue;
      } else if (c === '\\') {
        cur += c + (command[++i] ?? '');
        continue;
      }
      cur += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      cur += c;
    } else if (c === '\\') {
      cur += c + (command[++i] ?? '');
    } else if (c === '&' && command[i + 1] === '>') {
      cur += c; // &>file is a redirect, not a separator
    } else if ('&|;\n()`'.includes(c)) {
      cut();
    } else if (c === '$' && command[i + 1] === '(') {
      cut();
      i++;
    } else {
      cur += c;
    }
  }
  cut();
  return parts;
}

/**
 * True when the line carries the marker as a real shell comment with a reason: `# serena-fallback: <what failed>`.
 * A `#` counts only outside quotes and at the start of a word; the same word in an echo, a quoted string, a heredoc
 * body or with an empty reason is not a fallback claim.
 */
function hasFallbackComment(command) {
  let quote = '';
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote !== '') {
      if (c === '\\' && quote === '"') i++;
      else if (c === quote) quote = '';
    } else if (c === '\\') i++;
    else if (c === "'" || c === '"') quote = c;
    else if (c === '#' && (i === 0 || /\s/.test(command[i - 1]))) {
      const comment = command.slice(i + 1, command.indexOf('\n', i) < 0 ? undefined : command.indexOf('\n', i));
      if (new RegExp(`^\\s*${FALLBACK}:\\s*\\S`).test(comment)) return true;
      i += comment.length; // the rest of this line is a comment: nothing in it can open a quote
    }
  }
  return false;
}

/** A scripting one-liner opens the file inside its own quotes: a .ts path in THAT command counts as a read. */
function scriptReadsCode(tokens, segment, cwd) {
  if (!tokens.some((t) => INTERPRETER.test(stripQuotes(t))) || perlInPlace(tokens)) return false;
  return (segment.match(/[\w./@-]+\.(?:ts|tsx|mts|cts)\b/g) ?? []).some((w) => tsWord(w, cwd));
}

function bashDenied(commandIn, cwdIn) {
  const command = withoutHeredocs(commandIn);
  if (hasFallbackComment(command)) return false;
  let cwd = typeof cwdIn === 'string' && cwdIn !== '' ? posix.resolve(cwdIn) : ROOT;
  for (const segment of splitCommands(command)) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    if (tokens[0] === 'cd' && tokens[1] !== undefined) cwd = posix.resolve(cwd, unquote(tokens[1]));
    else if (tokens.length > 0 && (scriptReadsCode(tokens, segment, cwd) || readsCode(tokens, cwd, command, segment)))
      return true;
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

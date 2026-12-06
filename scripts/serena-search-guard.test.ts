import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Runs scripts/serena-search-guard.mjs the way Claude Code does: hook JSON on stdin, decision JSON on stdout.
// The guard's checkout root is the folder above the script, so these tests use this repo's own root as "the checkout".
const guard = resolve(__dirname, 'serena-search-guard.mjs');
const root = resolve(__dirname, '..');

function run(event: unknown): { status: number | null; out: string } {
  const r = spawnSync('node', [guard], { input: JSON.stringify(event), encoding: 'utf8' });
  return { status: r.status, out: r.stdout };
}
const bash = (command: string, cwd = root) => run({ tool_name: 'Bash', cwd, tool_input: { command } });
const grep = (tool_input: unknown, cwd = root) => run({ tool_name: 'Grep', cwd, tool_input });
const denied = (r: { status: number | null; out: string }): boolean =>
  r.status === 0 && r.out !== '' && JSON.parse(r.out).hookSpecificOutput.permissionDecision === 'deny';

describe('serena-search-guard.mjs', () => {
  // The commands below are the ones the haiku Implementers ran in the /dev-build 336 simulation.
  it.each([
    'cat packages/contracts/src/agent-kinds.ts',
    'ls packages/contracts/src && cat packages/contracts/src/agent-kinds.ts && echo ----',
    'sed -n 40,200p packages/contracts/src/schemas/rules.ts',
    'cat packages/contracts/src/schemas/agents.ts | head -150',
    'cat images/runner/test/harness.ts | head -150; echo "=== grep effort"',
    'head -40 "apps/api/src/main.tsx"',
    'grep -n effort packages/contracts/src/schemas/rules.ts',
    'grep -rni "effort" packages/ --include=*.ts',
    'grep -rn effort apps packages',
    'rg effort packages/core',
    'rg effort',
    `cat ${root}/apps/web/src/a.ts`,
  ])('denies %j in the checkout', (command) => {
    const r = bash(command);
    expect(denied(r)).toBe(true);
    expect(JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason).toContain('mcp__serena__find_symbol');
  });

  // Seen in the /dev-build 336 run 6 (a harmless redirect used to make the guard treat the command as a write), and
  // the other ways to dump TypeScript that the first version missed.
  it.each([
    'ls packages/db && cat packages/db/drizzle.config.ts 2>/dev/null; cat packages/db/package.json | head -40',
    'cat packages/db/drizzle.config.ts 2>&1',
    'cat packages/core/src/a.ts >/dev/null 2>&1 || echo no',
    'cat packages/core/src/a.ts &>/dev/null',
    'cat packages/core/src/a.ts > /tmp/copy.txt',
    'cat < packages/core/src/a.ts',
    '(cd packages/core && cat src/a.ts)',
    'echo $(cat packages/core/src/a.ts)',
    'echo `head -5 packages/core/src/a.ts`',
    'git grep -n model -- apps/api/src',
    'git grep -l buildRunJob -- apps packages',
    'git -C . grep -n effort',
    'git grep -n effort packages/core/src/a.ts',
    'git ls-files packages | xargs cat',
    'git ls-files | xargs grep effort',
    "find packages -name '*.ts' -exec cat {} \\;",
    "find apps -name '*.tsx' -exec grep -n effort {} +",
    "perl -ne 'print' packages/core/src/a.ts",
    'python3 -c "print(open(\'packages/core/src/a.ts\').read())"',
    'tac packages/core/src/a.ts',
    'cut -c1-80 packages/core/src/a.ts',
    'timeout 5 cat packages/core/src/a.ts',
    'bat packages/core/src/a.ts',
    'less packages/core/src/a.ts',
    'nl packages/core/src/a.ts',
  ])('denies %j', (command) => {
    expect(denied(bash(command))).toBe(true);
  });

  it.each([
    'ls packages/db 2>/dev/null | head',
    'cat package.json 2>&1',
    'cat docs/runbooks/runner-pod.md 2>/dev/null; wc -l packages/core/src/a.ts',
    'cat images/runner/agents/claude/commands.sh',
    'git grep -n "336" origin/main -- docs/superpowers/plans/ | head -20',
    'git grep -ln "#336" origin/main -- docs',
    'git grep -ln "#336\\|issues/336" origin/main -- docs | head',
    'echo "a; cat packages/core/src/a.ts"',
    'git ls-files packages/core | grep -iE "rout|rule" | grep -v test',
    'git status --short && git log --oneline -3 && git add -A && git commit -q -m x',
    'git diff --stat',
    'find packages -name "*.ts" | wc -l',
    'ls docs | xargs cat',
    'grep -n graph .agent/skills/dev-plan/scripts/dev-plan.mjs',
    'wc -l packages/core/src/a.ts',
    "cat >> packages/core/src/a.test.ts <<'EOF'\ncat packages/core/src/b.ts\nEOF",
    'echo done > packages/core/src/a.ts',
    'sed -i s/a/b/ packages/core/src/a.ts 2>/dev/null',
  ])('allows %j', (command) => {
    expect(bash(command)).toEqual({ status: 0, out: '' });
  });

  // A reviewer searches the base branch, and Serena cannot read another ref (code-tools.md: use git there).
  it.each([
    'git grep -n withOrg origin/main -- packages/db',
    'git grep -n withOrg origin/main packages/db/src',
    'git -C . grep -n "with org" origin/release/1.2 -- apps',
    'git grep -n withOrg refs/remotes/origin/main -- packages',
    'git grep -n withOrg 61bcf252 -- packages',
    'git grep -n withOrg HEAD~1 -- packages',
    'git grep -n -e withOrg main:packages/db',
    'git grep -n -A 3 withOrg origin/main -- packages',
  ])('allows %j, a search of another ref', (command) => {
    expect(bash(command)).toEqual({ status: 0, out: '' });
  });

  it.each([
    'git grep -n withOrg -- packages/db',
    'git grep -n withOrg HEAD -- packages/db',
    'git grep -n "see origin/main" -- packages/db',
    'git grep -n main -- packages/db',
    'git grep -n -e origin/main -- packages/db',
    'git grep -n withOrg -- origin/main packages/db',
  ])('denies %j, a search of the checkout', (command) => {
    expect(denied(bash(command))).toBe(true);
  });

  it('denies a cd into a code folder followed by a recursive grep', () => {
    expect(denied(bash('cd packages/core && grep -rn effort .'))).toBe(true);
  });

  it.each([
    `cd ${root}-wt/336 && cat packages/contracts/src/agent-kinds.ts`,
    'cat /tmp/x/notes.ts',
    'cat docs/runbooks/runner-pod.md',
    'grep -rn effort docs .agent',
    'grep -rn effort packages --include=*.md',
    'rg effort -g "*.md" docs',
    'git diff -- packages/core/src/a.ts',
    'git log --stat | head -20',
    'pnpm --filter @agentdesk/contracts exec vitest run src/schemas/rules.test.ts',
    "cat >> packages/contracts/src/schemas/rules.test.ts <<'EOF'\nit('x', () => {});\nEOF",
    "sed -i 's/a/b/' packages/core/src/a.ts",
    'echo ok > packages/core/src/a.ts',
    'cat package.json',
    // An edit script (heredoc body cut) followed by a test run or git command that names a .ts file is not a read.
    "python3 - <<'E'\nprint(1)\nE\npnpm exec vitest run packages/core/src/a.test.ts",
    "python3 - <<'E'\nprint(1)\nE\ngit diff --stat packages/core/src/a.ts",
    // perl -i edits in place, the same as sed -i.
    "perl -pi -e 's/a/b/' packages/core/src/a.ts",
    'f=packages/core/src/a.ts; perl -0pi -e "s/a/b/" $f',
    "perl -i.bak -pe 's/a/b/' packages/core/src/a.ts",
    'cat packages/core/src/a.ts # serena-fallback: find_symbol returned []',
    'grep -rn "\\.skip" packages # serena-fallback: Serena cannot create a file',
  ])('allows %j', (command) => {
    expect(bash(command)).toEqual({ status: 0, out: '' });
  });

  // A scripting interpreter is matched by basename and version, also inside a shell -c wrapper; a stray `-i` or the
  // word perl elsewhere on the line does not make a read a write.
  it.each([
    `python3.12 -c "print(open('packages/core/src/a.ts').read())"`,
    `/usr/bin/python3 -c "print(open('packages/core/src/a.ts').read())"`,
    `bash -c "python3 -c 'print(open(1))' packages/core/src/a.ts"`,
    `python3 -c "print(open('packages/core/src/a.ts').read())" perl -i`,
    `perl -e 'print' -- -i packages/core/src/a.ts`,
    `/usr/bin/perl -ne 'print' packages/core/src/a.ts`,
  ])('denies %j, a scripting read of TypeScript', (command) => {
    expect(denied(bash(command))).toBe(true);
  });

  it.each([
    `bash -c "perl -pi -e 's/a/b/' packages/core/src/a.ts"`,
    `/usr/bin/perl -pi -e 's/a/b/' packages/core/src/a.ts`,
  ])('allows %j, an in-place edit', (command) => {
    expect(bash(command)).toEqual({ status: 0, out: '' });
  });

  // The marker is a shell comment with a reason, added after a failed attempt. Anything else is not a fallback.
  it.each([
    'cat apps/api/src/x.ts; echo serena-fallback',
    'cat apps/api/src/x.ts # serena-fallback',
    'cat apps/api/src/x.ts # serena-fallback:',
    'cat apps/api/src/x.ts # serena-fallback:   ',
    'grep "serena-fallback: x" apps/api/src/x.ts',
    'cat apps/api/src/x.ts "# serena-fallback: x"',
    "cat apps/api/src/x.ts 'a # serena-fallback: x'",
    "cat apps/api/src/x.ts <<'EOF'\n# serena-fallback: x\nEOF",
  ])('denies %j, the marker is not a comment with a reason', (command) => {
    expect(denied(bash(command))).toBe(true);
  });

  // #414: Serena's own remind hook counts search_for_pattern as a grep, so the reason must lead with the symbolic tools.
  it('names the symbolic tools before search_for_pattern and calls the text search a last resort', () => {
    const reason: string = JSON.parse(bash('cat apps/api/src/x.ts').out).hookSpecificOutput.permissionDecisionReason;
    const at = (tool: string) => reason.indexOf(tool);
    expect(at('mcp__serena__get_symbols_overview')).toBeGreaterThan(-1);
    expect(at('mcp__serena__get_symbols_overview')).toBeLessThan(at('mcp__serena__search_for_pattern'));
    expect(at('mcp__serena__find_symbol')).toBeLessThan(at('mcp__serena__search_for_pattern'));
    expect(at('mcp__serena__find_referencing_symbols')).toBeLessThan(at('mcp__serena__search_for_pattern'));
    expect(reason).toContain('last resort');
    expect(reason).not.toContain('is the text search');
  });

  it('names the search and edit tools and says the whole line was blocked', () => {
    const reason: string = JSON.parse(bash('cat apps/api/src/x.ts').out).hookSpecificOutput.permissionDecisionReason;
    for (const tool of [
      'mcp__serena__search_for_pattern',
      'mcp__serena__replace_content',
      'mcp__serena__replace_symbol_body',
      'mcp__serena__insert_after_symbol',
      'mcp__serena__insert_before_symbol',
    ]) {
      expect(reason).toContain(tool);
    }
    expect(reason).toContain('nothing in it ran');
  });

  it('tells the agent a resume or earlier disconnect is not a failure', () => {
    const r = bash('cat apps/api/src/x.ts; echo serena-fallback');
    expect(JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason).toContain(
      'A resume or an earlier disconnect',
    );
  });

  // Wrongly blocked in a QA run: a search that skips TypeScript, and one over files that hold none.
  it.each([
    'grep -rIl tmux --exclude=*.ts --exclude=*.tsx .',
    'grep -rn tmux --exclude=\'*.ts\' --exclude="*.tsx" apps packages',
    'grep -rn tui images/runner/agents',
    'cd images/runner && grep -n "tui\\|FLICKER" -r agents entrypoint.sh ../../docs/adr 2>/dev/null',
    'grep -rn tui images/runner/no-such-file images/runner/agents',
  ])('allows %j, a recursive search that reads no TypeScript', (command) => {
    expect(bash(command)).toEqual({ status: 0, out: '' });
  });

  it.each([
    'grep -rn tmux --exclude=*.ts .',
    'grep -rn tmux --exclude=*.tsx packages',
    'grep -rn tmux --exclude=*.test.ts --exclude=*.test.tsx packages',
    'grep -rn tmux --exclude-dir=*.ts --exclude-dir=*.tsx packages',
    'rg tmux --exclude=*.ts --exclude=*.tsx packages',
    'grep -rn tui images/runner',
    'grep -rn tui images/runner/agents images/runner/test',
    'grep -rn tui images/*/test',
    'grep -rn tui "$DIR" apps/$NAME',
  ])('denies %j, a recursive search that can read TypeScript', (command) => {
    expect(denied(bash(command))).toBe(true);
  });

  it('denies the Grep tool over TypeScript and over a code folder', () => {
    expect(denied(grep({ pattern: 'effort', path: 'packages/core' }))).toBe(true);
    expect(denied(grep({ pattern: 'effort', glob: '*.ts' }))).toBe(true);
    expect(denied(grep({ pattern: 'effort', type: 'ts' }))).toBe(true);
    expect(denied(grep({ pattern: 'effort' }))).toBe(true);
  });

  it('allows the Grep tool over docs, other file types and other trees', () => {
    expect(denied(grep({ pattern: 'effort', path: 'docs' }))).toBe(false);
    expect(denied(grep({ pattern: 'effort', glob: '*.md' }))).toBe(false);
    expect(denied(grep({ pattern: 'effort', path: `${root}-wt/336/packages` }))).toBe(false);
  });

  it('never guards Read or Serena tools, which Edit and the agent need', () => {
    expect(run({ tool_name: 'Read', cwd: root, tool_input: { file_path: `${root}/apps/a.ts` } })).toEqual({
      status: 0,
      out: '',
    });
    expect(run({ tool_name: 'mcp__serena__find_symbol', tool_input: {} })).toEqual({ status: 0, out: '' });
  });

  it('finds the same checkout root when run through a symlink to it', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'search-guard-'));
    try {
      symlinkSync(guard, join(tmp, 'g.mjs'));
      const event = { tool_name: 'Bash', cwd: root, tool_input: { command: 'cat apps/web/src/a.ts' } };
      const r = spawnSync('node', [join(tmp, 'g.mjs')], { input: JSON.stringify(event), encoding: 'utf8' });
      expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.each(['', 'not json', '[]', 'null'])('allows unparseable input %j', (text) => {
    const r = spawnSync('node', [guard], { input: text, encoding: 'utf8' });
    expect({ status: r.status, out: r.stdout }).toEqual({ status: 0, out: '' });
  });
});

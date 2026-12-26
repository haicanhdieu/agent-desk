import { describe, expect, it } from 'vitest';
import { hiddenCommentMessage } from '../agents/comment-guard.mjs';
import { parseCommands } from '../agents/shell-words.mjs';

// Made-up CLIs on purpose: the module knows no code host, the rules are data.
const RULES = JSON.stringify([
  { words: ['hosty', 'pr', 'comment'], notWith: ['--web', '-w'] },
  { words: ['other', 'note'] },
]);
const env = { AGENTDESK_COMMENT_COMMANDS: RULES };
const check = (command: unknown): string | null => hiddenCommentMessage({ toolInput: { command }, env });

const MESSAGE =
  'This command posts a comment but hides its output, so Agent Desk cannot link the comment to this run and a command in it would not start. Nothing was posted. Run it again without hiding or capturing its output. Hiding only errors with `2>/dev/null` is fine.';

describe('hiddenCommentMessage', () => {
  it.each([
    'hosty pr comment 5 --body x >/dev/null',
    'hosty pr comment 5 --body x &> /dev/null',
    'hosty pr comment 5 --body x > out.txt && echo ok',
    'url=$(hosty pr comment 5 --body x)',
    'url=`hosty pr comment 5 --body x`',
    '{ hosty pr comment 5 --body x; } >/dev/null',
    'hosty pr comment 5 --body x | cat >/dev/null',
    "bash -lc 'hosty pr comment 5 --body x >/dev/null'",
    'cd /w && TOKEN=x hosty pr comment 5 --body x 1>/dev/null',
  ])('refuses %s', (command) => {
    expect(check(command)).toBe(MESSAGE);
  });

  it.each([
    'hosty pr comment 5 --body x >> log.txt',
    'hosty pr comment 5 --body x >| log.txt',
    'hosty pr comment 5 --body x 2>&1 >/dev/null',
    'hosty pr comment 5 --body x >/dev/null 2>&1',
    '(hosty pr comment 5 --body x) >/dev/null',
    "bash -c 'hosty pr comment 5 --body x' >/dev/null",
    'echo "$(hosty pr comment 5 --body x)"',
    'if true; then hosty pr comment 5 --body x; fi >/dev/null',
    'for n in 1 2; do hosty pr comment $n --body x >/dev/null; done',
    "hosty pr comment 5 --body \"$(cat <<'EOF'\nit's > here)\nEOF\n)\" >/dev/null",
    'hosty pr comment 5 --body x \\\n  >/dev/null',
    'other note 5 >/dev/null || echo failed',
  ])('refuses also %s', (command) => {
    expect(check(command)).toBe(MESSAGE);
  });

  it('refuses an argument list that runs a shell', () => {
    expect(check(['/bin/bash', '-lc', 'hosty pr comment 5 >/dev/null'])).toBe(MESSAGE);
  });

  it.each([
    'hosty pr comment 5 --body x',
    'hosty pr comment 5 --body x 2>/dev/null',
    'hosty pr comment 5 --body x 2>&1 | tail -1',
    'hosty pr comment 5 --body "a > b"',
    "hosty pr comment 5 --body 'run $(x) > y'",
    'echo "hosty pr comment 5" >/dev/null',
    'hosty pr view 5 >/dev/null',
    'hosty pr comment 5 --web >/dev/null',
    'make test >/dev/null && hosty pr comment 5 --body x',
  ])('allows %s', (command) => {
    expect(check(command)).toBeNull();
  });

  it.each([
    'hosty pr comment 5 --body x >&2',
    'hosty pr comment 5 --body x >/dev/stderr',
    '{ hosty pr comment 5 >&2; } >/dev/null',
    'hosty pr comment 5 --body "$(date)"',
    'hosty pr comment 5 --body x # >/dev/null',
    '[[ $a > $b ]] && hosty pr comment 5 --body x',
    '(( 2 > 1 )) && hosty pr comment 5 --body x',
  ])('allows also %s', (command) => {
    expect(check(command)).toBeNull();
  });

  it('allows a here-document whose text holds > signs', () => {
    expect(
      check("hosty pr comment 5 --body-file - <<'EOF'\n> quoted\nhosty pr comment 1 >/dev/null\nEOF\n"),
    ).toBeNull();
    expect(check('cat <<-END >notes.txt\n\thosty pr comment 1 >/dev/null\n\tEND\nhosty pr comment 5')).toBeNull();
  });

  const hidden = 'hosty pr comment 5 >/dev/null';
  it.each([
    ['broken quotes', { command: `${hidden} "oops` }, RULES],
    ['bad rules JSON', { command: hidden }, '{'],
    ['rules of the wrong shape', { command: hidden }, '[{"words":"hosty"}]'],
    ['a rule with no words', { command: hidden }, '[{"words":[]}]'],
    ['no rules', { command: hidden }, undefined],
    ['input over 64 KiB', { command: `${hidden} # ${'x'.repeat(64 * 1024)}` }, RULES],
    ['a tool with no command', { file_path: '/tmp/a' }, RULES],
    ['no tool input', undefined, RULES],
    ['a command that is not text', { command: [1, 2] }, RULES],
  ])('allows on %s', (_name, toolInput, rules) => {
    expect(hiddenCommentMessage({ toolInput, env: { AGENTDESK_COMMENT_COMMANDS: rules } })).toBeNull();
  });
});

describe('parseCommands', () => {
  it('splits a line into commands and marks the hidden ones', () => {
    expect(parseCommands('a "b c"; d \'e\' >f && g | h')).toEqual([
      { words: ['a', 'b c'], hidden: false },
      { words: ['d', 'e'], hidden: true },
      { words: ['g'], hidden: false },
      { words: ['h'], hidden: false },
    ]);
  });

  it.each(['a "b', "a 'b", 'a $(b', 'a `b', '{ a;', 'a )', 'cat <<EOF\nno end', 'case x in y) a;; esac'])(
    'returns nothing when it cannot be sure: %s',
    (line) => {
      expect(parseCommands(line)).toEqual([]);
    },
  );
});

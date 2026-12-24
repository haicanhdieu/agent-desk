import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { findPostedClaim, flatten, parseShapes, postedLine, reportPostedComments } from '../agents/comment-claims.mjs';

interface Fixture {
  toolInput: unknown;
  toolResult?: unknown;
  expected: string[];
}
const fixture = (name: string): Fixture =>
  JSON.parse(readFileSync(new URL(`./fixtures/comment-claims/${name}`, import.meta.url), 'utf8')) as Fixture;

const GITHUB = JSON.stringify([
  { kind: 'link', pattern: '#issuecomment-(\\d+)' },
  { kind: 'json', field: 'id', whenKey: 'issue_url' },
]);
const GITLAB = JSON.stringify([
  { kind: 'link', pattern: '#note_(\\d+)' },
  { kind: 'json', field: 'id', whenKey: 'noteable_type' },
]);

const run = (name: string, envValue: string | undefined): { ids: string[]; lines: string[] } => {
  const f = fixture(name);
  const lines: string[] = [];
  const shapes = parseShapes(envValue);
  const ids = findPostedClaim({ toolInput: f.toolInput, toolResult: f.toolResult, shapes })?.ids ?? [];
  reportPostedComments({
    toolInput: f.toolInput,
    toolResult: f.toolResult,
    env: { AGENTDESK_COMMENT_ID_SHAPES: envValue },
    write: (l: string) => lines.push(l),
  });
  return { ids, lines };
};

const decode = (line: string): unknown => {
  expect(line.startsWith('agentdesk: posted ')).toBe(true);
  return JSON.parse(Buffer.from(line.slice('agentdesk: posted '.length), 'base64').toString('utf8'));
};

describe('comment claims', () => {
  it.each([
    ['a-gh-comment-stdout.json', GITHUB],
    ['b-gh-api-comment.json', GITHUB],
    ['b2-gh-api-comment-no-html-url.json', GITHUB],
    ['c-gitlab-note.json', GITLAB],
    ['g-hostile.json', GITHUB],
  ])('claims exactly the one posted id of %s', (name, env) => {
    const { ids, lines } = run(name, env);
    expect(ids).toEqual(fixture(name).expected);
    expect(lines).toHaveLength(1);
    expect(decode(lines[0] as string)).toEqual(fixture(name).expected);
  });

  it.each([
    ['b3-gh-api-issue.json', GITHUB],
    ['d-list-several-ids.json', GITHUB],
    ['e-id-in-input.json', GITHUB],
    ['f-mcp-comment-added.json', GITHUB],
    ['h-no-tool-response.json', GITHUB],
    ['h-empty-result.json', GITHUB],
  ])('claims nothing for %s', (name, env) => {
    const { ids, lines } = run(name, env);
    expect(ids).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('never writes tool text, even a fake posted line in a hostile result', () => {
    const { lines } = run('g-hostile.json', GITHUB);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('pwn');
    expect(lines[0]).not.toContain('W10=');
    expect(lines[0]?.length).toBeLessThan(100);
  });

  it('does not take the gitlab discussion id', () => {
    const f = fixture('c-gitlab-note.json');
    const ids = findPostedClaim({ toolInput: f.toolInput, toolResult: f.toolResult, shapes: parseShapes(GITLAB) })?.ids;
    expect(ids).toHaveLength(1);
    expect(ids).not.toContain('9a8b7c6d5e4f');
  });

  it('bad or missing env claims nothing', () => {
    for (const env of [
      undefined,
      '',
      'not json',
      '{}',
      '[{"kind":"nope"}]',
      JSON.stringify([{ kind: 'link', pattern: '(' }]),
    ]) {
      expect(parseShapes(env)).toEqual([]);
    }
    expect(parseShapes(JSON.stringify([{ kind: 'link', pattern: 'a' }]))).toEqual([]);
    expect(parseShapes(JSON.stringify([{ kind: 'link', pattern: '(a)(b)' }]))).toEqual([]);
    expect(parseShapes(JSON.stringify([{ kind: 'json', field: 'id' }]))).toEqual([]);
    const { lines } = run('a-gh-comment-stdout.json', 'not json');
    expect(lines).toEqual([]);
  });

  it('flatten reads nested content blocks and bounds its size', () => {
    expect(flatten({ content: [{ type: 'text', text: 'hi' }], n: 3 })).toContain('hi');
    expect(flatten(null)).toBe('');
    expect(flatten('x'.repeat(2 * 1024 * 1024)).length).toBeLessThanOrEqual(1024 * 1024);
  });

  it('postedLine round-trips through base64 JSON and refuses bad ids', () => {
    expect(decode(postedLine(['1', '22']) as string)).toEqual(['1', '22']);
    expect(postedLine([])).toBeNull();
    expect(postedLine([''])).toBeNull();
    expect(postedLine(['x'.repeat(65)])).toBeNull();
    expect(postedLine(Array.from({ length: 21 }, (_, i) => String(i)))).toBeNull();
    expect(postedLine(Array.from({ length: 20 }, (_, i) => String(i)))).not.toBeNull();
  });

  it('never throws, even when write does', () => {
    const f = fixture('a-gh-comment-stdout.json');
    expect(() =>
      reportPostedComments({
        toolInput: f.toolInput,
        toolResult: f.toolResult,
        env: { AGENTDESK_COMMENT_ID_SHAPES: GITHUB },
        write: () => {
          throw new Error('boom');
        },
      }),
    ).not.toThrow();
  });

  describe('a call that posts several comments', () => {
    const sha = (w: string): string => createHash('sha256').update(w, 'utf8').digest('hex');
    const claim = (toolInput: unknown, toolResult: unknown, env = GITHUB) =>
      findPostedClaim({ toolInput, toolResult, shapes: parseShapes(env) });
    const links = (...ids: string[]): string => ids.map((i) => `https://x/y#issuecomment-${i}`).join('\n');
    const report = (toolInput: unknown, toolResult: unknown): string[] => {
      const lines: string[] = [];
      reportPostedComments({
        toolInput,
        toolResult,
        env: { AGENTDESK_COMMENT_ID_SHAPES: GITHUB },
        write: (l: string) => lines.push(l),
      });
      return lines;
    };

    it('claims every posted id of i-two-posts-one-call.json with the digests of its command words', () => {
      const f = fixture('i-two-posts-one-call.json');
      const lines = report(f.toolInput, f.toolResult);
      expect(lines).toHaveLength(1);
      expect(decode(lines[0] as string)).toEqual({ ids: f.expected, commands: [sha('dev-review')] });
    });

    it('claims nothing for k-two-posts-body-file.json', () => {
      const { lines } = run('k-two-posts-body-file.json', GITHUB);
      expect(lines).toEqual([]);
    });

    it('claims nothing for a list read with no command word', () => {
      expect(claim({ command: 'gh api repos/a/b/issues/7/comments' }, links('1', '2'))).toBeNull();
    });

    it('a list read that has the command word in its input claims the listed ids with the digest (known gap)', () => {
      const input = { command: 'gh api x --jq \'select(.body|startswith("/dev-review"))\'' };
      expect(claim(input, links('1', '2'))).toEqual({ ids: ['1', '2'], commands: [sha('dev-review')] });
    });

    it('a single post whose input has another /word keeps today claim with no digests', () => {
      const input = { command: 'cd /workspace && gh pr comment 8 --body-file cmd.md' };
      expect(claim(input, links('5'))).toEqual({ ids: ['5'], commands: null });
    });

    it('does not count /tmp/x or 2>/dev/null as command words', () => {
      const input = { command: 'gh pr comment 1 -F /tmp/x 2>/dev/null; gh pr comment 2 -F /tmp/y' };
      expect(claim(input, links('1', '2'))).toBeNull();
    });

    it('a command word on a heredoc line counts', () => {
      const input = { command: 'gh pr comment 8 -F - <<EOF\n/dev-review now\nEOF\ngh issue comment 9 -b hi' };
      expect(claim(input, links('1', '2'))).toEqual({ ids: ['1', '2'], commands: [sha('dev-review')] });
    });

    it('a quoted or = prefixed word counts', () => {
      const input = { command: "gh pr comment 8 --body='/a-1' ; gh issue comment 1 -b x" };
      expect(claim(input, links('701', '702'))?.commands).toEqual([sha('a-1')]);
    });

    it('a two-note GitLab call claims both notes with the digest', () => {
      const result = [
        { id: 4201, noteable_type: 'Issue', body: 'x' },
        { id: 4202, noteable_type: 'MergeRequest', body: '/dev-review' },
      ];
      const input = { command: 'glab issue note 1 -m x && glab mr note 2 -m "/dev-review"' };
      expect(claim(input, result, GITLAB)).toEqual({ ids: ['4201', '4202'], commands: [sha('dev-review')] });
    });

    it('a two-note GitLab call that prints links claims both notes', () => {
      const result =
        'https://gitlab.example/g/p/-/issues/1#note_4301\nhttps://gitlab.example/g/p/-/merge_requests/2#note_4302';
      const input = { command: 'glab issue note 1 -m x && glab mr note 2 -m "/dev-review"' };
      expect(claim(input, result, GITLAB)).toEqual({ ids: ['4301', '4302'], commands: [sha('dev-review')] });
    });

    it('a command word after a tab or a CRLF counts', () => {
      const input = { command: 'gh pr comment 1 -b\t/tabbed\r\n/next-line\r\ngh issue comment 2 -b x' };
      expect(claim(input, links('701', '702'))?.commands).toEqual([sha('tabbed'), sha('next-line')]);
    });

    it('more than 20 ids claims nothing', () => {
      const ids = Array.from({ length: 21 }, (_, i) => String(i + 1));
      expect(claim({ command: 'x "/dev-review"' }, links(...ids))).toBeNull();
    });

    it('more than 16 distinct words claims nothing', () => {
      const words = Array.from({ length: 17 }, (_, i) => `"/w${i}"`).join(' ');
      expect(claim({ command: words }, links('1', '2'))).toBeNull();
    });

    it('prints digests, never input text', () => {
      const lines = report({ command: 'echo "/secret-word-xyz" "/dev-review"' }, links('1', '2'));
      const text = Buffer.from((lines[0] as string).slice('agentdesk: posted '.length), 'base64').toString('utf8');
      expect(text).not.toContain('secret');
      expect(text).not.toContain('dev-review');
      expect(decode(lines[0] as string)).toEqual({
        ids: ['1', '2'],
        commands: [sha('secret-word-xyz'), sha('dev-review')],
      });
    });
  });
});

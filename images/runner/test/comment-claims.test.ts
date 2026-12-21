import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  findPostedCommentIds,
  flatten,
  parseShapes,
  postedLine,
  reportPostedComments,
} from '../agents/comment-claims.mjs';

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
  const ids = findPostedCommentIds({ toolInput: f.toolInput, toolResult: f.toolResult, shapes });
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
    const ids = findPostedCommentIds({ toolInput: f.toolInput, toolResult: f.toolResult, shapes: parseShapes(GITLAB) });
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
});

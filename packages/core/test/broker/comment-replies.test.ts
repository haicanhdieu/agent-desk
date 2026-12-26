import { describe, expect, it } from 'vitest';
import type { CompiledCommentReply } from '../../src/broker/grant';
import { matchCommentReply, isMutationOf, readCommentId } from '../../src/broker/comment-replies';

const NUMBER = '^(\\d+)$';
const gitlab = '/api/v4/projects/acme%2Fweb/merge_requests/*';
const rule = (path: string, at: (string | number)[], id = NUMBER): CompiledCommentReply => ({
  host: 'code.test',
  path,
  at,
  id,
});
const RULES = [
  rule('/graphql', ['data', 'addComment', 'commentEdge', 'node', 'url'], '#issuecomment-(\\d+)$'),
  rule('/repos/acme/web/issues/*/comments', ['id']),
  rule(`${gitlab}/notes`, ['id']),
  rule(`${gitlab}/discussions`, ['notes', 0, 'id']),
  rule(`${gitlab}/discussions/*/notes`, ['id']),
  rule('/scm/acme/web/comments', ['id'], '^([\\w-]+)$'),
];
const URL99 = 'https://code.test/acme/web/pull/7#issuecomment-99';

function read(path: string, body: string): string | null {
  for (const r of matchCommentReply(RULES, { host: 'code.test', port: 443, path })) {
    const id = readCommentId(r, body);
    if (id !== null) return id;
  }
  return null;
}

describe('the id of a created comment', () => {
  it.each([
    ['GitHub GraphQL create', '/graphql', { data: { addComment: { commentEdge: { node: { url: URL99 } } } } }, '99'],
    ['GitHub REST create', '/repos/acme/web/issues/7/comments', { id: 99, url: URL99 }, '99'],
    ['GitLab note create', '/api/v4/projects/acme%2Fweb/merge_requests/7/notes', { id: 99, body: 'hi' }, '99'],
    [
      'GitLab discussion create',
      '/api/v4/projects/acme%2fweb/merge_requests/7/discussions',
      { id: '6a9c1750', notes: [{ id: 99 }] },
      '99',
    ],
    [
      'GitLab reply create',
      '/api/v4/projects/acme%2Fweb/merge_requests/7/discussions/6a9c/notes?x=1',
      { id: 99 },
      '99',
    ],
    ['fake create', '/scm/acme/web/comments', { id: 'c-1' }, 'c-1'],
    ['GraphQL read of one comment', '/graphql', { data: { node: { url: URL99 } } }, null],
    ['GraphQL errors with status 200', '/graphql', { data: { addComment: null }, errors: [{ message: 'no' }] }, null],
    ['a list', '/repos/acme/web/issues/7/comments', [{ id: 99 }], null],
    ['an id that is not a safe one', '/scm/acme/web/comments', { id: 'a b' }, null],
    ['an id over 64 characters', '/scm/acme/web/comments', { id: 'a'.repeat(65) }, null],
    [
      'a value over 2,048 characters',
      '/graphql',
      { data: { addComment: { commentEdge: { node: { url: 'x'.repeat(2048) + URL99 } } } } },
      null,
    ],
    ['an object as the id', '/scm/acme/web/comments', { id: { id: 1 } }, null],
    ['a number too large to be exact', '/scm/acme/web/comments', { id: 2 ** 60 }, null],
  ])('%s', (_name, path, body, expected) => {
    expect(read(path, JSON.stringify(body))).toBe(expected);
  });

  it('not JSON', () => {
    expect(read('/scm/acme/web/comments', '<html>id 99</html>')).toBeNull();
  });
});

describe('matchCommentReply', () => {
  const count = (host: string, port: number, path: string): number =>
    matchCommentReply(RULES, { host, port, path }).length;

  it('matches the host, the port and whole path segments only', () => {
    expect(count('CODE.test', 443, '/graphql')).toBe(1);
    expect(count('code.test', 8443, '/graphql')).toBe(0);
    expect(count('other.test', 443, '/graphql')).toBe(0);
    expect(count('code.test', 443, '/repos/acme/web/issues/7/comments/9')).toBe(0);
    expect(count('code.test', 443, '/repos/acme/web/issues/comments')).toBe(0);
    expect(count('code.test', 443, '/repos/acme/web/issues/7/../comments')).toBe(0);
    expect(count('code.test', 443, '/api/v4/projects/acme/web/merge_requests/7/notes')).toBe(0);
  });
});

describe('isMutationOf', () => {
  const ask = (query: string): boolean => isMutationOf(JSON.stringify({ query, variables: {} }), 'addComment');

  it.each([
    'mutation CommentCreate($input:AddCommentInput!){addComment(input: $input){commentEdge{node{url}}}}',
    '# post it\nmutation { addComment(input: {body: "a: b } {", subjectId: """x " y:"""}) { clientMutationId } }',
  ])('mutation rule: accepts the mutation that adds the comment: %s', (query) => {
    expect(ask(query)).toBe(true);
  });

  it.each([
    'query { addComment: node(id: "x") { commentEdge: id } }',
    'query { addComment { commentEdge { node { url } } } }',
    '{ addComment { url } }',
    'mutation { addComment: addStar(input: $i) { clientMutationId } }',
    'mutation { addStar(input: $i) { addComment } }',
    'mutation { addComment(input: $i) { commentEdge: subject { url } } }',
    'mutation { addStar(input: {body: "addComment"}) { clientMutationId } }',
    'mutation A { addComment(input: $i) { id } } query B { viewer { login } }',
    'mutation { addComment(input: $i) { id }',
  ])('mutation rule: refuses %s', (query) => {
    expect(ask(query)).toBe(false);
  });

  it.each(['not json', '[]', '{}', '{"query":1}', 'null'])('mutation rule: refuses the body %s', (body) => {
    expect(isMutationOf(body, 'addComment')).toBe(false);
  });
});

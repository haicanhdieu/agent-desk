import { randomUUID } from 'node:crypto';
import { PodAccessSchema, type PodAccessRun } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import {
  GrantCompileError,
  collects,
  compileGrant,
  decodeGrantSecret,
  encodeGrantSecret,
  fillPathTemplate,
  grantHosts,
  grantSecretName,
  hashProxyKey,
  isPlaceholder,
  newCollectKey,
  newPlaceholder,
  newProxyKey,
  proxyKeyMatches,
  type Grant,
} from '../../src/broker';

const run: PodAccessRun = { repoPath: 'acme/web', ticketRef: '42', boardPath: 'b/board1' };

// A plugin defined in the test: the broker never names a provider.
const testAccess = PodAccessSchema.parse({
  credentials: [
    { id: 'token', value: 'real-token-value' },
    { id: 'unused', value: 'never-swapped-value' },
  ],
  routes: [
    {
      credentialId: 'token',
      hosts: ['code.example.test'],
      methods: ['GET'],
      paths: ['/repos/{repoPath}/**'],
      attach: { kind: 'header', name: 'authorization', prefix: 'Bearer ' },
    },
    {
      credentialId: 'token',
      hosts: ['board.example.test'],
      paths: ['/boards/{boardPath}'],
      attach: { kind: 'query', name: 'token' },
    },
  ],
  env: [
    { name: 'CODE_TOKEN', credentialId: 'token', placeholderPrefix: 'ghp_' },
    { name: 'UNUSED_TOKEN', credentialId: 'unused' },
  ],
});

describe('compileGrant', () => {
  it('keeps only the values a route swaps in', () => {
    const out = compileGrant({ parts: [{ partKey: 'code', access: testAccess }], run });
    expect(out.values).toEqual({ 'code:token': 'real-token-value' });
    expect(JSON.stringify(out.values)).not.toContain('never-swapped-value');
  });

  it('namespaces credential keys by part', () => {
    const other = PodAccessSchema.parse({
      credentials: [{ id: 'token', value: 'other-value' }],
      routes: [{ credentialId: 'token', hosts: ['x.example.test'], paths: ['/a'], attach: { kind: 'basic' } }],
      env: [],
    });
    const out = compileGrant({
      parts: [
        { partKey: 'code', access: testAccess },
        { partKey: 'board', access: other },
      ],
      run,
    });
    expect(out.values).toEqual({ 'code:token': 'real-token-value', 'board:token': 'other-value' });
    expect(out.routes.map((r) => r.credentialKey)).toEqual(['code:token', 'code:token', 'board:token']);
    expect(out.routes.map((r) => r.index)).toEqual([0, 1, 2]);
  });

  it('gives each env entry a placeholder and never the value', () => {
    const out = compileGrant({ parts: [{ partKey: 'code', access: testAccess }], run });
    const code = out.env.find((e) => e.name === 'CODE_TOKEN');
    expect(code?.value).toMatch(/^ghp_agentdesk-placeholder-[0-9a-f]{32}$/);
    expect(out.env.find((e) => e.name === 'UNUSED_TOKEN')?.value).toMatch(/^agentdesk-placeholder-[0-9a-f]{32}$/);
    expect(JSON.stringify(out.env)).not.toContain('real-token-value');
    expect(out.placeholders['code:token']).toBe(code?.value);
  });

  it('gives each credential in one grant its own placeholder', () => {
    const out = compileGrant({ parts: [{ partKey: 'code', access: testAccess }], run });
    const values = out.env.map((e) => e.value);
    expect(new Set(values).size).toBe(values.length);
  });

  it('fills path templates from the run and keeps a trailing wildcard', () => {
    const out = compileGrant({ parts: [{ partKey: 'code', access: testAccess }], run });
    expect(out.routes[0]?.paths).toEqual(['/repos/acme/web/**']);
    expect(out.routes[1]?.paths).toEqual(['/boards/b/board1']);
  });

  it('drops a route whose template names a missing id', () => {
    const out = compileGrant({
      parts: [{ partKey: 'code', access: testAccess }],
      run: { repoPath: 'acme/web', ticketRef: null, boardPath: null },
    });
    expect(out.routes).toHaveLength(1);
    expect(out.routes[0]?.hosts).toEqual(['code.example.test']);
  });

  const plain = (over: Record<string, unknown>) =>
    PodAccessSchema.parse({ credentials: [{ id: 't', value: 'another-real-value' }], routes: [], env: [], ...over });

  it("returns every part's variables and one help text, apart from the credential env", () => {
    const out = compileGrant({
      parts: [
        { partKey: 'code', access: plain({ vars: [{ name: 'TOOL_HOST', value: 'a.example.test' }], help: 'first' }) },
        { partKey: 'board', access: plain({ vars: [{ name: 'BOARD_API', value: 'https://b' }], help: 'second' }) },
      ],
      run,
    });
    expect(out.vars).toEqual([
      { name: 'TOOL_HOST', value: 'a.example.test' },
      { name: 'BOARD_API', value: 'https://b' },
      { name: 'AGENTDESK_ACCESS_HELP', value: 'first\nsecond' },
    ]);
    expect(out.env).toEqual([]);
    expect(compileGrant({ parts: [{ partKey: 'code', access: testAccess }], run }).vars).toEqual([]);
  });

  it('throws when a variable takes a name already taken', () => {
    const compile =
      (...parts: Record<string, unknown>[]) =>
      () =>
        compileGrant({
          parts: parts.map((p, i) => ({ partKey: i === 0 ? ('code' as const) : ('board' as const), access: plain(p) })),
          run,
        });
    const entry = { name: 'TOOL', value: 'x' };
    const env = { env: [{ name: 'TOOL', credentialId: 't' }] };
    expect(compile({ vars: [entry] }, env)).toThrow('duplicate env name TOOL');
    expect(compile(env, { vars: [entry] })).toThrow('duplicate env name TOOL');
    expect(compile({ vars: [entry] }, { vars: [entry] })).toThrow('duplicate env name TOOL');
    expect(compile({ vars: [{ name: 'AGENTDESK_ACCESS_HELP', value: 'x' }] })).toThrow(GrantCompileError);
  });

  it('throws when a variable or the help text holds a credential value', () => {
    const compile = (over: Record<string, unknown>) => () =>
      compileGrant({ parts: [{ partKey: 'code', access: plain(over) }], run });
    expect(compile({ vars: [{ name: 'TOOL', value: 'x=another-real-value' }] })).toThrow(GrantCompileError);
    expect(compile({ help: 'use another-real-value' })).toThrow(GrantCompileError);
  });

  it('throws on a duplicate env name', () => {
    expect(() =>
      compileGrant({
        parts: [
          { partKey: 'code', access: testAccess },
          { partKey: 'board', access: testAccess },
        ],
        run,
      }),
    ).toThrow(GrantCompileError);
  });
});

describe('grantHosts', () => {
  it('lists each host once, lowercase, with its port, answer routes included', () => {
    const routes = [
      { hosts: ['API.example.test', 'git.example.test:8443'] },
      { hosts: ['api.example.test:443'] },
      { hosts: ['auth.example.test'] },
    ];
    expect(grantHosts(routes)).toEqual(['api.example.test:443', 'git.example.test:8443', 'auth.example.test:443']);
  });

  it('is empty for no route and drops a port no request can match', () => {
    expect(grantHosts([])).toEqual([]);
    expect(grantHosts([{ hosts: ['a.example.test:99999'] }])).toEqual([]);
  });
});

describe('newPlaceholder', () => {
  it('matches the shape and differs per call', () => {
    expect(newPlaceholder()).toMatch(/^agentdesk-placeholder-[0-9a-f]{32}$/);
    expect(newPlaceholder('tok_')).toMatch(/^tok_agentdesk-placeholder-[0-9a-f]{32}$/);
    expect(newPlaceholder()).not.toBe(newPlaceholder());
  });
});

describe('isPlaceholder', () => {
  it('matches what newPlaceholder made and nothing looser', () => {
    expect(isPlaceholder(newPlaceholder())).toBe(true);
    expect(isPlaceholder(newPlaceholder('tok_'))).toBe(true);
    expect(isPlaceholder(undefined)).toBe(false);
    expect(isPlaceholder('')).toBe(false);
    expect(isPlaceholder('ghp_real')).toBe(false);
    expect(isPlaceholder('agentdesk-placeholder-')).toBe(false);
    expect(isPlaceholder(`${newPlaceholder()}x`)).toBe(false);
  });
});

describe('fillPathTemplate', () => {
  it('fills a named id and percent-encodes each segment', () => {
    expect(fillPathTemplate('/r/{repoPath}/x', { ...run, repoPath: 'a b/c' })).toBe('/r/a%20b/c/x');
  });

  it.each([
    ['..', 'a/../b'],
    ['percent-encoded slash', 'a%2fb'],
    ['percent-encoded slash upper', 'a%2Fb'],
    ['percent-encoded dot', '%2e%2e/x'],
    ['backslash', 'a\\b'],
    ['at sign', 'a@evil.com'],
    ['carriage return', 'a\r\nHost: evil'],
    ['host with scheme', 'https://evil.com/x'],
    ['scheme-relative host', '//evil.com/x'],
    ['empty segment', 'a//b'],
    ['empty', ''],
  ])('refuses an id with %s', (_name, bad) => {
    expect(fillPathTemplate('/r/{repoPath}', { ...run, repoPath: bad })).toBeNull();
  });

  it('fills {repoPathEncoded} as one %2F-joined segment and keeps the rest of the path', () => {
    expect(
      fillPathTemplate('/api/v4/projects/{repoPathEncoded}/merge_requests', { ...run, repoPath: 'group/sub/proj' }),
    ).toBe('/api/v4/projects/group%2Fsub%2Fproj/merge_requests');
  });

  it.each([
    ['..', 'a/../b'],
    ['percent-encoded slash', 'a%2fb'],
    ['empty segment', 'a//b'],
    ['host with scheme', 'https://evil.com/x'],
    ['missing', null],
  ])('refuses {repoPathEncoded} for an id with %s', (_name, bad) => {
    expect(fillPathTemplate('/p/{repoPathEncoded}', { ...run, repoPath: bad })).toBeNull();
  });

  it('refuses a slash in a ticket reference so a path cannot widen', () => {
    expect(fillPathTemplate('/issues/{ticketRef}', { ...run, ticketRef: 'evil.com/x' })).toBeNull();
  });

  it.each([
    ['the whole id', '*'],
    ['its last segment', 'a/*'],
    ['the whole id as a double star', '**'],
    ['its last segment as a double star', 'a/**'],
  ])('refuses an id whose segment would read as a wildcard: %s', (_name, bad) => {
    expect(fillPathTemplate('/r/{repoPath}', { ...run, repoPath: bad })).toBeNull();
  });

  it('returns null for a missing id and the template for none', () => {
    expect(fillPathTemplate('/r/{repoPath}', { ...run, repoPath: null })).toBeNull();
    expect(fillPathTemplate('/static', { repoPath: null, ticketRef: null, boardPath: null })).toBe('/static');
  });
});

describe('grantSecretName', () => {
  const id = randomUUID();
  const org = randomUUID();
  it('names a run and a setup-test grant', () => {
    expect(grantSecretName(org, 'run', id)).toBe(`org-${org}-grant-${id}`);
    expect(grantSecretName(org, 'setup-test', id)).toBe(`org-${org}-grant-setup-${id}`);
  });
  it('refuses a non-uuid id', () => {
    expect(() => grantSecretName(org, 'run', '../x')).toThrow();
    expect(() => grantSecretName('not-a-uuid', 'run', id)).toThrow();
  });
});

describe('grant secret encoding', () => {
  const grant = (): Grant => {
    const key = newProxyKey();
    return {
      version: 1,
      orgId: randomUUID(),
      projectId: randomUUID(),
      subject: 'run',
      subjectId: randomUUID(),
      routes: [
        {
          index: 0,
          credentialKey: 'code:token',
          hosts: ['code.example.test'],
          methods: ['GET'],
          paths: ['/a'],
          attach: { kind: 'basic' },
        },
      ],
      values: { 'code:token': 'real' },
      placeholders: { 'code:token': newPlaceholder() },
      proxyKeySha256: hashProxyKey(key),
      ca: { certPem: 'CERT', keyPem: 'KEY' },
      createdAt: '2026-12-21T00:00:00.000Z',
    };
  };

  it('round trips', () => {
    const g = grant();
    expect(decodeGrantSecret(encodeGrantSecret(g))).toEqual(g);
  });

  it('a grant with a collect key and comment replies round trips', () => {
    const g: Grant = {
      ...grant(),
      collectKey: newCollectKey(),
      commentReplies: [
        { host: 'code.example.test', path: '/repos/acme/web/*/comments', at: ['notes', 0], id: '^(1)$' },
      ],
    };
    expect(decodeGrantSecret(encodeGrantSecret(g))).toEqual(g);
    expect(collects(g)).toBe(true);
  });

  it('a grant without a collect key has neither field and is not collected', () => {
    const decoded = decodeGrantSecret(encodeGrantSecret(grant()));
    expect(decoded).not.toHaveProperty('collectKey');
    expect(decoded).not.toHaveProperty('commentReplies');
    expect(collects(decoded)).toBe(false);
  });

  it('a collect key is 32 random bytes in base64url, and nothing shorter is accepted', () => {
    const key = newCollectKey();
    expect(Buffer.from(key, 'base64url')).toHaveLength(32);
    expect(newCollectKey()).not.toBe(key);
    expect(() => encodeGrantSecret({ ...grant(), collectKey: 'short' })).toThrow();
  });

  it('refuses a tampered body', () => {
    const data = encodeGrantSecret(grant());
    const body = data['grant'] ?? '';
    expect(() => decodeGrantSecret({ ...data, grant: body.replace('real', 'evil') })).toThrow();
  });

  it('refuses a body that does not match the schema', () => {
    expect(() => decodeGrantSecret({})).toThrow();
  });
});

describe('proxy key', () => {
  it('matches only the key it was hashed from', () => {
    const key = newProxyKey();
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(hashProxyKey(key)).toMatch(/^[0-9a-f]{64}$/);
    expect(proxyKeyMatches(key, hashProxyKey(key))).toBe(true);
    expect(proxyKeyMatches(newProxyKey(), hashProxyKey(key))).toBe(false);
    expect(proxyKeyMatches(key, 'short')).toBe(false);
  });
});

describe('compileGrant templates and answer routes', () => {
  const access = PodAccessSchema.parse({
    credentials: [
      { id: 'access', value: 'real-access-value' },
      { id: 'refresh', value: 'real-refresh-value' },
    ],
    routes: [
      {
        credentialId: 'access',
        hosts: ['api.example.test'],
        paths: ['/v1/**'],
        attach: { kind: 'header', name: 'authorization', prefix: 'Bearer ' },
      },
      {
        hosts: ['auth.example.test'],
        methods: ['POST'],
        paths: ['/oauth/token'],
        answer: {
          status: 200,
          contentType: 'application/json',
          body: '{"a":"{{placeholder:access}}","r":"{{placeholder:refresh}}","k":"{{ placeholder:access }}"}',
        },
      },
    ],
    env: [{ name: 'SIGN_IN', template: '{"a":"{{placeholder:access}}","r":"{{placeholder:refresh}}"}' }],
  });
  const compile = (parts = [{ partKey: 'agent' as const, access }]) => compileGrant({ parts, run });

  it('expands each token to that credential\u2019s placeholder and copies everything else', () => {
    const out = compile();
    const holder = out.placeholders['agent:access']!;
    const file = JSON.parse(out.secretEnv.find((e) => e.name === 'SIGN_IN')!.value) as { a: string; r: string };
    expect(file.a).toBe(holder);
    expect(isPlaceholder(file.r)).toBe(true);
    expect(file.r).not.toBe(file.a);
    const answer = out.routes.find((r) => r.answer !== undefined)!;
    expect(JSON.parse(answer.answer!.body)).toEqual({ a: file.a, r: file.r, k: '{{ placeholder:access }}' });
    expect(answer.credentialKey).toBeUndefined();
    expect(answer.attach).toBeUndefined();
    expect(answer.index).toBe(1);
  });

  it('puts a template entry in secretEnv, not env, and no value in anything compiled', () => {
    const out = compile();
    expect(out.env).toEqual([]);
    const compiled = JSON.stringify([out.routes, out.secretEnv]);
    expect(compiled).not.toContain('real-access-value');
    expect(compiled).not.toContain('real-refresh-value');
  });

  it('refuses a template that holds a value, or names a credential the part does not declare', () => {
    const leaky = { ...access, env: [{ name: 'SIGN_IN', template: 'x real-refresh-value' }] };
    expect(() => compile([{ partKey: 'agent', access: leaky }])).toThrow(GrantCompileError);
    const unknown = { ...access, env: [{ name: 'SIGN_IN', template: '{{placeholder:nope}}' }] };
    expect(() => compile([{ partKey: 'agent', access: unknown }])).toThrow(GrantCompileError);
  });

  it('keeps the host of an answer-only route of a compiled grant', () => {
    expect(grantHosts(compile().routes)).toEqual(['api.example.test:443', 'auth.example.test:443']);
  });

  it('keeps an answer route through the grant secret', () => {
    const out = compile();
    const id = randomUUID();
    const grant: Grant = {
      version: 1,
      orgId: id,
      projectId: id,
      subject: 'run',
      subjectId: id,
      routes: out.routes,
      values: out.values,
      placeholders: out.placeholders,
      proxyKeySha256: hashProxyKey('k'),
      ca: { certPem: 'c', keyPem: 'k' },
      createdAt: new Date(0).toISOString(),
    };
    expect(decodeGrantSecret(encodeGrantSecret(grant))).toEqual(grant);
  });
});

describe('compileGrant comment replies', () => {
  const rule = (path: string) => ({ host: 'code.example.test', path, at: ['id'], id: '^(\\d+)$' });
  const access = PodAccessSchema.parse({
    credentials: [],
    routes: [],
    env: [],
    commentReplies: [
      rule('/repos/{repoPath}/issues/*/comments'),
      rule('/api/projects/{repoPathEncoded}/notes'),
      rule('/boards/{boardPath}/comments'),
    ],
  });

  it('fills the path of each comment reply rule of the code part', () => {
    const out = compileGrant({ parts: [{ partKey: 'code', access }], run });
    expect(out.commentReplies).toEqual([
      rule('/repos/acme/web/issues/*/comments'),
      rule('/api/projects/acme%2Fweb/notes'),
      rule('/boards/b/board1/comments'),
    ]);
  });

  it('drops a comment reply rule whose path names a missing value', () => {
    const out = compileGrant({ parts: [{ partKey: 'code', access }], run: { ...run, boardPath: null } });
    expect(out.commentReplies.map((r) => r.path)).toEqual([
      '/repos/acme/web/issues/*/comments',
      '/api/projects/acme%2Fweb/notes',
    ]);
  });

  it('takes no comment reply rule from a part other than the code part', () => {
    expect(compileGrant({ parts: [{ partKey: 'board', access }], run }).commentReplies).toEqual([]);
  });
});

describe('compileGrant change request replies', () => {
  const access = PodAccessSchema.parse({
    credentials: [],
    routes: [],
    env: [],
    changeRequestReplies: [{ host: 'code.example.test', path: '/repos/{repoPath}/pulls', at: ['html_url'] }],
  });

  it('fills the path of each rule of the code part and of no other part', () => {
    expect(compileGrant({ parts: [{ partKey: 'code', access }], run }).changeRequestReplies).toEqual([
      { host: 'code.example.test', path: '/repos/acme/web/pulls', at: ['html_url'] },
    ]);
    expect(compileGrant({ parts: [{ partKey: 'board', access }], run }).changeRequestReplies).toEqual([]);
  });
});

import { describe, expect, it } from 'vitest';
import { matchRequest, type CompiledRoute, type CompiledSwapRoute, type Grant } from '../../src/broker';

function route(over: Partial<CompiledSwapRoute> & Pick<CompiledSwapRoute, 'index'>): CompiledRoute {
  return {
    credentialKey: 'code:token',
    hosts: ['code.example.test'],
    methods: [],
    paths: ['/repos/acme/web/**'],
    attach: { kind: 'header', name: 'authorization', prefix: 'Bearer ' },
    ...over,
  };
}

function grantOf(routes: CompiledRoute[]): Grant {
  const id = '11111111-1111-4111-8111-111111111111';
  return {
    version: 1,
    orgId: id,
    projectId: id,
    subject: 'run',
    subjectId: id,
    routes,
    values: {},
    placeholders: {},
    proxyKeySha256: 'a'.repeat(64),
    ca: { certPem: '', keyPem: '' },
    createdAt: new Date(0).toISOString(),
  };
}

const grant = grantOf([
  route({ index: 0, methods: ['GET', 'POST'] }),
  route({
    index: 1,
    hosts: ['board.example.test', 'localhost:3443'],
    paths: ['/boards/b1', '/boards/b1/cards/42'],
    attach: { kind: 'query', name: 'token' },
  }),
  route({ index: 2, hosts: ['basic.example.test'], paths: ['/x'], attach: { kind: 'basic', username: 'u' } }),
]);

const req = (host: string, method: string, path: string) => ({ host, method, path });

describe('matchRequest', () => {
  it('matches a header route by host, method and prefix path', () => {
    expect(matchRequest(grant, req('code.example.test:443', 'GET', '/repos/acme/web/info/refs'))).toEqual({
      kind: 'route',
      route: grant.routes[0],
      routes: [grant.routes[0]],
    });
  });

  it('returns every route that covers the request, the first one as the route', () => {
    const two = grantOf([
      route({ index: 0, credentialKey: 'board:key', paths: ['/1/cards/12'], methods: ['GET'] }),
      route({ index: 1, credentialKey: 'board:token', paths: ['/1/cards/12'], methods: ['GET'] }),
      route({ index: 2, credentialKey: 'board:other', paths: ['/1/cards/99'] }),
      route({ index: 3, credentialKey: 'board:post', paths: ['/1/cards/12'], methods: ['POST'] }),
      route({ index: 4, credentialKey: 'board:host', hosts: ['else.example.test'], paths: ['/1/cards/12'] }),
    ]);
    const got = matchRequest(two, req('code.example.test', 'GET', '/1/cards/12?x=1'));
    expect(got).toEqual({ kind: 'route', route: two.routes[0], routes: [two.routes[0], two.routes[1]] });
  });

  it('matches a query route and a basic route by exact path', () => {
    expect(matchRequest(grant, req('board.example.test', 'DELETE', '/boards/b1'))).toEqual({
      kind: 'route',
      route: grant.routes[1],
      routes: [grant.routes[1]],
    });
    expect(matchRequest(grant, req('basic.example.test:443', 'PUT', '/x'))).toEqual({
      kind: 'route',
      route: grant.routes[2],
      routes: [grant.routes[2]],
    });
  });

  it('matches anything below the prefix, not the prefix itself', () => {
    expect(matchRequest(grant, req('code.example.test', 'GET', '/repos/acme/web')).kind).toBe('refused');
    expect(matchRequest(grant, req('code.example.test', 'GET', '/repos/acme/web/a/b/c')).kind).toBe('route');
  });

  it('refuses a method the route does not list and treats empty methods as all', () => {
    expect(matchRequest(grant, req('code.example.test', 'DELETE', '/repos/acme/web/x'))).toEqual({ kind: 'refused' });
    expect(matchRequest(grant, req('board.example.test', 'PATCH', '/boards/b1')).kind).toBe('route');
  });

  it('refuses a path outside the template, an exact template with a suffix, and a sibling prefix', () => {
    expect(matchRequest(grant, req('code.example.test', 'GET', '/repos/acme/other'))).toEqual({ kind: 'refused' });
    expect(matchRequest(grant, req('code.example.test', 'GET', '/repos/acme/web-evil/x'))).toEqual({
      kind: 'refused',
    });
    expect(matchRequest(grant, req('board.example.test', 'GET', '/boards/b1/other'))).toEqual({ kind: 'refused' });
    expect(matchRequest(grant, req('board.example.test', 'GET', '/boards/b10'))).toEqual({ kind: 'refused' });
  });

  it.each([
    ['dot-dot to a sibling repo', '/repos/acme/web/../other/x'],
    ['dot-dot up to a repo', '/repos/acme/web/../../evil/x'],
    ['encoded dot-dot', '/repos/acme/web/%2e%2e/other'],
    ['mixed-case encoded dot-dot', '/repos/acme/web/%2E%2e/other'],
    ['dot-dot that resolves back into the route', '/other/../repos/acme/web/x'],
    ['encoded dot-dot that resolves back into the route', '/other/%2e%2e/repos/acme/web/x'],
    ['single encoded dot', '/repos/acme/web/%2e/x'],
    ['semicolon segment', '/repos/acme/web/..;/other'],
    ['encoded semicolon', '/repos/acme/web/a%3bb/x'],
    ['encoded slash', '/repos/acme%2fother/x'],
    ['encoded backslash', '/repos/acme/web%5c..%5cother'],
    ['double slash', '/repos//acme/web/x'],
    ['bad percent escape', '/repos/acme/web/%zz'],
    ['no leading slash', 'repos/acme/web/x'],
  ])('refuses %s', (_name, path) => {
    expect(matchRequest(grant, req('code.example.test', 'GET', path))).toEqual({ kind: 'refused' });
  });

  it('ignores a trailing ? and a query string when matching the path', () => {
    expect(matchRequest(grant, req('board.example.test', 'GET', '/boards/b1?')).kind).toBe('route');
    expect(matchRequest(grant, req('board.example.test', 'GET', '/boards/b1?x=/../other')).kind).toBe('route');
    expect(matchRequest(grant, req('board.example.test', 'GET', '/boards/b2?/boards/b1'))).toEqual({
      kind: 'refused',
    });
  });

  it('matches a percent-encoded segment that decodes to the template segment', () => {
    expect(matchRequest(grant, req('code.example.test', 'GET', '/repos/acme/w%65b/x')).kind).toBe('route');
  });

  describe('an encoded project segment', () => {
    const encoded = grantOf([
      route({ index: 0, paths: ['/api/v4/projects/group%2Fproj', '/api/v4/projects/group%2Fproj/merge_requests/**'] }),
    ]);
    const m = (path: string) => matchRequest(encoded, req('code.example.test', 'GET', path)).kind;

    it('matches the run project as one %2F segment, in either case of the escape', () => {
      expect(m('/api/v4/projects/group%2Fproj')).toBe('route');
      expect(m('/api/v4/projects/group%2fproj/merge_requests/3/notes')).toBe('route');
    });

    it('refuses another project, a longer or shorter project path and a split project path', () => {
      expect(m('/api/v4/projects/group%2Fother/merge_requests')).toBe('refused');
      expect(m('/api/v4/projects/group%2Fproj%2Fother/merge_requests')).toBe('refused');
      expect(m('/api/v4/projects/group/merge_requests')).toBe('refused');
      expect(m('/api/v4/projects/group/proj/merge_requests')).toBe('refused');
    });

    it('refuses dot segments, empty parts and a doubly encoded slash inside the project segment', () => {
      expect(m('/api/v4/projects/group%2F..%2Fother/merge_requests')).toBe('refused');
      expect(m('/api/v4/projects/group%2F%2Fproj/merge_requests')).toBe('refused');
      expect(m('/api/v4/projects/group%252Fproj/merge_requests')).toBe('refused');
      expect(m('/api/v4/projects/group%2Fproj%5Cx/merge_requests')).toBe('refused');
    });

    it('still refuses an encoded slash where the template has none', () => {
      expect(matchRequest(grant, req('code.example.test', 'GET', '/repos/acme%2Fweb/x')).kind).toBe('refused');
    });
  });

  it('compares hosts lowercased', () => {
    expect(matchRequest(grant, req('Code.Example.TEST:443', 'GET', '/repos/acme/web/x')).kind).toBe('route');
  });

  it('matches a portless route host on 443 only', () => {
    expect(matchRequest(grant, req('code.example.test:8443', 'GET', '/repos/acme/web/x'))).toEqual({
      kind: 'undeclared',
    });
  });

  it('matches a route host with a port on that port only', () => {
    expect(matchRequest(grant, req('localhost:3443', 'GET', '/boards/b1')).kind).toBe('route');
    expect(matchRequest(grant, req('localhost:443', 'GET', '/boards/b1'))).toEqual({ kind: 'undeclared' });
    expect(matchRequest(grant, req('localhost', 'GET', '/boards/b1'))).toEqual({ kind: 'undeclared' });
    expect(matchRequest(grant, req('localhost:3444', 'GET', '/boards/b1'))).toEqual({ kind: 'undeclared' });
  });

  it('reports an undeclared host', () => {
    expect(matchRequest(grant, req('evil.example.test', 'GET', '/repos/acme/web/x'))).toEqual({ kind: 'undeclared' });
  });

  it('chooses the first route that matches when several share a host', () => {
    const g = grantOf([route({ index: 0, methods: ['POST'] }), route({ index: 1, credentialKey: 'code:other' })]);
    expect(matchRequest(g, req('code.example.test', 'GET', '/repos/acme/web/x'))).toEqual({
      kind: 'route',
      route: g.routes[1],
      routes: [g.routes[1]],
    });
  });

  it('refuses a malformed port', () => {
    expect(matchRequest(grant, req('code.example.test:abc', 'GET', '/repos/acme/web/x'))).toEqual({
      kind: 'undeclared',
    });
  });

  it('lets a whole-host route (paths "/" and "/**") cover the root and any path of its host', () => {
    const whole = grantOf([route({ index: 0, hosts: ['gw.example.test'], paths: ['/', '/**'] })]);
    for (const path of ['/', '/v1/messages', '/a/b?x=1']) {
      expect(matchRequest(whole, req('gw.example.test:443', 'GET', path)).kind, path).toBe('route');
    }
    expect(matchRequest(whole, req('gw.example.test:443', 'GET', '/a//b')).kind).toBe('refused');
    expect(matchRequest(whole, req('gw.example.test:443', 'GET', '/a/../b')).kind).toBe('refused');
  });
});

describe('a bare /** route', () => {
  const all = grantOf([route({ index: 0, paths: ['/**'] })]);
  it.each(['/v1/messages', '/v1/messages?beta=true', '/a'])('matches %s', (path) => {
    expect(matchRequest(all, req('code.example.test', 'POST', path)).kind).toBe('route');
  });
  it.each(['/', '/v1/', '/v1//x', '/v1/../x', '/v1/%zz'])('does not match %s', (path) => {
    expect(matchRequest(all, req('code.example.test', 'POST', path)).kind).toBe('refused');
  });
});

describe('an answer route', () => {
  const answering = grantOf([
    {
      index: 0,
      hosts: ['auth.example.test'],
      methods: ['POST'],
      paths: ['/oauth/token'],
      answer: { status: 200, contentType: 'application/json', body: '{}' },
    },
  ]);

  it('matches its method and exact path only', () => {
    expect(matchRequest(answering, req('auth.example.test', 'POST', '/oauth/token?x=1')).kind).toBe('answer');
    expect(matchRequest(answering, req('auth.example.test', 'GET', '/oauth/token')).kind).toBe('refused');
    expect(matchRequest(answering, req('auth.example.test', 'POST', '/oauth/token/more')).kind).toBe('refused');
  });
});

describe('a /** route under a path', () => {
  const sub = grantOf([route({ index: 0, methods: [], paths: ['/repos/acme/web/**'] })]);
  it('covers deeper paths and not the path itself', () => {
    const kind = (path: string) => matchRequest(sub, { host: 'code.example.test', method: 'DELETE', path }).kind;
    expect(kind('/repos/acme/web/issues')).toBe('route');
    expect(kind('/repos/acme/web')).toBe('refused');
  });
});

describe('a trailing /* route', () => {
  // `methods: []` is every method, so what narrows these is the `/*` itself.
  const one = grantOf([route({ index: 0, methods: [], paths: ['/agents/tasks/*'] })]);
  const kind = (method: string, path: string) => matchRequest(one, req('code.example.test', method, path)).kind;

  it('covers exactly one segment, for a GET only', () => {
    expect(kind('GET', '/agents/tasks/a1')).toBe('route');
    expect(kind('GET', '/agents/tasks/a1?wait=1')).toBe('route');
    expect(kind('GET', '/agents/tasks')).toBe('refused');
    expect(kind('GET', '/agents/tasks/')).toBe('refused');
    expect(kind('GET', '/agents/tasks/a1/x')).toBe('refused');
    expect(kind('GET', '/agents/other/a1')).toBe('refused');
    for (const method of ['HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(kind(method, '/agents/tasks/a1'), method).toBe('refused');
    }
  });

  it('refuses a segment that still holds a slash or a percent sign once decoded', () => {
    expect(kind('GET', '/agents/tasks/a%20b')).toBe('route');
    for (const path of ['/agents/tasks/a%2Fb', '/agents/tasks/%252e%252e', '/agents/tasks/a%252Fb']) {
      expect(kind('GET', path), path).toBe('refused');
    }
  });
});

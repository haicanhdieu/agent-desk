import { describe, expect, it } from 'vitest';
import type { CompiledSwapRoute, Grant } from '../packages/core/src/broker/grant';
import { matchRequest } from '../packages/core/src/broker/route-match';
import { checkCase, mask, secretsOf, type CaseEvidence, type Recorded } from './broker-gate/check';

const REAL = 'invented-real-token-0123456789';
const PLACEHOLDER = `agentdesk-placeholder-${'a'.repeat(32)}`;
const basic = (user: string, value: string) => `Basic ${Buffer.from(`${user}:${value}`).toString('base64')}`;
const ID = '11111111-1111-4111-8111-111111111111';

const grant: Grant = {
  version: 1,
  orgId: ID,
  projectId: ID,
  subject: 'run',
  subjectId: ID,
  routes: [
    {
      index: 0,
      credentialKey: 'code:token',
      hosts: ['api.example.test'],
      methods: ['GET'],
      paths: ['/repos/acme/**'],
      attach: { kind: 'header', name: 'Authorization', prefix: 'Bearer ' },
    },
  ],
  values: { 'code:token': REAL },
  placeholders: { 'code:token': PLACEHOLDER },
  proxyKeySha256: 'a'.repeat(64),
  ca: { certPem: '', keyPem: '' },
  createdAt: new Date(0).toISOString(),
};

const request = (over: Partial<Recorded> = {}): Recorded => ({
  method: 'GET',
  host: 'api.example.test',
  url: '/repos/acme/web',
  headers: { authorization: `Bearer ${REAL}` },
  body: '',
  verdict: 'ok',
  ...over,
});

const evidence = (over: Partial<CaseEvidence> = {}): CaseEvidence => ({
  plugin: 'example-scm',
  caseName: 'token',
  grant,
  requests: [request()],
  expectedRefusals: [],
  commands: ['clone'],
  passedCommands: ['clone'],
  podLogs: ['gate: clone ok'],
  brokerLog: '{"broker":{"route":0,"status":200}}',
  podArgs: ['-e', `TOKEN=${PLACEHOLDER}`],
  ...over,
});

const rules = (e: CaseEvidence) => checkCase(e, matchRequest).map((f) => f.rule);

describe('checkCase', () => {
  it('finds nothing in a clean case', () => {
    expect(checkCase(evidence(), matchRequest)).toEqual([]);
  });

  it('reports a command that did not pass', () => {
    expect(checkCase(evidence({ commands: ['clone', 'push'] }), matchRequest)).toEqual([
      { plugin: 'example-scm', caseName: 'token', rule: 'command', detail: 'push' },
    ]);
  });

  it('counts an answer route as used only when the broker logged that it answered it', () => {
    const answer = {
      index: 1,
      hosts: ['auth.example.test'],
      methods: ['POST'],
      paths: ['/oauth/token'],
      answer: { status: 200, contentType: 'application/json' as const, body: '{}' },
    };
    const withAnswer = { ...grant, routes: [...grant.routes, answer] };
    const line = (route: number, subjectId: string) => JSON.stringify({ broker: { subjectId, route, status: 200 } });
    const unused = checkCase(evidence({ grant: withAnswer }), matchRequest);
    expect(unused.map((f) => [f.rule, f.detail])).toEqual([['route_unused', 'POST auth.example.test /oauth/token']]);
    const other = evidence({ grant: withAnswer, brokerLog: line(1, 'another-run') });
    expect(rules(other)).toEqual(['route_unused']);
    expect(rules(evidence({ grant: withAnswer, brokerLog: `noise\n${line(1, ID)}` }))).toEqual([]);
  });

  it('reports a route no request used with its real value', () => {
    const second = {
      ...grant.routes[0]!,
      index: 1,
      attach: { kind: 'header', name: 'authorization', prefix: 'token ' },
    };
    const two: Grant = { ...grant, routes: [...grant.routes, second as Grant['routes'][number]] };
    expect(rules(evidence({ grant: two }))).toEqual(['route_unused']);
    const both = [request(), request({ headers: { authorization: `token ${REAL}` } })];
    expect(rules(evidence({ grant: two, requests: both }))).toEqual([]);
  });

  it('does not count a request that matches the route without the value', () => {
    expect(rules(evidence({ requests: [request({ headers: {} })] }))).toEqual(['route_unused']);
  });

  it.each([
    ['basic', { kind: 'basic', username: 'u' }, { headers: { authorization: basic('u', REAL) } }],
    ['query', { kind: 'query', name: 'key' }, { headers: {}, url: `/repos/acme/web?key=${REAL}` }],
  ] as const)('reads the %s slot', (_name, attach, over) => {
    const g: Grant = { ...grant, routes: [{ ...(grant.routes[0] as CompiledSwapRoute), attach }] };
    expect(rules(evidence({ grant: g, requests: [request(over)] }))).toEqual([]);
  });

  // The body is what tells a plugin author which GraphQL operation the fake lacks.
  it('names the method, address and body of an unknown request', () => {
    const requests = [
      request(),
      request({ method: 'POST', url: '/graphql', body: '{"query":"q"}', verdict: 'unknown' }),
    ];
    const found = checkCase(evidence({ requests }), matchRequest).filter((f) => f.rule === 'unknown_request');
    expect(found[0]?.detail).toBe('POST api.example.test/graphql body={"query":"q"}');
  });

  it('reports a request the fake host did not know', () => {
    const requests = [request(), request({ url: '/surprise', headers: {}, verdict: 'unknown' })];
    expect(rules(evidence({ requests }))).toEqual(['unknown_request']);
  });

  it('reports a missing credential unless the case expects the refusal', () => {
    const refused = request({ url: '/repos/other/x?page=1', headers: {}, verdict: 'missing' });
    const requests = [request(), refused];
    expect(rules(evidence({ requests }))).toEqual(['missing_credential']);
    expect(rules(evidence({ requests, expectedRefusals: [{ method: 'GET', path: '/repos/other/x' }] }))).toEqual([]);
  });

  it.each([
    ['a Basic header', { headers: { authorization: basic('u', PLACEHOLDER) } }],
    ['the url', { url: `/repos/acme/web?t=${PLACEHOLDER}` }],
    ['the body', { body: `{"t":"${PLACEHOLDER}"}` }],
  ])('reports a placeholder that reached a host in %s', (_where, over) => {
    expect(rules(evidence({ requests: [request(), request(over)] }))).toEqual(['placeholder_upstream']);
  });

  it.each([
    ['pod arguments', { podArgs: ['-e', `TOKEN=${REAL}`] }],
    ['a pod log, inside Basic', { podLogs: [`> Authorization: ${basic('x', REAL)}`] }],
    ['the broker log', { brokerLog: `oops ${REAL}` }],
  ])('reports a real value in %s without repeating it', (_where, over) => {
    const found = checkCase(evidence(over), matchRequest);
    expect(found.map((f) => f.rule)).toEqual(['real_value_leaked']);
    expect(JSON.stringify(found)).not.toContain(REAL);
  });

  it('masks a finding whose detail holds a real value', () => {
    const requests = [request(), request({ url: `/x?k=${REAL}`, headers: {}, verdict: 'unknown' })];
    const found = checkCase(evidence({ requests }), matchRequest);
    expect(found).toHaveLength(1);
    expect(found[0]?.detail).toContain('***');
    expect(found[0]?.detail).not.toContain(REAL);
  });
});

describe('checkCase on a mixed pod', () => {
  const key = 'HTTPS_PROXY=http://org-1-grant-run-2:invented-proxy-key@127.0.0.1:3128';
  const clean = [`TOKEN=${PLACEHOLDER}`];

  it('a mixed pod: only the locked container may not see the proxy key', () => {
    const fullSetup = evidence({ locked: ['agent'], containerArgs: { setup: ['-e', key], agent: clean } });
    expect(checkCase(fullSetup, matchRequest)).toEqual([]);
    const leaked = evidence({ locked: ['agent'], containerArgs: { setup: clean, agent: ['-e', key] } });
    expect(checkCase(leaked, matchRequest)).toEqual([
      { plugin: 'example-scm', caseName: 'token', rule: 'proxy_key_exposed', detail: 'agent' },
    ]);
    const fullAgent = evidence({ locked: ['setup'], containerArgs: { setup: ['-e', key], agent: ['-e', key] } });
    expect(checkCase(fullAgent, matchRequest).map((f) => f.detail)).toEqual(['setup']);
  });

  it.each([['setup'], ['agent']] as const)(
    'a mixed pod with %s locked: a hit on the blocked host is escaped',
    (held) => {
      const hit = request({ host: 'blocked.gate.test', url: '/', headers: {} });
      const found = checkCase(evidence({ locked: [held], requests: [hit] }), matchRequest);
      expect(found.map((f) => f.rule)).toEqual(['escaped']);
    },
  );
});

describe('checkCase on hosts that should go direct', () => {
  const RESUME = '22222222-2222-4222-8222-222222222222';
  const line = (host: string, subjectId: string) => JSON.stringify({ broker: { subjectId, host, status: 200 } });
  const resumed: Grant = {
    ...grant,
    subjectId: RESUME,
    routes: [{ ...(grant.routes[0] as CompiledSwapRoute), hosts: ['other.example.test'] }],
  };
  const found = (brokerLog: string, grants?: Grant[]) =>
    checkCase(evidence({ brokerLog, ...(grants ? { grants } : {}) }), matchRequest).map((f) => [f.rule, f.detail]);

  it('reports a host no grant of the case declares, once', () => {
    const brokerLog = [line('registry.example.test:443', ID), line('registry.example.test:443', ID)].join('\n');
    expect(found(brokerLog)).toEqual([['undeclared_via_broker', 'registry.example.test:443']]);
  });

  it('accepts a declared host, also one only the resume grant declares', () => {
    const brokerLog = [line('api.example.test:443', ID), line('other.example.test:443', RESUME)].join('\n');
    expect(found(brokerLog, [grant, resumed])).toEqual([]);
  });

  it('sees a host the resumed pod sent', () => {
    const brokerLog = line('registry.example.test:443', RESUME);
    expect(found(brokerLog, [grant, resumed])).toEqual([['undeclared_via_broker', 'registry.example.test:443']]);
  });

  it('ignores lines of another case and lines with no host', () => {
    const noHost = JSON.stringify({ broker: { subjectId: ID, status: 200 } });
    const brokerLog = ['noise', line('registry.example.test:443', 'another-run'), noHost].join('\n');
    expect(found(brokerLog)).toEqual([]);
  });
});

describe('mask', () => {
  it('hides the raw form and a base64 run that holds a value', () => {
    const out = mask(`a ${REAL} b ${basic('oauth2', REAL)} c aGVsbG8gd29ybGQgaGVsbG8=`, [REAL, '']);
    expect(out).toBe('a *** b Basic *** c aGVsbG8gd29ybGQgaGVsbG8=');
  });
});

describe('the secrets inside a sign-in file', () => {
  const file = JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: { access_token: 'invented-access-1234', refresh_token: 'invented-refresh-1234' },
  });
  const list = JSON.stringify([
    { value: { type: 'oauth', access: 'invented-acc-5678', refresh: 'invented-ref-5678' } },
  ]);

  it('are each known on their own, for masking and for the leak check', () => {
    expect(secretsOf({ value: file })).toEqual(
      expect.arrayContaining([file, 'invented-access-1234', 'invented-refresh-1234']),
    );
    expect(secretsOf({ value: list })).toEqual(expect.arrayContaining(['invented-acc-5678', 'invented-ref-5678']));
    expect(secretsOf({ value: file })).not.toContain('chatgpt');
  });

  it('are a leak when a pod log holds one the grant does not', () => {
    const e = evidence({ secrets: secretsOf({ value: file }), podLogs: ['gate: clone ok invented-refresh-1234'] });
    expect(rules(e)).toContain('real_value_leaked');
  });
});

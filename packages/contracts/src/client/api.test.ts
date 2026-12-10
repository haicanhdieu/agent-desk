import { describe, expect, it, vi } from 'vitest';
import { ORG_HEADER } from '../org-context';
import { ApiError, apiPath, createApi, isOrgMismatchError, sseProjectPath, sseRunPath, terminalPath } from './index';

const P = '11111111-1111-4111-8111-111111111111';
const R = '22222222-2222-4222-8222-222222222222';

function mockFetch(res: Response | Error) {
  return vi.fn<typeof fetch>(async () => {
    if (res instanceof Error) throw res;
    return res;
  });
}
const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' }, ...init });

describe('createApi', () => {
  it('calls GET with substituted path and standard options', async () => {
    const f = mockFetch(json({ nope: true }));
    const api = createApi({ fetch: f, parse: false });
    await api.runs.byNumber({ params: { projectId: P, number: 7 } });
    const [url, init] = f.mock.calls[0] ?? [];
    expect(url).toBe(`/api/projects/${P}/runs/7`);
    expect(init?.method).toBe('GET');
    expect(init?.credentials).toBe('same-origin');
    expect(new Headers(init?.headers).get('accept')).toBe('application/json');
  });

  it('serializes query params and prefixes baseUrl', async () => {
    const f = mockFetch(json({ items: [], page: 1, pageSize: 20, total: 0 }));
    const api = createApi({ fetch: f, baseUrl: 'http://x' });
    await api.runs.list({ params: { projectId: P }, query: { filter: 'needs_you', page: 1, pageSize: 20 } });
    expect(f.mock.calls[0]?.[0]).toBe(`http://x/api/projects/${P}/runs?filter=needs_you&page=1&pageSize=20`);
  });

  it('tickets.prStates sends each ref as a repeated key', async () => {
    const f = mockFetch(json({ items: [] }));
    const api = createApi({ fetch: f });
    await api.tickets.prStates({ params: { projectId: P }, query: { ref: ['12', '15'] } });
    expect(f.mock.calls[0]?.[0]).toMatch(/\?ref=12&ref=15$/);
  });

  it('sends JSON body with content-type', async () => {
    const f = mockFetch(json({}));
    const api = createApi({ fetch: f, parse: false });
    await api.projects.update({ params: { projectId: P }, body: { pollIntervalSeconds: 600 } });
    const init = f.mock.calls[0]?.[1];
    expect(init?.method).toBe('PATCH');
    expect(init?.body).toBe(JSON.stringify({ pollIntervalSeconds: 600 }));
    expect(new Headers(init?.headers).get('content-type')).toBe('application/json');
  });

  it('returns null for 204 without reading json', async () => {
    const res = new Response(null, { status: 204 });
    const spy = vi.spyOn(res, 'json');
    const api = createApi({ fetch: mockFetch(res) });
    expect(await api.projects.remove({ params: { projectId: P } })).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it('maps problem+json to ApiError with requestId header', async () => {
    const res = json(
      { type: 'conflict', title: 'Conflict', status: 409, errors: [{ pointer: '/command', detail: 'taken' }] },
      { status: 409, headers: { 'content-type': 'application/problem+json', 'x-request-id': 'req-1' } },
    );
    const api = createApi({ fetch: mockFetch(res) });
    const err = await api.rules.remove({ params: { ruleId: R } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    if (!(err instanceof ApiError)) throw new Error('unreachable');
    expect(err.status).toBe(409);
    expect(err.errors?.[0]?.pointer).toBe('/command');
    expect(err.requestId).toBe('req-1');
  });

  it('carries the runs-in-progress count of a 409 on the ApiError', async () => {
    const res = json(
      { type: 'urn:agentdesk:problem:runs-in-progress', title: 'Conflict', status: 409, runsInProgress: 2 },
      { status: 409, headers: { 'content-type': 'application/problem+json' } },
    );
    const api = createApi({ fetch: mockFetch(res) });
    const err = await api.rules.remove({ params: { ruleId: R } }).catch((e: unknown) => e);
    if (!(err instanceof ApiError)) throw new Error('unreachable');
    expect(err.runsInProgress).toBe(2);
  });

  it('network failure becomes ApiError status 0', async () => {
    const api = createApi({ fetch: mockFetch(new TypeError('offline')) });
    const err = await api.connections.list().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 0 });
  });

  it('401 calls onUnauthorized and throws', async () => {
    const onUnauthorized = vi.fn();
    const res = json({ type: 'unauthorized', title: 'Unauthorized', status: 401 }, { status: 401 });
    const api = createApi({ fetch: mockFetch(res), onUnauthorized });
    await expect(api.connections.list()).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalledOnce();
  });

  it('non-problem error body still yields ApiError', async () => {
    const api = createApi({ fetch: mockFetch(new Response('boom', { status: 502 })) });
    await expect(api.connections.list()).rejects.toMatchObject({ status: 502 });
  });

  it('parse true rejects mismatching responses; false passes through', async () => {
    const bad = () => mockFetch(json({ wrong: 1 }));
    await expect(createApi({ fetch: bad(), parse: true }).projects.get({ params: { projectId: P } })).rejects.toThrow();
    await expect(createApi({ fetch: bad(), parse: false }).projects.get({ params: { projectId: P } })).resolves.toEqual(
      { wrong: 1 },
    );
  });

  it('encodes path params', async () => {
    const f = mockFetch(json({}));
    await createApi({ fetch: f, parse: false }).skills.get({ params: { projectId: P, name: 'a/b' } });
    expect(f.mock.calls[0]?.[0]).toBe(`/api/projects/${P}/skills/a%2Fb`);
  });
});

describe('fix round 1', () => {
  it('202 with empty body returns null on runs.cancel', async () => {
    const api = createApi({ fetch: mockFetch(new Response(null, { status: 202 })) });
    expect(await api.runs.cancel({ params: { runId: R } })).toBeNull();
  });
  it('2xx with invalid JSON throws ApiError', async () => {
    const api = createApi({ fetch: mockFetch(new Response('{oops', { status: 200 })), parse: false });
    await expect(api.projects.list()).rejects.toMatchObject({ name: 'ApiError', status: 200 });
  });
  it('x-request-id header wins over body requestId', async () => {
    const res = json(
      { type: 't', title: 'T', status: 500, requestId: 'body-id' },
      { status: 500, headers: { 'content-type': 'application/problem+json', 'x-request-id': 'hdr-id' } },
    );
    await expect(createApi({ fetch: mockFetch(res) }).projects.list()).rejects.toMatchObject({ requestId: 'hdr-id' });
  });
  it('401 without onUnauthorized still throws ApiError', async () => {
    const api = createApi({ fetch: mockFetch(json({}, { status: 401 })) });
    await expect(api.projects.list()).rejects.toBeInstanceOf(ApiError);
  });
  it('parse true passes a valid payload', async () => {
    const api = createApi({ fetch: mockFetch(json({ items: [], page: 1, pageSize: 20, total: 0 })), parse: true });
    expect(await api.projects.list()).toEqual({ items: [], page: 1, pageSize: 20, total: 0 });
  });
});

describe('paths', () => {
  it('apiPath substitutes params', () => {
    expect(apiPath('runs.get', { runId: R })).toBe(`/api/runs/${R}`);
  });
  it('sse and terminal paths', () => {
    expect(sseRunPath(R)).toBe(`/api/runs/${R}/events`);
    expect(sseRunPath(R, 12)).toBe(`/api/runs/${R}/events?after=12`);
    expect(sseProjectPath(P)).toBe(`/api/projects/${P}/events`);
    expect(terminalPath(R)).toBe(`/api/runs/${R}/terminal`);
  });
});

describe('org pinning', () => {
  const mismatch = () =>
    new Response(JSON.stringify({ type: 'org-mismatch', title: 'Conflict', status: 409 }), {
      status: 409,
      headers: { 'content-type': 'application/problem+json' },
    });

  it('sends the org header when orgId() returns an id', async () => {
    const f = mockFetch(json({ items: [], page: 1, pageSize: 20, total: 0 }));
    const api = createApi({ fetch: f, orgId: () => 'org-1' });
    await api.projects.list();
    expect(new Headers(f.mock.calls[0]?.[1]?.headers).get(ORG_HEADER)).toBe('org-1');
  });

  it('sends no org header when orgId() returns undefined', async () => {
    const f = mockFetch(json({ items: [], page: 1, pageSize: 20, total: 0 }));
    const api = createApi({ fetch: f, orgId: () => undefined });
    await api.projects.list();
    expect(new Headers(f.mock.calls[0]?.[1]?.headers).has(ORG_HEADER)).toBe(false);
  });

  it('a 409 org-mismatch awaits onOrgMismatch once, then rejects with the ApiError', async () => {
    const order: string[] = [];
    const onOrgMismatch = vi.fn(async () => {
      await Promise.resolve();
      order.push('resync');
    });
    const api = createApi({ fetch: mockFetch(mismatch()), onOrgMismatch });
    await api.projects.list().catch((e: unknown) => {
      order.push('rejected');
      expect(e).toBeInstanceOf(ApiError);
      expect(isOrgMismatchError(e)).toBe(true);
    });
    expect(onOrgMismatch).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['resync', 'rejected']);
  });

  it('also recognises the urn-prefixed problem type', async () => {
    const res = new Response(
      JSON.stringify({ type: 'urn:agentdesk:problem:org-mismatch', title: 'Conflict', status: 409 }),
      { status: 409, headers: { 'content-type': 'application/problem+json' } },
    );
    const onOrgMismatch = vi.fn(async () => {});
    const api = createApi({ fetch: mockFetch(res), onOrgMismatch });
    await expect(api.projects.list()).rejects.toBeInstanceOf(ApiError);
    expect(onOrgMismatch).toHaveBeenCalledTimes(1);
  });

  it('any other 409 does not call onOrgMismatch', async () => {
    const res = new Response(JSON.stringify({ type: 'about:blank', title: 'Conflict', status: 409 }), {
      status: 409,
      headers: { 'content-type': 'application/problem+json' },
    });
    const onOrgMismatch = vi.fn(async () => {});
    const api = createApi({ fetch: mockFetch(res), onOrgMismatch });
    await expect(api.projects.list()).rejects.toBeInstanceOf(ApiError);
    expect(onOrgMismatch).not.toHaveBeenCalled();
  });

  it('stream paths append orgId and keep after', () => {
    expect(sseRunPath(R, 12, 'o1')).toBe(`/api/runs/${R}/events?after=12&orgId=o1`);
    expect(sseRunPath(R, undefined, 'o1')).toBe(`/api/runs/${R}/events?orgId=o1`);
    expect(sseProjectPath(P, 'o1')).toBe(`/api/projects/${P}/events?orgId=o1`);
    expect(terminalPath(R, 'o1')).toBe(`/api/runs/${R}/terminal?orgId=o1`);
  });
});

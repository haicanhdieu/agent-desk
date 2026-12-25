import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { ids } from '@/mocks/dto/ids';
import { server } from '@/mocks/msw/node';
import { mockDb } from '@/mocks/msw/db';
import { runnersKey } from '../runners/queries';
import { rulesKey } from './queries';
import { useCheckNow, useDeleteRule, useSaveProjectSide } from './mutations';

const projectId = ids.project.invoicerApi;

describe('useDeleteRule', () => {
  it('refreshes the rules and the runners list, whose spawner usage counts the deleted rule', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const keys: unknown[] = [];
    const original = qc.invalidateQueries.bind(qc);
    qc.invalidateQueries = (filters, options) => {
      keys.push(filters?.queryKey);
      return original(filters, options);
    };
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: qc }, children);
    const rule = mockDb.state.rules.find((r) => r.projectId === projectId);
    if (!rule) throw new Error('no rule fixture');
    const { result } = renderHook(() => useDeleteRule('alice', projectId), { wrapper });
    await act(async () => {
      await result.current.mutateAsync(rule.id);
    });
    expect(keys).toContainEqual(rulesKey('alice', projectId));
    expect(keys).toContainEqual(runnersKey('alice', projectId));
  });
});

const wrapperOf = () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: qc }, children);
};

/** The writes the app sends: the address with its query, and the JSON body. */
function captureWrites() {
  const sent: { url: string; body: string }[] = [];
  const listener = ({ request }: { request: Request }) => {
    if (request.method === 'GET') return;
    const url = new URL(request.url);
    const entry = { url: `${url.pathname}${url.search}`, body: '' };
    sent.push(entry);
    void request
      .clone()
      .text()
      .then((body) => {
        entry.body = body;
      });
  };
  server.events.on('request:start', listener);
  return { sent, stop: () => server.events.removeListener('request:start', listener) };
}

describe('useSaveProjectSide', () => {
  it('sends the given fields in one PATCH', async () => {
    const writes = captureWrites();
    const { result } = renderHook(() => useSaveProjectSide('alice', projectId), { wrapper: wrapperOf() });
    await act(async () => {
      await result.current.mutateAsync({ triggerMode: 'polling', pollIntervalSeconds: 900 });
    });
    writes.stop();
    expect(writes.sent).toHaveLength(1);
    expect(writes.sent[0]?.url).toBe(`/api/projects/${projectId}`);
    expect(JSON.parse(writes.sent[0]?.body ?? '')).toEqual({ triggerMode: 'polling', pollIntervalSeconds: 900 });
  });
});

describe('useCheckNow', () => {
  it('asks for the given side only', async () => {
    const row = mockDb.state.projects.find((p) => p.id === projectId);
    if (!row) throw new Error('no project');
    row.codeTriggerMode = 'polling';
    const writes = captureWrites();
    const { result } = renderHook(() => useCheckNow('alice', projectId), { wrapper: wrapperOf() });
    await act(async () => {
      await result.current.mutateAsync('code').catch(() => undefined);
    });
    writes.stop();
    expect(writes.sent.map((s) => s.url)).toContain(`/api/projects/${projectId}/connection/poll?side=code`);
  }, 30_000);
});

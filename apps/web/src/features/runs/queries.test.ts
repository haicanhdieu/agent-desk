import { PR_STATES_MAX_REFS, type AgentActivity } from '@agentdesk/contracts';
import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { createAppQueryClient } from '@/app/queryClient';
import { ids } from '@/mocks/dto/ids';
import { mockDb } from '@/mocks/msw/db';
import { server } from '@/mocks/msw/node';
import { scenarios } from '@/mocks/msw/scenarios';
import { runFixtures } from '@/mocks/dto/runs';
import { setActivityScenario } from '@/mocks/msw/handlers';
import { prStateChunks, runsQueries, usePrStates } from './queries';

const org = 'alice';
const projectId = ids.project.invoicerApi;

const wrapper = ({ children }: { children: ReactNode }) =>
  createElement(QueryClientProvider, { client: createAppQueryClient({ retry: false }) }, children);

/** The `ref` values of every pr-states request sent while the test runs. */
function recordRequests(): { sent: string[][]; stop(): void } {
  const sent: string[][] = [];
  const listener = ({ request }: { request: Request }) => {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/tickets/pr-states')) sent.push(url.searchParams.getAll('ref'));
  };
  server.events.on('request:start', listener);
  return { sent, stop: () => server.events.removeListener('request:start', listener) };
}

let stop = () => {};
afterEach(() => {
  stop();
  stop = () => {};
});

const numbers = (n: number, from = 1) => Array.from({ length: n }, (_, i) => String(from + i));

describe('prStateChunks', () => {
  it('sorts by number, drops duplicates and splits at 100', () => {
    expect(PR_STATES_MAX_REFS).toBe(100);
    expect(prStateChunks(['10', '9', '148', '9'])).toEqual([['9', '10', '148']]);
    expect(prStateChunks(numbers(101)).map((c) => c.length)).toEqual([100, 1]);
    expect(prStateChunks(numbers(250)).map((c) => c.length)).toEqual([100, 100, 50]);
    expect(prStateChunks([])).toEqual([]);
  });
});

describe('usePrStates', () => {
  it('101 refs send two requests, of 100 and 1, and the result holds both', async () => {
    const rec = recordRequests();
    stop = rec.stop;
    // 148 sorts last of 101 refs (1..100 and 148); 1 is not a known ref, so both groups answer from the fixtures.
    const refs = [...numbers(99, 1), '133', '148'];
    const { result } = renderHook(() => usePrStates(org, projectId, refs), { wrapper });
    await waitFor(() => expect(result.current.get('148')).toBe('merged'));
    expect(result.current.get('133')).toBe('open');
    expect(rec.sent.map((s) => s.length).sort((a, b) => b - a)).toEqual([100, 1]);
  });

  it('no refs send no request', async () => {
    const rec = recordRequests();
    stop = rec.stop;
    const { result } = renderHook(() => usePrStates(org, projectId, []), { wrapper });
    await new Promise((r) => setTimeout(r, 50));
    expect(result.current.size).toBe(0);
    expect(rec.sent).toEqual([]);
    expect(mockDb.requests('GET', `/api/projects/${projectId}/tickets/pr-states`)).toBe(0);
  });

  it('the error scenario gives an empty map and does not throw', async () => {
    scenarios.prStates('error');
    const { result } = renderHook(() => usePrStates(org, projectId, ['148']), { wrapper });
    await waitFor(() => expect(mockDb.requests('GET', `/api/projects/${projectId}/tickets/pr-states`)).toBe(1));
    expect(result.current.size).toBe(0);
  });
});

describe('runsQueries.activity', () => {
  const run = runFixtures.find((r) => r.number === 61);
  if (!run) throw new Error('run 61 fixture missing');

  it('is keyed under the org and the run, the key the live patches write', () => {
    expect(runsQueries.activity(org, run.id).queryKey).toEqual(['org', org, 'runs', run.id, 'activity']);
  });

  it('loads the activity DTO as the API sends it, without mapping it', async () => {
    setActivityScenario('ready');
    const { result } = renderHook(() => useQuery(runsQueries.activity(org, run.id)), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toMatchObject({
      currentTask: { source: 'declared' },
      capabilities: { tasks: 'reported' },
      rev: 7,
    });
  });

  it('keeps a cached activity that is newer than the response (a snapshot that arrived while the GET was in flight)', async () => {
    setActivityScenario('ready');
    const client = createAppQueryClient({ retry: false });
    const own = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(() => useQuery(runsQueries.activity(org, run.id)), { wrapper: own });
    await waitFor(() => expect(result.current.data?.rev).toBe(7));
    const current = result.current.data;
    if (!current) throw new Error('activity not loaded');
    const newer: AgentActivity = { ...current, rev: 9 };
    client.setQueryData(runsQueries.activity(org, run.id).queryKey, newer);
    const refetched = await result.current.refetch();
    expect(refetched.data?.rev).toBe(9);
  });

  it('a failing GET is an error of this query only', async () => {
    setActivityScenario('error');
    const { result } = renderHook(() => useQuery(runsQueries.activity(org, run.id)), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.data).toBeUndefined();
  });
});

describe('runsQueries.blockedSites', () => {
  const q = { page: 2, pageSize: 20 as const };

  it('is keyed under the org, the run and the page', () => {
    expect(runsQueries.blockedSites(org, 'r1', q).queryKey).toEqual(['org', org, 'runs', 'r1', 'blockedSites', 2, 20]);
  });

  it('keeps the last page of the same run while another loads, never that of another run', () => {
    const { placeholderData } = runsQueries.blockedSites(org, 'r1', q);
    if (typeof placeholderData !== 'function') throw new Error('no placeholder function');
    const last = { items: [{ host: 'a.test', kind: 'site' as const, profiles: [] }], page: 1, pageSize: 20, total: 21 };
    // Only the key of the previous query is read.
    const from = (runId: string) =>
      ({ queryKey: runsQueries.blockedSites(org, runId, { ...q, page: 1 }).queryKey }) as unknown as Parameters<
        typeof placeholderData
      >[1];
    expect(placeholderData(last, from('r1'))).toBe(last);
    expect(placeholderData(last, from('r2'))).toBeUndefined();
  });
});

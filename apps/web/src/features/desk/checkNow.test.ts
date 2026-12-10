import { createElement, type ReactNode } from 'react';
import type { ProjectConnectionDto } from '@agentdesk/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { orgsQuery } from '@/features/auth/session';
import { ids } from '@/mocks/dto/ids';
import { server } from '@/mocks/msw/node';
import { CheckNowTimeout, waitForPoll } from './checkNow';
import { useCheckNow } from './mutations';

const polling = (lastCheckedAt: string | null): ProjectConnectionDto => ({
  mode: 'polling',
  modes: ['polling'],
  registration: { status: 'not_applicable', reason: null, checkedAt: null },
  webhook: null,
  polling: { intervalSeconds: 300, lastCheckedAt, lastError: null, pausedReason: null, nextPollAt: null },
  code: null,
});
const timing = { intervalMs: 1000, timeoutMs: 20_000 };

describe('waitForPoll', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps checking until Last checked moves, then returns that connection', async () => {
    const seen = [polling('a'), polling('a'), polling('b')];
    const fetchConnection = vi.fn(async () => seen.shift() ?? polling('b'));
    const result = waitForPoll(fetchConnection, 'a', timing);
    await vi.advanceTimersByTimeAsync(2 * timing.intervalMs);
    await expect(result).resolves.toEqual(polling('b'));
    expect(fetchConnection).toHaveBeenCalledTimes(3);
  });

  it('gives up with CheckNowTimeout when Last checked never moves', async () => {
    const result = expect(waitForPoll(async () => polling('a'), 'a', timing)).rejects.toBeInstanceOf(CheckNowTimeout);
    await vi.advanceTimersByTimeAsync(timing.timeoutMs);
    await result;
  });
});

describe('useCheckNow on a Webhook side ("Register again")', () => {
  const webhookConnection = (status: 'registered' | 'failed'): ProjectConnectionDto => ({
    mode: 'webhook',
    modes: ['webhook'],
    registration: { status, reason: null, checkedAt: null },
    webhook: null,
    polling: null,
    code: null,
  });

  it('asks the server to check once, then reads the connection again instead of waiting for a poll', async () => {
    let reads = 0;
    let polls = 0;
    server.use(
      http.get('*/api/projects/:projectId/connection', () => {
        reads += 1;
        return HttpResponse.json(webhookConnection(reads === 1 ? 'failed' : 'registered'));
      }),
      http.post('*/api/projects/:projectId/connection/poll', () => {
        polls += 1;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(orgsQuery.queryKey, [
      { id: ids.org.alice, name: 'Alice', slug: 'alice', status: 'active' },
    ]);
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useCheckNow('alice', ids.project.invoicerApi), { wrapper });
    let answer: ProjectConnectionDto | undefined;
    await act(async () => {
      answer = await result.current.mutateAsync();
    });
    expect(polls).toBe(1);
    // One read for the baseline, one for the answer: no polling loop.
    expect(reads).toBe(2);
    expect(answer?.registration.status).toBe('registered');
  });
});

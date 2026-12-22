import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { ids } from '@/mocks/dto/ids';
import { runnerIds } from '@/mocks/dto/runners';
import { mockDb } from '@/mocks/msw/db';
import { useSetupWarning } from './useSetupWarning';

const org = 'alice';
const projectId = ids.project.invoicerApi;

function withClient() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: qc }, children);
}

describe('useSetupWarning', () => {
  it('reads the runners list once and warns about the first in-use runner in a warning state', async () => {
    const runner = mockDb.state.runners[projectId]?.find((r) => r.isDefault);
    if (runner) runner.setupState.lastTest = null;
    const before = mockDb.requests('GET', `/api/projects/${projectId}/runners`);
    const { result } = renderHook(() => useSetupWarning(org, projectId, true), { wrapper: withClient() });
    await waitFor(() => expect(result.current).toBeDefined());
    expect(result.current).toMatchObject({
      title: 'The setup script of runner Default has not passed a test yet',
      href: `/o/${org}/p/${projectId}/desk/runners?runner=${runnerIds.default}&tab=script`,
    });
    expect(mockDb.requests('GET', `/api/projects/${projectId}/runners`)).toBe(before + 1);
  });

  it('requests nothing without setup:read', async () => {
    const before = mockDb.requests('GET', `/api/projects/${projectId}/runners`);
    const { result } = renderHook(() => useSetupWarning(org, projectId, false), { wrapper: withClient() });
    await new Promise((r) => setTimeout(r, 50));
    expect(result.current).toBeUndefined();
    expect(mockDb.requests('GET', `/api/projects/${projectId}/runners`)).toBe(before);
  });

  it('cacheOnly requests nothing, and warns once another reader has loaded the list', async () => {
    const runner = mockDb.state.runners[projectId]?.find((r) => r.isDefault);
    if (runner) runner.setupState.lastTest = null;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: qc }, children);
    const before = mockDb.requests('GET', `/api/projects/${projectId}/runners`);
    const shell = renderHook(() => useSetupWarning(org, projectId, true, { cacheOnly: true }), { wrapper });
    await new Promise((r) => setTimeout(r, 50));
    expect(shell.result.current).toBeUndefined();
    expect(mockDb.requests('GET', `/api/projects/${projectId}/runners`)).toBe(before);
    renderHook(() => useSetupWarning(org, projectId, true), { wrapper });
    await waitFor(() =>
      expect(shell.result.current?.title).toBe('The setup script of runner Default has not passed a test yet'),
    );
    expect(mockDb.requests('GET', `/api/projects/${projectId}/runners`)).toBe(before + 1);
  });
});

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { ids } from '@/mocks/dto/ids';
import { mockDb } from '@/mocks/msw/db';
import { runnersKey } from '../runners/queries';
import { rulesKey } from './queries';
import { useDeleteRule } from './mutations';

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

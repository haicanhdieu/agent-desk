import { ApiError } from '@agentdesk/contracts/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ids } from '@/mocks/dto/ids';
import { mockDb } from '@/mocks/msw/db';
import { scenarios } from '@/mocks/msw/scenarios';
import { projectSecretPolicyQuery } from '../setup-script/queries';
import { orgSecretPolicyKey, useOrgSecretPolicy, useSaveOrgSecretPolicy } from './secretPolicy';

const org = 'alice';

function withClient() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: qc }, children);
  return { qc, wrapper };
}

describe('useOrgSecretPolicy', () => {
  it('reads the org rule under the org key', async () => {
    const { qc, wrapper } = withClient();
    const { result } = renderHook(() => useOrgSecretPolicy(org), { wrapper });
    await vi.waitFor(() =>
      expect(result.current.data).toEqual({ policy: 'allowed', updatedAt: null, updatedBy: null }),
    );
    expect(qc.getQueryCache().find({ queryKey: ['org', org, 'secret-policy'] })).toBeDefined();
    expect(orgSecretPolicyKey(org)).toEqual(['org', org, 'secret-policy']);
  });

  it('does not read while disabled (no secret-policy:read)', async () => {
    const { wrapper } = withClient();
    const before = mockDb.requests('GET', `/api/orgs/${ids.org.alice}/secret-policy`);
    const { result } = renderHook(() => useOrgSecretPolicy(org, { enabled: false }), { wrapper });
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.fetchStatus).toBe('idle');
    expect(mockDb.requests('GET', `/api/orgs/${ids.org.alice}/secret-policy`)).toBe(before);
  });
});

describe('useSaveOrgSecretPolicy', () => {
  it('PUTs the picked policy, caches the answer and refetches the org and project reads', async () => {
    const { qc, wrapper } = withClient();
    const projectKey = projectSecretPolicyQuery(org, ids.project.invoicerApi).queryKey;
    qc.setQueryData(projectKey, { policy: 'allowed', canAddExposed: true });
    qc.setQueryData(['org', org, 'projects', ids.project.invoicerApi, 'runners', 'list'], { items: [] });
    const invalidated: unknown[] = [];
    const original = qc.invalidateQueries.bind(qc);
    qc.invalidateQueries = (filters, options) => {
      invalidated.push(filters);
      return original(filters, options);
    };
    const { result } = renderHook(() => useSaveOrgSecretPolicy(org), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ policy: 'forbidden' });
    });
    expect(mockDb.state.secretPolicies[ids.org.alice]).toMatchObject({ policy: 'forbidden' });
    expect(qc.getQueryData(orgSecretPolicyKey(org))).toMatchObject({ policy: 'forbidden' });
    expect(invalidated).toHaveLength(1);
    const filters = invalidated[0] as { queryKey: unknown[]; predicate: (q: { queryKey: unknown[] }) => boolean };
    expect(filters.queryKey).toEqual(['org', org]);
    expect(filters.predicate({ queryKey: projectKey as unknown as unknown[] })).toBe(true);
    expect(filters.predicate({ queryKey: [...orgSecretPolicyKey(org)] })).toBe(true);
    // Runner keys need no invalidation.
    expect(filters.predicate({ queryKey: ['org', org, 'projects', ids.project.invoicerApi, 'runners', 'list'] })).toBe(
      false,
    );
  });

  it('keeps the problem for the caller on a failed save', async () => {
    scenarios.problem('orgSecretPolicy.put', {
      status: 400,
      title: 'Validation failed',
      errors: [{ pointer: '/policy', detail: 'Pick Allowed, Owner only or Forbidden.' }],
    });
    const { wrapper } = withClient();
    const { result } = renderHook(() => useSaveOrgSecretPolicy(org), { wrapper });
    let error: unknown;
    await act(async () => {
      error = await result.current.mutateAsync({ policy: 'allowed' }).catch((e: unknown) => e);
    });
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 400 });
  });
});

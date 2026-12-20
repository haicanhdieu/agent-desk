import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { ids } from '@/mocks/dto/ids';
import { api } from '../api';
import { useSaveAgentStep, useSaveWorkspaceStep } from './mutations';

const org = 'alice';
const projectId = ids.project.docsSite;
const runnersList = ['org', org, 'projects', projectId, 'runners', 'list'];

function withClient() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: qc }, children);
  const keys: unknown[] = [];
  const original = qc.invalidateQueries.bind(qc);
  qc.invalidateQueries = (filters, options) => {
    keys.push(filters?.queryKey);
    return original(filters, options);
  };
  return { wrapper, keys };
}

// BR-54: a project-level write lands on the default runner, so the runners list must not keep its old row.
describe('wizard writes refresh the runners list', () => {
  it('saving the setup script in Prepare workspace refreshes the runners list', async () => {
    const { wrapper, keys } = withClient();
    const project = await api.projects.get({ params: { projectId } });
    const { result } = renderHook(() => useSaveWorkspaceStep(org), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ project, saved: null, body: 'echo hello' });
    });
    expect(keys).toContainEqual(runnersList);
  });

  it('Continue anyway with a runner size refreshes the runners list', async () => {
    const { wrapper, keys } = withClient();
    const project = await api.projects.get({ params: { projectId } });
    const { result } = renderHook(() => useSaveAgentStep(org), { wrapper });
    await act(async () => {
      await result.current.continueAnyway(project, { cpuMillicores: 3000, memoryMiB: 6144 });
    });
    expect(keys).toContainEqual(runnersList);
  });
});

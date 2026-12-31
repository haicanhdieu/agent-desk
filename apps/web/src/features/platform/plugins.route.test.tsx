import type { ReactNode } from 'react';
import { ApiError } from '@agentdesk/contracts/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ids } from '@/mocks/dto/ids';
import { scenarios } from '@/mocks/msw/scenarios';
import { useOrgPlugins, useSetOrgPlugin, useAvailablePlugins } from '../orgSettings/plugins';
import { useProjectPlugins } from '../projects/plugins';
import { platformKeys } from './keys';
import { usePlatformPlugins, useSetPlatformPlugin } from './plugins';

// The plugin data layer against the mock API: the real hooks, the real client, only the data behind the API is the mock.
const orgId = ids.org.alice;
const projectId = ids.project.invoicerApi;

function setup() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30_000 }, mutations: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return { queryClient, wrapper };
}

/** The error a write rejects with (the write runs inside `act`, so the hook state settles). */
async function failureOf(write: () => Promise<unknown>): Promise<unknown> {
  let failure: unknown;
  await act(async () => {
    try {
      await write();
    } catch (e) {
      failure = e;
    }
  });
  return failure;
}

const idsOf = (rows: readonly { id: string }[] | undefined): string[] => (rows ?? []).map((r) => r.id);

describe('plugin queries: platform', () => {
  it('platform list: every installed plugin with its state', async () => {
    scenarios.platform('platformAdminOrgs');
    scenarios.pluginsMixed();
    const { wrapper } = setup();
    const { result } = renderHook(() => usePlatformPlugins(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(idsOf(result.current.data)).toEqual([
      'claude',
      'codex',
      'opencode',
      'github',
      'gitlab',
      'jira',
      'gemini-cli',
      'github-copilot-cli',
    ]);
    expect(result.current.data?.find((p) => p.id === 'codex')).toMatchObject({ enabled: false, explicit: true });
  });

  it('platform list: a server error reaches the query with its request id', async () => {
    scenarios.platform('platformAdminOrgs');
    scenarios.serverError('platformPlugins.list');
    const { wrapper } = setup();
    const { result } = renderHook(() => usePlatformPlugins(), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toBeInstanceOf(ApiError);
    expect(result.current.error?.status).toBe(500);
    expect(result.current.error?.requestId).toBeTruthy();
  });

  it('platform write: the list shows the new state', async () => {
    scenarios.platform('platformAdminOrgs');
    const { wrapper } = setup();
    const { result } = renderHook(() => ({ list: usePlatformPlugins(), set: useSetPlatformPlugin() }), { wrapper });
    await waitFor(() => expect(result.current.list.isSuccess).toBe(true));
    await act(() => result.current.set.mutateAsync({ id: 'codex', enabled: true }));
    await waitFor(() =>
      expect(result.current.list.data?.find((p) => p.id === 'codex')).toMatchObject({ enabled: true, explicit: true }),
    );
  });

  it('platform write fails: the old state stays and the error carries the request id', async () => {
    scenarios.platform('platformAdminOrgs');
    scenarios.pluginsPatchFails();
    const { wrapper } = setup();
    const { result } = renderHook(() => ({ list: usePlatformPlugins(), set: useSetPlatformPlugin() }), { wrapper });
    await waitFor(() => expect(result.current.list.isSuccess).toBe(true));
    const failure = await failureOf(() => result.current.set.mutateAsync({ id: 'codex', enabled: true }));
    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).requestId).toBe('req-plugins-patch');
    expect(result.current.list.data?.find((p) => p.id === 'codex')?.enabled).toBe(false);
  });

  it('platform write while slow: the row is busy and keeps its old state until the answer', async () => {
    scenarios.platform('platformAdminOrgs');
    scenarios.pluginsPatchSlow();
    const { wrapper } = setup();
    const { result } = renderHook(() => ({ list: usePlatformPlugins(), set: useSetPlatformPlugin() }), { wrapper });
    await waitFor(() => expect(result.current.list.isSuccess).toBe(true));
    let done: Promise<unknown> = Promise.resolve();
    act(() => {
      done = result.current.set.mutateAsync({ id: 'codex', enabled: true });
    });
    await waitFor(() => expect(result.current.set.isPending).toBe(true));
    expect(result.current.set.variables).toEqual({ id: 'codex', enabled: true });
    expect(result.current.list.data?.find((p) => p.id === 'codex')?.enabled).toBe(false);
    await act(() => done);
    await waitFor(() => expect(result.current.list.data?.find((p) => p.id === 'codex')?.enabled).toBe(true));
  });

  it('a platform write reads the platform, organization and project picker queries again', async () => {
    scenarios.platform('platformAdminOrgs');
    const { queryClient, wrapper } = setup();
    const keys = [
      platformKeys.plugins(),
      ['org', 'plugins', 'org', orgId],
      ['org', 'plugins', 'available', orgId],
      ['org', 'plugins', 'project', projectId],
    ] as const;
    for (const key of keys) queryClient.setQueryData(key, []);
    const { result } = renderHook(() => useSetPlatformPlugin(), { wrapper });
    await act(() => result.current.mutateAsync({ id: 'codex', enabled: true }));
    for (const key of keys) expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
  });
});

describe('plugin queries: organization and project', () => {
  it('org list: the platform-allowed plugins with this organization state', async () => {
    scenarios.pluginsMixed();
    const { wrapper } = setup();
    const { result } = renderHook(() => useOrgPlugins(orgId), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(idsOf(result.current.data)).toEqual(['claude', 'opencode', 'github', 'jira']);
    expect(result.current.data?.find((p) => p.id === 'opencode')).toMatchObject({ enabled: false, explicit: true });
  });

  it('org write: the list shows the new state', async () => {
    const { wrapper } = setup();
    const { result } = renderHook(() => ({ list: useOrgPlugins(orgId), set: useSetOrgPlugin(orgId) }), { wrapper });
    await waitFor(() => expect(result.current.list.isSuccess).toBe(true));
    await act(() => result.current.set.mutateAsync({ id: 'claude', enabled: false }));
    await waitFor(() =>
      expect(result.current.list.data?.find((p) => p.id === 'claude')).toMatchObject({
        enabled: false,
        explicit: true,
      }),
    );
  });

  it('org write fails: the old state stays and the error carries the request id', async () => {
    scenarios.pluginsPatchFails();
    const { wrapper } = setup();
    const { result } = renderHook(() => ({ list: useOrgPlugins(orgId), set: useSetOrgPlugin(orgId) }), { wrapper });
    await waitFor(() => expect(result.current.list.isSuccess).toBe(true));
    const failure = await failureOf(() => result.current.set.mutateAsync({ id: 'claude', enabled: false }));
    expect((failure as ApiError).requestId).toBe('req-plugins-patch');
    expect(result.current.list.data?.find((p) => p.id === 'claude')?.enabled).toBe(true);
  });

  it('an org write reads the org list, the wizard list and the project pickers again', async () => {
    const { queryClient, wrapper } = setup();
    const keys = [
      ['org', 'plugins', 'org', orgId],
      ['org', 'plugins', 'available', orgId],
      ['org', 'plugins', 'project', projectId],
    ] as const;
    for (const key of keys) queryClient.setQueryData(key, []);
    const { result } = renderHook(() => useSetOrgPlugin(orgId), { wrapper });
    await act(() => result.current.mutateAsync({ id: 'claude', enabled: false }));
    for (const key of keys) expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it('project list and wizard list: only the plugins enabled at both levels', async () => {
    scenarios.pluginsMixed();
    const { wrapper } = setup();
    const { result } = renderHook(
      () => ({ project: useProjectPlugins(projectId), wizard: useAvailablePlugins(orgId) }),
      {
        wrapper,
      },
    );
    await waitFor(() => expect(result.current.project.isSuccess && result.current.wizard.isSuccess).toBe(true));
    for (const answer of [result.current.project.data, result.current.wizard.data]) {
      expect(idsOf(answer?.agents)).toEqual(['claude']);
      expect(idsOf(answer?.connectors)).toEqual(['github', 'trello', 'fake', 'fake-board']);
      expect(answer?.agents[0]?.capabilities.credentialTypes.length).toBeGreaterThan(0);
    }
  });

  it('scenario pluginsEmpty: every list is empty', async () => {
    scenarios.platform('platformAdminOrgs');
    scenarios.pluginsEmpty();
    const { wrapper } = setup();
    const { result } = renderHook(
      () => ({
        platform: usePlatformPlugins(),
        org: useOrgPlugins(orgId),
        project: useProjectPlugins(projectId),
        wizard: useAvailablePlugins(orgId),
      }),
      { wrapper },
    );
    await waitFor(() =>
      expect(
        result.current.platform.isSuccess &&
          result.current.org.isSuccess &&
          result.current.project.isSuccess &&
          result.current.wizard.isSuccess,
      ).toBe(true),
    );
    expect(result.current.platform.data).toEqual([]);
    expect(result.current.org.data).toEqual([]);
    expect(result.current.project.data).toEqual({ agents: [], connectors: [] });
    expect(result.current.wizard.data).toEqual({ agents: [], connectors: [] });
  });

  it('scenario pluginsError: every list answers 500 with a request id', async () => {
    scenarios.platform('platformAdminOrgs');
    scenarios.pluginsError();
    const { wrapper } = setup();
    const { result } = renderHook(
      () => ({
        platform: usePlatformPlugins(),
        org: useOrgPlugins(orgId),
        project: useProjectPlugins(projectId),
        wizard: useAvailablePlugins(orgId),
      }),
      { wrapper },
    );
    await waitFor(() =>
      expect(
        [result.current.platform, result.current.org, result.current.project, result.current.wizard].every(
          (q) => q.isError,
        ),
      ).toBe(true),
    );
    expect(result.current.org.error?.status).toBe(500);
    expect(result.current.org.error?.requestId).toBeTruthy();
  });
});

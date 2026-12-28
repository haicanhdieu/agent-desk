import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunnerDto } from '@agentdesk/contracts';
import { runnerFixtures, runnerIds } from '@/mocks/dto/runners';
import { ids } from '@/mocks/dto/ids';
import { mockDb } from '@/mocks/msw/db';
import { server } from '@/mocks/msw/node';
import { projectsQueries } from '../projects/queries';
import { runnersKey } from './queries';
import {
  networkRequest,
  runnerRequest,
  useCreateRunner,
  useDeleteRunner,
  useSaveRunnerGeneral,
  useSaveRunnerNetwork,
} from './mutations';

const projectId = ids.project.invoicerApi;
const all = { setupUpdate: true, projectUpdate: true };

let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  stop = undefined;
  server.resetHandlers();
});

/** The writes the hooks send, as `METHOD path` with the JSON body when there is one. */
function writes() {
  const sent: { call: string; body?: unknown }[] = [];
  const listener = ({ request }: { request: Request }) => {
    if (request.method === 'GET') return;
    const call = `${request.method} ${new URL(request.url).pathname}`;
    void request
      .clone()
      .text()
      .then((t) => sent.push({ call, ...(t !== '' && { body: JSON.parse(t) as unknown }) }));
  };
  server.events.on('request:start', listener);
  stop = () => server.events.removeListener('request:start', listener);
  return sent;
}

function withClient() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: qc }, children);
  return { qc, wrapper };
}

function invalidations(qc: QueryClient) {
  const keys: unknown[] = [];
  const original = qc.invalidateQueries.bind(qc);
  qc.invalidateQueries = (filters, options) => {
    keys.push(filters?.queryKey);
    return original(filters, options);
  };
  return keys;
}

const fixture = (id: string): RunnerDto => {
  const found = runnerFixtures.find((r) => r.id === id);
  if (!found) throw new Error(`no runner ${id}`);
  return found;
};
const stored = (id: string): RunnerDto | undefined => (mockDb.state.runners[projectId] ?? []).find((r) => r.id === id);

const largeBuild = fixture(runnerIds.largeBuild);
const draftOf = (
  r: RunnerDto,
  over: Partial<{ name: string; description: string; size: RunnerDto['effectiveSize']; makeDefault: boolean }> = {},
) => ({
  name: r.name,
  description: r.description ?? '',
  size: r.effectiveSize,
  makeDefault: false,
  ...over,
});

function open(
  runner: RunnerDto = largeBuild,
  rights = all,
  siblings: readonly { id: string; name: string }[] = runnerFixtures,
) {
  const { qc, wrapper } = withClient();
  const keys = invalidations(qc);
  const hook = renderHook(() => useSaveRunnerGeneral('alice', projectId, runner, rights, siblings), { wrapper });
  return { ...hook, qc, keys };
}

describe('runnerRequest', () => {
  it('a changed runner size is sent whole; an unchanged one sends nothing', () => {
    const was = { cpuMillicores: 1000, memoryMiB: 2048 };
    expect(runnerRequest(was, { cpuMillicores: 2000, memoryMiB: 2048 })).toEqual({
      runnerSize: { cpuMillicores: 2000, memoryMiB: 2048 },
    });
    expect(runnerRequest(was, { ...was })).toEqual({});
  });
});

describe('useSaveRunnerGeneral: runner size (#367)', () => {
  const size = { cpuMillicores: 2000, memoryMiB: 4096 };

  it('sends a changed runner size whole to the runner and saves it', async () => {
    const sent = writes();
    const { result } = open();
    let out: Awaited<ReturnType<typeof result.current.save>> | undefined;
    await act(async () => {
      out = await result.current.save(draftOf(largeBuild, { size }));
    });
    await vi.waitFor(() => expect(sent.length).toBe(1));
    expect(sent).toEqual([{ call: `PUT /api/runners/${largeBuild.id}/size`, body: { size } }]);
    expect(out).toMatchObject({ ok: true, defaultChanged: false });
    expect(stored(largeBuild.id)?.size).toEqual(size);
  });

  it('an unchanged runner size sends nothing', async () => {
    const sent = writes();
    const { result } = open();
    await act(async () => {
      await result.current.save(draftOf(largeBuild));
    });
    expect(sent).toEqual([]);
  });

  it('a runner size above the project maximum lands on its field, keeps the entry, and a fitting retry clears it', async () => {
    const { result } = open();
    let out: Awaited<ReturnType<typeof result.current.save>> | undefined;
    await act(async () => {
      out = await result.current.save(draftOf(largeBuild, { size: { cpuMillicores: 9000, memoryMiB: 2048 } }));
    });
    expect(out).toMatchObject({ ok: false, fieldErrors: { cpu: "Runner size is larger than this project's maximum" } });
    expect(stored(largeBuild.id)?.size).toEqual(largeBuild.size);
    await act(async () => {
      out = await result.current.save(draftOf(largeBuild, { size: { cpuMillicores: 8000, memoryMiB: 2048 } }));
    });
    expect(out).toMatchObject({ ok: true });
    expect(out?.fieldErrors).toBeUndefined();
  });

  it('a memory above the maximum is shown on the memory field', async () => {
    const { result } = open();
    let out: Awaited<ReturnType<typeof result.current.save>> | undefined;
    await act(async () => {
      out = await result.current.save(draftOf(largeBuild, { size: { cpuMillicores: 1000, memoryMiB: 33 * 1024 } }));
    });
    expect(out?.fieldErrors).toEqual({ memory: "Runner size is larger than this project's maximum" });
  });

  it('a size of 0 is refused on its field before any request', async () => {
    const sent = writes();
    const { result } = open();
    let out: Awaited<ReturnType<typeof result.current.save>> | undefined;
    await act(async () => {
      out = await result.current.save(draftOf(largeBuild, { size: { cpuMillicores: 0, memoryMiB: 2048 } }));
    });
    expect(out?.ok).toBe(false);
    expect(out?.fieldErrors?.cpu).toBeTruthy();
    expect(sent).toEqual([]);
  });
});

describe('useSaveRunnerGeneral: the save sequence', () => {
  it('BR-11: sends the PATCH, then the size, then make default, in that order', async () => {
    const sent = writes();
    const { result } = open();
    const size = { cpuMillicores: 2000, memoryMiB: 4096 };
    let out: Awaited<ReturnType<typeof result.current.save>> | undefined;
    await act(async () => {
      out = await result.current.save(
        draftOf(largeBuild, { name: 'Big build', description: '', size, makeDefault: true }),
      );
    });
    await vi.waitFor(() => expect(sent.length).toBe(3));
    expect(sent.map((s) => s.call)).toEqual([
      `PATCH /api/runners/${largeBuild.id}`,
      `PUT /api/runners/${largeBuild.id}/size`,
      `POST /api/runners/${largeBuild.id}/default`,
    ]);
    expect(sent[0]?.body).toEqual({ name: 'Big build', description: null });
    expect(out).toMatchObject({ ok: true, defaultChanged: true });
    expect(stored(largeBuild.id)).toMatchObject({ name: 'Big build', isDefault: true });
  });

  it('sends no default call when it is not ticked', async () => {
    const sent = writes();
    const { result } = open();
    await act(async () => {
      await result.current.save(draftOf(largeBuild, { name: 'Renamed' }));
    });
    await vi.waitFor(() => expect(sent.length).toBe(1));
    expect(sent.map((s) => s.call)).toEqual([`PATCH /api/runners/${largeBuild.id}`]);
  });

  it('BR-28: with setup:update and no project:update no size is written, and the default call still goes', async () => {
    const sent = writes();
    const { result } = open(largeBuild, { setupUpdate: true, projectUpdate: false });
    await act(async () => {
      await result.current.save(
        draftOf(largeBuild, { size: { cpuMillicores: 2000, memoryMiB: 4096 }, makeDefault: true }),
      );
    });
    await vi.waitFor(() => expect(sent.length).toBe(1));
    expect(sent.map((s) => s.call)).toEqual([`POST /api/runners/${largeBuild.id}/default`]);
  });

  it('BR-14: a make-default failure after the fields saved reports defaultChanged false with the problem title, sends nothing after it and undoes nothing', async () => {
    mockDb.state.runnerFaults.makeDefaultFails = true;
    const sent = writes();
    const { result } = open();
    let out: Awaited<ReturnType<typeof result.current.save>> | undefined;
    await act(async () => {
      out = await result.current.save(draftOf(largeBuild, { name: 'Renamed', makeDefault: true }));
    });
    await vi.waitFor(() => expect(sent.length).toBe(2));
    expect(out).toMatchObject({ ok: false, defaultChanged: false });
    expect(out?.error).toBeTruthy();
    expect(sent.map((s) => s.call)).toEqual([
      `PATCH /api/runners/${largeBuild.id}`,
      `POST /api/runners/${largeBuild.id}/default`,
    ]);
    expect(stored(largeBuild.id)).toMatchObject({ name: 'Renamed', isDefault: false });
  });

  it('BR-58: a 409 on the name sends nothing more and maps to the name field', async () => {
    const sent = writes();
    const { result } = open();
    let out: Awaited<ReturnType<typeof result.current.save>> | undefined;
    await act(async () => {
      out = await result.current.save(
        draftOf(largeBuild, { name: 'triage', size: { cpuMillicores: 2000, memoryMiB: 4096 }, makeDefault: true }),
      );
    });
    expect(out).toMatchObject({ ok: false, defaultChanged: false });
    expect(out?.fieldErrors?.name).toBe('Another runner in this project is called Triage.');
    expect(sent.map((s) => s.call)).toEqual([`PATCH /api/runners/${largeBuild.id}`]);
  });

  it('N4: a 409 runner_over_maximum on the size sends no default call, keeps the PATCH and maps to its field', async () => {
    const sent = writes();
    const { result } = open();
    let out: Awaited<ReturnType<typeof result.current.save>> | undefined;
    await act(async () => {
      out = await result.current.save(
        draftOf(largeBuild, { name: 'Renamed', size: { cpuMillicores: 9000, memoryMiB: 2048 }, makeDefault: true }),
      );
    });
    await vi.waitFor(() => expect(sent.length).toBe(2));
    expect(sent.map((s) => s.call)).toEqual([
      `PATCH /api/runners/${largeBuild.id}`,
      `PUT /api/runners/${largeBuild.id}/size`,
    ]);
    expect(out?.fieldErrors?.cpu).toBeTruthy();
    expect(stored(largeBuild.id)?.name).toBe('Renamed');
  });

  it('a failure with no field becomes the form error', async () => {
    server.use(
      http.patch('*/api/runners/:runnerId', () =>
        HttpResponse.json({ type: 'about:blank', title: 'Boom', status: 500 }, { status: 500 }),
      ),
    );
    const { result } = open();
    let out: Awaited<ReturnType<typeof result.current.save>> | undefined;
    await act(async () => {
      out = await result.current.save(draftOf(largeBuild, { name: 'Renamed' }));
    });
    expect(out).toMatchObject({ ok: false, defaultChanged: false });
    expect(out?.error).toBeTruthy();
  });

  it('invalidates the list and the rules once at the end, and the project only after make default', async () => {
    const { result, keys, qc } = open();
    await act(async () => {
      await result.current.save(draftOf(largeBuild, { name: 'Renamed' }));
    });
    expect(keys).toContainEqual(runnersKey('alice', projectId));
    expect(keys).not.toContainEqual(projectsQueries.detail('alice', projectId).queryKey);
    const before = keys.length;
    await act(async () => {
      await result.current.save(draftOf(largeBuild, { name: 'Renamed again', makeDefault: true }));
    });
    const after = keys.slice(before);
    expect(after.filter((k) => JSON.stringify(k) === JSON.stringify(runnersKey('alice', projectId)))).toHaveLength(1);
    expect(after).toContainEqual(projectsQueries.detail('alice', projectId).queryKey);
    void qc;
  });
});

describe('useSaveRunnerGeneral: the project detail after a size write (BR-46)', () => {
  const size = { cpuMillicores: 3000, memoryMiB: 6144 };
  const projectKey = projectsQueries.detail('alice', projectId).queryKey;

  it('a size-only save on the default runner refreshes the project detail', async () => {
    const def = fixture(runnerIds.default);
    const { result, keys } = open(def);
    await act(async () => {
      await result.current.save(draftOf(def, { size }));
    });
    expect(keys).toContainEqual(projectKey);
  });

  it('a size-only save on a runner that is not the default leaves the project detail alone', async () => {
    const { result, keys } = open(largeBuild);
    await act(async () => {
      await result.current.save(draftOf(largeBuild, { size }));
    });
    expect(keys).not.toContainEqual(projectKey);
  });
});

describe('useCreateRunner', () => {
  it('creates a blank runner with a name and description', async () => {
    const sent = writes();
    const { wrapper } = withClient();
    const { result } = renderHook(() => useCreateRunner('alice', projectId), { wrapper });
    let created: RunnerDto | undefined;
    await act(async () => {
      created = await result.current.mutateAsync({ name: 'Fresh', description: 'New one' });
    });
    expect(created?.name).toBe('Fresh');
    expect(sent).toEqual([
      { call: `POST /api/projects/${projectId}/runners`, body: { name: 'Fresh', description: 'New one' } },
    ]);
  });

  it('duplicates when it is given a source runner', async () => {
    const sent = writes();
    const { wrapper } = withClient();
    const { result } = renderHook(() => useCreateRunner('alice', projectId), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ name: 'Copy', sourceRunnerId: largeBuild.id });
    });
    expect(sent[0]?.body).toEqual({ name: 'Copy', sourceRunnerId: largeBuild.id });
  });
});

describe('useDeleteRunner', () => {
  it('deletes the runner and refreshes the list', async () => {
    const sent = writes();
    const { wrapper, qc } = withClient();
    const keys = invalidations(qc);
    const { result } = renderHook(() => useDeleteRunner('alice', projectId), { wrapper });
    await act(async () => {
      await result.current.mutateAsync(runnerIds.triage);
    });
    expect(sent).toEqual([{ call: `DELETE /api/runners/${runnerIds.triage}` }]);
    expect(stored(runnerIds.triage)).toBeUndefined();
    expect(keys).toContainEqual(runnersKey('alice', projectId));
  });
});

describe('networkRequest', () => {
  const saved = { level: 'limited' as const, allowedRules: ['example.com'], allowPackageManagers: true };

  it('names the bad line at Limited and sends the saved rules at None', () => {
    const draft = { level: 'limited', rules: 'example.com\n*', packageManagers: false } as const;
    expect(networkRequest(draft, saved)).toEqual({
      ok: false,
      ruleError: 'Line 2: "*" is not a valid rule. Name a site, or choose Full.',
    });
    expect(networkRequest({ ...draft, level: 'none' }, saved)).toEqual({
      ok: true,
      body: { level: 'none', allowedRules: ['example.com'], allowPackageManagers: false },
    });
  });

  it('counts blank lines in the line number and drops blank and double lines from the body', () => {
    const draft = { level: 'limited', rules: 'a.example.com\n\n*', packageManagers: true } as const;
    expect(networkRequest(draft, saved)).toEqual({
      ok: false,
      ruleError: 'Line 3: "*" is not a valid rule. Name a site, or choose Full.',
    });
    expect(networkRequest({ ...draft, rules: 'B.example.com\n\nb.example.com\n' }, saved)).toEqual({
      ok: true,
      body: { level: 'limited', allowedRules: ['b.example.com'], allowPackageManagers: true },
    });
  });
});

describe('useSaveRunnerNetwork', () => {
  it('puts one profile and refreshes the runner list and the runner', async () => {
    const sent = writes();
    const { qc, wrapper } = withClient();
    const keys = invalidations(qc);
    const { result } = renderHook(() => useSaveRunnerNetwork('alice', projectId), { wrapper });
    const body = { level: 'none' as const, allowedRules: [], allowPackageManagers: false };
    await act(() => result.current.mutateAsync({ runnerId: runnerIds.largeBuild, profile: 'agent', body }));
    await vi.waitFor(() => expect(sent.length).toBe(1));
    expect(sent).toEqual([{ call: `PUT /api/runners/${runnerIds.largeBuild}/network-profiles/agent`, body }]);
    expect(keys).toEqual([runnersKey('alice', projectId), ['org', 'alice', 'runners', runnerIds.largeBuild]]);
  });
});

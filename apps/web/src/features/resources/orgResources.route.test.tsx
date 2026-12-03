import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, screen, waitFor } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import { ids } from '@/mocks/dto/ids';
import { orgResourceFixtures, projectAllocationFixtures } from '@/mocks/dto/resources';
import { mockDb } from '@/mocks/msw/db';
import { problemResponse, routeHandler } from '@/mocks/msw/http';
import { server } from '@/mocks/msw/node';
import { resourcesScenarioHandlers } from '@/mocks/msw/resourcesScenarios';
import { applyTenantAdminScenario, type TenantAdminScenario } from '@/mocks/msw/tenantAdminScenarios';
import { FakeEventSource } from '@/test/fakeEventSource';
import { renderRoute } from '@/test/renderRoute';
import { useProjectEvents } from '../runs/useProjectEvents';
import { resourcesKeys } from './queries';

// Real routes, real `can()` over the mock API's grants; only the data behind the API is faked. The organization has
// guaranteed 16 CPU and 64 GB and a maximum of 24 CPU and 96 GB; the projects are guaranteed 10 CPU and 40 GB
// (mocks/dto/resources.ts). billing-jobs has no limits yet.
const PATH = '/o/alice/settings/resources';
const asRole = (scenario: TenantAdminScenario) => () => applyTenantAdminScenario(mockDb, scenario);
const ready = () => screen.findByRole('heading', { level: 1, name: 'Resources' });
const field = (project: string, kind: 'Guaranteed' | 'Maximum', dim: 'CPU (cores)' | 'Memory (GB)') =>
  screen.getByRole('textbox', { name: `${project} ${kind} ${dim}` });
const SAVE = 'Save changes';

async function type(user: UserEvent, input: HTMLElement, value: string) {
  await user.clear(input);
  await user.type(input, value);
}

/** Records the bodies of the saves the page sends. */
function watchSaves(): { projectId: string }[][] {
  const saves: { projectId: string }[][] = [];
  server.events.on('request:start', async ({ request }) => {
    if (request.method === 'PUT' && /^\/api\/orgs\/[^/]+\/resource-allocations$/.test(new URL(request.url).pathname)) {
      const body: { rows: { projectId: string }[] } = await request.clone().json();
      saves.push(body.rows);
    }
  });
  return saves;
}

afterEach(() => {
  server.events.removeAllListeners();
});

describe('Resources tab: access', () => {
  it('member sees the no-access state on Resources', async () => {
    await renderRoute(PATH, { scenario: asRole('member') });
    expect(await screen.findByRole('heading', { name: "You don't have access" })).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByText('invoicer-api')).not.toBeInTheDocument();
  });

  it('shows the no-access state when the API answers 403 to an owner', async () => {
    await renderRoute(PATH, {
      scenario: () => {
        asRole('twoOwners')();
        server.use(...resourcesScenarioHandlers('resourcesForbidden'));
      },
    });
    expect(await screen.findByRole('heading', { name: "You don't have access" })).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('an org admin sees the project table and the org own figures read-only (TC-4.1)', async () => {
    await renderRoute(PATH, { scenario: asRole('admin') });
    await ready();
    expect(await screen.findByRole('textbox', { name: 'invoicer-api Maximum CPU (cores)' })).toBeEnabled();
    expect(screen.getByRole('heading', { name: 'Organization capacity' })).toBeInTheDocument();
  });
});

describe('Resources tab: saving project rows', () => {
  it('org tab saves project rows with no review', async () => {
    const saves = watchSaves();
    const { user } = await renderRoute(PATH, { scenario: asRole('twoOwners') });
    await ready();
    await type(user, await screen.findByRole('textbox', { name: 'billing-jobs Guaranteed CPU (cores)' }), '2');
    await type(user, field('billing-jobs', 'Maximum', 'CPU (cores)'), '6');
    await user.click(screen.getByRole('button', { name: SAVE }));

    expect(await screen.findByText('Project limits saved')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(saves[0]?.map((r) => r.projectId)).toEqual([ids.project.billingJobs]);
    await waitFor(() => expect(field('billing-jobs', 'Maximum', 'CPU (cores)')).toHaveValue('6'));
    expect(screen.getByRole('button', { name: SAVE })).toBeDisabled();
  });

  it('save is disabled with no edits and discard puts the saved values back', async () => {
    const { user } = await renderRoute(PATH, { scenario: asRole('twoOwners') });
    await ready();
    const input = await screen.findByRole('textbox', { name: 'billing-jobs Maximum CPU (cores)' });
    expect(screen.getByRole('button', { name: SAVE })).toBeDisabled();
    await type(user, input, '6');
    expect(screen.getByRole('button', { name: SAVE })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(field('billing-jobs', 'Maximum', 'CPU (cores)')).toHaveValue('0');
    expect(screen.getByRole('button', { name: SAVE })).toBeDisabled();
  });

  it('inline errors: a Maximum above the org Maximum is refused and nothing is saved (BR-6)', async () => {
    const saves = watchSaves();
    const { user } = await renderRoute(PATH, { scenario: asRole('twoOwners') });
    await ready();
    await type(user, await screen.findByRole('textbox', { name: 'billing-jobs Maximum CPU (cores)' }), '25');
    await user.click(screen.getByRole('button', { name: SAVE }));
    expect(await screen.findByText("Maximum is larger than this organization's maximum")).toBeInTheDocument();
    expect(field('billing-jobs', 'Maximum', 'CPU (cores)')).toHaveValue('25');
    expect(screen.queryByText('Project limits saved')).not.toBeInTheDocument();
    expect(saves).toEqual([]);
  });

  it('a Maximum equal to the org Maximum saves (BR-6 boundary)', async () => {
    const { user } = await renderRoute(PATH, { scenario: asRole('twoOwners') });
    await ready();
    await type(user, await screen.findByRole('textbox', { name: 'billing-jobs Maximum CPU (cores)' }), '24');
    await user.click(screen.getByRole('button', { name: SAVE }));
    expect(await screen.findByText('Project limits saved')).toBeInTheDocument();
  });

  it('inline errors: guarantees adding up to more than the org guarantee are refused (BR-7)', async () => {
    const saves = watchSaves();
    const { user } = await renderRoute(PATH, { scenario: asRole('twoOwners') });
    await ready();
    // 8 + 2 + 0 are saved; 7 more is above the 16 cores.
    await type(user, await screen.findByRole('textbox', { name: 'billing-jobs Guaranteed CPU (cores)' }), '7');
    await type(user, field('billing-jobs', 'Maximum', 'CPU (cores)'), '8');
    await user.click(screen.getByRole('button', { name: SAVE }));
    expect(await screen.findByText("Guarantees add up to more than this organization's guarantee")).toBeInTheDocument();
    expect(saves).toEqual([]);
  });

  it('guarantees adding up to exactly the org guarantee save (BR-7 boundary)', async () => {
    const { user } = await renderRoute(PATH, { scenario: asRole('twoOwners') });
    await ready();
    await type(user, await screen.findByRole('textbox', { name: 'billing-jobs Guaranteed CPU (cores)' }), '6');
    await type(user, field('billing-jobs', 'Maximum', 'CPU (cores)'), '8');
    await user.click(screen.getByRole('button', { name: SAVE }));
    expect(await screen.findByText('Project limits saved')).toBeInTheDocument();
  });

  it('inline errors: a guarantee above its own Maximum is refused (BR-7)', async () => {
    const { user } = await renderRoute(PATH, { scenario: asRole('twoOwners') });
    await ready();
    await type(user, await screen.findByRole('textbox', { name: 'billing-jobs Guaranteed CPU (cores)' }), '6');
    await type(user, field('billing-jobs', 'Maximum', 'CPU (cores)'), '4');
    await user.click(screen.getByRole('button', { name: SAVE }));
    expect(await screen.findByText('Guaranteed is larger than Maximum')).toBeInTheDocument();
  });

  it('inline errors map from 409 codes and the entries stay', async () => {
    server.use(
      routeHandler('resources.orgResourceAllocationsUpdate', async () =>
        problemResponse({
          status: 409,
          title: 'Resource allocation rejected',
          type: 'over_parent_maximum',
          errors: [
            { pointer: '/rows/0/limits/cpu/maximum', detail: 'over_parent_maximum' },
            { pointer: '/rows/0/limits/memory/guaranteed', detail: 'over_parent_guarantee' },
          ],
        }),
      ),
    );
    const { user } = await renderRoute(PATH, { scenario: asRole('twoOwners') });
    await ready();
    await type(user, await screen.findByRole('textbox', { name: 'billing-jobs Maximum CPU (cores)' }), '6');
    await user.click(screen.getByRole('button', { name: SAVE }));
    expect(await screen.findByText("Maximum is larger than this organization's maximum")).toBeInTheDocument();
    expect(screen.getByText("Guarantees add up to more than this organization's guarantee")).toBeInTheDocument();
    expect(field('billing-jobs', 'Maximum', 'CPU (cores)')).toHaveValue('6');
  });

  it('a stale 409 shows the stale-edit banner, keeps the entries and Reload drops them', async () => {
    server.use(
      routeHandler('resources.orgResourceAllocationsUpdate', async () =>
        problemResponse({ status: 409, title: 'Resource allocation rejected', type: 'stale_version' }),
      ),
    );
    const { user } = await renderRoute(PATH, { scenario: asRole('twoOwners') });
    await ready();
    await type(user, await screen.findByRole('textbox', { name: 'billing-jobs Maximum CPU (cores)' }), '6');
    await user.click(screen.getByRole('button', { name: SAVE }));
    expect(await screen.findByText(/Another admin changed these limits/)).toBeInTheDocument();
    expect(field('billing-jobs', 'Maximum', 'CPU (cores)')).toHaveValue('6');
    server.resetHandlers();
    await user.click(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(field('billing-jobs', 'Maximum', 'CPU (cores)')).toHaveValue('0'));
  });

  it('a save that fails as a whole says nothing was applied and keeps the entries', async () => {
    server.use(http.put('/api/orgs/:orgId/resource-allocations', () => HttpResponse.json({}, { status: 500 })));
    const { user } = await renderRoute(PATH, { scenario: asRole('twoOwners') });
    await ready();
    await type(user, await screen.findByRole('textbox', { name: 'billing-jobs Maximum CPU (cores)' }), '6');
    await user.click(screen.getByRole('button', { name: SAVE }));
    expect(await screen.findByText('Could not save. Nothing was applied.')).toBeInTheDocument();
    expect(field('billing-jobs', 'Maximum', 'CPU (cores)')).toHaveValue('6');
  });
});

describe('Resources tab: states', () => {
  it('project rows disabled with hint when the org is at 0 and 0', async () => {
    await renderRoute(PATH, {
      scenario: () => {
        asRole('twoOwners')();
        server.use(...resourcesScenarioHandlers('resourcesEmpty'));
      },
    });
    await ready();
    expect(
      await screen.findByText(
        'No limits set yet. Runs in this organization wait until a platform admin sets its limits.',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Project limits can be set once a platform admin sets this organization's limits."),
    ).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'invoicer-api Maximum CPU (cores)' })).toBeDisabled();
    expect(screen.getByRole('button', { name: SAVE })).toBeDisabled();
  });

  it('shows the platform-capacity-not-set state and disables project rows when the API says platformUnset', async () => {
    await renderRoute(PATH, {
      scenario: () => {
        asRole('twoOwners')();
        server.use(
          routeHandler('resources.orgResources', async () =>
            HttpResponse.json({ ...orgResourceFixtures.ready, platformUnset: true }),
          ),
        );
      },
    });
    await ready();
    expect(
      await screen.findByText('Platform capacity is not set. Runs wait until the operator sets it.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Project limits can be set once the platform capacity is set.')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'invoicer-api Maximum CPU (cores)' })).toBeDisabled();
  });

  it('shows no platform-capacity warning when the API says platformUnset is false', async () => {
    await renderRoute(PATH, { scenario: asRole('twoOwners') });
    await ready();
    expect(screen.queryByText('Platform capacity is not set. Runs wait until the operator sets it.')).toBeNull();
  });

  it('limits lowered below what is reserved show the note that new runs only are affected', async () => {
    const lowered = {
      cpu: { guaranteed: 12000, maximum: 16000, reserved: 18000, borrowed: 6000, available: 0 },
      memory: { guaranteed: 49152, maximum: 65536, reserved: 73728, borrowed: 24576, available: 0 },
      platformUnset: false,
    };
    server.use(routeHandler('resources.orgResources', async () => HttpResponse.json(lowered)));
    await renderRoute(PATH, { scenario: asRole('twoOwners') });
    await ready();
    expect(await screen.findByText('Applies to new runs. Running runs keep their reservation.')).toBeInTheDocument();
  });

  it('shows the at-capacity warning when running now has reached the maximum', async () => {
    const full = {
      cpu: { guaranteed: 16000, maximum: 18000, reserved: 18000, borrowed: 2000, available: 0 },
      memory: { guaranteed: 65536, maximum: 73728, reserved: 73728, borrowed: 8192, available: 0 },
      platformUnset: false,
    };
    server.use(routeHandler('resources.orgResources', async () => HttpResponse.json(full)));
    await renderRoute(PATH, { scenario: asRole('twoOwners') });
    expect(await screen.findByText('This organization is at its maximum.')).toBeInTheDocument();
  });

  it('shows the error banner and Retry loads the page', async () => {
    const { user } = await renderRoute(PATH, {
      scenario: () => {
        asRole('twoOwners')();
        server.use(...resourcesScenarioHandlers('resourcesError'));
      },
    });
    expect(await screen.findByText("Couldn't load resources")).toBeInTheDocument();
    server.resetHandlers();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('textbox', { name: 'invoicer-api Maximum CPU (cores)' })).toBeInTheDocument();
  });

  it('shows no projects yet', async () => {
    server.use(http.get('/api/orgs/:orgId/resource-allocations', () => HttpResponse.json([])));
    await renderRoute(PATH, { scenario: asRole('twoOwners') });
    expect(await screen.findByText('No projects yet')).toBeInTheDocument();
  });

  it('lists every project with its saved limits', async () => {
    await renderRoute(PATH, { scenario: asRole('twoOwners') });
    await ready();
    for (const row of projectAllocationFixtures.rows) {
      expect(await screen.findByText(row.projectName)).toBeInTheDocument();
    }
  });
});

describe('run events refresh the figures', () => {
  it('a run status event invalidates the org resources query', async () => {
    const qc = new QueryClient();
    const key = resourcesKeys.org('alice');
    qc.setQueryData(key, { cpu: {}, memory: {} });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    renderHook(() => useProjectEvents('alice', ids.project.invoicerApi), { wrapper });
    const source = FakeEventSource.latest();
    expect(qc.getQueryState(key)?.isInvalidated).toBe(false);
    act(() => {
      source.open();
      source.emit(
        'run',
        {
          runId: ids.run(1, 61),
          number: 61,
          status: 'running',
          seq: 3,
          exitCode: null,
          failureReason: null,
          waitingOn: null,
          agentNote: null,
          pausedAt: null,
          sessionExpiresAt: null,
          sessionEndingAt: null,
          pauseReason: null,
          reopenedAt: null,
        },
        3,
      );
    });
    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
  });
});

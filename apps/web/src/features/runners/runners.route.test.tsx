import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import { tenantAccessFixtures } from '@/mocks/dto/access';
import { ids } from '@/mocks/dto/ids';
import { runnerIds } from '@/mocks/dto/runners';
import { runnerSpawnerNames } from '@/mocks/runners';
import { mockDb } from '@/mocks/msw/db';
import { conflict, problemResponse, routeHandler } from '@/mocks/msw/http';
import { server } from '@/mocks/msw/node';
import { applyProjectSpace } from '@/mocks/msw/projectSpaceScenarios';
import { resourcesScenarioHandlers } from '@/mocks/msw/resourcesScenarios';
import { scenarios } from '@/mocks/msw/scenarios';
import { renderRoute } from '@/test/renderRoute';

const projectId = ids.project.invoicerApi;
const base = `/o/alice/p/${projectId}/desk`;
const runnersPage = (search = '') => `${base}/runners${search}`;

interface Sent {
  method: string;
  path: string;
  body: unknown;
}

let stopCapture: (() => void) | undefined;
afterEach(() => {
  stopCapture?.();
  stopCapture = undefined;
});

/** Records the writes (method, pathname, JSON body) the app sends, in order. */
function captureWrites() {
  const sent: Sent[] = [];
  const listener = ({ request }: { request: Request }) => {
    if (request.method === 'GET') return;
    const entry: Sent = { method: request.method, path: new URL(request.url).pathname, body: undefined };
    sent.push(entry);
    void request
      .clone()
      .text()
      .then((t) => {
        entry.body = t === '' ? undefined : (JSON.parse(t) as unknown);
      });
  };
  server.events.on('request:start', listener);
  stopCapture = () => server.events.removeListener('request:start', listener);
  return sent;
}

const runnerRow = (id: string) => {
  const row = mockDb.state.runners[projectId]?.find((r) => r.id === id);
  if (!row) throw new Error('runner not in the mock store');
  return row;
};

describe('desk setup redirect', () => {
  it('BR-2: /desk/setup opens the default runner on its Setup script tab', async () => {
    const { router } = await renderRoute(`${base}/setup`);
    expect(await screen.findByRole('heading', { level: 2, name: 'Default' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Runners' })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(`${base}/runners`);
    expect(router.state.location.search).toMatchObject({ tab: 'script' });
    expect(screen.getByRole('tab', { name: 'Setup script' })).toHaveAttribute('aria-selected', 'true');
  });

  it('BR-2: /desk/setup?tab=environment opens the Environment tab and keeps the paging params', async () => {
    const { router } = await renderRoute(`${base}/setup?tab=environment&varsPage=2&secretsPage=3`);
    expect(await screen.findByRole('heading', { level: 2, name: 'Default' })).toBeInTheDocument();
    expect(router.state.location.search).toMatchObject({ tab: 'environment', varsPage: '2', secretsPage: '3' });
    expect(screen.getByRole('tab', { name: 'Environment' })).toHaveAttribute('aria-selected', 'true');
  });

  it('BR-2: the redirect replaces the old address in the history', async () => {
    const { router } = await renderRoute(`${base}/setup`);
    await screen.findByRole('heading', { level: 2, name: 'Default' });
    expect(router.history.length).toBe(1);
  });
});

describe('runners route', () => {
  it('no or an unknown runner in the address opens the default runner', async () => {
    await renderRoute(runnersPage(`?runner=${ids.created(4040)}`));
    expect(await screen.findByRole('heading', { level: 2, name: 'Default' })).toBeInTheDocument();
  });

  it('a member without setup:read gets the Forbidden page', async () => {
    await renderRoute(runnersPage(), { scenario: () => applyProjectSpace(mockDb, { role: 'member' }) });
    expect(await screen.findByRole('heading', { name: "You don't have access" })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1, name: 'Runners' })).toBeNull();
  });
});

describe('runners route: pane and delete dialog under access and refetch failures', () => {
  const withoutPermission = (permission: string) => {
    const access = tenantAccessFixtures.admin;
    server.use(
      routeHandler('me.access', async () =>
        Response.json({
          ...access,
          assignments: access.assignments.map((a) => ({
            ...a,
            permissions: a.permissions.filter((l) => l.permission !== permission),
          })),
        }),
      ),
    );
  };

  it('a role with setup:update and without rule:read gets the Delete warning with the count and no spawner names', async () => {
    withoutPermission('rule:read');
    const { user } = await renderRoute(runnersPage(`?runner=${runnerIds.largeBuild}`));
    await screen.findByRole('heading', { level: 2, name: 'Large build' });
    await user.click(screen.getByRole('button', { name: 'Delete runner' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('A spawner uses this runner')).toBeInTheDocument();
    for (const name of runnerSpawnerNames) expect(within(dialog).queryByText(new RegExp(name))).not.toBeInTheDocument();
    expect(
      within(dialog).getByText('Move it to another runner under Where, then delete this one.'),
    ).toBeInTheDocument();
  });

  it('a failed background refetch keeps the open pane and its General draft', async () => {
    const { user, queryClient } = await renderRoute(runnersPage(`?runner=${runnerIds.largeBuild}`));
    await screen.findByRole('heading', { level: 2, name: 'Large build' });
    const description = screen.getByLabelText(/Description/);
    await user.type(description, ' typed draft');
    server.use(routeHandler('runners.list', async () => problemResponse({ status: 500, title: 'Boom' })));
    await queryClient.invalidateQueries({ queryKey: ['org', 'alice', 'projects', projectId, 'runners'] });
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(screen.getByRole('heading', { level: 2, name: 'Large build' })).toBeInTheDocument();
    expect((screen.getByLabelText(/Description/) as HTMLInputElement).value).toContain('typed draft');
  });
});

describe('runners route: New runner', () => {
  it('a create answered with the cap 409 shows the limit sentence and adds no row (TC-10.4)', async () => {
    server.use(
      routeHandler('runners.create', async () =>
        problemResponse(conflict('Too many runners', undefined, 'A project can have at most 20 runners').init),
      ),
    );
    const { user } = await renderRoute(runnersPage());
    await screen.findByRole('heading', { level: 2, name: 'Default' });
    await user.click(screen.getAllByRole('button', { name: 'New runner' })[0] as HTMLElement);
    const dialog = await screen.findByRole('dialog', { name: 'New runner' });
    await user.type(within(dialog).getByLabelText('Name'), 'Late runner');
    await user.click(within(dialog).getByRole('button', { name: 'Create runner' }));
    expect(
      await within(dialog).findByText('This project has 20 runners, the most it can have. Delete one to add another.'),
    ).toBeInTheDocument();
    expect(mockDb.state.runners[projectId]?.some((r) => r.name === 'Late runner')).toBe(false);
  });
});

describe('runners route: General size and derived concurrency (#367)', () => {
  const largePage = () => runnersPage(`?runner=${runnerIds.largeBuild}&tab=general`);
  const runsAtOnce = () => screen.getByRole('status', { name: 'Runs at once' });
  const cpu = () => screen.getByLabelText('CPU (cores)');
  const memory = () => screen.getByLabelText('Memory (GB)');
  const save = () => screen.getByRole('button', { name: 'Save changes' });

  /** Large build as the #367 cases drew it: 4 cores and 16 GB. */
  const seedLarge = () => {
    const row = runnerRow(runnerIds.largeBuild);
    row.size = { cpuMillicores: 4000, memoryMiB: 16384 };
    row.effectiveSize = row.size;
  };
  const openLarge = async () => {
    seedLarge();
    const rendered = await renderRoute(largePage());
    expect(await screen.findByRole('heading', { level: 2, name: 'Large build' })).toBeInTheDocument();
    return rendered;
  };

  const withoutProjectUpdate = () => {
    const access = tenantAccessFixtures.admin;
    server.use(
      routeHandler('me.access', async () =>
        Response.json({
          ...access,
          assignments: access.assignments.map((a) => ({
            ...a,
            permissions: a.permissions.filter((l) => l.permission !== 'project:update'),
          })),
        }),
      ),
    );
  };

  it('Runs at once recalculates live from the typed size and cannot be typed (TC-9.1 to 9.3)', async () => {
    const { user } = await openLarge();
    // The project maximum is 8 cores and 32 GB; the saved runner is 4 cores and 16 GB: both fit twice.
    await waitFor(() => expect(runsAtOnce()).toHaveTextContent('2'));
    expect(screen.queryByRole('textbox', { name: 'Runs at once' })).toBeNull();

    await user.clear(cpu());
    await user.type(cpu(), '1');
    // CPU would fit 8, memory fits 2: the lower wins.
    expect(runsAtOnce()).toHaveTextContent('2');

    await user.clear(memory());
    await user.type(memory(), '5');
    // floor(8 / 1) = 8 and floor(32 / 5) = 6.
    expect(runsAtOnce()).toHaveTextContent('6');

    await user.clear(cpu());
    await user.type(cpu(), '4');
    // floor(8 / 4) = 2 and floor(32 / 5) = 6.
    expect(runsAtOnce()).toHaveTextContent('2');
  });

  it('a runner with no saved size shows the platform default, not a fixed 1 core and 2 GB (#499)', async () => {
    const project = mockDb.state.projects.find((p) => p.id === projectId);
    if (!project) throw new Error('project not in the mock store');
    project.defaultRunnerSize = { cpuMillicores: 2000, memoryMiB: 4096 };
    await renderRoute(runnersPage(`?runner=${runnerIds.nightly}&tab=general`));
    expect(await screen.findByRole('heading', { level: 2, name: 'Nightly dependency check' })).toBeInTheDocument();
    await waitFor(() => expect(cpu()).toHaveValue('2'));
    expect(memory()).toHaveValue('4');
  });

  it('saving a changed size sends one PUT of the size and no project request (TC-3.1)', async () => {
    const sent = captureWrites();
    const { user } = await openLarge();
    await user.clear(cpu());
    await user.type(cpu(), '2');
    await user.clear(memory());
    await user.type(memory(), '4');
    await user.click(save());

    expect(await screen.findByText('Runner saved')).toBeInTheDocument();
    await waitFor(() => expect(sent.every((s) => s.body !== undefined)).toBe(true));
    expect(sent).toEqual([
      {
        method: 'PUT',
        path: `/api/runners/${runnerIds.largeBuild}/size`,
        body: { size: { cpuMillicores: 2000, memoryMiB: 4096 } },
      },
    ]);
    expect(runnerRow(runnerIds.largeBuild).size).toEqual({ cpuMillicores: 2000, memoryMiB: 4096 });
  });

  it('a size above the maximum shows the inline error, keeps the entry and saves nothing (TC-8.1)', async () => {
    const { user } = await openLarge();
    await user.clear(cpu());
    await user.type(cpu(), '9');
    await user.click(save());

    expect(await screen.findByText("Runner size is larger than this project's maximum")).toBeInTheDocument();
    expect(cpu()).toHaveValue('9');
    expect(cpu()).toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByText('Runner saved')).toBeNull();
    expect(runnerRow(runnerIds.largeBuild).size).toEqual({ cpuMillicores: 4000, memoryMiB: 16384 });
  });

  it('a size of 0 is refused inline and nothing is sent (TC-8.4)', async () => {
    const sent = captureWrites();
    const { user } = await openLarge();
    await user.clear(cpu());
    await user.type(cpu(), '0');
    await user.click(save());

    await waitFor(() => expect(cpu()).toHaveAttribute('aria-invalid', 'true'));
    expect(sent).toEqual([]);
  });

  it('without project:update the size is read-only, no maximum is drawn and Save sends no size (TC-5.1)', async () => {
    withoutProjectUpdate();
    const sent = captureWrites();
    const { user } = await openLarge();
    await waitFor(() => expect(cpu()).toHaveAttribute('readonly'));
    expect(memory()).toHaveAttribute('readonly');
    expect(screen.queryByRole('status', { name: 'Runs at once' })).toBeNull();

    const description = screen.getByLabelText(/Description/);
    await user.clear(description);
    await user.type(description, 'Heavy builds');
    await user.click(save());
    expect(await screen.findByText('Runner saved')).toBeInTheDocument();
    await waitFor(() => expect(sent.every((s) => s.body !== undefined)).toBe(true));
    expect(sent).toEqual([
      { method: 'PATCH', path: `/api/runners/${runnerIds.largeBuild}`, body: { description: 'Heavy builds' } },
    ]);
  });

  it('a project without limits shows Runs at once 0 with the hint (TC-9.4)', async () => {
    server.use(...resourcesScenarioHandlers('resourcesEmpty'));
    await openLarge();
    await waitFor(() => expect(runsAtOnce()).toHaveTextContent('0'));
    expect(screen.getByText('No limits set yet.')).toBeInTheDocument();
  });
});

describe('runners route: secret modes and the exposed-secrets policy', () => {
  const env = `?tab=environment`;
  const policy = (value: 'allowed' | 'owner_only' | 'forbidden') => {
    mockDb.state.secretPolicies[ids.org.alice] = { policy: value, updatedAt: null, updatedBy: null };
  };

  it('under Forbidden the banner shows for a runner with Exposed secrets, with the Turned off marker on those rows', async () => {
    policy('forbidden');
    await renderRoute(runnersPage(env));
    expect(await screen.findByText('Exposed secrets are turned off for this organization')).toBeInTheDocument();
    expect(await screen.findAllByText('Turned off')).toHaveLength(1);
  });

  it('under Allowed no banner shows, and a runner without Exposed secrets never shows it', async () => {
    await renderRoute(runnersPage(env));
    await screen.findByText('NPM_TOKEN');
    expect(screen.queryByText('Exposed secrets are turned off for this organization')).toBeNull();
  });

  it('while the policy read fails the list still works, no banner shows and Exposed stays disabled with its reason', async () => {
    scenarios.serverError('projectSecretPolicy.get');
    const { user } = await renderRoute(runnersPage(env));
    await screen.findByText('NPM_TOKEN');
    expect(screen.queryByText('Exposed secrets are turned off for this organization')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Add secret' }));
    const exposed = await screen.findByRole('radio', { name: /^Exposed/ });
    await waitFor(() => expect(exposed).toBeDisabled());
    expect(exposed).toHaveAccessibleDescription(/Couldn't check whether exposed secrets are allowed\./);
  });

  it('adding a Setup only secret sends its mode, no Gateway fields, and the row shows the mode', async () => {
    const sent = captureWrites();
    const { user } = await renderRoute(runnersPage(env));
    await screen.findByText('NPM_TOKEN');
    await user.click(screen.getByRole('button', { name: 'Add secret' }));
    const form = screen.getByRole('group', { name: 'Add secret' });
    await user.type(within(form).getByLabelText('Name'), 'TOOLS_TOKEN');
    await user.type(within(form).getByLabelText('Value'), 'test-token-not-real-1');
    await user.click(within(form).getByRole('radio', { name: /^Setup only/ }));
    await user.click(within(form).getByRole('button', { name: 'Add secret' }));
    expect(await screen.findByText('TOOLS_TOKEN')).toBeInTheDocument();
    expect(sent.filter((s) => s.method === 'POST')).toMatchObject([
      { path: expect.stringMatching(/\/env-secrets$/), body: { name: 'TOOLS_TOKEN', mode: 'setup_only' } },
    ]);
    expect(JSON.stringify(sent.at(-1)?.body)).not.toContain('gateway');
    expect(screen.getByText('Setup only')).toBeInTheDocument();
  });

  it('a policy change after the form opened answers 409 and shows the error under the mode, keeping the input', async () => {
    const { user } = await renderRoute(runnersPage(env));
    await screen.findByText('NPM_TOKEN');
    await user.click(screen.getByRole('button', { name: 'Add secret' }));
    const form = screen.getByRole('group', { name: 'Add secret' });
    await user.type(within(form).getByLabelText('Name'), 'LATE_TOKEN');
    await user.type(within(form).getByLabelText('Value'), 'test-token-not-real-1');
    const exposed = within(form).getByRole('radio', { name: /^Exposed/ });
    await waitFor(() => expect(exposed).toBeEnabled());
    await user.click(exposed);
    policy('forbidden');
    await user.click(within(form).getByRole('button', { name: 'Add secret' }));
    expect(
      await within(form).findByText(
        'Your organization does not allow adding an Exposed secret. Pick Gateway or Setup only.',
      ),
    ).toBeInTheDocument();
    expect(within(form).getByLabelText('Name')).toHaveValue('LATE_TOKEN');
    expect(within(form).getByLabelText('Value')).toHaveValue('');
  });
});

describe('runners route: Network access', () => {
  const networkPage = () => runnersPage(`?runner=${runnerIds.largeBuild}&tab=network`);
  const rulesBox = () => screen.getByRole('textbox', { name: 'Allowed sites' });
  const save = () => screen.getByRole('button', { name: 'Save changes' });
  const openNetwork = async () => {
    const rendered = await renderRoute(networkPage());
    await screen.findByRole('textbox', { name: 'Allowed sites' });
    return rendered;
  };

  it('?tab=network opens the Network access tab', async () => {
    await openNetwork();
    expect(screen.getByRole('tab', { name: 'Network access' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('checkbox', { name: 'Allow package managers' })).toBeChecked();
  });

  it('saving shows the toast and the form shows the normalised rules', async () => {
    const { user } = await openNetwork();
    await user.type(rulesBox(), 'Example.com{Enter}{Enter}example.com{Enter}');
    await user.click(save());
    expect(await screen.findByText('Setup network access saved')).toBeInTheDocument();
    await waitFor(() => expect(rulesBox()).toHaveValue('example.com'));
    expect(save()).toBeDisabled();
    expect(runnerRow(runnerIds.largeBuild).networkProfiles.setup.allowedRules).toEqual(['example.com']);
  });

  it('a bad line is named at the field and nothing is sent', async () => {
    const sent = captureWrites();
    const { user } = await openNetwork();
    await user.type(rulesBox(), 'example.com{Enter}*');
    await user.click(save());
    expect(screen.getByText('Line 2: "*" is not a valid rule. Name a site, or choose Full.')).toBeInTheDocument();
    expect(rulesBox()).toHaveFocus();
    expect(sent).toEqual([]);
  });

  it('a bad line then None saves the saved rules and keeps the typed text', async () => {
    const { user } = await openNetwork();
    await user.type(rulesBox(), '*');
    await user.click(screen.getByRole('button', { name: /^Network access/ }));
    await user.click(screen.getByRole('radio', { name: /^None/ }));
    await user.click(save());
    expect(await screen.findByText('Setup network access saved')).toBeInTheDocument();
    expect(runnerRow(runnerIds.largeBuild).networkProfiles.setup).toMatchObject({ level: 'none', allowedRules: [] });
    await user.click(screen.getByRole('button', { name: /^Network access/ }));
    await user.click(screen.getByRole('radio', { name: /^Limited/ }));
    expect(rulesBox()).toHaveValue('*');
  });

  it('a 400 on /allowedRules/2 goes to the field and moves focus to it', async () => {
    const detail = 'Line 3: "x.example.com" is not a valid rule.';
    server.use(
      routeHandler('runners.networkProfile', async () =>
        problemResponse({
          status: 400,
          title: 'Validation failed',
          type: 'validation',
          errors: [{ pointer: '/allowedRules/2', detail }],
        }),
      ),
    );
    const { user } = await openNetwork();
    await user.type(rulesBox(), 'x.example.com');
    await user.click(save());
    expect(await screen.findByText(detail)).toBeInTheDocument();
    await waitFor(() => expect(rulesBox()).toHaveFocus());
    expect(rulesBox()).toHaveValue('x.example.com');
  });

  it('a 500 shows the title and the request id and keeps the input', async () => {
    server.use(
      routeHandler('runners.networkProfile', async () =>
        problemResponse({ status: 500, title: 'Could not save', requestId: 'req-9' }),
      ),
    );
    const { user } = await openNetwork();
    await user.type(rulesBox(), 'x.example.com');
    await user.click(save());
    expect(await screen.findByText('Could not save')).toBeInTheDocument();
    expect(screen.getByText('Request ID: req-9')).toBeInTheDocument();
    expect(rulesBox()).toHaveValue('x.example.com');
  });

  it('leaving the tab drops edits and errors', async () => {
    const { user } = await openNetwork();
    await user.type(rulesBox(), '*');
    await user.click(save());
    await user.click(screen.getByRole('tab', { name: 'General' }));
    await user.click(screen.getByRole('tab', { name: 'Network access' }));
    expect(await screen.findByRole('textbox', { name: 'Allowed sites' })).toHaveValue('');
    expect(screen.queryByText(/is not a valid rule/)).toBeNull();
  });

  it('the fields are disabled while saving', async () => {
    let answer: (() => void) | undefined;
    const held = new Promise<void>((resolve) => (answer = resolve));
    server.use(
      routeHandler('runners.networkProfile', async () => {
        await held;
        return problemResponse({ status: 500, title: 'Could not save' });
      }),
    );
    const { user } = await openNetwork();
    await user.type(rulesBox(), 'x.example.com');
    await user.click(save());
    await waitFor(() => expect(rulesBox()).toBeDisabled());
    expect(screen.getByRole('checkbox', { name: 'Allow package managers' })).toBeDisabled();
    expect(save()).toBeDisabled();
    answer?.();
    await waitFor(() => expect(rulesBox()).toBeEnabled());
  });

  it('a save of one runner that resolves on another keeps the edits there', async () => {
    let answer: (() => void) | undefined;
    const held = new Promise<void>((resolve) => (answer = resolve));
    server.use(
      routeHandler('runners.networkProfile', async () => {
        await held;
        return HttpResponse.json(runnerRow(runnerIds.largeBuild));
      }),
    );
    const { user } = await openNetwork();
    await user.type(rulesBox(), 'a.example.com');
    await user.click(save());
    await user.click(
      within(screen.getByRole('navigation', { name: 'Runners list' })).getByTitle('Nightly dependency check'),
    );
    await user.click(await screen.findByRole('tab', { name: 'Network access' }));
    const other = await screen.findByRole('textbox', { name: 'Allowed sites' });
    await user.clear(other);
    await user.type(other, 'b.example.com');
    answer?.();
    expect(await screen.findByText('Setup network access saved')).toBeInTheDocument();
    // The reload of the saved runner takes one timer tick: wait it out before looking.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(rulesBox()).toHaveValue('b.example.com');
  });

  const profileBox = () => screen.getByRole('button', { name: /^Profile/ });
  const pickProfile = async (user: Awaited<ReturnType<typeof openNetwork>>['user'], name: RegExp) => {
    await user.click(profileBox());
    await user.click(screen.getByRole('radio', { name }));
  };
  /** Large build with a different allowed site in each profile. */
  const seedProfiles = () => {
    const row = runnerRow(runnerIds.largeBuild);
    const limited = (site: string) => ({ level: 'limited' as const, allowedRules: [site], allowPackageManagers: true });
    row.networkProfiles = { setup: limited('setup.example.com'), agent: limited('agent.example.com') };
    row.networkAccess = row.networkProfiles.agent;
  };

  it('the dropdown has one entry per profile', async () => {
    const { user } = await openNetwork();
    await user.click(profileBox());
    const list = screen.getByRole('radiogroup', { name: 'Profile' });
    expect(within(list).getAllByRole('radio')).toHaveLength(2);
    expect(within(list).getByRole('radio', { name: /^Setup/ })).toBeChecked();
    expect(within(list).getByRole('radio', { name: /^Agent run/ })).not.toBeChecked();
    expect(
      within(list).getByText(
        'Runs the setup script and setup tests. Installs packages, tools and plugins. With Setup only secrets or OpenCode, a run installs plugins under Agent run.',
      ),
    ).toBeInTheDocument();
    expect(within(list).getByText('Runs the agent and its tools.')).toBeInTheDocument();
  });

  it('picking Agent run puts it in the URL, and Setup takes it out', async () => {
    seedProfiles();
    const { user, router } = await openNetwork();
    expect(rulesBox()).toHaveValue('setup.example.com');
    await pickProfile(user, /^Agent run/);
    await waitFor(() => expect(rulesBox()).toHaveValue('agent.example.com'));
    expect(router.state.location.search).toMatchObject({ profile: 'agent' });
    await pickProfile(user, /^Setup/);
    await waitFor(() => expect(rulesBox()).toHaveValue('setup.example.com'));
    expect(router.state.location.search).not.toHaveProperty('profile');
  });

  it('a save sends only the shown profile', async () => {
    seedProfiles();
    const sent = captureWrites();
    const { user } = await openNetwork();
    await pickProfile(user, /^Agent run/);
    await waitFor(() => expect(rulesBox()).toHaveValue('agent.example.com'));
    await user.type(rulesBox(), '{Enter}x.example.com');
    await user.click(save());
    expect(await screen.findByText('Agent run network access saved')).toBeInTheDocument();
    await waitFor(() => expect(sent.every((s) => s.body !== undefined)).toBe(true));
    expect(sent).toEqual([
      {
        method: 'PUT',
        path: `/api/runners/${runnerIds.largeBuild}/network-profiles/agent`,
        body: {
          level: 'limited',
          allowedRules: ['agent.example.com', 'x.example.com'],
          allowPackageManagers: true,
        },
      },
    ]);
    expect(runnerRow(runnerIds.largeBuild).networkProfiles.setup.allowedRules).toEqual(['setup.example.com']);
  });

  it('a refusal stays on its profile and is gone after a switch', async () => {
    server.use(
      routeHandler('runners.networkProfile', async () => problemResponse({ status: 500, title: 'Could not save' })),
    );
    const { user } = await openNetwork();
    await user.type(rulesBox(), 'x.example.com');
    await user.click(save());
    expect(await screen.findByText('Could not save')).toBeInTheDocument();
    await pickProfile(user, /^Agent run/);
    await waitFor(() => expect(rulesBox()).toHaveValue(''));
    expect(screen.queryByText('Could not save')).toBeNull();
    await pickProfile(user, /^Setup/);
    await waitFor(() => expect(profileBox()).toHaveAccessibleName(/^Profile Setup/));
    expect(rulesBox()).toHaveValue('');
    expect(screen.queryByText('Could not save')).toBeNull();
  });

  it('opening another runner or leaving the tab drops profile', async () => {
    const { user, router } = await openNetwork();
    await pickProfile(user, /^Agent run/);
    await waitFor(() => expect(router.state.location.search).toMatchObject({ profile: 'agent' }));
    await user.click(screen.getByRole('tab', { name: 'General' }));
    await waitFor(() => expect(router.state.location.search).not.toHaveProperty('tab'));
    expect(router.state.location.search).not.toHaveProperty('profile');
    await user.click(screen.getByRole('tab', { name: 'Network access' }));
    await pickProfile(user, /^Agent run/);
    await waitFor(() => expect(router.state.location.search).toMatchObject({ profile: 'agent' }));
    await user.click(
      within(screen.getByRole('navigation', { name: 'Runners list' })).getByTitle('Nightly dependency check'),
    );
    await waitFor(() => expect(router.state.location.search).toMatchObject({ runner: runnerIds.nightly }));
    expect(router.state.location.search).not.toHaveProperty('profile');
  });

  it('the dropdown is disabled while saving', async () => {
    let answer: (() => void) | undefined;
    const held = new Promise<void>((resolve) => (answer = resolve));
    server.use(
      routeHandler('runners.networkProfile', async () => {
        await held;
        return problemResponse({ status: 500, title: 'Could not save' });
      }),
    );
    const { user } = await openNetwork();
    await user.type(rulesBox(), 'x.example.com');
    await user.click(save());
    await waitFor(() => expect(profileBox()).toBeDisabled());
    answer?.();
    await waitFor(() => expect(profileBox()).toBeEnabled());
  });

  it('arrow keys in the open list keep it open and focused while the form changes', async () => {
    seedProfiles();
    const { user, router } = await openNetwork();
    await user.click(profileBox());
    await waitFor(() => expect(screen.getByRole('radio', { name: /^Setup/ })).toHaveFocus());
    await user.keyboard('{ArrowDown}');
    await waitFor(() => expect(rulesBox()).toHaveValue('agent.example.com'));
    expect(router.state.location.search).toMatchObject({ profile: 'agent' });
    expect(profileBox()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('radio', { name: /^Agent run/ })).toHaveFocus();
  });
});

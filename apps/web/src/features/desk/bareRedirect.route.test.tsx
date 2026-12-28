import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ids } from '@/mocks/dto/ids';
import { mockDb } from '@/mocks/msw/db';
import { server } from '@/mocks/msw/node';
import { scenarios } from '@/mocks/msw/scenarios';
import { applyProjectSpace, PROJECT_SPACE_ROLES, type ProjectSpaceRole } from '@/mocks/msw/projectSpaceScenarios';
import { applyShellScenario, FOREIGN } from '@/mocks/msw/shellScenarios';
import { renderRoute } from '@/test/renderRoute';

// BR-29 and BR-82: the bare project URL and the bare /desk URL (with or without a slash) replace themselves with Runs.

const P1 = ids.project.invoicerApi;
const P2 = ids.project.invoicerWeb;
const UNKNOWN = '0badc0de-0000-4000-8000-00000000abcd';
const base = (project: string, org = 'alice') => `/o/${org}/p/${project}`;

let stopLog: (() => void) | undefined;
afterEach(() => {
  stopLog?.();
  stopLog = undefined;
});

/** The GET paths the app requests, in order. */
function logGets() {
  const gets: string[] = [];
  const listener = ({ request }: { request: Request }) => {
    if (request.method === 'GET') gets.push(new URL(request.url).pathname);
  };
  server.events.on('request:start', listener);
  stopLog = () => server.events.removeListener('request:start', listener);
  return gets;
}

const asRole = (role: ProjectSpaceRole) => () => applyProjectSpace(mockDb, { role });
const runsHeading = () => screen.findByRole('heading', { level: 1, name: 'Runs' });
// What the Desk pages load. Runs itself reads the setup script for an admin (the setup warning), so only a member or
// viewer must show none of it; for everyone the redirect adds no Desk page data.
const DESK_DATA = /\/(agent|agents|skills|rules|plugins)(\/|$)/;
const SETUP_DATA = /\/(setup-script|setup-tests)(\/|$)/;

describe.each([
  ['the bare project URL', (p: string) => base(p)],
  ['the bare /desk URL', (p: string) => `${base(p)}/desk`],
  ['the bare /desk/ URL with a trailing slash', (p: string) => `${base(p)}/desk/`],
])('%s', (_name, urlOf) => {
  it.each(PROJECT_SPACE_ROLES)(
    'TC-29.1, TC-82.1: a %s lands on Runs and the redirect asks for no Desk data',
    async (role) => {
      const gets = logGets();
      const { router } = await renderRoute(urlOf(P1), { scenario: asRole(role) });
      expect(await runsHeading()).toBeInTheDocument();
      expect(router.state.location.pathname).toBe(`${base(P1)}/runs`);
      expect(gets.filter((p) => DESK_DATA.test(p))).toEqual([]);
      if (role === 'member' || role === 'viewer') expect(gets.filter((p) => SETUP_DATA.test(p))).toEqual([]);
    },
  );

  it('TC-29.2, TC-82.3: an admin of P1 only sees Page not found for P2 without its name', async () => {
    await renderRoute(urlOf(P2), { scenario: asRole('projectAdmin') });
    expect(await screen.findByText('Page not found')).toBeInTheDocument();
    expect(screen.queryByText('invoicer-web')).not.toBeInTheDocument();
  });

  it('TC-29.3, TC-82.5: an unknown project is Page not found', async () => {
    await renderRoute(urlOf(UNKNOWN), { scenario: asRole('owner') });
    expect(await screen.findByText('Page not found')).toBeInTheDocument();
  });

  it.each(['alice', FOREIGN.orgSlug])(
    'TC-82.4: another org project under the %s slug is Page not found without its name',
    async (org) => {
      await renderRoute(urlOf(FOREIGN.projectId).replace('/o/alice/', `/o/${org}/`), {
        scenario: () => applyShellScenario('foreignOrg'),
      });
      expect(await screen.findByText('Page not found')).toBeInTheDocument();
      expect(screen.queryByText(FOREIGN.projectName)).not.toBeInTheDocument();
    },
  );
});

describe.each(['sources', 'limits', 'advance'])("another org's project at /desk/%s", (page) => {
  it.each(['alice', FOREIGN.orgSlug])(
    'TC-82.4: under the %s slug is Page not found without its name or a delete button',
    async (org) => {
      await renderRoute(`${base(FOREIGN.projectId, org)}/desk/${page}`, {
        scenario: () => applyShellScenario('foreignOrg'),
      });
      expect(await screen.findByText('Page not found')).toBeInTheDocument();
      expect(screen.queryByText(FOREIGN.projectName)).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Delete project' })).not.toBeInTheDocument();
    },
  );
});

describe('Back after the bare /desk redirect (TC-82.2)', () => {
  it('returns to the page before and stays there', async () => {
    const { router } = await renderRoute('/o/alice/projects', { scenario: asRole('owner') });
    await screen.findByRole('heading', { level: 1, name: 'Projects' });
    await router.navigate({ to: `${base(P1)}/desk` });
    expect(await runsHeading()).toBeInTheDocument();
    router.history.back();
    await screen.findByRole('heading', { level: 1, name: 'Projects' });
    await new Promise((r) => setTimeout(r, 50));
    expect(router.state.location.pathname).toBe('/o/alice/projects');
  });
});

describe('the old Agents address lands on Connections (BR-18)', () => {
  const connectionsPath = `${base(P1)}/desk/connections`;
  const landed = async (url: string, seed?: () => void) => {
    const rendered = await renderRoute(url, {
      scenario: () => {
        applyProjectSpace(mockDb, { role: 'owner' });
        seed?.();
      },
    });
    expect(await screen.findByRole('heading', { level: 1, name: 'Connections' })).toBeInTheDocument();
    expect(rendered.router.state.location.pathname).toBe(connectionsPath);
    return rendered;
  };
  const searchOf = (router: { state: { location: { searchStr: string } } }) =>
    new URLSearchParams(router.state.location.searchStr);

  it('TC-18.1: /desk/agent with no tab lands on Connections', async () => {
    await landed(`${base(P1)}/desk/agent`);
    expect(screen.queryByText('Page not found')).not.toBeInTheDocument();
  });

  it('TC-18.4: /desk/agent?page=2 lands on Connections and drops the paging', async () => {
    const { router } = await landed(`${base(P1)}/desk/agent?page=2&pageSize=10`);
    expect(router.state.location.searchStr).not.toMatch(/page/);
  });

  it('TC-18.2: ?agent=<uuid> opens that agent in the edit form via ?edit=', async () => {
    let agentId = '';
    const { router } = await landed(`${base(P1)}/desk/agent`, () => {
      scenarios.agents('perAgentModels');
      agentId = mockDb.state.agents.find((a) => a.projectId === P1)?.id ?? '';
    });
    await router.navigate({ to: `${base(P1)}/desk/agent?agent=${agentId}` });
    expect(await screen.findByRole('heading', { level: 2, name: 'Edit agent' })).toBeInTheDocument();
    expect(searchOf(router).get('edit')).toBe(agentId);
    expect(searchOf(router).has('agent')).toBe(false);
  });

  it('TC-18.3: ?agent=new opens the Add connector choices via ?add=new', async () => {
    const { router } = await landed(`${base(P1)}/desk/agent?agent=new`);
    expect(await screen.findByRole('complementary', { name: 'Add connector' })).toBeInTheDocument();
    expect(searchOf(router).get('add')).toBe('new');
  });

  it('TC-18.6: ?agent=<not a uuid> lands on Connections with no pane and no error page', async () => {
    await landed(`${base(P1)}/desk/agent?agent=notauuid`);
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    expect(screen.queryByText('Page not found')).not.toBeInTheDocument();
  });
});

describe.each(['member', 'viewer'] as const)('the old Agents address for a %s (BR-18, BR-2)', (role) => {
  it.each(['new', ids.agent.invoicerApi])(
    '?agent=%s shows the no-access page and does not redirect to Connections',
    async (agent) => {
      const { router } = await renderRoute(`${base(P1)}/desk/agent?agent=${agent}`, { scenario: asRole(role) });
      expect(await screen.findByRole('heading', { name: "You don't have access" })).toBeInTheDocument();
      expect(router.state.location.pathname).toBe(`${base(P1)}/desk/agent`);
      expect(screen.queryByRole('heading', { level: 1, name: 'Connections' })).not.toBeInTheDocument();
    },
  );
});

describe('legacy ?tab addresses land on their own routes', () => {
  const LEGACY = [
    ['github', 'sources', 'Sources'],
    ['limits', 'limits', 'Limits'],
    ['danger', 'advance', 'Advance'],
  ] as const;

  it.each(LEGACY)('/desk/agent?tab=%s lands on /desk/%s without the tab', async (tab, page, title) => {
    const { router } = await renderRoute(`${base(P1)}/desk/agent?tab=${tab}`, { scenario: asRole('owner') });
    expect((await screen.findAllByRole('heading', { level: 1, name: title })).length).toBeGreaterThan(0);
    await waitFor(() => expect(router.state.location.href).toBe(`${base(P1)}/desk/${page}`));
  });

  it.each(['paused', 'timed_out'])('keeps run and from=%s on the way to Limits', async (from) => {
    const { router } = await renderRoute(`${base(P1)}/desk/agent?tab=limits&run=424&from=${from}`, {
      scenario: asRole('owner'),
    });
    expect((await screen.findAllByRole('heading', { level: 1, name: 'Limits' })).length).toBeGreaterThan(0);
    await waitFor(() => expect(router.state.location.href).toBe(`${base(P1)}/desk/limits?run=424&from=${from}`));
    expect(screen.getByRole('link', { name: 'Back to the run' })).toHaveAttribute('href', `${base(P1)}/runs/424`);
  });

  it('drops bad run and from values on the way to Limits', async () => {
    const { router } = await renderRoute(`${base(P1)}/desk/agent?tab=limits&run=abc&from=other`, {
      scenario: asRole('owner'),
    });
    expect((await screen.findAllByRole('heading', { level: 1, name: 'Limits' })).length).toBeGreaterThan(0);
    await waitFor(() => expect(router.state.location.href).toBe(`${base(P1)}/desk/limits`));
  });

  it('Back after a legacy link returns to the page before and stays there', async () => {
    const { router } = await renderRoute('/o/alice/projects', { scenario: asRole('owner') });
    await screen.findByRole('heading', { level: 1, name: 'Projects' });
    await router.navigate({ to: `${base(P1)}/desk/agent?tab=limits` });
    expect((await screen.findAllByRole('heading', { level: 1, name: 'Limits' })).length).toBeGreaterThan(0);
    router.history.back();
    await screen.findByRole('heading', { level: 1, name: 'Projects' });
    await new Promise((r) => setTimeout(r, 50));
    expect(router.state.location.pathname).toBe('/o/alice/projects');
  });

  it.each(LEGACY)('a member opening ?tab=%s gets the no-access page and is not redirected', async (tab) => {
    const { router } = await renderRoute(`${base(P1)}/desk/agent?tab=${tab}`, { scenario: asRole('member') });
    expect(await screen.findByRole('heading', { name: "You don't have access" })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(`${base(P1)}/desk/agent`);
  });

  it.each(LEGACY)('a P1 admin opening ?tab=%s on P2 gets Page not found', async (tab) => {
    await renderRoute(`${base(P2)}/desk/agent?tab=${tab}`, { scenario: asRole('projectAdmin') });
    expect(await screen.findByText('Page not found')).toBeInTheDocument();
  });

  it('a project admin opening ?tab=danger ends on Connections, as on /desk/advance', async () => {
    const { router } = await renderRoute(`${base(P1)}/desk/agent?tab=danger`, { scenario: asRole('projectAdmin') });
    expect(await screen.findByRole('heading', { level: 1, name: 'Connections' })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(`${base(P1)}/desk/connections`);
    expect(screen.queryByRole('button', { name: 'Delete project' })).not.toBeInTheDocument();
  });
});

describe('the rest of /desk is untouched (BR-82)', () => {
  // /desk/rules is the old bookmark: it lands on /desk/spawners (BR-2).
  it.each([
    ['setup', 'runners', 'Runners'],
    ['skills', 'skills', 'Skills'],
    ['rules', 'spawners', 'Spawners'],
    ['spawners', 'spawners', 'Spawners'],
    ['members', 'members', 'Members'],
    ['audit', 'audit', 'Audit log'],
  ])('TC-82.5: /desk/%s opens %s, not Runs', async (page, landed, title) => {
    const { router } = await renderRoute(`${base(P1)}/desk/${page}`, { scenario: asRole('owner') });
    expect((await screen.findAllByRole('heading', { name: title })).length).toBeGreaterThan(0);
    expect(router.state.location.pathname).toBe(`${base(P1)}/desk/${landed}`);
  });

  it('TC-82.5: an unknown /desk/<x> is Page not found', async () => {
    await renderRoute(`${base(P1)}/desk/nope`, { scenario: asRole('owner') });
    expect(await screen.findByText('Page not found')).toBeInTheDocument();
  });

  it('a top-level /desk stays Page not found', async () => {
    await renderRoute('/desk', { scenario: asRole('owner') });
    expect(await screen.findByText('Page not found')).toBeInTheDocument();
  });

  it('TC-82.6: /desk/limits keeps its search, opens Limits and does not open Runs', async () => {
    const { router } = await renderRoute(`${base(P1)}/desk/limits`, { scenario: asRole('owner') });
    const nav = await screen.findByRole('navigation', { name: 'Project menu' });
    await waitFor(() =>
      expect(within(nav).getByRole('link', { name: 'Limits' })).toHaveAttribute('aria-current', 'page'),
    );
    const liveRuns = await screen.findByRole('region', { name: 'Live runs' });
    expect(within(liveRuns).getByText('Run time limit')).toBeInTheDocument();
    await waitFor(() => expect(router.state.location.href).toBe(`${base(P1)}/desk/limits`));
  });

  it.each([
    ['sources', 'Sources'],
    ['advance', 'Advance'],
  ])('TC-20.1, TC-20.3: /desk/%s stays and opens %s', async (page, title) => {
    const { router } = await renderRoute(`${base(P1)}/desk/${page}`, { scenario: asRole('owner') });
    expect((await screen.findAllByRole('heading', { level: 1, name: title })).length).toBeGreaterThan(0);
    await waitFor(() => expect(router.state.location.href).toBe(`${base(P1)}/desk/${page}`));
  });
});

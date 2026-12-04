import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ids } from '@/mocks/dto/ids';
import { mockDb } from '@/mocks/msw/db';
import { server } from '@/mocks/msw/node';
import { applyProjectSpace, type ProjectSpaceRole } from '@/mocks/msw/projectSpaceScenarios';
import { scenarios } from '@/mocks/msw/scenarios';
import { setViewportWidth } from '@/test/fakeMatchMedia';
import { renderRoute } from '@/test/renderRoute';

const projectId = ids.project.invoicerApi;
const agentPage = `/o/alice/p/${projectId}/desk/agent`;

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
const agentListGets = (gets: string[]) => gets.filter((p) => p === `/api/projects/${projectId}/agents`);

const menu = () => screen.getByRole('navigation', { name: 'Project menu' });
const link = (name: string) => within(menu()).getByRole('link', { name });
const currentItems = () =>
  within(menu())
    .getAllByRole('link')
    .filter((a) => a.getAttribute('aria-current') === 'page')
    .map((a) => a.textContent);
const search = (router: { state: { location: { search: unknown } } }) =>
  router.state.location.search as Record<string, unknown>;
/** The one scrolling panel of a destination (#365: the page header names the destination, not a section heading). */
const panel = (name: string) => screen.getByRole('region', { name: name === 'Agents' ? 'Agents list' : name });

async function open(path = agentPage, scenario?: () => void, title = 'Agents') {
  const rendered = await renderRoute(path, scenario ? { scenario } : {});
  expect(await screen.findByRole('heading', { level: 1, name: title })).toBeInTheDocument();
  return rendered;
}

/** Picks a destination in the project sidebar, as a person would, and waits for the address to settle. */
async function pick(user: Awaited<ReturnType<typeof open>>['user'], name: string) {
  await user.click(link(name));
  await waitFor(() => expect(currentItems()).toEqual([name]));
}

describe('Agent & settings destinations (BR-55, BR-56)', () => {
  it('TC-55.1: opens on Agents with the four sidebar items and only the Agents panel', async () => {
    await open();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    for (const name of ['Agents', 'Repository and board', 'Limits', 'Delete project']) {
      expect(link(name)).toBeInTheDocument();
    }
    expect(currentItems()).toEqual(['Agents']);
    expect(await screen.findByRole('region', { name: 'Agents list' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Run time limit')).not.toBeInTheDocument();
  });

  it('TC-55.2, TC-56.1: each item shows its own panel and the URL carries tab, none for Agents', async () => {
    const { router, user } = await open();
    await pick(user, 'Repository and board');
    expect(screen.getByRole('radio', { name: 'Webhook' })).toBeInTheDocument();
    expect(search(router).tab).toBe('github');
    await pick(user, 'Limits');
    expect(screen.getByLabelText('Run time limit')).toBeInTheDocument();
    expect(search(router).tab).toBe('limits');
    await pick(user, 'Delete project');
    expect(screen.getByRole('button', { name: 'Delete project' })).toBeInTheDocument();
    expect(search(router).tab).toBe('danger');
    await pick(user, 'Agents');
    expect(search(router).tab).toBeUndefined();
    expect(router.state.location.href).toBe(agentPage);
  });

  it.each([
    ['github', 'Repository and board', 'Repository and board'],
    ['limits', 'Limits', 'Limits'],
    ['danger', 'Delete project', 'Danger zone'],
  ])('TC-56.3: ?tab=%s marks %s and titles the page %s', async (value, item, title) => {
    await open(`${agentPage}?tab=${value}`, undefined, title);
    expect(currentItems()).toEqual([item]);
    await waitFor(() => expect(panel(title)).toBeInTheDocument());
  });

  it('TC-56.2: Back restores the item before', async () => {
    const { router, user } = await open();
    await pick(user, 'Limits');
    expect(panel('Limits')).toBeInTheDocument();
    router.history.back();
    await waitFor(() => expect(currentItems()).toEqual(['Agents']));
    expect(search(router).tab).toBeUndefined();
  });

  it('TC-56.4: the sidebar item is reachable and opens its panel from the keyboard', async () => {
    const { user } = await open();
    link('Limits').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(currentItems()).toEqual(['Limits']));
    expect(panel('Limits')).toBeInTheDocument();
  });
});

describe('Repository and board destination', () => {
  it('renders the connection panel with both blocks, each side with its connection and health', async () => {
    await open(
      `${agentPage}?tab=github`,
      () => {
        const row = mockDb.state.projects.find((p) => p.id === projectId);
        if (!row) throw new Error('project missing');
        Object.assign(row, {
          boardProvider: 'jira',
          boardPath: 'OPS',
          boardAccountName: 'ops-bot',
          boardHealth: 'needs_reconnect',
          codeAccountName: 'harbor-labs',
        });
      },
      'Repository and board',
    );
    const area = await screen.findByRole('region', { name: 'Repository and board' });
    expect(within(area).getByText('Where agents write code.')).toBeInTheDocument();
    expect(within(area).getByText('Where commands come from.')).toBeInTheDocument();
    expect(within(area).getByText('GitHub, harbor-labs')).toBeInTheDocument();
    expect(within(area).getByText('harbor-labs/invoicer-api')).toBeInTheDocument();
    expect(within(area).getByText('Jira, ops-bot')).toBeInTheDocument();
    expect(within(area).getByText('OPS')).toBeInTheDocument();
    expect(within(area).getByText('Needs reconnect')).toBeInTheDocument();
    expect(within(area).getByRole('radio', { name: 'Webhook' })).toBeInTheDocument();
  });
});

describe('Agent & settings destinations, fallbacks (BR-57)', () => {
  it('TC-57.1: an unknown tab shows Agents', async () => {
    await open(`${agentPage}?tab=nonsense`);
    expect(currentItems()).toEqual(['Agents']);
    expect(panel('Agents')).toBeInTheDocument();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
  });

  it('TC-57.2: a project admin sees three items and no Danger zone, and ?tab=danger shows Agents', async () => {
    const role: ProjectSpaceRole = 'projectAdmin';
    await open(`${agentPage}?tab=danger`, () => applyProjectSpace(mockDb, { role }));
    expect(within(menu()).queryByRole('link', { name: 'Danger zone' })).not.toBeInTheDocument();
    expect(currentItems()).toEqual(['Agents']);
    expect(panel('Agents')).toBeInTheDocument();
    expect(await screen.findByRole('heading', { level: 1, name: 'Agents' })).toBeInTheDocument();
    await waitFor(() => expect(document.title).toBe('Agents · invoicer-api · Agent Desk'));
  });

  it('TC-57.3: an owner uses the project delete from the Danger zone panel', async () => {
    const { user } = await open(`${agentPage}?tab=danger`, undefined, 'Danger zone');
    await user.click(screen.getByRole('button', { name: 'Delete project' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });
});

describe('Agent & settings destinations, state (BR-58)', () => {
  it('TC-58.2, TC-58.3: changing destination clears agent and page', async () => {
    const { router, user } = await open(`${agentPage}?agent=new&page=2`, () => scenarios.agents('manyAgents'));
    expect(search(router)).toMatchObject({ agent: 'new', page: '2' });
    await pick(user, 'Limits');
    expect(search(router)).toEqual({ tab: 'limits' });
    await pick(user, 'Agents');
    expect(router.state.location.href).toBe(agentPage);
  });

  it('a bad agent param falls back to closed', async () => {
    const { router } = await open(`${agentPage}?agent=nonsense`);
    expect(search(router).agent).toBeUndefined();
  });

  it('TC-58.4: an unsaved Limits edit is dropped on the way back', async () => {
    const { user } = await open(`${agentPage}?tab=limits`, undefined, 'Limits');
    const saved = (screen.getByLabelText('Runs per ticket') as HTMLInputElement).value;
    fireEvent.change(screen.getByLabelText('Runs per ticket'), { target: { value: '7' } });
    expect(screen.getByLabelText('Runs per ticket')).toHaveValue('7');
    await pick(user, 'Agents');
    await pick(user, 'Limits');
    expect(screen.getByLabelText('Runs per ticket')).toHaveValue(saved);
  });
});

describe('Agent & settings destinations, own data (BR-59)', () => {
  it('TC-59.1, TC-59.2: a 500 on the agent list shows its own error; the other panels still load; Retry loads the list', async () => {
    const { user } = await open(agentPage, () => scenarios.agents('listError'));
    const agents = await screen.findByRole('region', { name: 'Agents list' });
    expect(await within(agents).findByRole('button', { name: 'Retry' })).toBeInTheDocument();
    await pick(user, 'Repository and board');
    expect(screen.getByRole('radio', { name: 'Webhook' })).toBeInTheDocument();
    await pick(user, 'Limits');
    expect(screen.getByLabelText('Run time limit')).toBeInTheDocument();
    await pick(user, 'Agents');
    const retry = await screen.findByRole('button', { name: 'Retry' });
    server.resetHandlers();
    await user.click(retry);
    expect(await screen.findByText('Claude - Personal')).toBeInTheDocument();
  });

  it('the agent list is requested only while Agents is open', async () => {
    const gets = logGets();
    const { user } = await open(`${agentPage}?tab=limits`, undefined, 'Limits');
    await pick(user, 'Repository and board');
    expect(agentListGets(gets)).toHaveLength(0);
    await pick(user, 'Agents');
    await screen.findByText('Claude');
    expect(agentListGets(gets).length).toBeGreaterThan(0);
  });
});

describe('Agent & settings in the app shell (BR-7, BR-10, BR-44)', () => {
  const crumbs = (label: string) =>
    screen
      .getAllByRole('banner')
      .filter((b) => !b.closest('main'))
      .flatMap((b) => within(b).queryAllByText(label));
  const agentId = () => {
    const agent = mockDb.state.agents.find((a) => a.projectId === projectId);
    if (!agent) throw new Error('agent missing');
    return agent.id;
  };

  it('BR-7, BR-10: each destination has its own h1, breadcrumb and document title', async () => {
    const { router } = await open();
    const variants = [
      [agentPage, 'Agents', 'Agents'],
      [`${agentPage}?tab=github`, 'Repository and board', 'Repository and board'],
      [`${agentPage}?tab=limits`, 'Limits', 'Limits'],
      [`${agentPage}?tab=danger`, 'Delete project', 'Danger zone'],
      [`${agentPage}?agent=new`, 'Agents', 'Agents'],
      [`${agentPage}?agent=${agentId()}`, 'Agents', 'Agents'],
    ] as const;
    for (const [href, item, title] of variants) {
      await act(async () => {
        await router.navigate({ href });
      });
      await screen.findByRole('heading', { level: 1, name: title });
      await waitFor(() => expect(currentItems()).toEqual([item]));
      expect(crumbs(title)).toHaveLength(1);
      await waitFor(() => expect(document.title).toBe(`${title} · invoicer-api · Agent Desk`));
    }
  });

  it('BR-10: browser back and forward restore the active destination title', async () => {
    const { router } = await open();
    await act(async () => {
      await router.navigate({ href: `${agentPage}?tab=limits` });
    });
    await waitFor(() => expect(document.title).toBe('Limits · invoicer-api · Agent Desk'));
    router.history.back();
    await waitFor(() => expect(document.title).toBe('Agents · invoicer-api · Agent Desk'));
    router.history.forward();
    await waitFor(() => expect(document.title).toBe('Limits · invoicer-api · Agent Desk'));
  });

  it('BR-44: the webhook GitHub panel has no Send test ping, no Manage installation and no Check now', async () => {
    await open(`${agentPage}?tab=github`, undefined, 'Repository and board');
    await screen.findByRole('radio', { name: 'Webhook' });
    expect(await screen.findByText('Trigger mode')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send test ping' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Manage installation/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Check now' })).not.toBeInTheDocument();
  });

  it('BR-44: the polling GitHub panel has Check now and none of the removed controls', async () => {
    await open(
      `${agentPage}?tab=github`,
      () => {
        const row = mockDb.state.projects.find((p) => p.id === projectId);
        if (!row) throw new Error('project missing');
        Object.assign(row, { triggerMode: 'polling', pollIntervalSeconds: 300 });
      },
      'Repository and board',
    );
    expect(await screen.findByRole('button', { name: 'Check now' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send test ping' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Manage installation/ })).not.toBeInTheDocument();
  });

  it('an open add pane keeps its typed name and token through the drawer and across 1024', async () => {
    const { user } = await open(`${agentPage}?agent=new`);
    await screen.findByRole('heading', { level: 2, name: 'Add agent' });
    await user.click(await screen.findByRole('radio', { name: 'Claude Code' }));
    await user.type(screen.getByLabelText('Name'), 'Typed name');
    await user.type(screen.getByLabelText('Subscription token'), 'fake-token-0123456789');
    act(() => setViewportWidth(1023));
    await user.click(await screen.findByRole('button', { name: 'Open menu' }));
    await user.click(await screen.findByRole('button', { name: 'Close menu' }));
    act(() => setViewportWidth(1440));
    act(() => setViewportWidth(1023));
    act(() => setViewportWidth(1280));
    expect(screen.getByLabelText('Name')).toHaveValue('Typed name');
    expect(screen.getByLabelText('Subscription token')).toHaveValue('fake-token-0123456789');
  });
});

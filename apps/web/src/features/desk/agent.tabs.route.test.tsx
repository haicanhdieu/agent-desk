import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tenantAccessFixtures } from '@/mocks/dto/access';
import { ids } from '@/mocks/dto/ids';
import { resetWebhookMock } from '@/mocks/msw/connections';
import { mockDb } from '@/mocks/msw/db';
import { routeHandler } from '@/mocks/msw/http';
import { server } from '@/mocks/msw/node';
import { applyProjectSpace, type ProjectSpaceRole } from '@/mocks/msw/projectSpaceScenarios';
import { renderRoute } from '@/test/renderRoute';

const projectId = ids.project.invoicerApi;
const agentPage = `/o/alice/p/${projectId}/desk/agent`;

let stopLog: (() => void) | undefined;
afterEach(() => {
  resetWebhookMock();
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
/**
 * The connection read of a project whose connection offers both modes and saved Webhook.
 */
const serveBothModes = () =>
  server.use(
    routeHandler('projects.connection', async () =>
      Response.json({
        mode: 'webhook',
        modes: ['webhook', 'polling'],
        webhookReady: { ready: true, reason: null },
        webhook: { lastEventAt: null, lastEventAction: null },
        polling: null,
        code: null,
      }),
    ),
  );
const panel = (name: string) => screen.getByRole('region', { name });
/** The card of the Limits page that says the run time limit. */
const liveRuns = () => within(panel('Live runs'));

async function open(path = `${agentPage}?tab=limits`, scenario?: () => void, title = 'Limits') {
  const rendered = await renderRoute(path, scenario ? { scenario } : {});
  expect(await screen.findByRole('heading', { level: 1, name: title })).toBeInTheDocument();
  return rendered;
}

/** Picks a destination in the project sidebar, as a person would, and waits for the address to settle. */
async function pick(user: Awaited<ReturnType<typeof open>>['user'], name: string) {
  await user.click(link(name));
  await waitFor(() => expect(currentItems()).toEqual([name]));
}

describe('Agent & settings destinations (BR-55, BR-56, BR-20)', () => {
  it('TC-55.1, TC-20.4: shows the three sidebar items and only the open panel', async () => {
    await open();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    for (const name of ['Repository and board', 'Limits', 'Delete project']) {
      expect(link(name)).toBeInTheDocument();
    }
    expect(within(menu()).queryByRole('link', { name: 'Agents' })).not.toBeInTheDocument();
    expect(currentItems()).toEqual(['Limits']);
    expect(liveRuns().getByText('Run time limit')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Board settings' })).not.toBeInTheDocument();
  });

  it('TC-55.2, TC-56.1: each item shows its own panel and the URL carries its tab', async () => {
    serveBothModes();
    const { router, user } = await open();
    await pick(user, 'Repository and board');
    // Each side's block shows its own trigger mode; the control that changes it is in that side's Edit pane (BR-15).
    for (const side of ['Repository', 'Board'] as const) {
      const block = await sideBlock(side);
      expect(block.getByText(/^Trigger mode for /)).toBeInTheDocument();
      expect(block.getByText('Webhook')).toBeInTheDocument();
    }
    expect(search(router).tab).toBe('github');
    await user.click(screen.getByRole('button', { name: 'Edit board' }));
    const modes = within(await screen.findByRole('group', { name: 'Trigger mode' }));
    await user.click(modes.getByRole('button', { name: /^Trigger mode/ }));
    expect(modes.getByRole('radio', { name: /^Webhook/ })).toBeChecked();
    expect(modes.getByRole('radio', { name: /^Polling/ })).not.toBeChecked();
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await pick(user, 'Limits');
    expect(liveRuns().getByText('Run time limit')).toBeInTheDocument();
    expect(search(router).tab).toBe('limits');
    await pick(user, 'Delete project');
    expect(screen.getByRole('button', { name: 'Delete project' })).toBeInTheDocument();
    expect(search(router).tab).toBe('danger');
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
    await pick(user, 'Repository and board');
    expect(panel('Repository and board')).toBeInTheDocument();
    router.history.back();
    await waitFor(() => expect(currentItems()).toEqual(['Limits']));
    expect(search(router).tab).toBe('limits');
  });

  it('TC-56.4: the sidebar item is reachable and opens its panel from the keyboard', async () => {
    const { user } = await open();
    link('Repository and board').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(currentItems()).toEqual(['Repository and board']));
    expect(panel('Repository and board')).toBeInTheDocument();
  });
});

/** The block of one side of "Repository and board". */
const sideBlock = async (side: 'Repository' | 'Board') =>
  within(await screen.findByRole('region', { name: `${side} settings` }));
const boards = (list: { path: string; name: string }[]) =>
  list.map((b) => ({ ...b, openTickets: null, triggerModes: ['polling'], webhookReason: null }));

describe('Repository and board destination', () => {
  it('BR-11: shows both blocks, each side with its choice, account and connection health', async () => {
    await open(
      `${agentPage}?tab=github`,
      () => {
        const row = mockDb.state.projects.find((p) => p.id === projectId);
        if (!row) throw new Error('project missing');
        Object.assign(row, {
          boardProvider: 'jira',
          boardConnectionId: ids.connection.dev,
          boardPath: 'OPS',
          boardName: 'OPS',
          boardAccountName: 'ops-bot',
          boardHealth: 'needs_reconnect',
          codeAccountName: 'harbor-labs',
        });
      },
      'Repository and board',
    );
    const repository = await sideBlock('Repository');
    expect(repository.getByText('the skills, code and tools agents use')).toBeInTheDocument();
    expect(repository.getByText('harbor-labs/invoicer-api')).toBeInTheDocument();
    expect(repository.getByText('GitHub · harbor-labs')).toBeInTheDocument();
    const board = await sideBlock('Board');
    expect(board.getByText('where people and agents describe the job')).toBeInTheDocument();
    expect(board.getByText('Jira · ops-bot')).toBeInTheDocument();
    expect(board.getByText('OPS')).toBeInTheDocument();
    expect(board.getByText('Needs reconnect')).toBeInTheDocument();
  });

  it('#495: the Board block shows the board name, not its id', async () => {
    await open(`${agentPage}?tab=github`, undefined, 'Repository and board');
    const board = await sideBlock('Board');
    expect(await board.findByText('invoicer-api issues')).toBeInTheDocument();
  });

  it('#495: the Board picker offers each board by its name, not its id', async () => {
    const { user } = await open(`${agentPage}?tab=github`, undefined, 'Repository and board');
    await user.click(await screen.findByRole('button', { name: 'Edit board' }));
    await user.click(await screen.findByRole('button', { name: /^Board/ }));
    const list = await screen.findByRole('radiogroup', { name: 'Board' });
    expect(await within(list).findByRole('radio', { name: 'invoicer-web issues' })).toBeInTheDocument();
    expect(within(list).queryByRole('radio', { name: 'harbor-labs/invoicer-web' })).not.toBeInTheDocument();
  });

  it('#495: the Board block falls back to the saved name when the board list fails', async () => {
    server.use(
      routeHandler('projectConnections.boards', async () =>
        Response.json({ title: 'Boom', status: 500 }, { status: 500 }),
      ),
    );
    await open(`${agentPage}?tab=github`, undefined, 'Repository and board');
    const board = await sideBlock('Board');
    expect(board.getByText(/invoicer-api/, { selector: '.mono' })).toBeInTheDocument();
  });

  it('#495: a board with an empty name shows its path on the block and in the picker', async () => {
    server.use(
      routeHandler('projectConnections.boards', async () =>
        Response.json(
          boards([
            { path: 'harbor-labs/invoicer-api', name: '' },
            { path: 'harbor-labs/invoicer-web', name: '' },
          ]),
        ),
      ),
    );
    const { user } = await open(
      `${agentPage}?tab=github`,
      () => {
        const row = mockDb.state.projects.find((p) => p.id === projectId);
        if (row) row.boardName = null;
      },
      'Repository and board',
    );
    const board = await sideBlock('Board');
    expect(board.getByText('harbor-labs/invoicer-api', { selector: '.mono' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Edit board' }));
    await user.click(await screen.findByRole('button', { name: /^Board/ }));
    const list = await screen.findByRole('radiogroup', { name: 'Board' });
    expect(await within(list).findByRole('radio', { name: 'harbor-labs/invoicer-web' })).toBeInTheDocument();
  });
});

describe('Repository and board destination, trigger mode per side', () => {
  const ready = { ready: true, reason: null } as const;
  const notReady = { ready: false, reason: 'not_configured' } as const;
  const sideDto = (over: Record<string, unknown> = {}) => ({
    mode: 'webhook',
    modes: ['webhook', 'polling'],
    webhookReady: ready,
    webhook: { lastEventAt: null, lastEventAction: null },
    polling: null,
    ...over,
  });
  /** The connection read the page gets; `calls` counts the reads. */
  const serveConnection = (answer: () => Record<string, unknown>) => {
    const calls = { n: 0 };
    server.use(
      routeHandler('projects.connection', async () => {
        calls.n += 1;
        return Response.json(answer());
      }),
    );
    return calls;
  };
  const writes = () => {
    const sent: { body: unknown }[] = [];
    const listener = ({ request }: { request: Request }) => {
      if (request.method !== 'PATCH') return;
      const entry = { body: undefined as unknown };
      sent.push(entry);
      void request
        .clone()
        .json()
        .then((b: unknown) => {
          entry.body = b;
        });
    };
    server.events.on('request:start', listener);
    stopLog = () => server.events.removeListener('request:start', listener);
    return sent;
  };

  it('#482: the Repository and board content uses the page width, not the 620px cap', async () => {
    await open(`${agentPage}?tab=github`, undefined, 'Repository and board');
    await sideBlock('Board');
    const body = screen
      .getByRole('region', { name: 'Repository and board' })
      .querySelector('[class*="agentPanelBody"]');
    expect(body?.className).toMatch(/agentPanelBodyUncapped/);
  });

  it('Use Polling PATCHes only that side with 600', async () => {
    serveConnection(() => ({ ...sideDto({ webhookReady: notReady }), code: sideDto() }));
    const { user } = await open(`${agentPage}?tab=github`, undefined, 'Repository and board');
    const sent = writes();
    const board = await sideBlock('Board');
    await user.click(await board.findByRole('button', { name: 'Use Polling, every 10 min' }));
    await waitFor(() => expect(sent[0]?.body).toEqual({ triggerMode: 'polling', pollIntervalSeconds: 600 }));
    expect(sent).toHaveLength(1);
  });

  it("Use Polling with that side's pane open moves the pane to Polling, so Cancel asks nothing", async () => {
    serveConnection(() => ({ ...sideDto({ webhookReady: notReady }), code: sideDto() }));
    const { user } = await open(`${agentPage}?tab=github`, undefined, 'Repository and board');
    const board = await sideBlock('Board');
    await user.click(screen.getByRole('button', { name: 'Edit board' }));
    const form = within(screen.getByRole('complementary', { name: 'Edit board' }));
    expect(form.getByRole('button', { name: /^Trigger mode/ })).toHaveTextContent('Webhook');
    await user.click(await board.findByRole('button', { name: 'Use Polling, every 10 min' }));
    await waitFor(() => expect(form.getByRole('button', { name: /^Trigger mode/ })).toHaveTextContent('Polling'));
    await user.click(form.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: 'Discard changes?' })).toBeNull();
    expect(screen.queryByRole('complementary')).toBeNull();
  });

  it('BR-21: a reader without project:update sees no Edit and no fix button that changes the project', async () => {
    const access = tenantAccessFixtures.admin;
    server.use(
      routeHandler('me.access', async () =>
        Response.json({
          ...access,
          assignments: access.assignments.map((a) => ({
            ...a,
            permissions: a.permissions.filter(
              (l) => l.permission !== 'project:update' && l.permission !== 'connection:create',
            ),
          })),
        }),
      ),
    );
    serveConnection(() => ({ ...sideDto({ webhookReady: notReady }), code: sideDto() }));
    await open(`${agentPage}?tab=github`, undefined, 'Repository and board');
    const board = await sideBlock('Board');
    expect(board.getByText(/Ask an admin of this project to fix it\./)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Edit/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Set up webhook' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Use Polling/ })).toBeNull();
  });

  it('never refetches the connection on a timer, whatever the mode', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const calls = serveConnection(() => ({ ...sideDto({ webhookReady: notReady }), code: null }));
      await open(`${agentPage}?tab=github`, undefined, 'Repository and board');
      await sideBlock('Board');
      const settled = calls.n;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(calls.n).toBe(settled);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Agent & settings destinations, fallbacks (BR-57, BR-18)', () => {
  it('TC-57.1: an unknown tab lands on Connections', async () => {
    const { router } = await open(`${agentPage}?tab=nonsense`, undefined, 'Connections');
    expect(router.state.location.pathname).toBe(`/o/alice/p/${projectId}/desk/connections`);
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
  });

  it('TC-57.2: a project admin sees two items and no Danger zone, and ?tab=danger lands on Connections', async () => {
    const role: ProjectSpaceRole = 'projectAdmin';
    const { router } = await open(`${agentPage}?tab=danger`, () => applyProjectSpace(mockDb, { role }), 'Connections');
    expect(within(menu()).queryByRole('link', { name: 'Delete project' })).not.toBeInTheDocument();
    expect(router.state.location.pathname).toBe(`/o/alice/p/${projectId}/desk/connections`);
    await waitFor(() => expect(document.title).toBe('Connections · invoicer-api · Agent Desk'));
  });

  it('TC-57.3: an owner uses the project delete from the Danger zone panel', async () => {
    const { user } = await open(`${agentPage}?tab=danger`, undefined, 'Danger zone');
    await user.click(screen.getByRole('button', { name: 'Delete project' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });
});

describe('Agent & settings destinations, state (BR-58)', () => {
  it('TC-58.4: an unsaved Limits edit is dropped on the way back', async () => {
    const { user } = await open(`${agentPage}?tab=limits`, undefined, 'Limits');
    const number = () => screen.getByLabelText('Runs per ticket, number') as HTMLInputElement;
    await user.click(screen.getByRole('button', { name: 'Edit new runs' }));
    const saved = number().value;
    fireEvent.change(number(), { target: { value: '7' } });
    // The unsaved value is asked about, and dropped.
    await user.click(link('Repository and board'));
    await user.click(await screen.findByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(currentItems()).toEqual(['Repository and board']));
    await pick(user, 'Limits');
    await user.click(screen.getByRole('button', { name: 'Edit new runs' }));
    expect(number()).toHaveValue(saved);
  });
});

describe('Agent & settings in the app shell (BR-7, BR-10, BR-44)', () => {
  const crumbs = (label: string) =>
    screen
      .getAllByRole('banner')
      .filter((b) => !b.closest('main'))
      .flatMap((b) => within(b).queryAllByText(label));

  it('BR-7, BR-10: each destination has its own h1, breadcrumb and document title', async () => {
    const { router } = await open();
    const variants = [
      [`${agentPage}?tab=github`, 'Repository and board', 'Repository and board'],
      [`${agentPage}?tab=limits`, 'Limits', 'Limits'],
      [`${agentPage}?tab=danger`, 'Delete project', 'Danger zone'],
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
      await router.navigate({ href: `${agentPage}?tab=github` });
    });
    await waitFor(() => expect(document.title).toBe('Repository and board · invoicer-api · Agent Desk'));
    router.history.back();
    await waitFor(() => expect(document.title).toBe('Limits · invoicer-api · Agent Desk'));
    router.history.forward();
    await waitFor(() => expect(document.title).toBe('Repository and board · invoicer-api · Agent Desk'));
  });

  it('BR-44: the webhook GitHub panel has no Send test ping, no Manage installation and no Check now', async () => {
    serveBothModes();
    await open(`${agentPage}?tab=github`, undefined, 'Repository and board');
    await screen.findByRole('region', { name: 'Board settings' });
    expect(await screen.findAllByText(/^Trigger mode for /)).toHaveLength(2);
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
});

describe('Repository and board destination, gating with connection:read', () => {
  const withoutConnectionRead = () => {
    const access = tenantAccessFixtures.admin;
    server.use(
      routeHandler('me.access', async () =>
        Response.json({
          ...access,
          assignments: access.assignments.map((a) => ({
            ...a,
            permissions: a.permissions.filter((l) => l.permission !== 'connection:read'),
          })),
        }),
      ),
    );
  };

  it('without connection:read the item is gone, ?tab=github leaves for Connections and no connection is read', async () => {
    withoutConnectionRead();
    const gets = logGets();
    const { router } = await renderRoute(`${agentPage}?tab=github`);
    await waitFor(() => expect(router.state.location.pathname).toBe(`/o/alice/p/${projectId}/desk/connections`));
    expect(within(menu()).queryByRole('link', { name: 'Repository and board' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Repository and board' })).not.toBeInTheDocument();
    expect(gets.filter((p) => p === `/api/projects/${projectId}/connections`)).toEqual([]);
  });

  it('with connection:read the item opens the panel and the project connections are read', async () => {
    const gets = logGets();
    await open(`${agentPage}?tab=github`, undefined, 'Repository and board');
    await screen.findByRole('region', { name: 'Repository and board' });
    await waitFor(() => expect(gets).toContain(`/api/projects/${projectId}/connections`));
  });
});

import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tenantAccessFixtures } from '@/mocks/dto/access';
import { ids } from '@/mocks/dto/ids';
import { triggerSideCopy } from '@/mocks/connection';
import { resetWebhookMock, webhookMock } from '@/mocks/msw/connections';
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
 * The connection read of a project whose connection offers both modes, so the panel shows the switch (the mock's
 * default read lists only the saved mode, which renders as text).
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
    expect(screen.getByLabelText('Run time limit')).toBeInTheDocument();
    expect(screen.queryByRole('radiogroup', { name: 'Board trigger mode' })).not.toBeInTheDocument();
  });

  it('TC-55.2, TC-56.1: each item shows its own panel and the URL carries its tab', async () => {
    serveBothModes();
    const { router, user } = await open();
    await pick(user, 'Repository and board');
    expect(screen.getByRole('radiogroup', { name: 'Board trigger mode' })).toBeInTheDocument();
    expect(search(router).tab).toBe('github');
    await pick(user, 'Limits');
    expect(screen.getByLabelText('Run time limit')).toBeInTheDocument();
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

describe('Repository and board destination', () => {
  it('renders the connection panel with both blocks, each side with its connection and health', async () => {
    serveBothModes();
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
    expect(within(area).getByText('Stores the skills, code and tools agents use to run a job.')).toBeInTheDocument();
    expect(within(area).getByText('Where a person or an agent describes the job.')).toBeInTheDocument();
    expect(within(area).getAllByText('GitHub').length).toBeGreaterThan(0);
    expect(within(area).getAllByText('harbor-labs').length).toBeGreaterThan(0);
    expect(within(area).getByText('harbor-labs/invoicer-api')).toBeInTheDocument();
    expect(within(area).getByText('Jira')).toBeInTheDocument();
    expect(within(area).getByText('ops-bot')).toBeInTheDocument();
    expect(within(area).getByText('OPS')).toBeInTheDocument();
    expect(within(area).getByText('Needs reconnect')).toBeInTheDocument();
    expect(within(area).getByRole('radiogroup', { name: 'Board trigger mode' })).toBeInTheDocument();
  });

  it('#495: the Board summary shows the board name, not its id', async () => {
    serveBothModes();
    await open(`${agentPage}?tab=github`, undefined, 'Repository and board');
    const area = await screen.findByRole('region', { name: 'Repository and board' });
    expect(await within(area).findByText('invoicer-api issues')).toBeInTheDocument();
    expect(within(area).getAllByText('harbor-labs/invoicer-api')).toHaveLength(1);
  });

  it('#495: the Board picker offers each board by its name, not its id', async () => {
    serveBothModes();
    const { user } = await open(`${agentPage}?tab=github`, undefined, 'Repository and board');
    const area = await screen.findByRole('region', { name: 'Repository and board' });
    await within(area).findByText('invoicer-api issues');
    const changes = within(area).getAllByRole('button', { name: /^Change/ });
    await user.click(changes[changes.length - 1] as HTMLElement);
    const group = await within(area).findByRole('radiogroup', { name: 'Board' });
    expect(await within(group).findByRole('radio', { name: 'invoicer-web issues' })).toBeInTheDocument();
    expect(within(group).queryByRole('radio', { name: 'harbor-labs/invoicer-web' })).not.toBeInTheDocument();
  });

  it('#495: the Board summary falls back to the saved path when the board list fails', async () => {
    serveBothModes();
    server.use(
      routeHandler('projectConnections.boards', async () =>
        Response.json({ title: 'Boom', status: 500 }, { status: 500 }),
      ),
    );
    await open(`${agentPage}?tab=github`, undefined, 'Repository and board');
    const area = await screen.findByRole('region', { name: 'Repository and board' });
    // The Repository row shows the same path, so the Board row's path makes two.
    await waitFor(() => expect(within(area).getAllByText('harbor-labs/invoicer-api')).toHaveLength(2));
    expect(within(area).queryByText('invoicer-api issues')).not.toBeInTheDocument();
  });

  it('#495: the Board summary keeps the name while Change picks another connection', async () => {
    serveBothModes();
    // The first connection asked is the saved one: it lists the board by name; any other lists nothing.
    let saved: string | undefined;
    server.use(
      routeHandler('projectConnections.boards', async (request) => {
        const connectionId = new URL(request.url).pathname.split('/').slice(-2)[0];
        saved ??= connectionId;
        const list =
          connectionId === saved
            ? [
                {
                  path: 'harbor-labs/invoicer-api',
                  name: 'Saved board name',
                  openTickets: null,
                  triggerModes: ['polling'],
                  webhookReason: null,
                },
              ]
            : [];
        return Response.json(list);
      }),
    );
    const { user } = await open(`${agentPage}?tab=github`, undefined, 'Repository and board');
    const area = await screen.findByRole('region', { name: 'Repository and board' });
    await within(area).findByText('Saved board name');
    const changes = within(area).getAllByRole('button', { name: /^Change/ });
    await user.click(changes[changes.length - 1] as HTMLElement);
    const select = (await within(area).findAllByLabelText('Connected plugin')).pop() as HTMLSelectElement;
    const other = Array.from(select.options).find((o) => o.value !== '' && o.value !== select.value);
    expect(other).toBeDefined();
    await user.selectOptions(select, (other as HTMLOptionElement).value);
    await waitFor(() => expect(select.value).toBe((other as HTMLOptionElement).value));
    expect(within(area).getByText('Saved board name')).toBeInTheDocument();
  });

  it('#495: a board with an empty name shows its path in the summary and the picker', async () => {
    serveBothModes();
    server.use(
      routeHandler('projectConnections.boards', async () =>
        Response.json([
          {
            path: 'harbor-labs/invoicer-api',
            name: '',
            openTickets: null,
            triggerModes: ['polling'],
            webhookReason: null,
          },
          {
            path: 'harbor-labs/invoicer-web',
            name: '',
            openTickets: null,
            triggerModes: ['polling'],
            webhookReason: null,
          },
        ]),
      ),
    );
    const { user } = await open(`${agentPage}?tab=github`, undefined, 'Repository and board');
    const area = await screen.findByRole('region', { name: 'Repository and board' });
    await waitFor(() => expect(within(area).getAllByText('harbor-labs/invoicer-api')).toHaveLength(2));
    const changes = within(area).getAllByRole('button', { name: /^Change/ });
    await user.click(changes[changes.length - 1] as HTMLElement);
    const group = await within(area).findByRole('radiogroup', { name: 'Board' });
    expect(await within(group).findByRole('radio', { name: 'harbor-labs/invoicer-web' })).toBeInTheDocument();
  });
});

describe('Repository and board destination, trigger mode per side', () => {
  const both = ['webhook', 'polling'] as const;
  const ready = { ready: true, reason: null } as const;
  const notReady = { ready: false, reason: 'not_configured' } as const;
  const sideDto = (over: Record<string, unknown> = {}) => ({
    mode: 'webhook',
    modes: both,
    webhookReady: ready,
    webhook: { lastEventAt: null, lastEventAction: null },
    polling: null,
    ...over,
  });
  const pollingSide = (over: Record<string, unknown> = {}) =>
    sideDto({
      mode: 'polling',
      webhook: null,
      polling: { intervalSeconds: 900, lastCheckedAt: null, lastError: null, pausedReason: null, nextPollAt: null },
      ...over,
    });
  /** The connection read the page gets; `calls` counts the reads. */
  const serveConnection = (answer: (call: number) => Record<string, unknown>) => {
    const calls = { n: 0 };
    server.use(routeHandler('projects.connection', async () => Response.json(answer(calls.n++))));
    return calls;
  };
  const mixed = () => {
    const row = mockDb.state.projects.find((p) => p.id === projectId);
    if (!row) throw new Error('project missing');
    Object.assign(row, {
      boardConnectionId: ids.connection.dev,
      triggerMode: 'webhook',
      codeTriggerMode: 'polling',
      codePollIntervalSeconds: 900,
    });
  };
  const writes = () => {
    const sent: { method: string; body: unknown }[] = [];
    const listener = ({ request }: { request: Request }) => {
      if (request.method !== 'PATCH') return;
      const entry = { method: request.method, body: undefined as unknown };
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
  const group = (name: string) => screen.getByRole('radiogroup', { name });

  it('a mixed project shows a Trigger mode row in Repository and in Board', async () => {
    serveConnection(() => ({ ...sideDto(), code: pollingSide() }));
    await open(`${agentPage}?tab=github`, mixed, 'Repository and board');
    expect(await screen.findByRole('radiogroup', { name: /Repository trigger mode/ })).toBeInTheDocument();
    expect(group('Board trigger mode')).toBeInTheDocument();
  });

  it('#482: the Repository and board content uses the page width, not the 620px cap', async () => {
    serveConnection(() => ({ ...sideDto(), code: pollingSide() }));
    await open(`${agentPage}?tab=github`, mixed, 'Repository and board');
    await screen.findByRole('radiogroup', { name: /Repository trigger mode/ });
    const body = screen
      .getByRole('region', { name: 'Repository and board' })
      .querySelector('[class*="agentPanelBody"]');
    expect(body?.className).toMatch(/agentPanelBodyUncapped/);
  });

  it('Switch to polling PATCHes only that side with 600', async () => {
    serveConnection(() => ({
      ...sideDto({ webhookReady: notReady }),
      code: pollingSide(),
    }));
    const { user } = await open(`${agentPage}?tab=github`, mixed, 'Repository and board');
    const sent = writes();
    await user.click(await screen.findByRole('button', { name: 'Switch to polling' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    await waitFor(() => expect(sent[0]?.body).toEqual({ triggerMode: 'polling', pollIntervalSeconds: 600 }));
  });

  it('a side saved as Webhook on a connection that is not ready still shows the switcher, and Polling can be picked (BR-8, BR-10)', async () => {
    serveConnection(() => ({ ...sideDto({ webhookReady: notReady }), code: null }));
    const { user } = await open(`${agentPage}?tab=github`, undefined, 'Repository and board');
    const board = await screen.findByRole('radiogroup', { name: 'Board trigger mode' });
    expect(within(board).getByRole('radio', { name: 'Webhook' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.queryByRole('button', { name: 'Register again' })).not.toBeInTheDocument();
    const sent = writes();
    await user.click(within(board).getByRole('radio', { name: 'Polling' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.body).toMatchObject({ triggerMode: 'polling' });
  });

  it('says on neither side that a pick applies to both, on a shared connection (BR-9)', async () => {
    serveConnection(() => ({ ...sideDto(), code: sideDto() }));
    const { user } = await open(`${agentPage}?tab=github`, undefined, 'Repository and board');
    const tips = await screen.findAllByRole('button', { name: 'About trigger modes' });
    expect(tips).toHaveLength(2);
    for (const tip of tips) {
      await user.hover(tip);
      expect(screen.getByRole('status', { name: 'About trigger modes' })).not.toHaveTextContent(
        'share this connection',
      );
      await user.unhover(tip);
      await waitFor(() => expect(screen.queryByRole('status', { name: 'About trigger modes' })).toBeNull());
    }
  });

  it('on a shared connection, each block shows its own warning and last event (BR-9)', async () => {
    const webhook = { lastEventAt: new Date().toISOString(), lastEventAction: 'created' };
    serveConnection(() => ({
      ...sideDto({ webhookReady: notReady, webhook }),
      code: sideDto({ webhookReady: notReady, webhook }),
    }));
    await open(`${agentPage}?tab=github`, undefined, 'Repository and board');
    expect(await screen.findAllByRole('button', { name: 'Switch to polling' })).toHaveLength(2);
    expect(screen.getAllByText('Last event')).toHaveLength(2);
  });

  it('on a shared connection, a pick on Repository saves only the repository side (BR-9)', async () => {
    serveConnection(() => ({ ...sideDto(), code: sideDto() }));
    // The save is held, so only the pick itself can move the switches.
    server.use(routeHandler('projects.update', () => new Promise<Response>(() => undefined)));
    const { user } = await open(`${agentPage}?tab=github`, undefined, 'Repository and board');
    const repo = await screen.findByRole('radiogroup', { name: 'Repository trigger mode' });
    const sent = writes();
    await user.click(within(repo).getByRole('radio', { name: 'Polling' }));
    expect(within(repo).getByRole('radio', { name: 'Polling' })).toBeChecked();
    expect(within(group('Board trigger mode')).getByRole('radio', { name: 'Webhook' })).toBeChecked();
    await waitFor(() => expect(sent[0]?.body).toMatchObject({ codeTriggerMode: 'polling' }));
    expect(sent[0]?.body).not.toHaveProperty('triggerMode');
  });

  it('a 400 webhook_not_configured shows the error line under the Repository row and restores the saved mode', async () => {
    serveConnection(() => ({ ...sideDto(), code: pollingSide() }));
    const { user } = await open(
      `${agentPage}?tab=github`,
      () => {
        mixed();
        webhookMock.notConfigured = true;
      },
      'Repository and board',
    );
    const repo = await screen.findByRole('radiogroup', { name: /Repository trigger mode/ });
    await user.click(within(repo).getByRole('radio', { name: 'Webhook' }));
    expect(await screen.findByText(triggerSideCopy.webhookNotConfiguredError)).toBeInTheDocument();
    await waitFor(() => expect(within(repo).getByRole('radio', { name: 'Polling' })).toBeChecked());
    expect(within(group('Board trigger mode')).getByRole('radio', { name: 'Webhook' })).toBeChecked();
  });

  it('a read-only reader sees text and no Switch button', async () => {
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
    serveConnection(() => ({
      ...sideDto({ webhookReady: notReady }),
      code: sideDto(),
    }));
    await open(`${agentPage}?tab=github`, undefined, 'Repository and board');
    expect(await screen.findByText('GitHub: hook is not working')).toBeInTheDocument();
    expect(screen.getAllByText('Webhook is not ready.').length).toBeGreaterThan(0);
    expect(screen.queryByRole('radio', { name: 'Polling' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Switch to polling' })).not.toBeInTheDocument();
  });

  it('never refetches the connection on a timer, whatever the mode', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const calls = serveConnection(() => ({ ...sideDto({ webhookReady: notReady }), code: null }));
      await open(`${agentPage}?tab=github`, undefined, 'Repository and board');
      await screen.findByRole('radiogroup', { name: 'Board trigger mode' });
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
    const saved = (screen.getByLabelText('Runs per ticket') as HTMLInputElement).value;
    fireEvent.change(screen.getByLabelText('Runs per ticket'), { target: { value: '7' } });
    expect(screen.getByLabelText('Runs per ticket')).toHaveValue('7');
    await pick(user, 'Repository and board');
    await pick(user, 'Limits');
    expect(screen.getByLabelText('Runs per ticket')).toHaveValue(saved);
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
    await screen.findByRole('radiogroup', { name: 'Board trigger mode' });
    expect(await screen.findAllByText('Trigger mode')).toHaveLength(2);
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

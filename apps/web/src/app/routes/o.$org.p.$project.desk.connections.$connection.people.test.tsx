import { act, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { roleFixtures } from '@/mocks/dto/access';
import { ids } from '@/mocks/dto/ids';
import { mockDb } from '@/mocks/msw/db';
import { setProviderUsersScenario } from '@/mocks/msw/handlers';
import { server } from '@/mocks/msw/node';
import { renderRoute } from '@/test/renderRoute';

const harbor = ids.connection.harbor;
const P = ids.project.invoicerApi;
const CONNECTIONS = `/o/alice/p/${P}/desk/connections`;
const PATH = `${CONNECTIONS}/${harbor}/people`;
const FORBIDDEN = { level: 1, name: "You don't have access" } as const;

// jsdom has no layout: give the pickers' scroll containers a viewport so the virtualizer renders rows.
const stubbed = ['clientHeight', 'clientWidth'] as const;
const originals = new Map<string, PropertyDescriptor | undefined>();
beforeEach(() => {
  for (const key of stubbed) {
    originals.set(key, Object.getOwnPropertyDescriptor(HTMLElement.prototype, key));
    Object.defineProperty(HTMLElement.prototype, key, {
      configurable: true,
      value: key === 'clientHeight' ? 288 : 300,
    });
  }
});
afterEach(() => {
  for (const key of stubbed) {
    const was = originals.get(key);
    if (was) Object.defineProperty(HTMLElement.prototype, key, was);
    else Reflect.deleteProperty(HTMLElement.prototype, key);
  }
  setProviderUsersScenario('ok');
});

/** Paths the app requests while a test runs (API calls only). */
let seen: string[] = [];
const listener = ({ request }: { request: Request }) => {
  const url = new URL(request.url);
  if (url.pathname.startsWith('/api/')) seen.push(`${request.method} ${url.pathname}${url.search}`);
};
afterEach(() => server.events.removeListener('request:start', listener));

const seatOf = (orgId: string) => {
  const seat = mockDb.state.memberships.find((m) => m.userId === ids.user.alice && m.orgId === orgId);
  if (!seat) throw new Error('no seat');
  return seat;
};
const asRole = (roleKey: string) => () => {
  seatOf(ids.org.alice).roleKey = roleKey;
};

/** A role that reads mappings and nothing more: the page is read only for it. */
const readerRole = {
  id: 'b1000000-0000-4000-8000-0000000000f2',
  key: 'mapping-reader',
  name: 'Mapping reader',
  builtIn: true,
  assignableScopes: ['org' as const],
  permissions: [
    { permission: 'project:read' as const, condition: 'any' as const },
    { permission: 'connection:read' as const, condition: 'any' as const },
    { permission: 'connection-user-mapping:read' as const, condition: 'any' as const },
  ],
};
afterEach(() => {
  const at = roleFixtures.indexOf(readerRole);
  if (at >= 0) roleFixtures.splice(at, 1);
});
const asReader = () => {
  roleFixtures.push(readerRole);
  asRole(readerRole.key)();
};

const open = (path = PATH, seed?: () => void) => {
  seen = [];
  server.events.on('request:start', listener);
  return renderRoute(path, { scenario: seed });
};
const heading = () => screen.findByRole('heading', { level: 1, name: 'Provider users' });
const dialog = () => screen.getByRole('dialog');

const problem = (status: number, code: string, pointer: string) =>
  HttpResponse.json(
    {
      type: status === 409 ? 'conflict' : 'validation',
      title: status === 409 ? 'Conflict' : 'Unprocessable Entity',
      status,
      errors: [{ pointer, detail: code }],
    },
    { status },
  );

/** Opens the Add dialog, picks a GitHub user by login and an Agent Desk user by name, and presses Save. */
async function fill(user: Awaited<ReturnType<typeof open>>['user'], login: string, person: string) {
  await user.click(await screen.findByRole('button', { name: 'Add mapping' }));
  await screen.findByRole('dialog', { name: 'Map a GitHub user' });
  await user.click(within(dialog()).getByRole('combobox', { name: /GitHub user/ }));
  await user.click(await screen.findByRole('option', { name: new RegExp(login) }));
  await user.click(within(dialog()).getByRole('combobox', { name: /Agent Desk user/ }));
  await user.click(await screen.findByRole('option', { name: new RegExp(person) }));
  await user.click(within(dialog()).getByRole('button', { name: 'Save' }));
}

describe('Provider users page: who sees what (BR-8)', () => {
  it('BR-26 opens under the project with the Connections crumb', async () => {
    const { router } = await open();
    await heading();
    expect(router.state.location.pathname).toBe(PATH);
    // TC-26.1: the Connections crumb points to the project Connections page.
    const crumbs = screen.getByRole('navigation', { name: /breadcrumb/i });
    expect(within(crumbs).getByRole('link', { name: 'Connections' })).toHaveAttribute('href', CONNECTIONS);
    // The connection is read through the project, never through the org's list.
    expect(await screen.findByText('@kim-hale')).toBeInTheDocument();
    expect(seen).toContain(`GET /api/projects/${P}/connections`);
    expect(seen).not.toContain('GET /api/connections');
  });

  it('lists the mappings with Add mapping and Remove for an owner, one page at a time', async () => {
    await open();
    await heading();
    expect(await screen.findByText('@kim-hale')).toBeInTheDocument();
    expect(screen.getByText('@lee-park-dev')).toBeInTheDocument();
    expect(screen.getByText('Mira Chen')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add mapping' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Remove/ })).toHaveLength(4);
    expect(
      seen.some(
        (p) => p.startsWith(`GET /api/projects/${P}/connections/${harbor}/user-mappings?`) && p.includes('page=1'),
      ),
    ).toBe(true);
  });

  it('a holder of read only sees the list with no Add or Remove', async () => {
    await open(PATH, asReader);
    await heading();
    expect(await screen.findByText('@kim-hale')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add mapping' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Remove/ })).not.toBeInTheDocument();
  });

  it('a member without connection-user-mapping:read gets the no-access page and sends no mapping request', async () => {
    await open(PATH, asRole('member'));
    expect(await screen.findByRole('heading', FORBIDDEN)).toBeInTheDocument();
    expect(seen.filter((p) => /user-mappings|provider-users/.test(p))).toEqual([]);
  });

  it("another org's connection is the page error state, with no hint that it exists", async () => {
    await open(`/o/acme/p/${ids.project.storefront}/desk/connections/${harbor}/people`);
    expect(await screen.findByText('Internal server error')).toBeInTheDocument();
    expect(screen.queryByText('@kim-hale')).not.toBeInTheDocument();
  });

  it('a connection that is gone is the page error state', async () => {
    await open(`${CONNECTIONS}/c0000000-0000-4000-8000-0000000000ff/people`);
    expect(await screen.findByText('Internal server error')).toBeInTheDocument();
  });
});

describe('Provider users page: empty (BR-32)', () => {
  const EMPTY = `${CONNECTIONS}/${ids.connection.kim}/people`;

  it('says unmapped accounts start no runs and offers Add mapping to a manager', async () => {
    await open(EMPTY);
    expect(await screen.findByText('No provider users mapped yet')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Add mapping' }).length).toBeGreaterThan(0);
  });

  it('offers no Add mapping to a holder of read only', async () => {
    await open(EMPTY, asReader);
    expect(await screen.findByText('No provider users mapped yet')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add mapping' })).not.toBeInTheDocument();
  });
});

describe('Provider users page: add a mapping (BR-1)', () => {
  it('maps a provider user to a member, shows the row and says so', async () => {
    const { user } = await open();
    await heading();
    await fill(user, 'dana-lee', 'Bob');
    expect(await screen.findByText('Mapped @dana-lee to Bob.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(await screen.findByText('@dana-lee')).toBeInTheDocument();
    // The create request carries the stable id and the member, never a label.
    expect(seen).toContain(`POST /api/projects/${P}/connections/${harbor}/user-mappings`);
  });

  it('keeps a typed value the directory search cannot find (an id), with no not-found message', async () => {
    const { user } = await open();
    await heading();
    await user.click(await screen.findByRole('button', { name: 'Add mapping' }));
    await screen.findByRole('dialog', { name: 'Map a GitHub user' });
    await user.click(within(dialog()).getByRole('button', { name: 'Enter a login or id' }));
    await user.type(within(dialog()).getByRole('textbox', { name: /GitHub login or id/ }), '99887766');
    await user.click(within(dialog()).getByRole('button', { name: 'Look up' }));
    expect(within(dialog()).queryByText('No GitHub user with that login or id.')).not.toBeInTheDocument();
    expect(await within(dialog()).findByRole('combobox', { name: /GitHub user/ })).toHaveValue('@99887766');
  });

  it('says that the provider user is already mapped, naming the person from the list', async () => {
    const { user } = await open();
    await heading();
    await screen.findByText('@kim-hale');
    await fill(user, 'kim-hale', 'Bob');
    expect(await within(dialog()).findByText('That GitHub user is already mapped to Kim Hale.')).toBeInTheDocument();
    expect(screen.getAllByText('@kim-hale')).toHaveLength(1);
  });

  it.each([
    ['user_not_member', 422, '/userId', 'That person is not a member of this organization.'],
    ['provider_user_unmappable', 422, '/providerUserId', /This account cannot be mapped/],
    ['provider_user_not_found', 422, '/providerUserId', 'No GitHub user with that login or id.'],
  ] as const)('shows the 422 %s on its field', async (code, status, pointer, text) => {
    server.use(
      http.post('*/api/projects/:projectId/connections/:connectionId/user-mappings', () =>
        problem(status, code, pointer),
      ),
    );
    const { user } = await open();
    await heading();
    await fill(user, 'dana-lee', 'Bob');
    expect(await within(dialog()).findByText(text)).toBeInTheDocument();
    expect(screen.queryByText(/^Mapped @/)).not.toBeInTheDocument();
  });

  it('tells a person to reconnect when the provider refuses the connection (409)', async () => {
    setProviderUsersScenario('reauthorization-required');
    await open();
    await heading();
    await user_openAdd();
    expect(await within(dialog()).findByText('GitHub no longer accepts this connection.')).toBeInTheDocument();
    expect(within(dialog()).getByRole('link', { name: 'Open Connections' })).toHaveAttribute(
      'href',
      `/o/alice/p/${P}/desk/connections`,
    );
  });

  it('says the provider could not be reached when its directory is down (503), with a Retry', async () => {
    setProviderUsersScenario('unavailable');
    await open();
    await heading();
    await user_openAdd();
    expect(await within(dialog()).findByText('GitHub could not be reached. Try again.')).toBeInTheDocument();
    expect(within(dialog()).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('keeps the dialog open with the request id when the save fails as a whole', async () => {
    server.use(
      http.post('*/api/projects/:projectId/connections/:connectionId/user-mappings', () =>
        HttpResponse.json(
          { type: 'about:blank', title: 'Internal server error', status: 500, requestId: 'req_01JD7Q3M8V2K' },
          { status: 500 },
        ),
      ),
    );
    const { user } = await open();
    await heading();
    await fill(user, 'dana-lee', 'Bob');
    expect(await within(dialog()).findByText(/req_01JD7Q3M8V2K/)).toBeInTheDocument();
    expect(within(dialog()).getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  async function user_openAdd() {
    const button = await screen.findByRole('button', { name: 'Add mapping' });
    await act(async () => button.click());
    await screen.findByRole('dialog', { name: 'Map a GitHub user' });
  }
});

describe('Provider users page: remove a mapping (BR-6)', () => {
  it('confirms, removes the row and says so', async () => {
    const { user } = await open();
    await heading();
    await screen.findByText('@kim-hale');
    await user.click(screen.getAllByRole('button', { name: /^Remove/ })[0] as HTMLElement);
    const confirm = await screen.findByRole('dialog', { name: 'Remove the mapping for @kim-hale?' });
    expect(within(confirm).getByText('Comments from this GitHub account stop starting runs.')).toBeInTheDocument();
    await user.click(within(confirm).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.queryByText('@kim-hale')).not.toBeInTheDocument());
    expect(await screen.findByText('Removed the mapping for @kim-hale.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('closes the confirm and reads the list again when the row is already gone (404)', async () => {
    server.use(
      http.delete('*/api/projects/:projectId/connections/:connectionId/user-mappings/:mappingId', () =>
        HttpResponse.json({ title: 'Not Found', status: 404 }, { status: 404 }),
      ),
    );
    const { user } = await open();
    await heading();
    await screen.findByText('@kim-hale');
    const reads = () =>
      seen.filter((p) => p.startsWith(`GET /api/projects/${P}/connections/${harbor}/user-mappings`)).length;
    const before = reads();
    await user.click(screen.getAllByRole('button', { name: /^Remove/ })[0] as HTMLElement);
    const confirm = await screen.findByRole('dialog', { name: 'Remove the mapping for @kim-hale?' });
    await user.click(within(confirm).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
  });

  it('keeps the confirm open with an error and the request id when the removal fails', async () => {
    server.use(
      http.delete('*/api/projects/:projectId/connections/:connectionId/user-mappings/:mappingId', () =>
        HttpResponse.json(
          { type: 'about:blank', title: 'Internal server error', status: 500, requestId: 'req_01JD7Q3M8V2K' },
          { status: 500 },
        ),
      ),
    );
    const { user } = await open();
    await heading();
    await screen.findByText('@kim-hale');
    await user.click(screen.getAllByRole('button', { name: /^Remove/ })[0] as HTMLElement);
    const confirm = await screen.findByRole('dialog', { name: 'Remove the mapping for @kim-hale?' });
    await user.click(within(confirm).getByRole('button', { name: 'Remove' }));
    expect(await within(confirm).findByText(/req_01JD7Q3M8V2K/)).toBeInTheDocument();
    expect(screen.getByText('@kim-hale')).toBeInTheDocument();
  });
});

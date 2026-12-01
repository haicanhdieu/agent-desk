import { screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import { platformAllocationFixtures } from '@/mocks/dto/resources';
import { problemResponse, routeHandler } from '@/mocks/msw/http';
import { server } from '@/mocks/msw/node';
import { resourcesScenarioHandlers } from '@/mocks/msw/resourcesScenarios';
import { scenarios } from '@/mocks/msw/scenarios';
import { renderRoute } from '@/test/renderRoute';

// Real routes and the real platform shell; only the data behind the API is the mock. The pool is 64 CPU and 256 GB and
// the five organizations are guaranteed 36 CPU and 144 GB (mocks/dto/resources.ts).
const asAdmin = () => scenarios.platform('platformAdminOrgs');
const PATH = '/platform/capacity';
const ready = () => screen.findByRole('heading', { level: 1, name: 'Capacity' });
const field = (org: string, kind: 'Guaranteed' | 'Maximum', dim: 'CPU (cores)' | 'Memory (GB)') =>
  screen.getByRole('textbox', { name: `${org} ${kind} ${dim}` });
const dialog = () => screen.getByRole('dialog', { name: 'Review changes' });
const [harbor] = platformAllocationFixtures.rows;

async function type(user: UserEvent, input: HTMLElement, value: string) {
  await user.clear(input);
  await user.type(input, value);
}

/** Records the saves the page sends. */
function watchSaves(): string[] {
  const saves: string[] = [];
  server.events.on('request:start', ({ request }) => {
    if (request.method === 'PUT' && new URL(request.url).pathname === '/api/platform/resource-allocations') {
      saves.push(request.url);
    }
  });
  return saves;
}

afterEach(() => {
  server.events.removeAllListeners();
});

describe('Capacity page: review before saving (BR-23)', () => {
  it('review lists only changed rows and the budget counts every org', async () => {
    const { user } = await renderRoute(PATH, { scenario: asAdmin });
    await ready();
    await type(user, field('Acme Rockets', 'Guaranteed', 'CPU (cores)'), '4');
    await type(user, field('Acme Rockets', 'Maximum', 'CPU (cores)'), '8');
    await type(user, field('Bluefin Health', 'Guaranteed', 'CPU (cores)'), '2');
    await type(user, field('Bluefin Health', 'Maximum', 'CPU (cores)'), '6');
    await user.click(screen.getByRole('button', { name: 'Review changes' }));

    const review = within(dialog());
    expect(review.getByText('Acme Rockets')).toBeInTheDocument();
    expect(review.getByText('Bluefin Health')).toBeInTheDocument();
    expect(review.queryByText('Harbor Labs')).not.toBeInTheDocument();
    expect(review.getByText('Guaranteed CPU: 0 → 4 cores')).toBeInTheDocument();
    expect(review.getByText('Budget: 42 CPU · 144 GB of 64 CPU · 256 GB guaranteed')).toBeInTheDocument();
    expect(review.getByRole('button', { name: 'Save all' })).toBeEnabled();
  });

  it('review of one edited org shows that row only and still counts every org', async () => {
    const { user } = await renderRoute(PATH, { scenario: asAdmin });
    await ready();
    await type(user, field('Acme Rockets', 'Guaranteed', 'CPU (cores)'), '4');
    await type(user, field('Acme Rockets', 'Maximum', 'CPU (cores)'), '8');
    await user.click(screen.getByRole('button', { name: 'Review changes' }));
    const review = within(dialog());
    expect(review.getByText('Acme Rockets')).toBeInTheDocument();
    expect(review.queryByText('Bluefin Health')).not.toBeInTheDocument();
    expect(review.getByText('Budget: 40 CPU · 144 GB of 64 CPU · 256 GB guaranteed')).toBeInTheDocument();
  });

  it('save disabled with no edits, and again once an entry is put back', async () => {
    const { user } = await renderRoute(PATH, { scenario: asAdmin });
    await ready();
    const review = screen.getByRole('button', { name: 'Review changes' });
    expect(review).toBeDisabled();
    const input = field('Acme Rockets', 'Maximum', 'CPU (cores)');
    await type(user, input, '8');
    expect(review).toBeEnabled();
    await type(user, input, '0');
    expect(review).toBeDisabled();
  });

  it('cancel keeps entries and saves nothing', async () => {
    const saves = watchSaves();
    const { user } = await renderRoute(PATH, { scenario: asAdmin });
    await ready();
    await type(user, field('Acme Rockets', 'Maximum', 'CPU (cores)'), '8');
    await user.click(screen.getByRole('button', { name: 'Review changes' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(field('Acme Rockets', 'Maximum', 'CPU (cores)')).toHaveValue('8');
    expect(screen.getByRole('button', { name: 'Review changes' })).toBeEnabled();
    expect(saves).toEqual([]);
  });

  it('save all sends the changed rows together, shows the toast and the saved values', async () => {
    const saves: { orgId: string; version: number }[][] = [];
    server.events.on('request:start', async ({ request }) => {
      if (request.method === 'PUT' && new URL(request.url).pathname === '/api/platform/resource-allocations') {
        const body: { rows: { orgId: string; version: number }[] } = await request.clone().json();
        saves.push(body.rows);
      }
    });
    const { user } = await renderRoute(PATH, { scenario: asAdmin });
    await ready();
    await type(user, field('Acme Rockets', 'Guaranteed', 'CPU (cores)'), '4');
    await type(user, field('Acme Rockets', 'Maximum', 'CPU (cores)'), '8');
    await user.click(screen.getByRole('button', { name: 'Review changes' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Save all' }));

    expect(await screen.findByText('Capacity saved')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(saves[0]?.map((r) => r.orgId)).toEqual([platformAllocationFixtures.rows[3]?.orgId]);
    expect(saves[0]?.[0]?.version).toBe(platformAllocationFixtures.rows[3]?.version);
    await waitFor(() => expect(field('Acme Rockets', 'Guaranteed', 'CPU (cores)')).toHaveValue('4'));
    expect(screen.getByRole('button', { name: 'Review changes' })).toBeDisabled();
  });
});

describe('Capacity page: inline errors (BR-6, BR-7, BR-26)', () => {
  it('inline errors map from 409 codes and the entries stay', async () => {
    server.use(
      routeHandler('resources.platformResourceAllocationsUpdate', async () =>
        problemResponse({
          status: 409,
          title: 'Resource allocation rejected',
          type: 'maximum_below_guaranteed',
          errors: [{ pointer: '/rows/0/limits/cpu/guaranteed', detail: 'maximum_below_guaranteed' }],
        }),
      ),
    );
    const { user } = await renderRoute(PATH, { scenario: asAdmin });
    await ready();
    await type(user, field('Acme Rockets', 'Maximum', 'CPU (cores)'), '8');
    await user.click(screen.getByRole('button', { name: 'Review changes' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Save all' }));

    expect(await screen.findByText('Guaranteed is larger than Maximum')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(field('Acme Rockets', 'Maximum', 'CPU (cores)')).toHaveValue('8');
    expect(screen.queryByText('Capacity saved')).not.toBeInTheDocument();
  });

  it('maps over_parent_maximum and over_parent_guarantee from the 409 pointers', async () => {
    server.use(
      routeHandler('resources.platformResourceAllocationsUpdate', async () =>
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
    const { user } = await renderRoute(PATH, { scenario: asAdmin });
    await ready();
    await type(user, field('Acme Rockets', 'Maximum', 'CPU (cores)'), '8');
    await user.click(screen.getByRole('button', { name: 'Review changes' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Save all' }));
    expect(await screen.findByText('Maximum is larger than the platform capacity')).toBeInTheDocument();
    expect(screen.getByText('Guarantees add up to more than the platform capacity')).toBeInTheDocument();
  });

  it('a stale save shows the stale-edit banner, keeps the entries and Reload drops them', async () => {
    server.use(
      routeHandler('resources.platformResourceAllocationsUpdate', async () =>
        problemResponse({
          status: 409,
          title: 'Resource allocation rejected',
          type: 'stale_version',
          errors: [{ pointer: '/rows/0/version', detail: 'stale_version' }],
        }),
      ),
    );
    const { user } = await renderRoute(PATH, { scenario: asAdmin });
    await ready();
    await type(user, field('Acme Rockets', 'Maximum', 'CPU (cores)'), '8');
    await user.click(screen.getByRole('button', { name: 'Review changes' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Save all' }));
    expect(await screen.findByText(/Another admin changed these limits/)).toBeInTheDocument();
    expect(field('Acme Rockets', 'Maximum', 'CPU (cores)')).toHaveValue('8');

    server.resetHandlers();
    await user.click(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(field('Acme Rockets', 'Maximum', 'CPU (cores)')).toHaveValue('0'));
    expect(screen.queryByText(/Another admin changed these limits/)).not.toBeInTheDocument();
  });

  it('a save that fails as a whole says nothing was applied and keeps the entries', async () => {
    server.use(http.put('/api/platform/resource-allocations', () => HttpResponse.json({}, { status: 500 })));
    const { user } = await renderRoute(PATH, { scenario: asAdmin });
    await ready();
    await type(user, field('Acme Rockets', 'Maximum', 'CPU (cores)'), '8');
    await user.click(screen.getByRole('button', { name: 'Review changes' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Save all' }));
    expect(await screen.findByText('Could not save. Nothing was applied.')).toBeInTheDocument();
    expect(field('Acme Rockets', 'Maximum', 'CPU (cores)')).toHaveValue('8');
  });

  it('a Maximum above the platform total is refused at review and Save all cannot apply it (BR-6)', async () => {
    const saves = watchSaves();
    const { user } = await renderRoute(PATH, { scenario: asAdmin });
    await ready();
    await type(user, field('Acme Rockets', 'Maximum', 'CPU (cores)'), '65');
    await user.click(screen.getByRole('button', { name: 'Review changes' }));
    expect(await screen.findByText('Maximum is larger than the platform capacity')).toBeInTheDocument();
    expect(within(dialog()).getByRole('button', { name: 'Save all' })).toBeDisabled();
    expect(saves).toEqual([]);
  });

  it('a Maximum equal to the platform total saves (BR-6 boundary)', async () => {
    const { user } = await renderRoute(PATH, { scenario: asAdmin });
    await ready();
    await type(user, field('Acme Rockets', 'Maximum', 'CPU (cores)'), '64');
    await user.click(screen.getByRole('button', { name: 'Review changes' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Save all' }));
    expect(await screen.findByText('Capacity saved')).toBeInTheDocument();
  });

  it('a guarantee above its Maximum is refused (BR-7)', async () => {
    const { user } = await renderRoute(PATH, { scenario: asAdmin });
    await ready();
    await type(user, field('Acme Rockets', 'Guaranteed', 'CPU (cores)'), '6');
    await type(user, field('Acme Rockets', 'Maximum', 'CPU (cores)'), '4');
    await user.click(screen.getByRole('button', { name: 'Review changes' }));
    expect(await screen.findByText('Guaranteed is larger than Maximum')).toBeInTheDocument();
    expect(within(dialog()).getByRole('button', { name: 'Save all' })).toBeDisabled();
  });

  it('the budget counts every org, not only the edited row (BR-7)', async () => {
    const saves = watchSaves();
    const { user } = await renderRoute(PATH, { scenario: asAdmin });
    await ready();
    // Harbor, Northwind and Riverside are not edited: 36 + 30 is above the 64 cores.
    await type(user, field('Acme Rockets', 'Guaranteed', 'CPU (cores)'), '30');
    await type(user, field('Acme Rockets', 'Maximum', 'CPU (cores)'), '30');
    await user.click(screen.getByRole('button', { name: 'Review changes' }));
    expect(await screen.findByText('Guarantees add up to more than the platform capacity')).toBeInTheDocument();
    expect(within(dialog()).getByText('Budget: 66 CPU · 144 GB of 64 CPU · 256 GB guaranteed')).toBeInTheDocument();
    expect(within(dialog()).getByRole('button', { name: 'Save all' })).toBeDisabled();
    expect(saves).toEqual([]);
  });

  it('a guarantee that fits the total exactly saves (BR-7 boundary)', async () => {
    const { user } = await renderRoute(PATH, { scenario: asAdmin });
    await ready();
    await type(user, field('Acme Rockets', 'Guaranteed', 'CPU (cores)'), '28');
    await type(user, field('Acme Rockets', 'Maximum', 'CPU (cores)'), '28');
    await user.click(screen.getByRole('button', { name: 'Review changes' }));
    expect(within(dialog()).getByRole('button', { name: 'Save all' })).toBeEnabled();
  });

  it('a guarantee above 0 with the total unset says Set the platform capacity first, and 0 and 0 still saves (BR-26)', async () => {
    const saves = watchSaves();
    const { user } = await renderRoute(PATH, {
      scenario: () => {
        scenarios.platform('platformAdminOrgs');
        server.use(...resourcesScenarioHandlers('resourcesUnsetTotal'));
      },
    });
    await ready();
    expect(
      await screen.findByText(
        'Platform capacity is not set. Set it in the environment before giving any organization a guarantee.',
      ),
    ).toBeInTheDocument();
    await type(user, field('Acme Rockets', 'Guaranteed', 'CPU (cores)'), '1');
    await user.click(screen.getByRole('button', { name: 'Review changes' }));
    expect(await screen.findByText('Set the platform capacity first')).toBeInTheDocument();
    expect(within(dialog()).getByRole('button', { name: 'Save all' })).toBeDisabled();
    expect(saves).toEqual([]);

    await user.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    await type(user, field('Acme Rockets', 'Guaranteed', 'CPU (cores)'), '0');
    await type(user, field('Harbor Labs', 'Guaranteed', 'CPU (cores)'), '0');
    await type(user, field('Harbor Labs', 'Maximum', 'CPU (cores)'), '0');
    await type(user, field('Harbor Labs', 'Guaranteed', 'Memory (GB)'), '0');
    await type(user, field('Harbor Labs', 'Maximum', 'Memory (GB)'), '0');
    await user.click(screen.getByRole('button', { name: 'Review changes' }));
    expect(within(dialog()).getByRole('button', { name: 'Save all' })).toBeEnabled();
  });
});

describe('Capacity page: over-allocated (BR-25)', () => {
  const overAllocated = () => {
    scenarios.platform('platformAdminOrgs');
    server.use(...resourcesScenarioHandlers('resourcesOverAllocated'));
  };

  it('shows the red warning', async () => {
    await renderRoute(PATH, { scenario: overAllocated });
    expect(
      await screen.findByText(
        'Platform capacity is below what organizations are guaranteed. Running runs keep going. You can save only changes that do not raise any guarantee.',
      ),
    ).toBeInTheDocument();
  });

  it('over-allocated blocks any change that raises a guarantee', async () => {
    const saves = watchSaves();
    const { user } = await renderRoute(PATH, { scenario: overAllocated });
    await ready();
    await type(user, field('Northwind Analytics', 'Guaranteed', 'CPU (cores)'), '13');
    await user.click(screen.getByRole('button', { name: 'Review changes' }));
    expect(
      await screen.findByText(
        'Platform capacity is below what organizations are guaranteed. Lower a guarantee instead of raising it.',
      ),
    ).toBeInTheDocument();
    expect(within(dialog()).getByRole('button', { name: 'Save all' })).toBeDisabled();
    expect(saves).toEqual([]);
  });

  it('accepts a change that lowers a guarantee while the total stays over', async () => {
    const { user } = await renderRoute(PATH, { scenario: overAllocated });
    await ready();
    await type(user, field(harbor?.orgName ?? '', 'Guaranteed', 'CPU (cores)'), '15');
    await user.click(screen.getByRole('button', { name: 'Review changes' }));
    expect(within(dialog()).getByRole('button', { name: 'Save all' })).toBeEnabled();
    await user.click(within(dialog()).getByRole('button', { name: 'Save all' }));
    expect(await screen.findByText('Capacity saved')).toBeInTheDocument();
  });
});

describe('Capacity page: states and access', () => {
  it('shows the no-access state when the API answers 403', async () => {
    const { router } = await renderRoute(PATH, {
      scenario: () => {
        scenarios.platform('platformAdminOrgs');
        server.use(...resourcesScenarioHandlers('resourcesForbidden'));
      },
    });
    expect(await screen.findByRole('heading', { name: "You don't have access" })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(PATH);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('shows the error banner and Retry loads the page', async () => {
    const { user } = await renderRoute(PATH, {
      scenario: () => {
        scenarios.platform('platformAdminOrgs');
        server.use(...resourcesScenarioHandlers('resourcesError'));
      },
    });
    expect(await screen.findByText("Couldn't load capacity")).toBeInTheDocument();
    server.resetHandlers();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await ready();
    expect(await screen.findByRole('textbox', { name: 'Acme Rockets Maximum CPU (cores)' })).toBeInTheDocument();
  });

  it('shows no organizations yet', async () => {
    server.use(
      http.get('/api/platform/resource-allocations', () =>
        HttpResponse.json({ items: [], total: 0, page: 1, pageSize: 100 }),
      ),
    );
    await renderRoute(PATH, { scenario: asAdmin });
    expect(await screen.findByText('No organizations yet')).toBeInTheDocument();
  });

  it('shows a row whose running figures cannot be read without an error', async () => {
    await renderRoute(PATH, {
      scenario: () => {
        scenarios.platform('platformAdminOrgs');
        server.use(...resourcesScenarioHandlers('resourcesNullReserved'));
      },
    });
    await ready();
    expect(await screen.findAllByText('Unavailable')).not.toHaveLength(0);
  });
});

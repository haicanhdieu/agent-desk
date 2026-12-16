import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { ids } from '@/mocks/dto/ids';
import { mockDb } from '@/mocks/msw/db';
import { PLUGINS_PATCH_FAILS_REQUEST_ID } from '@/mocks/msw/plugins';
import { server } from '@/mocks/msw/node';
import { scenarios } from '@/mocks/msw/scenarios';
import { applyTenantAdminScenario, type TenantAdminScenario } from '@/mocks/msw/tenantAdminScenarios';
import { renderRoute } from '@/test/renderRoute';

// Real routes, real `can()` over the mock API's grants; only the data is faked.
const PATH = '/o/alice/settings/plugins';
const asRole = (scenario: TenantAdminScenario, extra?: () => void) => () => {
  applyTenantAdminScenario(mockDb, scenario);
  // These cases read the mixed fixture (Codex off at the platform, OpenCode off here); the default seed has all on.
  scenarios.pluginsMixed();
  extra?.();
};
const ready = () => screen.findByRole('heading', { level: 1, name: 'Plugins' });
const rowOf = (name: string): HTMLElement => {
  const row = screen.getAllByRole('row').find((r) => within(r).queryAllByText(name).length > 0);
  if (!row) throw new Error(`no row for ${name}`);
  return row;
};
const switchOf = (name: string) => screen.getByRole('switch', { name: `Enable ${name}` });
const readerOnly = () =>
  server.use(
    http.get('/api/me/access', () =>
      HttpResponse.json({
        userId: ids.user.alice,
        platformAdmin: false,
        assignments: [
          {
            roleKey: 'reader',
            scope: { type: 'org' },
            permissions: [{ permission: 'plugin-setting:read', condition: 'any' }],
          },
        ],
      }),
    ),
  );

describe('Organization Plugins page', () => {
  it('BR-9 and BR-10: an owner sees the Plugins entry and only the platform-enabled plugins with their org status', async () => {
    await renderRoute(PATH, { scenario: asRole('soleOwner') });
    await ready();
    expect(await screen.findByText('Claude')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Agents' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Connectors' })).toBeNull();
    expect(within(rowOf('GitHub')).getByText('repo')).toBeInTheDocument();
    expect(within(rowOf('GitHub')).getByText('board')).toBeInTheDocument();
    expect(screen.queryByText('connector')).toBeNull();
    expect(screen.getByText('Only plugins enabled by the platform are listed.')).toBeInTheDocument();
    // Codex, GitLab are off at the platform: absent, not greyed out.
    expect(screen.queryByText('Codex')).toBeNull();
    expect(screen.queryByText('GitLab')).toBeNull();
    expect(within(rowOf('Claude')).getByText(/^Enabled/)).toBeInTheDocument();
    expect(within(rowOf('OpenCode')).getByText(/^Disabled/)).toBeInTheDocument();
    const links = screen.getAllByRole('link', { name: 'Plugins' });
    expect(links.some((l) => l.getAttribute('href') === PATH)).toBe(true);
  });

  it('BR-9: an admin opens the page and can switch', async () => {
    await renderRoute(PATH, { scenario: asRole('admin') });
    await ready();
    expect(await waitFor(() => switchOf('Claude'))).toBeEnabled();
  });

  it.each(['member', 'viewer'] as const)(
    'BR-9: a %s gets You do not have access and no plugin or entry',
    async (who) => {
      await renderRoute(PATH, { scenario: asRole(who) });
      expect(await screen.findByText("You don't have access")).toBeInTheDocument();
      expect(screen.queryByText('Claude')).toBeNull();
      expect(screen.queryByRole('link', { name: 'Plugins' })).toBeNull();
    },
  );

  it('a project admin with no org grant gets You do not have access', async () => {
    await renderRoute(PATH, { scenario: asRole('projectAdmin') });
    expect(await screen.findByText("You don't have access")).toBeInTheDocument();
    expect(screen.queryByText('Claude')).toBeNull();
  });

  it('plugin-setting:read without plugin-setting:update lists the plugins with the switches disabled', async () => {
    await renderRoute(PATH, { scenario: asRole('soleOwner', readerOnly) });
    await ready();
    expect(await waitFor(() => switchOf('Claude'))).toBeDisabled();
    expect(switchOf('OpenCode')).toBeDisabled();
  });

  it('BR-25: shows a loading state until the list answers', async () => {
    server.use(
      http.get('/api/orgs/:orgId/plugins', async () => {
        await new Promise((r) => setTimeout(r, 150));
        return HttpResponse.json([]);
      }),
    );
    await renderRoute(PATH, { scenario: asRole('soleOwner') });
    expect(await screen.findByRole('status', { name: 'Loading' })).toBeInTheDocument();
    await ready();
  });

  it('shows an empty state when the platform allows no plugin', async () => {
    await renderRoute(PATH, { scenario: asRole('soleOwner', () => scenarios.pluginsEmpty()) });
    await ready();
    expect(await screen.findByText('No plugins are enabled for this platform yet')).toBeInTheDocument();
  });

  it('BR-25: a failed list shows the error and Retry', async () => {
    const { user } = await renderRoute(PATH, { scenario: asRole('soleOwner', () => scenarios.pluginsError()) });
    expect(await screen.findByText('Internal server error')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Internal server error')).toBeInTheDocument();
  });

  it('disable asks first; confirming turns the plugin off for the organization', async () => {
    const { user } = await renderRoute(PATH, { scenario: asRole('soleOwner') });
    await ready();
    await user.click(await waitFor(() => switchOf('Claude')));
    const dialog = await screen.findByRole('dialog', { name: 'Disable Claude?' });
    await user.click(within(dialog).getByRole('button', { name: 'Disable' }));
    await waitFor(() => expect(within(rowOf('Claude')).getByText(/^Disabled/)).toBeInTheDocument());
  });

  it('enable applies at once, with no confirmation', async () => {
    const { user } = await renderRoute(PATH, { scenario: asRole('soleOwner') });
    await ready();
    await user.click(await waitFor(() => switchOf('OpenCode')));
    await waitFor(() => expect(within(rowOf('OpenCode')).getByText(/^Enabled/)).toBeInTheDocument());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('BR-25: a failed write shows a banner with the request id and the row keeps its old state', async () => {
    const { user } = await renderRoute(PATH, { scenario: asRole('soleOwner', () => scenarios.pluginsPatchFails()) });
    await ready();
    await user.click(await waitFor(() => switchOf('OpenCode')));
    expect(await screen.findByText(`Request ID: ${PLUGINS_PATCH_FAILS_REQUEST_ID}`)).toBeInTheDocument();
    expect(within(rowOf('OpenCode')).getByText(/^Disabled/)).toBeInTheDocument();
  });

  it('BR-25: the row is busy while the write is in flight', async () => {
    const { user } = await renderRoute(PATH, { scenario: asRole('soleOwner', () => scenarios.pluginsPatchSlow()) });
    await ready();
    await user.click(await waitFor(() => switchOf('OpenCode')));
    expect(await within(rowOf('OpenCode')).findByText('Working…')).toBeInTheDocument();
    expect(switchOf('OpenCode')).toBeDisabled();
    await waitFor(() => expect(within(rowOf('OpenCode')).getByText(/^Enabled/)).toBeInTheDocument(), {
      timeout: 3000,
    });
  });
});

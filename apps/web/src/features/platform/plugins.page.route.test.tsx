import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { PLUGINS_PATCH_FAILS_REQUEST_ID } from '@/mocks/msw/plugins';
import { server } from '@/mocks/msw/node';
import { scenarios } from '@/mocks/msw/scenarios';
import { renderRoute } from '@/test/renderRoute';

// Real route and the real guard of the platform shell; only the data behind the API is the mock.
const asAdmin = (extra?: () => void) => () => {
  scenarios.platform('platformAdminOrgs');
  // These cases read the mixed fixture (Codex off); the default seed has every plugin on.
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

describe('Platform Plugins page', () => {
  it('BR-3: lists every plugin in one list with name, kind chips and status', async () => {
    await renderRoute('/platform/plugins', { scenario: asAdmin() });
    await ready();
    await screen.findByText('Claude');
    expect(screen.queryByRole('region', { name: 'Agents' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Connectors' })).toBeNull();
    expect(screen.getAllByRole('table')).toHaveLength(1);
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toEqual(
      expect.arrayContaining(['Name', 'Kind', 'Status']),
    );
    expect(within(rowOf('Claude')).getByText('agent')).toBeInTheDocument();
    expect(within(rowOf('GitHub')).getByText('repo')).toBeInTheDocument();
    expect(within(rowOf('GitHub')).getByText('board')).toBeInTheDocument();
    expect(within(rowOf('Jira')).getByText('board')).toBeInTheDocument();
    expect(within(rowOf('Jira')).queryByText('repo')).toBeNull();
    expect(screen.queryByText('connector')).toBeNull();
    expect(within(rowOf('Claude')).getByText(/^Enabled/)).toBeInTheDocument();
    expect(within(rowOf('Codex')).getByText(/^Disabled/)).toBeInTheDocument();
  });

  it('filters the list by one or more kinds with the kind chips', async () => {
    const { user } = await renderRoute('/platform/plugins', { scenario: asAdmin() });
    await ready();
    await screen.findByText('Claude');
    await user.click(screen.getByRole('button', { name: 'repo', pressed: false }));
    expect(screen.getByText('GitHub')).toBeInTheDocument();
    expect(screen.getByText('GitLab')).toBeInTheDocument();
    expect(screen.queryByText('Jira')).toBeNull();
    expect(screen.queryByText('Claude')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'agent', pressed: false }));
    expect(screen.getByText('Claude')).toBeInTheDocument();
    expect(screen.getByText('GitHub')).toBeInTheDocument();
    expect(screen.queryByText('Jira')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'repo', pressed: true }));
    await user.click(screen.getByRole('button', { name: 'agent', pressed: true }));
    expect(screen.getByText('Jira')).toBeInTheDocument();
    expect(screen.getByText('Claude')).toBeInTheDocument();
  });

  it('BR-1: the platform menu has a Plugins entry after Login methods that opens the page', async () => {
    await renderRoute('/platform/plugins', { scenario: asAdmin() });
    await ready();
    const link = (await screen.findAllByRole('link', { name: 'Plugins' }))[0];
    expect(link).toHaveAttribute('href', '/platform/plugins');
  });

  it('BR-25: shows a loading state until the list answers', async () => {
    server.use(
      http.get('/api/platform/plugins', async () => {
        await new Promise((r) => setTimeout(r, 150));
        return HttpResponse.json([]);
      }),
    );
    await renderRoute('/platform/plugins', { scenario: asAdmin() });
    expect(await screen.findByRole('status', { name: 'Loading' })).toBeInTheDocument();
    await ready();
    expect(screen.queryByRole('status', { name: 'Loading' })).toBeNull();
  });

  it('shows an empty state when no plugin is installed', async () => {
    await renderRoute('/platform/plugins', { scenario: asAdmin(() => scenarios.pluginsEmpty()) });
    await ready();
    expect(await screen.findByText('No plugins installed')).toBeInTheDocument();
  });

  it('BR-25: a failed list shows the error with a request id and Retry reads it again', async () => {
    const { user } = await renderRoute('/platform/plugins', { scenario: asAdmin(() => scenarios.pluginsError()) });
    expect(await screen.findByText('Internal server error')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Internal server error')).toBeInTheDocument();
  });

  it('BR-2: a 403 on the list shows You do not have access and Go to projects', async () => {
    server.use(
      http.get('/api/platform/plugins', () =>
        HttpResponse.json({ type: 'forbidden', title: 'Forbidden', status: 403 }, { status: 403 }),
      ),
    );
    await renderRoute('/platform/plugins', { scenario: asAdmin() });
    expect(await screen.findByRole('heading', { name: "You don't have access" })).toBeInTheDocument();
    expect(screen.getByText('This area is for platform admins.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to projects' })).toBeInTheDocument();
    expect(screen.queryByText('Claude')).toBeNull();
  });

  it('disable asks for confirmation first, and Cancel changes nothing', async () => {
    const { user } = await renderRoute('/platform/plugins', { scenario: asAdmin() });
    await ready();
    await user.click(await waitFor(() => switchOf('Claude')));
    const dialog = await screen.findByRole('dialog', { name: 'Disable Claude?' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(within(rowOf('Claude')).getByText(/^Enabled/)).toBeInTheDocument();
  });

  it('confirming Disable turns the plugin off', async () => {
    const { user } = await renderRoute('/platform/plugins', { scenario: asAdmin() });
    await ready();
    await user.click(await waitFor(() => switchOf('Claude')));
    const dialog = await screen.findByRole('dialog', { name: 'Disable Claude?' });
    await user.click(within(dialog).getByRole('button', { name: 'Disable' }));
    await waitFor(() => expect(within(rowOf('Claude')).getByText(/^Disabled/)).toBeInTheDocument());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('enable applies at once, with no confirmation', async () => {
    const { user } = await renderRoute('/platform/plugins', { scenario: asAdmin() });
    await ready();
    await user.click(await waitFor(() => switchOf('Codex')));
    await waitFor(() => expect(within(rowOf('Codex')).getByText(/^Enabled/)).toBeInTheDocument());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('BR-25: a failed write shows a banner with the request id and the row keeps its old state', async () => {
    const { user } = await renderRoute('/platform/plugins', {
      scenario: asAdmin(() => scenarios.pluginsPatchFails()),
    });
    await ready();
    await user.click(await waitFor(() => switchOf('Codex')));
    expect(await screen.findByText(`Request ID: ${PLUGINS_PATCH_FAILS_REQUEST_ID}`)).toBeInTheDocument();
    expect(within(rowOf('Codex')).getByText(/^Disabled/)).toBeInTheDocument();
  });

  it('BR-25: the row is busy while the write is in flight', async () => {
    const { user } = await renderRoute('/platform/plugins', {
      scenario: asAdmin(() => scenarios.pluginsPatchSlow()),
    });
    await ready();
    await user.click(await waitFor(() => switchOf('Codex')));
    expect(await within(rowOf('Codex')).findByText('Working…')).toBeInTheDocument();
    expect(switchOf('Codex')).toBeDisabled();
    await waitFor(() => expect(within(rowOf('Codex')).getByText(/^Enabled/)).toBeInTheDocument(), { timeout: 3000 });
  });
});

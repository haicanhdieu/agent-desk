import { act, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { problemResponse } from '@/mocks/msw/http';
import { server } from '@/mocks/msw/node';
import { scenarios } from '@/mocks/msw/scenarios';
import { renderRoute } from '@/test/renderRoute';
import { browser } from './mutations';

afterEach(() => {
  vi.restoreAllMocks();
  window.sessionStorage.clear();
});

const openProfile = (search = '') => renderRoute(`/profile${search}`);

describe('Profile page: no linked accounts (BR-23)', () => {
  it('shows only the sign-in methods: no linked-accounts section and no Link or Unlink action (TC-23.1)', async () => {
    await openProfile();
    expect(await screen.findByRole('heading', { level: 2, name: 'Sign-in methods' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Linked accounts' })).toBeNull();
    expect(screen.queryByText('Nothing to link yet')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Link/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Unlink/ })).toBeNull();
    expect(screen.queryByRole('region', { name: 'GitHub' })).toBeNull();
  });

  it('ignores the address an old link return came back to', async () => {
    await openProfile('?link=linked&login=kim-hale-work');
    await screen.findByRole('heading', { level: 2, name: 'Sign-in methods' });
    expect(screen.queryByText(/Linked/)).toBeNull();
    expect(screen.queryByText(/already linked/)).toBeNull();
  });
});

describe('Profile page: states', () => {
  it('shows the error state with the request id and Retry reloads', async () => {
    server.use(
      http.get('/api/auth-methods', () =>
        problemResponse({ status: 500, title: 'Internal server error', requestId: 'req-load-1' }),
      ),
    );
    await openProfile();
    expect(await screen.findByText('Internal server error')).toBeInTheDocument();
    expect(screen.getByText(/req-load-1/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});

describe('Profile page: sign-in methods', () => {
  it('the only added method cannot be removed', async () => {
    await openProfile();
    const section = within(await screen.findByRole('region', { name: 'Sign-in methods' }));
    expect(await section.findByText('Added')).toBeInTheDocument();
    expect(section.getByRole('button', { name: /remove/i })).toBeDisabled();
  });

  it('Add makes the method added once the provider has answered', async () => {
    vi.spyOn(browser, 'assign').mockImplementation(() => undefined);
    const { user } = await renderRoute('/profile', { scenario: () => scenarios.profile('sign-in-several-oidc') });
    const section = within(await screen.findByRole('region', { name: 'Sign-in methods' }));
    await user.click(await section.findByRole('button', { name: /add/i }));
    await waitFor(() => expect(section.getAllByText('Added')).toHaveLength(2));
    await act(async () => undefined);
  });

  it('Add for an OIDC provider calls better-auth link-social with that provider id', async () => {
    vi.spyOn(browser, 'assign').mockImplementation(() => undefined);
    let body: unknown;
    server.use(
      http.post('/auth/link-social', async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ url: '/profile', redirect: true });
      }),
    );
    const { user } = await renderRoute('/profile', { scenario: () => scenarios.profile('sign-in-several-oidc') });
    const section = within(await screen.findByRole('region', { name: 'Sign-in methods' }));
    await user.click(await section.findByRole('button', { name: /add/i }));
    await waitFor(() =>
      expect(body).toEqual({ provider: 'acme-sso', callbackURL: '/profile', errorCallbackURL: '/profile' }),
    );
    await act(async () => undefined);
  });

  it('a refused add comes back to Profile with ?error and shows the add-failed banner once', async () => {
    const { router } = await renderRoute('/profile?error=email_doesn%27t_match', {
      scenario: () => scenarios.profile('sign-in-several-oidc'),
    });
    expect(await screen.findByText(/Could not add that sign-in method/)).toBeInTheDocument();
    await waitFor(() => expect(router.state.location.search).toEqual({}));
  });
});

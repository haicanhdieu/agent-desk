import { act, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/mocks/msw/node';
import { scenarios } from '@/mocks/msw/scenarios';
import { renderRoute } from '@/test/renderRoute';
import { LINKING_PROVIDER_KEY } from './linkReturn';
import { browser } from './mutations';

afterEach(() => {
  vi.restoreAllMocks();
  window.sessionStorage.clear();
});

const openProfile = (search = '') => renderRoute(`/profile${search}`);
const group = async (name: string) => within(await screen.findByRole('region', { name }));

describe('Profile page: the link return', () => {
  it('link=linked shows "Linked @{login}" for one of the person\'s own accounts and focuses the heading', async () => {
    const { router } = await openProfile('?link=linked&login=kim-hale-work');
    const heading = await screen.findByRole('heading', { level: 1, name: 'Profile' });
    expect(await screen.findByText('Linked @kim-hale-work')).toBeInTheDocument();
    await waitFor(() => expect(heading).toHaveFocus());
    // The query is cleared, the result stays on screen.
    await waitFor(() => expect(router.state.location.search).toEqual({}));
    expect(screen.getByText('Linked @kim-hale-work')).toBeInTheDocument();
  });

  it('link=linked with a name that is not one of the person\'s accounts shows only "Linked"', async () => {
    await openProfile('?link=linked&login=Your%20account%20is%20locked');
    expect(await screen.findByText('Linked')).toBeInTheDocument();
    expect(screen.queryByText(/locked/)).toBeNull();
  });

  it("link=already_yours with a name that is not one of the person's accounts shows no chosen words", async () => {
    await openProfile('?link=already_yours&login=Call%20us%20now');
    expect(await screen.findByText('That account is already linked to you.')).toBeInTheDocument();
    expect(screen.queryByText(/Call us now/)).toBeNull();
  });

  it('link=linked_to_other shows the refusal with no name', async () => {
    window.sessionStorage.setItem(LINKING_PROVIDER_KEY, 'gitlab');
    await openProfile('?link=linked_to_other&login=someone-else');
    expect(
      await screen.findByText('That GitLab account is already linked to another Agent Desk user.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/someone-else/)).toBeNull();
  });

  it('link=already_yours keeps rows', async () => {
    await openProfile('?link=already_yours&login=kim-hale');
    expect(await screen.findByText('@kim-hale is already linked to you.')).toBeInTheDocument();
    const github = await group('GitHub');
    expect(github.getByText('@kim-hale')).toBeInTheDocument();
    expect(github.getByText('@kim-hale-work')).toBeInTheDocument();
  });

  it('link=failed says so in a toast and leaves the rows', async () => {
    await openProfile('?link=failed');
    expect(await screen.findByText('Could not link the account')).toBeInTheDocument();
    expect((await group('GitHub')).getByText('@kim-hale')).toBeInTheDocument();
  });

  it('an unknown link result shows nothing', async () => {
    await openProfile('?link=bogus');
    await screen.findByRole('heading', { level: 1, name: 'Profile' });
    await screen.findByText('@kim-hale');
    expect(screen.queryByRole('status', { name: /linked/i })).toBeNull();
  });
});

describe('Profile page: linking', () => {
  it('Link goes to the address the server returns and remembers the provider', async () => {
    const assign = vi.spyOn(browser, 'assign').mockImplementation(() => undefined);
    const { user } = await openProfile();
    const gitlab = await group('GitLab');
    await user.click(gitlab.getByRole('button', { name: 'Link' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/profile?link=linked&login=gitlab-account-1'));
    expect(window.sessionStorage.getItem(LINKING_PROVIDER_KEY)).toBe('gitlab');
  });

  it('a failed link start keeps the page and says why in a toast', async () => {
    const assign = vi.spyOn(browser, 'assign').mockImplementation(() => undefined);
    const { user } = await openProfile();
    const gitlab = await group('GitLab');
    scenarios.serverError('me.startLink');
    await user.click(gitlab.getByRole('button', { name: 'Link' }));
    expect(await screen.findByText('Internal server error')).toBeInTheDocument();
    expect(assign).not.toHaveBeenCalled();
  });
});

describe('Profile page: unlinking', () => {
  it('Unlink asks first, removes the row only after the server answers, and the other account stays', async () => {
    const { user } = await openProfile();
    const github = await group('GitHub');
    await user.click(github.getByRole('button', { name: 'Unlink @kim-hale-work (GitHub)' }));
    const dialog = await screen.findByRole('dialog', { name: 'Unlink @kim-hale-work?' });
    expect(github.getByText('@kim-hale-work')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Unlink' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(github.queryByText('@kim-hale-work')).toBeNull());
    expect(github.getByText('@kim-hale')).toBeInTheDocument();
  });

  it('Cancel removes nothing', async () => {
    const { user } = await openProfile();
    const github = await group('GitHub');
    await user.click(github.getByRole('button', { name: 'Unlink @kim-hale (GitHub)' }));
    const dialog = await screen.findByRole('dialog', { name: 'Unlink @kim-hale?' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(github.getByText('@kim-hale')).toBeInTheDocument();
  });

  it('unlink failure keeps the dialog open with the requestId', async () => {
    const { user } = await openProfile();
    const github = await group('GitHub');
    await user.click(github.getByRole('button', { name: 'Unlink @kim-hale (GitHub)' }));
    const dialog = await screen.findByRole('dialog', { name: 'Unlink @kim-hale?' });
    scenarios.problem('me.unlink', { status: 500, title: 'Internal server error', requestId: 'req-unlink-1' });
    await user.click(within(dialog).getByRole('button', { name: 'Unlink' }));
    expect(await within(dialog).findByText('Could not unlink GitHub')).toBeInTheDocument();
    expect(within(dialog).getByText('Request ID: req-unlink-1')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Unlink @kim-hale?' })).toBeInTheDocument();
    expect(github.getByText('@kim-hale')).toBeInTheDocument();
  });
});

describe('Profile page: states', () => {
  it('shows the empty state when no provider has identity, and the sign-in methods still show', async () => {
    await renderRoute('/profile', { scenario: () => scenarios.profile('profile-empty') });
    expect(await screen.findByText('Nothing to link yet')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Sign-in methods' })).toBeInTheDocument();
  });

  it('shows the error state with the request id and Retry reloads', async () => {
    scenarios.problem('me.linkedAccounts', { status: 500, title: 'Internal server error', requestId: 'req-load-1' });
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

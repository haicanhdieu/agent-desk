import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { providerFixtures } from '@/mocks/dto/providers';
import { profileSignInMethods, signInMethodsGithubOnly, signInMethodsSeveral } from '@/mocks/dto/signInMethods';
import { mockDb } from '@/mocks/msw/db';
import {
  addSignInMethod,
  applyProfileScenario,
  listAuthAccounts,
  parseProfileScenario,
  removeSignInMethod,
  signInMethods,
} from '@/mocks/msw/profile';
import { Profile } from '@/screens/Profile';
import type { SignInMethodsDto } from '@agentdesk/contracts';
import { SignIn, SignInEmailUsedError, SignInFailedError, type SignInMethodsView } from '@/screens/SignIn';
import { AccountInfoProvider, AccountMenu, SignOutProvider } from './AccountMenu';
import { SignInMethodRow } from './SignInMethodRow';

describe('SignInMethodRow', () => {
  it('an added method offers Remove and a missing one offers Add', async () => {
    const onAdd = vi.fn();
    const onRemove = vi.fn();
    const { rerender } = render(
      <ul>
        <SignInMethodRow name="GitHub" added isLast={false} adding={false} onAdd={onAdd} onRemove={onRemove} />
      </ul>,
    );
    expect(screen.getByText('Added')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(onRemove).toHaveBeenCalledTimes(1);
    rerender(
      <ul>
        <SignInMethodRow
          name="Acme SSO"
          added={false}
          isLast={false}
          adding={false}
          onAdd={onAdd}
          onRemove={onRemove}
        />
      </ul>,
    );
    expect(screen.getByText('Not added')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(onAdd).toHaveBeenCalledTimes(1);
  });

  it('the last method disables Remove with the hint', () => {
    render(
      <ul>
        <SignInMethodRow name="GitHub" added isLast adding={false} onAdd={vi.fn()} onRemove={vi.fn()} />
      </ul>,
    );
    const remove = screen.getByRole('button', { name: 'Remove' });
    expect(remove).toBeDisabled();
    expect(remove).toHaveAccessibleDescription('You need at least one way to sign in.');
  });

  it('adding turns the button into a disabled "Adding…"', () => {
    render(
      <ul>
        <SignInMethodRow name="Acme SSO" added={false} isLast={false} adding onAdd={vi.fn()} onRemove={vi.fn()} />
      </ul>,
    );
    const busy = screen.getByRole('button', { name: 'Adding…' });
    expect(busy).toBeDisabled();
    expect(busy).toHaveAttribute('aria-busy', 'true');
  });
});

describe('Profile states', () => {
  const base = {
    methods: profileSignInMethods,
    onRetry: vi.fn(),
    onAddMethod: vi.fn(),
    onRemoveMethod: vi.fn(),
  } as const;

  it('lists the sign-in methods and no linked accounts (BR-23)', () => {
    render(<Profile state="ready" {...base} />);
    expect(screen.getByRole('heading', { level: 1, name: 'Profile' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Sign-in methods' })).toBeInTheDocument();
    expect(screen.getByText('Acme SSO')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Linked accounts' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^(Link|Unlink)/ })).toBeNull();
  });

  it('loading is a busy status and the error offers Retry with the request id', async () => {
    const onRetry = vi.fn();
    const { rerender } = render(<Profile state="loading" {...base} />);
    expect(screen.getByRole('status', { name: 'Loading' })).toHaveAttribute('aria-busy', 'true');
    rerender(<Profile state="error" {...base} requestId="req_01JD7Q3M8V2K" onRetry={onRetry} />);
    expect(screen.getByText('Internal server error')).toBeInTheDocument();
    expect(screen.getByText(/req_01JD7Q3M8V2K/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalled();
  });

  it('the only added sign-in method cannot be removed', () => {
    render(
      <Profile
        state="ready"
        {...base}
        methods={profileSignInMethods.map((m) => (m.added ? { ...m, last: true } : m))}
      />,
    );
    expect(screen.getByRole('button', { name: 'Remove' })).toBeDisabled();
    expect(screen.getByText('You need at least one way to sign in.')).toBeInTheDocument();
  });

  it('a failed removal says which method and keeps it Added', () => {
    render(
      <Profile
        state="ready"
        {...base}
        methods={profileSignInMethods.map((m) => ({ ...m, added: true }))}
        banner={{ kind: 'removeFailed', method: 'Acme SSO', requestId: 'req_01JD7Q3M8V2K' }}
      />,
    );
    expect(screen.getByText('Could not remove Acme SSO')).toBeInTheDocument();
    expect(screen.getAllByText('Added')).toHaveLength(2);
  });

  it('shows the add-failed banner when the provider refused a new sign-in method', () => {
    render(<Profile state="ready" {...base} banner={{ kind: 'addFailed' }} />);
    expect(screen.getByText(/Could not add that sign-in method/)).toBeInTheDocument();
  });
});

describe('AccountMenu', () => {
  it('lists Profile above My invitations and Logout', async () => {
    render(
      <SignOutProvider onSignOut={vi.fn()}>
        <AccountInfoProvider name="Kim Hale" email="kim.hale@harborlabs.dev">
          <AccountMenu user={{ login: 'kim-hale', initials: 'KH' }} />
        </AccountInfoProvider>
      </SignOutProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: /^Account menu for/ }));
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Profile', 'My invitations', 'Logout']);
    expect(screen.getByRole('menuitem', { name: 'Profile' })).toHaveAttribute('href', '/profile');
  });
});

describe('SignIn methods', () => {
  const ready = (offers: SignInMethodsDto): SignInMethodsView => ({ kind: 'ready', offers });

  it('offers GitHub alone by default', () => {
    render(<SignIn methods={ready(signInMethodsGithubOnly)} />);
    expect(screen.getAllByRole('button', { name: /Sign in with/ })).toHaveLength(1);
    expect(screen.getByRole('button', { name: /Sign in with GitHub/ })).toBeInTheDocument();
  });

  it('offers one button per method and starts the chosen one', async () => {
    const onSignInWith = vi.fn();
    render(<SignIn methods={ready(signInMethodsSeveral)} onSignInWith={onSignInWith} />);
    expect(screen.getByRole('button', { name: 'Sign in with GitHub' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Sign in with Acme SSO' }));
    expect(onSignInWith).toHaveBeenCalledWith('acme-sso');
    expect(
      screen.getByText('We read your name and email from the account you choose. Nothing else.'),
    ).toBeInTheDocument();
  });

  it('shows the same privacy line when only one method is offered', () => {
    render(<SignIn methods={ready(signInMethodsGithubOnly)} />);
    expect(
      screen.getByText('We read your name and email from the account you choose. Nothing else.'),
    ).toBeInTheDocument();
  });

  it('the pending button reads "Signing in…" and is disabled', () => {
    render(<SignIn methods={ready(signInMethodsSeveral)} pending="acme-sso" />);
    const busy = screen.getByRole('button', { name: 'Signing in…' });
    expect(busy).toBeDisabled();
    expect(busy).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('button', { name: 'Sign in with GitHub' })).toBeInTheDocument();
  });

  it('says "Sign-in failed" with the request id, or that the email is already used', () => {
    const { rerender } = render(
      <SignIn methods={ready(signInMethodsSeveral)} error={<SignInFailedError requestId="req_01JD7Q3M8V2K" />} />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Sign-in failed');
    expect(screen.getByRole('alert')).toHaveTextContent('req_01JD7Q3M8V2K');
    rerender(<SignIn methods={ready(signInMethodsSeveral)} error={<SignInEmailUsedError />} />);
    expect(screen.getByRole('alert')).toHaveTextContent('This email already has an Agent Desk account.');
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Sign in the way you did before, then add this method from your profile.',
    );
  });
});

describe('profile mock API', () => {
  it('offers GitHub only by default and GitHub plus Acme SSO in the several scenario', async () => {
    expect(signInMethods()).toEqual(signInMethodsGithubOnly);
    applyProfileScenario('sign-in-several-oidc');
    expect(signInMethods()).toEqual(signInMethodsSeveral);
    const answer = await fetch('/api/auth-methods');
    expect(await answer.json()).toEqual(signInMethodsSeveral);
    applyProfileScenario('sign-in-no-oidc');
    expect(signInMethods()).toEqual(signInMethodsGithubOnly);
  });

  it('adds an offered sign-in method, removes one, and refuses to remove the last', () => {
    applyProfileScenario('sign-in-several-oidc');
    expect(addSignInMethod('okta')).toBe(false);
    expect(addSignInMethod('acme-sso')).toBe(true);
    expect(listAuthAccounts().map((a) => a.providerId)).toEqual(['github', 'acme-sso']);
    expect(removeSignInMethod('github')).toBe('removed');
    expect(removeSignInMethod('github')).toBe('unknown');
    expect(removeSignInMethod('acme-sso')).toBe('last');
  });

  it('a reset restores the fixtures', () => {
    applyProfileScenario('sign-in-several-oidc');
    mockDb.reset();
    expect(signInMethods()).toEqual(signInMethodsGithubOnly);
  });

  it('reads only the two scenario names', () => {
    expect(parseProfileScenario('sign-in-no-oidc')).toBe('sign-in-no-oidc');
    expect(parseProfileScenario('sign-in-several-oidc')).toBe('sign-in-several-oidc');
    expect(parseProfileScenario('profile-empty')).toBeUndefined();
    expect(parseProfileScenario('nope')).toBeUndefined();
    expect(parseProfileScenario(null)).toBeUndefined();
  });

  it('answers the removed linked-accounts routes with not found (BR-24)', async () => {
    expect((await fetch('/api/me/linked-accounts')).status).toBe(404);
  });
});

describe('provider fixtures, connect methods (BR-28)', () => {
  it('offer token forms and the install redirects only, none as a person through the provider', () => {
    for (const p of providerFixtures) {
      for (const m of p.connect) {
        expect(`${p.id}/${m.id}`).not.toMatch(/oauth/i);
        expect(m.actsAsPerson).toBe(false);
        if (m.kind === 'form') expect(m.fields.some((f) => f.type === 'secret')).toBe(true);
        else expect(['app', 'install']).toContain(m.id);
      }
    }
  });
});

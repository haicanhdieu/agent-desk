import { useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { LinkedAccountDto, LinkedAccountsDto } from '@agentdesk/contracts';
import { describe, expect, it, vi } from 'vitest';
import { linkedAccountFixtures, linkedAccountShowcase } from '@/mocks/dto/linkedAccounts';
import { providerFixtures } from '@/mocks/dto/providers';
import { profileSignInMethods, signInMethodsGithubOnly, signInMethodsSeveral } from '@/mocks/dto/signInMethods';
import { mockDb } from '@/mocks/msw/db';
import {
  addSignInMethod,
  applyProfileScenario,
  listAuthAccounts,
  listLinkedAccounts,
  parseProfileScenario,
  removeSignInMethod,
  signInMethods,
  startLink,
  unlinkAccount,
} from '@/mocks/msw/profile';
import { Profile } from '@/screens/Profile';
import { SignIn, SignInEmailUsedError, SignInFailedError } from '@/screens/SignIn';
import { AccountInfoProvider, AccountMenu, SignOutProvider } from './AccountMenu';
import { ProjectNotices } from './ProjectNotices';
import { LinkedAccountGroup } from './LinkedAccountGroup';
import { LinkedAccountRow } from './LinkedAccountRow';
import { SignInMethodRow } from './SignInMethodRow';

const provider = (id: string) => {
  const found = providerFixtures.find((p) => p.id === id);
  if (!found) throw new Error(`no provider fixture ${id}`);
  return found;
};
const github = provider('github');
const gitlab = provider('gitlab');
const jira = provider('jira');
const { githubPrimary, githubWork, jira: jiraAccount, gitlabNeededBy } = linkedAccountShowcase;

describe('LinkedAccountGroup', () => {
  it('with an account offers "Link another {Provider} account" with the hint', async () => {
    const onLink = vi.fn();
    render(
      <LinkedAccountGroup
        provider={github}
        accounts={[githubPrimary]}
        neededBy={[]}
        onLink={onLink}
        onUnlink={vi.fn()}
      />,
    );
    const group = screen.getByRole('region', { name: 'GitHub' });
    expect(within(group).getByText('@kim-hale')).toBeInTheDocument();
    expect(within(group).getByText('Linked 3 Nov 2026')).toBeInTheDocument();
    expect(
      within(group).getByText('Sign out of GitHub first, or pick another account there, to link a different one.'),
    ).toBeInTheDocument();
    expect(within(group).queryByRole('button', { name: 'Link' })).toBeNull();
    await userEvent.click(within(group).getByRole('button', { name: 'Link another GitHub account' }));
    expect(onLink).toHaveBeenCalledWith(github);
  });

  it('empty shows "Not linked" and "Needed by"', () => {
    render(
      <LinkedAccountGroup
        provider={gitlab}
        accounts={[]}
        neededBy={[...gitlabNeededBy, { projectId: 'p2', projectName: 'docs-site', orgSlug: 'harbor-labs' }]}
        onLink={vi.fn()}
        onUnlink={vi.fn()}
      />,
    );
    const group = screen.getByRole('region', { name: 'GitLab' });
    expect(within(group).getByText('Not linked')).toBeInTheDocument();
    expect(within(group).getByText('Needed by invoicer-web, docs-site')).toBeInTheDocument();
    expect(within(group).getByRole('button', { name: 'Link' })).toBeEnabled();
    expect(within(group).queryByText(/Sign out of GitLab first/)).toBeNull();
  });

  it('empty with nothing needing it shows "Not linked" alone', () => {
    render(<LinkedAccountGroup provider={gitlab} accounts={[]} neededBy={[]} onLink={vi.fn()} onUnlink={vi.fn()} />);
    expect(screen.getByText('Not linked')).toBeInTheDocument();
    expect(screen.queryByText(/Needed by/)).toBeNull();
  });

  it('unavailable keeps Unlink and hides Link', async () => {
    const onUnlink = vi.fn();
    render(
      <LinkedAccountGroup
        provider={jira}
        accounts={[jiraAccount]}
        neededBy={[]}
        unavailable
        onLink={vi.fn()}
        onUnlink={onUnlink}
      />,
    );
    const group = screen.getByRole('region', { name: 'Jira' });
    expect(within(group).getByText('Unavailable')).toBeInTheDocument();
    expect(
      within(group).getByText(
        'Jira is unavailable on this deployment. You can still unlink an account, but you cannot link one until it is back.',
      ),
    ).toBeInTheDocument();
    expect(within(group).queryByRole('button', { name: /^Link/ })).toBeNull();
    await userEvent.click(within(group).getByRole('button', { name: 'Unlink @kim.hale (Jira)' }));
    expect(onUnlink).toHaveBeenCalledWith(jiraAccount, jira);
  });

  it('linking turns the clicked button into a disabled "Linking…"', () => {
    render(
      <LinkedAccountGroup provider={gitlab} accounts={[]} neededBy={[]} linking onLink={vi.fn()} onUnlink={vi.fn()} />,
    );
    const busy = screen.getByRole('button', { name: 'Linking…' });
    expect(busy).toBeDisabled();
    expect(busy).toHaveAttribute('aria-busy', 'true');
  });

  it('shows hostile account names as text', () => {
    const hostile: LinkedAccountDto = { ...githubPrimary, login: '<img src=x onerror=alert(1)>' };
    render(
      <LinkedAccountGroup provider={github} accounts={[hostile]} neededBy={[]} onLink={vi.fn()} onUnlink={vi.fn()} />,
    );
    expect(screen.getByText('@<img src=x onerror=alert(1)>')).toBeInTheDocument();
    expect(document.querySelector('img')).toBeNull();
  });
});

describe('LinkedAccountRow', () => {
  it('names its Unlink button with the account and the provider', async () => {
    const onUnlink = vi.fn();
    render(
      <ul>
        <LinkedAccountRow account={githubWork} provider={github} onUnlink={onUnlink} />
      </ul>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Unlink @kim-hale-work (GitHub)' }));
    expect(onUnlink).toHaveBeenCalledWith(githubWork);
  });
});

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

/** The Profile screen with the state a route would hold: the confirm, then the row gone once the server answered. */
function Harness({ initial }: { initial: LinkedAccountsDto }) {
  const [groups, setGroups] = useState(initial);
  const [target, setTarget] = useState<{ account: LinkedAccountDto; providerId: string } | null>(null);
  return (
    <Profile
      state="ready"
      providers={providerFixtures}
      groups={groups}
      methods={profileSignInMethods}
      onRetry={vi.fn()}
      onLink={vi.fn()}
      onAddMethod={vi.fn()}
      onRemoveMethod={vi.fn()}
      unlink={target === null ? null : { ...target, phase: 'confirm' }}
      onUnlink={(account, providerId) => setTarget({ account, providerId })}
      onCancelUnlink={() => setTarget(null)}
      onConfirmUnlink={() => {
        if (target === null) return;
        setGroups((cur) => cur.map((g) => ({ ...g, accounts: g.accounts.filter((a) => a.id !== target.account.id) })));
        setTarget(null);
      }}
    />
  );
}

describe('Profile unlink confirm', () => {
  it("asks first, then returns focus to the next row's Unlink", async () => {
    render(<Harness initial={linkedAccountFixtures} />);
    await userEvent.click(screen.getByRole('button', { name: 'Unlink @kim-hale (GitHub)' }));
    const dialog = screen.getByRole('dialog', { name: 'Unlink @kim-hale?' });
    expect(
      within(dialog).getByText(
        'Commands you comment as @kim-hale on GitHub stop starting runs. Your other GitHub accounts keep working.',
      ),
    ).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Unlink' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Unlink @kim-hale (GitHub)' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Unlink @kim-hale-work (GitHub)' })).toHaveFocus();
  });

  it("returns focus to the group's Link button when the last row is gone", async () => {
    render(<Harness initial={linkedAccountFixtures} />);
    await userEvent.click(screen.getByRole('button', { name: 'Unlink @kim.hale (Jira)' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Unlink' }));
    const group = screen.getByRole('region', { name: 'Jira' });
    expect(within(group).getByText('Not linked')).toBeInTheDocument();
    expect(within(group).getByRole('button', { name: 'Link' })).toHaveFocus();
  });

  it('keeps the row and returns focus to its Unlink when cancelled', async () => {
    render(<Harness initial={linkedAccountFixtures} />);
    const unlink = screen.getByRole('button', { name: 'Unlink @kim-hale-work (GitHub)' });
    await userEvent.click(unlink);
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(unlink).toHaveFocus();
  });
});

describe('Profile states', () => {
  const base = {
    providers: providerFixtures,
    groups: linkedAccountFixtures,
    methods: profileSignInMethods,
    onRetry: vi.fn(),
    onLink: vi.fn(),
    onUnlink: vi.fn(),
    onAddMethod: vi.fn(),
    onRemoveMethod: vi.fn(),
    onConfirmUnlink: vi.fn(),
    onCancelUnlink: vi.fn(),
    unlink: null,
  } as const;

  it('lists every group and both sign-in methods', () => {
    render(<Profile state="ready" {...base} />);
    expect(screen.getByRole('heading', { level: 1, name: 'Profile' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Linked accounts' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Sign-in methods' })).toBeInTheDocument();
    for (const name of ['GitHub', 'GitLab', 'Jira']) expect(screen.getByRole('region', { name })).toBeInTheDocument();
    expect(screen.getByText('Acme SSO')).toBeInTheDocument();
  });

  it('with no group says "Nothing to link yet" and still shows the sign-in methods', () => {
    render(<Profile state="ready" {...base} groups={[]} />);
    expect(screen.getByText('Nothing to link yet')).toBeInTheDocument();
    expect(
      screen.getByText('None of the tools connected in your organizations needs a linked account.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Sign-in methods' })).toBeInTheDocument();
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

  it('says what happened to a link attempt, with rows unchanged', () => {
    const { rerender } = render(
      <Profile state="ready" {...base} banner={{ kind: 'linked', login: 'kim-hale-work' }} />,
    );
    expect(screen.getByText('Linked @kim-hale-work')).toBeInTheDocument();
    rerender(<Profile state="ready" {...base} banner={{ kind: 'already_yours', login: 'kim-hale-work' }} />);
    expect(screen.getByText('@kim-hale-work is already linked to you.')).toBeInTheDocument();
    rerender(<Profile state="ready" {...base} banner={{ kind: 'linked_to_other', providerId: 'gitlab' }} />);
    expect(screen.getByText('That GitLab account is already linked to another Agent Desk user.')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Unlink @/ })).toHaveLength(3);
  });

  it('a failed unlink keeps the dialog open with the request id', () => {
    render(
      <Profile
        state="ready"
        {...base}
        unlink={{ account: githubWork, providerId: 'github', phase: 'failed', requestId: 'req_01JD7Q3M8V2K' }}
      />,
    );
    const dialog = screen.getByRole('dialog', { name: 'Unlink @kim-hale-work?' });
    expect(within(dialog).getByText('Could not unlink GitHub')).toBeInTheDocument();
    expect(within(dialog).getByText(/req_01JD7Q3M8V2K/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Unlink' })).toBeEnabled();
  });

  it('an unlink in flight disables both dialog buttons', () => {
    render(
      <Profile state="ready" {...base} unlink={{ account: githubWork, providerId: 'github', phase: 'unlinking' }} />,
    );
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: 'Unlinking…' })).toBeDisabled();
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

  it('marks a provider the deployment no longer serves as unavailable', () => {
    render(<Profile state="ready" {...base} unavailableProviderIds={['jira']} />);
    expect(within(screen.getByRole('region', { name: 'Jira' })).queryByRole('button', { name: /^Link/ })).toBeNull();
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

describe('ProjectNotices, unlinked provider', () => {
  const base = { needsReconnect: [], unavailable: [] } as const;

  it('tells the person to link the provider of the board, with a Link action to Profile', () => {
    render(<ProjectNotices {...base} unlinked={[jira]} projectName="invoicer-api" />);
    expect(screen.getByText('Link your Jira account')).toBeInTheDocument();
    expect(screen.getByText('Link your Jira account to start runs from the invoicer-api board.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Link' })).toHaveAttribute('href', '/profile');
  });

  it('names every unlinked provider of a mixed project', () => {
    render(<ProjectNotices {...base} unlinked={[jira, gitlab]} projectName="invoicer-api" />);
    expect(screen.getByText('Link your Jira account')).toBeInTheDocument();
    expect(screen.getByText('Link your GitLab account')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Link' })).toHaveLength(2);
  });

  it('shows nothing when every provider is linked', () => {
    const { container } = render(<ProjectNotices {...base} unlinked={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('SignIn methods', () => {
  it('offers GitHub alone by default', () => {
    render(<SignIn signInHref="#" />);
    expect(screen.getByRole('link', { name: 'Sign in with GitHub' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Sign in with/ })).toBeNull();
  });

  it('offers GitHub plus one button per OIDC method and starts the chosen one', async () => {
    const onSignInWith = vi.fn();
    render(<SignIn signInHref="#" methods={signInMethodsSeveral} onSignInWith={onSignInWith} />);
    expect(screen.getByRole('link', { name: 'Sign in with GitHub' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Sign in with Acme SSO' }));
    expect(onSignInWith).toHaveBeenCalledWith('acme-sso');
    expect(
      screen.getByText('We read your name and email from the account you choose. Nothing else.'),
    ).toBeInTheDocument();
  });

  it('keeps the GitHub-only copy when no OIDC provider is configured', () => {
    render(<SignIn signInHref="#" methods={signInMethodsGithubOnly} />);
    expect(screen.getByText(/We read your GitHub login/)).toBeInTheDocument();
  });

  it('the pending button reads "Signing in…" and is disabled', () => {
    render(<SignIn signInHref="#" methods={signInMethodsSeveral} pending="acme-sso" />);
    const busy = screen.getByRole('button', { name: 'Signing in…' });
    expect(busy).toBeDisabled();
    expect(busy).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('link', { name: 'Sign in with GitHub' })).toBeInTheDocument();
  });

  it('says "Sign-in failed" with the request id, or that the email is already used', () => {
    const { rerender } = render(
      <SignIn
        signInHref="#"
        methods={signInMethodsSeveral}
        error={<SignInFailedError requestId="req_01JD7Q3M8V2K" />}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Sign-in failed');
    expect(screen.getByRole('alert')).toHaveTextContent('req_01JD7Q3M8V2K');
    rerender(<SignIn signInHref="#" methods={signInMethodsSeveral} error={<SignInEmailUsedError />} />);
    expect(screen.getByRole('alert')).toHaveTextContent('This email already has an Agent Desk account.');
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Sign in the way you did before, then add this method from your profile.',
    );
  });
});

describe('profile mock API', () => {
  const group = (id: string) => listLinkedAccounts().find((g) => g.provider === id);

  it('lists neededBy only for a provider with no account', () => {
    expect(group('gitlab')?.neededBy).toEqual(gitlabNeededBy);
    expect(group('github')?.neededBy).toEqual([]);
  });

  it('linking adds an account and the need goes away', () => {
    const { url } = startLink('gitlab');
    expect(url).toBe('/profile?link=linked&login=gitlab-account-1');
    expect(group('gitlab')?.accounts.map((a) => a.login)).toEqual(['gitlab-account-1']);
    expect(group('gitlab')?.neededBy).toEqual([]);
  });

  it('linking an account the person already has adds no row', () => {
    applyProfileScenario('profile-link-already-yours');
    expect(startLink('github').url).toBe('/profile?link=already_yours&login=kim-hale');
    expect(group('github')?.accounts).toHaveLength(2);
  });

  it('refuses to link a provider that has no group', () => {
    expect(() => startLink('trello')).toThrow();
  });

  it('unlinking removes that account only, and an unknown id is not found', () => {
    unlinkAccount(githubPrimary.id);
    expect(group('github')?.accounts.map((a) => a.login)).toEqual(['kim-hale-work']);
    expect(group('jira')?.accounts).toHaveLength(1);
    expect(() => unlinkAccount(githubPrimary.id)).toThrow();
  });

  it('profile-empty leaves nothing to link', () => {
    applyProfileScenario('profile-empty');
    expect(listLinkedAccounts()).toEqual([]);
  });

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
    unlinkAccount(githubPrimary.id);
    applyProfileScenario('profile-empty');
    mockDb.reset();
    expect(group('github')?.accounts).toHaveLength(2);
  });

  it('reads only the four scenario names', () => {
    expect(parseProfileScenario('sign-in-no-oidc')).toBe('sign-in-no-oidc');
    expect(parseProfileScenario('profile-empty')).toBe('profile-empty');
    expect(parseProfileScenario('nope')).toBeUndefined();
    expect(parseProfileScenario(null)).toBeUndefined();
  });
});

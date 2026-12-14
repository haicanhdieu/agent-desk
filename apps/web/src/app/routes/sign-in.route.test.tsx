import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import { MOCK_SETUP_CODE, type LoginScenario } from '@/mocks/msw/loginMethods';
import { problemResponse } from '@/mocks/msw/http';
import { server } from '@/mocks/msw/node';
import { scenarios } from '@/mocks/msw/scenarios';
import { renderRoute } from '@/test/renderRoute';

afterEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
});

const openSignIn = (name: LoginScenario, path = '/sign-in') =>
  renderRoute(path, {
    scenario: () => {
      scenarios.signedOut();
      scenarios.loginMethods(name);
    },
  });

const onlyGithub = {
  setupRequired: false,
  methods: [{ id: 'github', name: 'GitHub', pluginId: 'github', logo: 'github' }],
};

describe('sign-in page: methods', () => {
  it('shows one button per enabled method', async () => {
    await openSignIn('several');
    expect(await screen.findByRole('button', { name: /Sign in with GitHub/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Sign in with Acme SSO/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Sign in with Company GitLab/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Google Workspace/ })).toBeNull();
    expect(screen.getAllByRole('button', { name: /^Sign in with/ })).toHaveLength(3);
  });

  it('shows the none-enabled banner without a setup entry', async () => {
    await openSignIn('none');
    expect(await screen.findByText('No sign-in method is set up. Ask a platform admin.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Setup code')).toBeNull();
    expect(screen.queryAllByRole('button', { name: /^Sign in with/ })).toHaveLength(0);
  });

  it('shows skeletons while loading and a retry on error', async () => {
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    server.use(
      http.get('/api/auth-methods', async () => {
        await gate;
        return problemResponse({ status: 500, title: 'Internal server error', type: 'internal' });
      }),
    );
    const { user } = await renderRoute('/sign-in', { scenario: scenarios.signedOut });
    expect(await screen.findByRole('status', { name: 'Loading sign-in methods' })).toBeInTheDocument();
    open();
    expect(await screen.findByText('Could not load sign-in methods')).toBeInTheDocument();
    server.use(http.get('/api/auth-methods', () => HttpResponse.json(onlyGithub)));
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: /Sign in with GitHub/ })).toBeInTheDocument();
  });
});

describe('sign-in page: first-run setup', () => {
  it('first-run: wrong code shows That setup code is not right.', async () => {
    const { user } = await openSignIn('first-run');
    await user.type(await screen.findByLabelText('Setup code'), 'wrong-code');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText('That setup code is not right.')).toBeInTheDocument();
    expect(screen.queryByText('Login plugin')).toBeNull();
    expect(screen.queryByText('GitHub')).toBeNull();
  });

  it('first-run: closed 404 shows Setup is closed. and refetches methods', async () => {
    const { user } = await openSignIn('first-run');
    const field = await screen.findByLabelText('Setup code');
    let methodReads = 0;
    server.use(
      http.get('/api/login-setup/login-plugins', () =>
        problemResponse({ status: 404, title: 'Not found', type: 'not_found' }),
      ),
      http.get('/api/auth-methods', () => {
        methodReads += 1;
        return HttpResponse.json(onlyGithub);
      }),
    );
    await user.type(field, MOCK_SETUP_CODE);
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText('Setup is closed.')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /Sign in with GitHub/ })).toBeInTheDocument();
    expect(methodReads).toBeGreaterThan(0);
    expect(screen.getByText('Setup is closed.')).toBeInTheDocument();
  });

  it('first-run: the form shows the API callback URL with the slug and the docs label of the docs URL', async () => {
    const { loginPluginDtos } = await import('@/mocks/dto/loginMethods');
    server.use(
      http.get('/api/login-setup/login-plugins', () =>
        HttpResponse.json(
          loginPluginDtos.map((p) => ({
            ...p,
            callbackUrl: 'https://desk.acme.test/auth/callback/{slug}',
            guidance: {
              ...p.guidance,
              links: [
                { label: 'An unrelated page', url: 'https://example.com/other' },
                { label: 'The setup guide', url: p.guidance.docsUrl },
              ],
            },
          })),
        ),
      ),
    );
    const { user } = await openSignIn('first-run');
    await user.type(await screen.findByLabelText('Setup code'), MOCK_SETUP_CODE);
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('radio', { name: /GitHub/ }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText('https://desk.acme.test/auth/callback/github')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /The setup guide/ })).toBeInTheDocument();
  });

  it('the setup code never appears in the query cache key, the url or localStorage', async () => {
    const { user, router, queryClient } = await openSignIn('first-run');
    await user.type(await screen.findByLabelText('Setup code'), MOCK_SETUP_CODE);
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByText('Login plugin');
    await user.click(screen.getByRole('radio', { name: /GitHub/ }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.type(await screen.findByLabelText('Name'), 'First GitHub');
    await user.type(screen.getByLabelText('Client ID'), 'abc');
    await user.type(screen.getByLabelText('Client secret'), 'shh');
    await user.click(screen.getByRole('button', { name: 'Add login method' }));
    expect(await screen.findByText('Sign-in is ready')).toBeInTheDocument();

    const keys = queryClient
      .getQueryCache()
      .getAll()
      .map((q) => JSON.stringify(q.queryKey));
    const variables = queryClient
      .getMutationCache()
      .getAll()
      .map((m) => JSON.stringify(m.state.variables));
    expect([...keys, ...variables].join('\n')).not.toContain(MOCK_SETUP_CODE);
    expect(router.state.location.href).not.toContain(MOCK_SETUP_CODE);
    expect(JSON.stringify({ ...window.localStorage })).not.toContain(MOCK_SETUP_CODE);
    expect(JSON.stringify({ ...window.sessionStorage })).not.toContain(MOCK_SETUP_CODE);
  });

  it('a failed step other than a field error clears the code', async () => {
    const { user } = await openSignIn('first-run');
    await user.type(await screen.findByLabelText('Setup code'), MOCK_SETUP_CODE);
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByText('Login plugin');
    await user.click(screen.getByRole('radio', { name: /GitHub/ }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.type(await screen.findByLabelText('Name'), 'First GitHub');
    await user.type(screen.getByLabelText('Client ID'), 'abc');
    await user.type(screen.getByLabelText('Client secret'), 'shh');
    let sentCode: string | null | undefined;
    server.use(
      http.post('/api/login-setup/login-methods', ({ request }) => {
        sentCode = request.headers.get('x-setup-code');
        return problemResponse({ status: 500, title: 'Internal server error', type: 'internal' });
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Add login method' }));
    const field = await screen.findByLabelText('Setup code');
    expect(sentCode).toBe(MOCK_SETUP_CODE);
    expect(field).toHaveValue('');
    expect(screen.queryByText('Login plugin')).toBeNull();
  });

  it('a field error keeps the form and the code', async () => {
    const { user } = await openSignIn('first-run');
    await user.type(await screen.findByLabelText('Setup code'), MOCK_SETUP_CODE);
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByText('Login plugin');
    await user.click(screen.getByRole('radio', { name: /GitHub/ }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.type(await screen.findByLabelText('Name'), 'First GitHub');
    await user.type(screen.getByLabelText('Client ID'), 'abc');
    await user.type(screen.getByLabelText('Client secret'), 'shh');
    server.use(
      http.post('/api/login-setup/login-methods', () =>
        problemResponse({
          status: 422,
          title: 'Validation failed',
          type: 'validation',
          errors: [{ pointer: '/config/clientId', detail: 'Client ID is not valid.' }],
        }),
      ),
    );
    await user.click(screen.getByRole('button', { name: 'Add login method' }));
    expect(await screen.findByText('Client ID is not valid.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByLabelText('Setup code')).toBeNull());
    expect(within(document.body).getByLabelText('Client ID')).toHaveValue('abc');
  });

  it('the done view draws the logo the plugin names, not its id', async () => {
    const { loginPluginDtos } = await import('@/mocks/dto/loginMethods');
    // The plugin id has no drawn mark (a letter shows); the logo key the plugin names does, so an svg means that key was used.
    server.use(
      http.get('/api/login-setup/login-plugins', () =>
        HttpResponse.json(loginPluginDtos.map((p) => ({ ...p, logo: 'claude' }))),
      ),
    );
    const { user } = await openSignIn('first-run');
    await user.type(await screen.findByLabelText('Setup code'), MOCK_SETUP_CODE);
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('radio', { name: /GitHub/ }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.type(await screen.findByLabelText('Name'), 'First GitHub');
    await user.type(screen.getByLabelText('Client ID'), 'abc');
    await user.type(screen.getByLabelText('Client secret'), 'shh');
    await user.click(screen.getByRole('button', { name: 'Add login method' }));
    const button = await screen.findByRole('button', { name: /Sign in with First GitHub/ });
    expect(button.querySelector('svg')).not.toBeNull();
  });
});

import { screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/mocks/msw/node';
import { scenarios } from '@/mocks/msw/scenarios';
import { renderRoute } from '@/test/renderRoute';
import { forgetReturn, nextPath, parseReturn } from './landing';
import { landing } from './useProviderReturn';

const TOKEN = 'a'.repeat(64);

/** The browser's own address, which the page reads (the router in these tests has its own memory history). */
const arrive = (path: string) => window.history.replaceState(null, '', path);

beforeEach(() => forgetReturn());
afterEach(() => {
  vi.restoreAllMocks();
  arrive('/');
});

describe('parseReturn', () => {
  it('reads the state from the query and the provider values from the fragment', () => {
    expect(parseReturn('?state=S1', `#token=${TOKEN}`)).toEqual({ state: 'S1', params: { token: TOKEN } });
  });
  it.each([
    ['no state', '', `#token=${TOKEN}`],
    ['no fragment', '?state=S1', ''],
    ['a refusal with no token', '?state=S1', '#error=access_denied'],
    ['a token in the query only', `?state=S1&token=${TOKEN}`, ''],
  ])('is null with %s', (_name, search, hash) => {
    expect(parseReturn(search, hash)).toBeNull();
  });
});

describe('nextPath', () => {
  it('keeps only the path and query, so the answer cannot leave this origin', () => {
    expect(nextPath('https://app.example.com/o/acme/settings/connections?connected=trello')).toBe(
      '/o/acme/settings/connections?connected=trello',
    );
    expect(nextPath('https://evil.example.net/steal')).toBe('/steal');
  });
});

describe('provider return landing page', () => {
  it('sends the token in the body, scrubs it from the address and moves on to the answered page', async () => {
    const seen: { url: string; provider: string; body: unknown }[] = [];
    server.use(
      http.post('*/api/connections/:provider/callback', async ({ request, params }) => {
        seen.push({ url: request.url, provider: String(params['provider']), body: await request.json() });
        return HttpResponse.json({ location: 'https://app.example.com/o/acme/settings/connections?connected=trello' });
      }),
    );
    const go = vi.spyOn(landing, 'go').mockImplementation(() => undefined);
    arrive(`/provider-return/connect/trello?state=S1#token=${TOKEN}`);
    await renderRoute('/provider-return/connect/trello');

    await waitFor(() => expect(go).toHaveBeenCalledWith('/o/acme/settings/connections?connected=trello'));
    expect(go).toHaveBeenCalledTimes(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.provider).toBe('trello');
    expect(seen[0]?.body).toEqual({ state: 'S1', params: { token: TOKEN } });
    // the token is in no address: not the request URL, not the address bar
    expect(seen[0]?.url).not.toContain(TOKEN);
    expect(window.location.href).not.toContain(TOKEN);
    expect(window.location.search).toBe('');
    expect(window.location.hash).toBe('');
  });

  it('shows the working state while the call is out', async () => {
    server.use(http.post('*/api/connections/:provider/callback', () => new Promise<never>(() => undefined)));
    arrive(`/provider-return/connect/trello?state=S3#token=${TOKEN}`);
    await renderRoute('/provider-return/connect/trello');
    expect(await screen.findByRole('status')).toHaveTextContent('Finishing your connection');
  });

  it('shows the failed state when the API refuses, with a way back, and does not move on', async () => {
    server.use(
      http.post('*/api/connections/:provider/callback', () =>
        HttpResponse.json({ title: 'Bad Request', status: 400 }, { status: 400 }),
      ),
    );
    const go = vi.spyOn(landing, 'go').mockImplementation(() => undefined);
    arrive(`/provider-return/connect/trello?state=S4#token=${TOKEN}`);
    await renderRoute('/provider-return/connect/trello');
    expect(await screen.findByRole('heading', { name: 'The connection was not finished' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to Agent Desk' })).toHaveAttribute('href', '/');
    expect(go).not.toHaveBeenCalled();
  });

  it('shows nothing to finish, and makes no call, when the address holds no token', async () => {
    const calls = vi.fn();
    server.use(
      http.post('*/api/connections/:provider/callback', () => {
        calls();
        return HttpResponse.json({ location: '/' });
      }),
    );
    arrive('/provider-return/connect/trello?state=S5');
    await renderRoute('/provider-return/connect/trello');
    expect(await screen.findByRole('heading', { name: 'Nothing to finish' })).toBeInTheDocument();
    expect(calls).not.toHaveBeenCalled();
  });

  it('is not found for a kind it does not know', async () => {
    arrive(`/provider-return/other/trello?state=S6#token=${TOKEN}`);
    await renderRoute('/provider-return/other/trello');
    expect(screen.queryByText(/Finishing your/)).toBeNull();
  });

  it('is not found for the removed link kind, and makes no call (BR-23)', async () => {
    const calls = vi.fn();
    server.use(
      http.post('*/api/me/linked-accounts/:provider/callback', () => {
        calls();
        return HttpResponse.json({ location: '/profile' });
      }),
    );
    arrive(`/provider-return/link/trello?state=S8#token=${TOKEN}`);
    await renderRoute('/provider-return/link/trello');
    expect(screen.queryByText(/Finishing your/)).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Nothing to finish' })).toBeNull();
    expect(await screen.findByText(/not found/i)).toBeInTheDocument();
    expect(calls).not.toHaveBeenCalled();
  });

  it('a signed-out visit goes to sign-in with the path and state but never the token', async () => {
    arrive(`/provider-return/connect/trello?state=S7#token=${TOKEN}`);
    const { router } = await renderRoute('/provider-return/connect/trello?state=S7#token=' + TOKEN, {
      scenario: scenarios.signedOut,
    });
    await waitFor(() => expect(router.state.location.pathname).toBe('/sign-in'));
    expect(JSON.stringify(router.state.location)).not.toContain(TOKEN);
    expect(String(router.state.location.search['redirect'])).toBe('/provider-return/connect/trello?state=S7');
  });
});

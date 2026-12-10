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
    expect(nextPath('https://app.example.com/o/acme/p/p1/desk/connections?connected=trello')).toBe(
      '/o/acme/p/p1/desk/connections?connected=trello',
    );
    expect(nextPath('https://evil.example.net/steal')).toBe('/steal');
  });
});

describe('provider return landing page', () => {
  it('shows nothing to finish, sends no request and scrubs the token from the address', async () => {
    const calls = vi.fn();
    server.use(
      http.post('*/api/connections/:provider/callback', () => {
        calls();
        return HttpResponse.json({ location: '/' });
      }),
    );
    const go = vi.spyOn(landing, 'go').mockImplementation(() => undefined);
    arrive(`/provider-return/connect/trello?state=S1#token=${TOKEN}`);
    await renderRoute('/provider-return/connect/trello');

    expect(await screen.findByRole('heading', { name: 'Nothing to finish' })).toBeInTheDocument();
    expect(calls).not.toHaveBeenCalled();
    expect(go).not.toHaveBeenCalled();
    expect(window.location.href).not.toContain(TOKEN);
    expect(window.location.search).toBe('');
    expect(window.location.hash).toBe('');
  });

  it('never shows the working state for a connect return', async () => {
    arrive(`/provider-return/connect/trello?state=S3#token=${TOKEN}`);
    await renderRoute('/provider-return/connect/trello');
    expect(await screen.findByRole('heading', { name: 'Nothing to finish' })).toBeInTheDocument();
    expect(screen.queryByText(/Finishing your connection/)).toBeNull();
  });

  it('offers the way back and does not show the failed state for a connect return', async () => {
    const go = vi.spyOn(landing, 'go').mockImplementation(() => undefined);
    arrive(`/provider-return/connect/trello?state=S4#token=${TOKEN}`);
    await renderRoute('/provider-return/connect/trello');
    expect(await screen.findByRole('heading', { name: 'Nothing to finish' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to Agent Desk' })).toHaveAttribute('href', '/');
    expect(screen.queryByRole('heading', { name: 'The connection was not finished' })).toBeNull();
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

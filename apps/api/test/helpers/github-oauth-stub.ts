import { vi } from 'vitest';

/**
 * GitHub's OAuth token endpoint and the two API calls the GitHub App connect makes, as a stub on the global fetch:
 * no network. The GitHub plugin takes `fetch` from the global when its runtime is first created, so install this
 * before the first request that reaches the plugin (and keep it installed for the whole file).
 */

export interface GithubOauthSeen {
  url: string;
  method: string;
  authorization: string | null;
  body: string | null;
}

export interface GithubOauthStub {
  /** Every call that reached GitHub, in order. */
  seen: GithubOauthSeen[];
  /** What the stub answers; change it between tests. */
  answer: { oauth: 'ok' | 'refused'; installations: { id: number; login: string }[] };
  /** The access token the stub hands out for a good code. */
  accessToken: string;
  install(): void;
  uninstall(): void;
  reset(next?: Partial<GithubOauthStub['answer']>): void;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

export function createGithubOauthStub(): GithubOauthStub {
  const realFetch = globalThis.fetch;
  const stub: GithubOauthStub = {
    seen: [],
    answer: { oauth: 'ok', installations: [{ id: 11, login: 'me' }] },
    accessToken: 'ghu_stub_access',
    install() {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: unknown, init?: RequestInit) => {
          const request = input instanceof Request ? input : undefined;
          const url = request?.url ?? (input instanceof URL ? input.href : String(input));
          const { host, pathname } = new URL(url);
          if (host !== 'github.com' && host !== 'api.github.com') return realFetch(input as Request, init);
          const headers = new Headers(init?.headers ?? request?.headers);
          stub.seen.push({
            url,
            method: init?.method ?? request?.method ?? 'GET',
            authorization: headers.get('authorization'),
            body: typeof init?.body === 'string' ? init.body : null,
          });
          if (host === 'github.com' && pathname === '/login/oauth/access_token') {
            if (stub.answer.oauth === 'refused') return json({ error: 'bad_verification_code' });
            return json({ access_token: stub.accessToken, token_type: 'bearer' });
          }
          if (pathname === '/user/installations') {
            return json({
              installations: stub.answer.installations.map((i) => ({
                id: i.id,
                account: { login: i.login, type: 'User', id: 100 },
              })),
            });
          }
          return json({ message: 'not stubbed' }, 404);
        }),
      );
    },
    uninstall() {
      vi.unstubAllGlobals();
    },
    reset(next = {}) {
      stub.seen = [];
      stub.answer = { oauth: 'ok', installations: [{ id: 11, login: 'me' }], ...next };
    },
  };
  return stub;
}

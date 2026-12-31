import { readFileSync, readdirSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PluginError,
  PodAccessSchema,
  isAnswerRoute,
  isTemplateEnv,
  podAccessTemplateIds,
  type PodAccess,
} from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { geminiPodAccess } from '../src/pod-access';
import {
  GOOGLE_CLIENT_ID_ENV,
  GOOGLE_CLIENT_SECRET_ENV,
  refreshSignIn,
  signInExpiresAt,
  signInPodAccess,
} from '../src/sign-in';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const EXPIRY = Date.UTC(2027, 0, 1);
const stored = (fields: Record<string, unknown> = {}) => ({
  access_token: 'fake-access',
  refresh_token: 'fake-refresh',
  token_type: 'Bearer',
  id_token: 'fake-id-token',
  expiry_date: EXPIRY,
  ...fields,
});
const file = (fields: Record<string, unknown> = {}) => JSON.stringify(stored(fields));
const FILE = file();
const NO_REFRESH_TOKEN = file({ refresh_token: undefined });
const BEARER = { kind: 'header', name: 'authorization', prefix: 'Bearer ' };

const access = (value = FILE): PodAccess => PodAccessSchema.parse(signInPodAccess(value));

function templateOf(a: PodAccess): string {
  const [entry] = a.env;
  if (!entry || !isTemplateEnv(entry)) throw new Error('expected a template');
  return entry.template;
}

describe('geminiPodAccess', () => {
  it('swaps the API key on the Gemini API host only, as a bare x-goog-api-key', () => {
    const a = PodAccessSchema.parse(geminiPodAccess({ type: 'api_key', value: 'fake-api-key' }));
    expect(a.credentials).toEqual([{ id: 'agent', value: 'fake-api-key' }]);
    expect(a.routes).toEqual([
      {
        credentialId: 'agent',
        hosts: ['generativelanguage.googleapis.com'],
        methods: [],
        paths: ['/**'],
        attach: { kind: 'header', name: 'x-goog-api-key' },
      },
    ]);
    expect(a.env).toEqual([{ name: 'GEMINI_API_KEY', credentialId: 'agent' }]);
  });

  it('swaps the Vertex AI key only on the three aiplatform hosts', () => {
    const a = PodAccessSchema.parse(geminiPodAccess({ type: 'oauth_token', value: 'fake-vertex-key' }));
    expect(a.routes).toEqual([
      {
        credentialId: 'agent',
        hosts: ['aiplatform.googleapis.com', 'aiplatform.us.rep.googleapis.com', 'aiplatform.eu.rep.googleapis.com'],
        methods: [],
        paths: ['/**'],
        attach: { kind: 'header', name: 'x-goog-api-key' },
      },
    ]);
    expect(a.env).toEqual([{ name: 'GOOGLE_API_KEY', credentialId: 'agent' }]);
  });

  it('serves a sign-in file through the sign-in pod access', () => {
    expect(geminiPodAccess({ type: 'auth_json', value: FILE })).toEqual(signInPodAccess(FILE));
    expect(geminiPodAccess({ type: 'auth_json', value: '{}' })).toBeNull();
  });
});

describe('Google sign-in file', () => {
  it('swaps the access token as Bearer on the Code Assist, token info and user info paths only', () => {
    const a = access();
    expect(a.credentials).toEqual([{ id: 'access', value: 'fake-access' }]);
    const swaps = a.routes.flatMap((r) => (isAnswerRoute(r) ? [] : [r]));
    expect(swaps.map((r) => [r.credentialId, r.hosts, r.methods, r.paths, r.attach])).toEqual([
      ['access', ['cloudcode-pa.googleapis.com'], [], ['/**'], BEARER],
      ['access', ['oauth2.googleapis.com'], [], ['/tokeninfo'], BEARER],
      ['access', ['www.googleapis.com'], [], ['/oauth2/v2/userinfo'], BEARER],
    ]);
  });

  it("answers the pod's own token request itself, with the placeholder", () => {
    const [answer, ...others] = access().routes.filter(isAnswerRoute);
    expect(others).toEqual([]);
    expect(answer).toMatchObject({ hosts: ['oauth2.googleapis.com'], methods: ['POST'], paths: ['/token'] });
    expect(podAccessTemplateIds(answer?.answer.body ?? '')).toEqual(['access']);
    expect(answer?.answer.body).not.toContain('fake-');
  });

  it('the pod file holds a placeholder, a dummy refresh token, a far expiry and no id token', () => {
    const a = access();
    expect(a.env.map((e) => e.name)).toEqual(['AGENT_CREDENTIAL_FILE']);
    const pod = JSON.parse(templateOf(a)) as Record<string, unknown>;
    expect(pod.access_token).toBe('{{placeholder:access}}');
    expect(pod.refresh_token).toBe('agentdesk-no-refresh-token');
    expect(pod.expiry_date).toBeGreaterThan(Date.UTC(2090, 0, 1));
    expect(pod).not.toHaveProperty('id_token');
    expect(JSON.stringify([a.routes, a.env])).not.toMatch(/fake-(access|refresh|id-token)/);
  });

  it('accepts a pretty-printed file, and one without an expiry date', () => {
    expect(access(JSON.stringify(stored(), null, 2)).credentials).toEqual([{ id: 'access', value: 'fake-access' }]);
    expect(signInPodAccess(file({ expiry_date: undefined }))).not.toBeNull();
  });

  it.each(['not a sign-in file', '{}', NO_REFRESH_TOKEN, '[]', 'null', file({ access_token: '' })])(
    'declares nothing for an unusable file',
    (value) => {
      expect(signInPodAccess(value)).toBeNull();
    },
  );

  it('reads the expiry from expiry_date, in milliseconds', () => {
    expect(signInExpiresAt(FILE)).toBe('2027-01-01T00:00:00.000Z');
  });

  it.each([file({ expiry_date: undefined }), file({ expiry_date: 'soon' }), file({ expiry_date: 1e20 }), 'nope'])(
    'knows no expiry when expiry_date is missing or unusable',
    (value) => {
      expect(signInExpiresAt(value)).toBeNull();
    },
  );
});

const NOW = new Date('2027-01-01T00:00:00.000Z');
const ID = 'fake-client-id';
const SECRET = 'fake-client-secret';

/** A recorded Google token endpoint that also keeps what was sent. */
function google(exchange: Partial<RecordedExchange> = {}) {
  const transport = recordedTransport([{ method: 'POST', url: TOKEN_URL, status: 200, ...exchange }]);
  const sent: RequestInit[] = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    sent.push(init ?? {});
    return transport.fetch(input, init);
  };
  return { fetch, sent, unmatched: transport.unmatched };
}

/** The `PluginDeps.config` of a deployment that names the app. */
const APP: Record<string, unknown> = { [GOOGLE_CLIENT_ID_ENV]: ID, [GOOGLE_CLIENT_SECRET_ENV]: SECRET };

const renew = (fetch: typeof globalThis.fetch, value = FILE, warn = vi.fn(), config = APP) =>
  refreshSignIn(value, { config, fetch, now: () => NOW, log: { warn } });

async function failureOf(run: Promise<unknown>): Promise<unknown> {
  try {
    await run;
  } catch (e) {
    return e;
  }
  throw new Error('expected a failure');
}

function expectClean(error: unknown, code: string): void {
  expect(error).toBeInstanceOf(PluginError);
  expect(error).toMatchObject({ code });
  const shown = `${String(error)} ${JSON.stringify(error)} ${error instanceof Error ? error.stack : ''}`;
  expect(shown).not.toMatch(/fake-(access|refresh|id-token|client-secret)/);
}

describe('Google sign-in renewal', () => {
  it('posts the configured app and the stored refresh token as form fields', async () => {
    const t = google({ body: { access_token: 'fake-access-2', expires_in: 3600 } });
    await renew(t.fetch);
    expect(t.unmatched()).toEqual([]);
    const [init] = t.sent;
    expect(new Headers(init?.headers).get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({
      client_id: ID,
      client_secret: SECRET,
      grant_type: 'refresh_token',
      refresh_token: 'fake-refresh',
    });
  });

  it('keeps the stored refresh token and dates the new token from now', async () => {
    const t = google({ body: { access_token: 'fake-access-2', expires_in: 3600 } });
    const next = await renew(t.fetch);
    expect(next.expiresAt).toBe('2027-01-01T01:00:00.000Z');
    expect(JSON.parse(next.value)).toEqual(
      stored({ access_token: 'fake-access-2', expiry_date: NOW.getTime() + 3_600_000 }),
    );
  });

  it('stores a new refresh token when Google sends one', async () => {
    const t = google({ body: { access_token: 'fake-access-2', refresh_token: 'fake-refresh-2', expires_in: 60 } });
    expect(JSON.parse((await renew(t.fetch)).value)).toMatchObject({ refresh_token: 'fake-refresh-2' });
  });

  it('asks for a new sign-in on invalid_grant', async () => {
    const t = google({ status: 400, body: { error: 'invalid_grant', error_description: 'fake-refresh' } });
    expectClean(await failureOf(renew(t.fetch)), 'reauth');
  });

  it('asks for a new sign-in for a file it cannot use, without a call', async () => {
    const t = google();
    expectClean(await failureOf(renew(t.fetch, NO_REFRESH_TOKEN)), 'reauth');
    expect(t.sent).toEqual([]);
  });

  it.each([
    { status: 500, body: 'fake-refresh' },
    { status: 401, body: { error: 'invalid_client' } },
    { status: 200, body: 'not json' },
    { status: 200, body: { access_token: 'fake-access-2' } },
    { status: 200, body: { access_token: 'fake-access-2', expires_in: 1e20 } },
  ])('stays retryable for a $status answer that renews nothing', async (answer) => {
    expectClean(await failureOf(renew(google(answer).fetch)), 'unavailable');
  });

  it('stays retryable when the network fails', async () => {
    const fetch = () => Promise.reject(new Error('fake-refresh could not be sent'));
    expectClean(await failureOf(renew(fetch)), 'unavailable');
  });
});

describe('Google app credentials', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    [undefined, undefined],
    [ID, undefined],
    [undefined, SECRET],
    [ID, ''],
  ])('makes no call and names the variables when the app is not configured (%s, %s)', async (id, secret) => {
    const t = google({ body: { access_token: 'fake-access-2', expires_in: 3600 } });
    const warn = vi.fn();
    const config = { [GOOGLE_CLIENT_ID_ENV]: id, [GOOGLE_CLIENT_SECRET_ENV]: secret };
    expectClean(await failureOf(renew(t.fetch, FILE, warn, config)), 'unavailable');
    expect(t.sent).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      { variables: `${GOOGLE_CLIENT_ID_ENV}, ${GOOGLE_CLIENT_SECRET_ENV}` },
      'Google sign-in renewal is not configured',
    );
  });

  it('takes the app from the deployment config only, never from the environment', async () => {
    vi.stubEnv(GOOGLE_CLIENT_ID_ENV, ID);
    vi.stubEnv(GOOGLE_CLIENT_SECRET_ENV, SECRET);
    const t = google({ body: { access_token: 'fake-access-2', expires_in: 3600 } });
    expectClean(await failureOf(renew(t.fetch, FILE, vi.fn(), {})), 'unavailable');
    expect(t.sent).toEqual([]);
  });

  it('keeps the app out of everything the pod gets', () => {
    const shown = JSON.stringify(access());
    expect(shown).not.toContain(ID);
    expect(shown).not.toContain(SECRET);
  });

  it('holds no Google app id or secret in the source', () => {
    const folder = new URL('../src/', import.meta.url);
    const source = readdirSync(folder)
      .map((name) => readFileSync(new URL(name, folder), 'utf8'))
      .join('\n');
    expect(source).not.toMatch(/GOCSPX-[\w-]{10,}/);
    expect(source).not.toMatch(/[\w-]+\.apps\.googleusercontent\.com/);
  });
});

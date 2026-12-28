import { createPrivateKey } from 'node:crypto';
import { z } from 'zod';
import {
  PluginError,
  type CompletedConnection,
  type ConnectAccount,
  type ConnectionContext,
  type ConnectPart,
} from '@agentdesk/plugin-sdk';
import { normalizePem, splitRepoPath, type GithubClient } from './client';

const APP_ID = /^[0-9]+$/;
const AppInfo = z.object({ id: z.number().int(), slug: z.string().min(1) });
const AppInstallations = z.array(
  z.object({ id: z.number().int(), account: z.object({ login: z.string().min(1) }).nullish() }),
);
/** Requests that wait for an organization owner: a member asked for the install and may not do it alone. */
const InstallationRequests = z.array(z.object({ id: z.number().int() }));
const InstallationInfo = z.object({
  app_id: z.number().int().optional(),
  account: z
    .object({ id: z.number().int().optional(), login: z.string().min(1), type: z.string().optional() })
    .nullable(),
});

/** What the person typed for the project's App. The key is held only to sign and to be stored in the credential. */
interface AppSetup {
  appId: string;
  slug: string;
  privateKey: string;
  clientId?: string;
  clientSecret?: string;
}

/** The user authorization page: it always sends the browser back to `redirectUri`, with a code or an error. */
function authorizeUrl(clientId: string, redirectUri: string, state: string): string {
  const url = new URL('https://github.com/login/oauth/authorize');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('state', state);
  return url.toString();
}

/** A setup value to fix: the error names the field and never carries the value. */
const invalid = (field: string): PluginError => new PluginError('conflict', { reason: 'setup_field_invalid', field });

function readSetup(raw: Record<string, string> | undefined): AppSetup {
  const get = (key: string): string => raw?.[key]?.trim() ?? '';
  const appId = get('appId');
  if (!APP_ID.test(appId)) throw invalid('appId');
  const slug = get('slug');
  if (!slug) throw invalid('slug');
  const privateKey = normalizePem(raw?.privateKey ?? '');
  try {
    createPrivateKey(privateKey);
  } catch {
    throw invalid('privateKey');
  }
  return {
    appId,
    slug,
    privateKey,
    ...(get('clientId') ? { clientId: get('clientId') } : {}),
    ...(get('clientSecret') ? { clientSecret: get('clientSecret') } : {}),
  };
}

const UserInstallations = z.object({
  installations: z.array(
    z.object({
      id: z.number().int(),
      account: z.object({ login: z.string().min(1), type: z.string().optional() }).nullable(),
    }),
  ),
});

const RepoHooks = z.array(z.object({ config: z.object({ url: z.string().optional() }).optional() }));
/** Hooks need repository admin; a token or person connection registers one on each repository a project side saves as Webhook. */
const DIGITS = /^[1-9]\d{0,17}$/;

function manageUrl(login: string, type: string | undefined, id: string): string {
  return type === 'Organization'
    ? `https://github.com/organizations/${login}/settings/installations/${id}`
    : `https://github.com/settings/installations/${id}`;
}

export function createConnectPart(client: GithubClient): ConnectPart {
  const both = { code: true, board: true };

  /**
   * The callback of the project's own App. The installation is read with the App's own JWT, so an installation of any
   * other App is refused. With a client id and secret in the setup, the callback also runs its user authorization: the
   * code is exchanged, the user's token proves which installations they can see, and is dropped. It is never a sign-in
   * token, and nothing of it is stored (BR-38). `account` is the installation chosen from `lookupApp`, for a connect
   * GitHub sent nobody back from; the App's own JWT and the user authorization check it the same way.
   */
  async function completeApp(
    params: Record<string, string> | undefined,
    setup: Record<string, string> | undefined,
    redirectUri: string,
    account: string | undefined,
  ): Promise<CompletedConnection> {
    const given = params?.installation_id ?? account;
    if (given !== undefined && !DIGITS.test(given)) throw new PluginError('reauth');
    let s: AppSetup;
    try {
      s = readSetup(setup);
    } catch {
      throw new PluginError('reauth');
    }
    // GitHub's answer when a member asked and an owner of the organization has to install the App.
    if (!given && params?.setup_action === 'request') throw new PluginError('conflict', { reason: 'approval_pending' });
    let installationId = given;
    if (s.clientId && s.clientSecret) {
      // A stored client id means the user authorization must run: a callback without a code cannot prove it.
      const code = params?.code;
      if (!code) {
        // The Setup URL brings an installation and no code: the authorization has not run yet. A person who declined it
        // comes back with `error`, which is a refusal.
        if (given && !params?.error) throw new PluginError('conflict', { reason: 'confirmation_required' });
        throw new PluginError('reauth');
      }
      const tokens = await client.oauthExchange({
        clientId: s.clientId,
        clientSecret: s.clientSecret,
        code,
        redirectUri,
      });
      const seen = await client.request({ kind: 'bearer', token: tokens.accessToken }, 'GET', '/user/installations', {
        query: { per_page: 100 },
      });
      const visible = client.parse(UserInstallations, seen.data).installations;
      // A return from the authorization of an already installed App names no installation: it must be unambiguous.
      const found = given ? visible.find((i) => String(i.id) === given) : visible.length === 1 ? visible[0] : undefined;
      if (!found?.account) throw new PluginError('reauth');
      installationId = String(found.id);
    }
    if (!installationId) throw new PluginError('reauth');
    let res;
    try {
      res = await client.request(
        { kind: 'app', appId: s.appId, privateKey: s.privateKey },
        'GET',
        `/app/installations/${installationId}`,
      );
    } catch (e) {
      // Not an installation of this App: the person has to start again.
      if (e instanceof PluginError && e.code === 'not_found') throw new PluginError('reauth', { upstreamStatus: 404 });
      throw e;
    }
    const installation = client.parse(InstallationInfo, res.data);
    if (!installation.account) throw new PluginError('reauth');
    if (installation.app_id !== undefined && String(installation.app_id) !== s.appId) throw new PluginError('reauth');
    return {
      externalId: installationId,
      accountName: installation.account.login,
      capabilities: both,
      // The account's numeric id never changes when the login is renamed: a reconnect with another installation matches on it.
      config: {
        appId: s.appId,
        slug: s.slug,
        ...(installation.account.id === undefined ? {} : { accountId: String(installation.account.id) }),
      },
      credential: {
        privateKey: s.privateKey,
        ...(s.clientId ? { clientId: s.clientId } : {}),
        ...(s.clientSecret ? { clientSecret: s.clientSecret } : {}),
      },
      actingAs: null,
      manageUrl: manageUrl(installation.account.login, installation.account.type, installationId),
      displayValues: [
        { label: 'App ID', value: s.appId },
        { label: 'App slug', value: s.slug },
        { label: 'Private key', value: 'set' },
      ],
    };
  }

  /**
   * Checks the project's App before the redirect: the key signs for the App id, and the slug is the App's own.
   *
   * GitHub calls back after a new install only, and only when the App has a Setup URL, which is optional and not ours to
   * set: without one the person is left on GitHub. So every start asks the host to look the installation up (`lookup`).
   * With exactly one installation the URL is the callback, directly or through the user authorization when the setup has
   * a client id and secret.
   */
  async function startApp(
    state: string,
    setup: Record<string, string> | undefined,
    redirectUri: string,
  ): Promise<{ url: string; lookup: true }> {
    if (!setup) throw new PluginError('unavailable');
    const s = readSetup(setup);
    const auth = { kind: 'app', appId: s.appId, privateKey: s.privateKey } as const;
    let res;
    try {
      res = await client.request(auth, 'GET', '/app');
    } catch (e) {
      if (e instanceof PluginError && e.code === 'reauth') throw invalid('privateKey');
      throw e;
    }
    const app = client.parse(AppInfo, res.data);
    if (String(app.id) !== s.appId) throw invalid('appId');
    if (app.slug.toLowerCase() !== s.slug.toLowerCase()) throw invalid('slug');

    const listed = await client.request(auth, 'GET', '/app/installations', { query: { per_page: 2 } });
    const [installed, another] = client.parse(AppInstallations, listed.data);
    let url: URL;
    if (!installed || another) {
      url = new URL(`https://github.com/apps/${encodeURIComponent(app.slug)}/installations/new`);
    } else if (s.clientId && s.clientSecret) {
      return { url: authorizeUrl(s.clientId, redirectUri, state), lookup: true };
    } else {
      url = new URL(redirectUri);
      url.searchParams.set('installation_id', String(installed.id));
    }
    url.searchParams.set('state', state);
    return { url: url.toString(), lookup: true };
  }

  /** The App's installations, read with its own key. An empty list may be a request an owner has not answered yet. */
  async function lookupApp(setup: Record<string, string>): Promise<{ accounts: ConnectAccount[]; approval?: boolean }> {
    const s = readSetup(setup);
    const auth = { kind: 'app', appId: s.appId, privateKey: s.privateKey } as const;
    const listed = await client.request(auth, 'GET', '/app/installations', { query: { per_page: 100 } });
    const accounts = client
      .parse(AppInstallations, listed.data)
      .map((i) => ({ id: String(i.id), name: i.account?.login ?? String(i.id) }));
    if (accounts.length > 0) return { accounts };
    try {
      const asked = await client.request(auth, 'GET', '/app/installation-requests', { query: { per_page: 1 } });
      return { accounts, approval: client.parse(InstallationRequests, asked.data).length > 0 };
    } catch {
      // Only a hint for the person: without it they see the plain waiting text.
      return { accounts };
    }
  }

  /** With a client id and secret in the setup the user authorization must run before an installation is used. */
  function confirmApp(i: {
    state: string;
    redirectUri: string;
    setup: Record<string, string>;
    account?: string;
    params?: Record<string, string>;
  }): { url: string; account: string } | null {
    const s = readSetup(i.setup);
    if (!s.clientId || !s.clientSecret) return null;
    const account = i.account ?? i.params?.installation_id;
    if (account === undefined || !DIGITS.test(account)) throw new PluginError('reauth');
    return { url: authorizeUrl(s.clientId, i.redirectUri, i.state), account };
  }

  async function completeToken(fields: Record<string, string> | undefined): Promise<CompletedConnection> {
    const token = fields?.token?.trim();
    if (!token) throw new PluginError('reauth');
    const user = await client.currentUser(token);
    return {
      externalId: String(user.id),
      accountName: user.login,
      capabilities: both,
      config: {},
      credential: { token },
      actingAs: null,
      manageUrl: 'https://github.com/settings/tokens',
    };
  }

  async function checkConnection(ctx: ConnectionContext): Promise<'ok' | 'reauth' | 'unavailable'> {
    try {
      const auth = client.authOf(ctx);
      if (auth.kind === 'bearer') await client.request(auth, 'GET', '/user');
      else await client.request(auth, 'GET', '/installation/repositories', { query: { per_page: 1 } });
      return 'ok';
    } catch (e) {
      return e instanceof PluginError && e.code === 'reauth' ? 'reauth' : 'unavailable';
    }
  }

  return {
    startConnect({ methodId, state, setup, redirectUri }) {
      if (methodId === 'app') return startApp(state, setup, redirectUri);
      return Promise.reject(new PluginError('not_found'));
    },

    lookupConnect({ methodId, setup }) {
      if (methodId === 'app') return lookupApp(setup);
      return Promise.reject(new PluginError('not_found'));
    },

    confirmConnect({ methodId, ...i }) {
      // Inside `then`, so that a bad value rejects instead of throwing.
      if (methodId === 'app') return Promise.resolve().then(() => confirmApp(i));
      return Promise.reject(new PluginError('not_found'));
    },

    completeConnect({ methodId, params, fields, setup, redirectUri, account }) {
      if (methodId === 'app') return completeApp(params, setup, redirectUri, account);
      if (methodId === 'token') return completeToken(fields);
      return Promise.reject(new PluginError('not_found'));
    },

    checkConnection,

    /** `app` is no stored token and a working installation; `token` is a stored token and a working user lookup. */
    async confirmMethod(ctx, methodId) {
      if (methodId !== 'app' && methodId !== 'token') return false;
      if (Boolean(ctx.credential.token) !== (methodId === 'token')) return false;
      const state = await checkConnection(ctx);
      // An outage is not an answer: throw, do not return false.
      if (state === 'unavailable') throw new PluginError('unavailable');
      return state === 'ok';
    },

    /**
     * One `issue_comment` hook, signed with the secret, on the one repository named by `path`. A repository that already
     * has a hook for this URL is left alone: the URL names the connection and a reconnect keeps its secret. A credential
     * without admin rights on the repository is refused with 403 or 404: that is a skip, not a failure.
     */
    async registerWebhookTarget(ctx, { url, secret, path }) {
      const { owner, repo } = splitRepoPath(path);
      const auth = client.authOf(ctx);
      const hooksPath = `/repos/${owner}/${repo}/hooks`;
      const skipped = { status: 'skipped', reason: 'no_permission', scope: 'target' } as const;
      try {
        const hooks = client.parse(
          RepoHooks,
          (await client.request(auth, 'GET', hooksPath, { query: { per_page: 100 } })).data,
        );
        if (!hooks.some((h) => h.config?.url === url)) {
          await client.request(auth, 'POST', hooksPath, {
            body: {
              name: 'web',
              active: true,
              events: ['issue_comment'],
              config: { url, content_type: 'json', secret, insecure_ssl: '0' },
            },
          });
        }
        return { status: 'registered', scope: 'target' };
      } catch (e) {
        if (
          e instanceof PluginError &&
          (e.upstreamStatus === 403 || e.upstreamStatus === 404) &&
          e.code !== 'rate_limited'
        ) {
          return skipped;
        }
        throw e;
      }
    },
  };
}

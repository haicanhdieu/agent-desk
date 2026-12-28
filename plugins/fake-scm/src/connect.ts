import { PluginError, type CompletedConnection, type ConnectPart, type PluginDeps } from '@agentdesk/plugin-sdk';
import { z } from 'zod';
import { sha1, type FakeStore } from './store';

const REDIRECT_METHODS = new Set(['app']);
/**
 * An `appId` that starts with these digits stands for an App the provider never sends the browser back from: its page
 * records the install and stops there, so only `lookupConnect` can find it. `97` also asks the person to confirm on the
 * provider before an account is used, and `96` needs an owner to approve the install.
 */
const NO_RETURN_APP = /^9[679][0-9]+$/;
const CONFIRM_APP = /^97[0-9]+$/;
export const APPROVAL_APP = /^96[0-9]+$/;
/** What the authorize page sends back once the person confirmed. */
export const FAKE_CONFIRM_CODE = 'fake-confirm-code';
const ACCOUNT = /^[1-9]\d{0,5}$/;

/** The fake account number a dev callback carries: 1 when absent, `unavailable` when it is not a small number. */
export function accountNumber(raw: string | undefined): number {
  if (raw === undefined || raw === '') return 1;
  if (!ACCOUNT.test(raw)) throw new PluginError('unavailable');
  return Number(raw);
}

const KeyForm = z.object({
  site: z.url(),
  email: z.string().min(1),
  apiKey: z.string().min(1),
  apiSecret: z.string().min(1),
});

/**
 * `fake-board` keys that stand for a refusal. `refuse` (no answer) is kept: it is unavailable. `refuse-key` and
 * `refuse-token` name the `apiKey` and `apiSecret` fields (the board has no separate token, so the secret stands in
 * for the second value); `refuse-unknown` is a refusal that cannot say which value.
 */
const BOARD_REFUSALS: Record<string, () => PluginError> = {
  'refuse-key': () => new PluginError('conflict', { reason: 'setup_field_invalid', field: 'apiKey' }),
  'refuse-token': () => new PluginError('conflict', { reason: 'setup_field_invalid', field: 'apiSecret' }),
  'refuse-unknown': () => new PluginError('reauth'),
};

/** A connection is as good as its revoke marker in the store (the dev controls flip it). */
function checkConnection(store: FakeStore): ConnectPart['checkConnection'] {
  return async (ctx) => ((await store.isRevoked(ctx.externalId)) ? 'reauth' : 'ok');
}

/** Connect part of `fake`: install as an app, paste a token, or connect as a person. */
export function createConnectPart(store: FakeStore, deps: Pick<PluginDeps, 'publicOrigin' | 'now'>): ConnectPart {
  return {
    startConnect({ methodId, state, redirectUri, setup }) {
      if (!REDIRECT_METHODS.has(methodId)) return Promise.reject(new PluginError('unavailable'));
      if (setup?.appId !== undefined && !/^[0-9]+$/.test(setup.appId)) {
        return Promise.reject(new PluginError('conflict', { reason: 'setup_field_invalid', field: 'appId' }));
      }
      if (setup?.appId !== undefined && NO_RETURN_APP.test(setup.appId)) {
        const q = new URLSearchParams({ app: setup.appId, state });
        return Promise.resolve({ url: `${deps.publicOrigin}/dev/fake/install?${q.toString()}`, lookup: true });
      }
      const q = new URLSearchParams({ kind: 'connect', state, account: '1', redirect_uri: redirectUri });
      return Promise.resolve({ url: `${deps.publicOrigin}/dev/fake/authorize?${q.toString()}` });
    },
    async lookupConnect({ setup }) {
      const installs = await store.appInstalls(setup.appId ?? '');
      const accounts = installs.map((n) => ({ id: String(n), name: `Fake account ${n}` }));
      if (accounts.length > 0) return { accounts };
      return { accounts, approval: (await store.appRequests(setup.appId ?? '')).length > 0 };
    },
    confirmConnect({ state, redirectUri, setup, account, params }) {
      if (!CONFIRM_APP.test(setup.appId ?? '')) return Promise.resolve(null);
      const chosen = account ?? params?.account;
      if (chosen === undefined || !ACCOUNT.test(chosen)) return Promise.reject(new PluginError('reauth'));
      const q = new URLSearchParams({
        kind: 'connect',
        state,
        account: chosen,
        redirect_uri: redirectUri,
        confirm: '1',
      });
      return Promise.resolve({ url: `${deps.publicOrigin}/dev/fake/authorize?${q.toString()}`, account: chosen });
    },
    completeConnect({ methodId, params, fields, setup, account }): Promise<CompletedConnection> {
      const base = { capabilities: { code: true, board: true }, config: {}, manageUrl: null };
      if (methodId === 'token') {
        const token = fields?.token;
        if (!token) return Promise.reject(new PluginError('unavailable'));
        return Promise.resolve({
          ...base,
          externalId: `fake-token-${sha1(token).slice(0, 8)}`,
          accountName: 'Fake token',
          credential: { token },
          actingAs: null,
        });
      }
      if (!REDIRECT_METHODS.has(methodId)) return Promise.reject(new PluginError('unavailable'));
      // The return of a member who may only ask for the install.
      if (params?.setup_action === 'request' && params.account === undefined) {
        return Promise.reject(new PluginError('conflict', { reason: 'approval_pending' }));
      }
      if (CONFIRM_APP.test(setup?.appId ?? '') && params?.code !== FAKE_CONFIRM_CODE) {
        return Promise.reject(new PluginError('conflict', { reason: 'confirmation_required' }));
      }
      let n: number;
      try {
        n = accountNumber(params?.account ?? account);
      } catch (e) {
        return Promise.reject(e instanceof Error ? e : new PluginError('unavailable'));
      }
      const appId = setup?.appId;
      return Promise.resolve({
        ...base,
        externalId: `fake-${n}`,
        accountName: `Fake account ${n}`,
        credential: {
          token: `fake-secret-${methodId}${n}`,
          ...(appId === undefined ? {} : { identity: `app-${appId}` }),
        },
        actingAs: null,
        ...(appId === undefined ? {} : { config: { appId }, displayValues: [{ label: 'App ID', value: appId }] }),
      });
    },
    checkConnection: checkConnection(store),
    /** `app` when the credential is the one `completeConnect` gives account `fake-N`; `token` when the id is the hash of the stored token. */
    confirmMethod(ctx, methodId) {
      const token = ctx.credential.token;
      if (!token) return Promise.resolve(false);
      if (methodId === 'app')
        return Promise.resolve(token === `fake-secret-app${ctx.externalId.replace(/^fake-/, '')}`);
      if (methodId === 'token') return Promise.resolve(ctx.externalId === `fake-token-${sha1(token).slice(0, 8)}`);
      return Promise.resolve(false);
    },
    /** Does what the scripted outcome for the connection and path says (default: records one hook). */
    registerWebhookTarget: scriptedRegisterWebhookTarget(store, deps),
  };
}

function scriptedRegisterWebhookTarget(
  store: FakeStore,
  deps: Pick<PluginDeps, 'now'>,
): NonNullable<ConnectPart['registerWebhookTarget']> {
  return async (ctx, { url, path }) => {
    const outcome = await store.webhookOutcome(ctx.externalId, path);
    switch (outcome.kind) {
      case 'registered':
        await store.recordHook({ externalId: ctx.externalId, path, url });
        return { status: 'registered', scope: 'target' };
      case 'failed':
        throw new PluginError(outcome.code);
      case 'rate_limited':
        throw new PluginError('rate_limited', {
          retryAfter: new Date(deps.now().getTime() + outcome.seconds * 1000).toISOString(),
        });
      case 'skipped':
        return { status: 'skipped', reason: outcome.reason, scope: outcome.scope };
    }
  };
}

/** Connect part of `fake-board`: one form (`site`, `email`, `apiKey`); an `apiKey` of `refuse` is refused. */
export function createBoardConnectPart(store: FakeStore, deps: Pick<PluginDeps, 'now'>): ConnectPart {
  return {
    startConnect: () => Promise.reject(new PluginError('unavailable')),
    completeConnect({ methodId, fields }): Promise<CompletedConnection> {
      const form = methodId === 'key' ? KeyForm.safeParse(fields) : null;
      if (!form?.success || form.data.apiKey === 'refuse') return Promise.reject(new PluginError('unavailable'));
      const { site, email, apiKey, apiSecret } = form.data;
      const refusal = BOARD_REFUSALS[apiKey];
      if (refusal) return Promise.reject(refusal());
      return Promise.resolve({
        externalId: `fake-board-${sha1(`${site}\n${email}`).slice(0, 8)}`,
        accountName: email,
        capabilities: { code: false, board: true },
        config: { site },
        credential: { apiKey },
        actingAs: null,
        manageUrl: site,
        webhookSecret: apiSecret,
      });
    },
    checkConnection: checkConnection(store),
    registerWebhookTarget: scriptedRegisterWebhookTarget(store, deps),
  };
}

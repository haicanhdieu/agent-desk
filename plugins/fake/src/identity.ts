import { PluginError, type IdentityPart, type PluginDeps } from '@agentdesk/plugin-sdk';

const ACCOUNT = /^[1-9]\d{0,5}$/;

/** The fake account number a dev callback carries: 1 when absent, `unavailable` when it is not a small number. */
export function accountNumber(raw: string | undefined): number {
  if (raw === undefined || raw === '') return 1;
  if (!ACCOUNT.test(raw)) throw new PluginError('unavailable');
  return Number(raw);
}

/**
 * Identity for a fake provider: the link goes through the dev authorize page, which hands out account `n` (one
 * Agent Desk user may link several), and the callback carries `account=<n>`.
 */
export function createIdentityPart(providerId: string, deps: Pick<PluginDeps, 'publicOrigin'>): IdentityPart {
  return {
    startLink({ state, redirectUri, selectAccount }) {
      const q = new URLSearchParams({ kind: 'link', provider: providerId, state, redirect_uri: redirectUri });
      if (selectAccount) q.set('select_account', '1');
      return Promise.resolve({ url: `${deps.publicOrigin}/dev/fake/authorize?${q.toString()}` });
    },
    // async: a bad account number is a rejected promise, never a synchronous throw
    async completeLink({ params }) {
      const n = accountNumber(params.account);
      return { externalId: `${providerId}-acct-${n}`, login: `e2e-${n}` };
    },
  };
}

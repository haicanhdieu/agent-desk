/**
 * Keeps an agent's sign-in alive while a run uses it (ADR 0107). The broker holds the access token in the run's grant;
 * this refreshes the stored sign-in near expiry and swaps the grant's value, so the pod's placeholder never changes.
 * The vendor's calls are the agent runtime's; no provider is named here. No value goes into a log line or an error.
 */
import {
  ProviderReauthRequiredError,
  credentialSecretData,
  credentialSecretName,
  grantSecretName,
  parseCredentialSecret,
  parsePodAccess,
  translatePluginError,
  type Clock,
  type GrantReader,
  type GrantWriter,
  type SecretStore,
  type createAgentRegistry,
} from '@agentdesk/core';
import { ApplicationFailure } from '@temporalio/common';
import { nextRefreshDelaySeconds, type TokenRefreshPlan } from '../workflows/token-refresh';

type AgentPackage = NonNullable<ReturnType<ReturnType<typeof createAgentRegistry>['get']>>;
export type SignInRuntime = Pick<ReturnType<AgentPackage['create']>, 'podAccess' | 'signInExpiresAt' | 'refreshSignIn'>;

/** A token with less than this left is refreshed. */
export const SIGN_IN_REFRESH_WINDOW_SECONDS = 1800;

export interface AgentSignInRefreshDeps {
  secrets: Pick<SecretStore, 'getVersioned' | 'replaceIfVersion'>;
  grants: Pick<GrantWriter, 'write'>;
  grantReader: Pick<GrantReader, 'readFresh'>;
  clock: Clock;
  warn: (message: string, meta: Record<string, unknown>) => void;
  /** One holder per key, across worker processes. */
  lock: <T>(key: string, fn: () => Promise<T>) => Promise<T>;
}

type CredentialType = NonNullable<ReturnType<typeof parseCredentialSecret>>['type'];

export interface AgentSignIn {
  orgId: string;
  agentId: string;
  /** The agent's API address as the run has it. */
  baseUrl: string | null;
}

interface Stored {
  type: CredentialType;
  value: string;
  expiresAt: string | null;
}

/** The plan for the next refresh; empty when the expiry is unknown. */
export function signInPlan(expiresAt: string | null, clock: Clock): TokenRefreshPlan {
  if (expiresAt === null) return {};
  return { nextRefreshSeconds: nextRefreshDelaySeconds(new Date(expiresAt), clock.now()) };
}

/** The stored sign-in, refreshed first when it is near expiry. Null when the agent has none. */
export async function freshSignIn(
  d: Pick<AgentSignInRefreshDeps, 'secrets' | 'clock' | 'warn' | 'lock'>,
  signIn: AgentSignIn,
  runtime: SignInRuntime,
  agentPlugin: string,
): Promise<Stored | null> {
  const name = credentialSecretName(signIn.orgId, signIn.agentId);
  const read = async () => {
    const versioned = await d.secrets.getVersioned(name);
    const secret = parseCredentialSecret(versioned?.data ?? null);
    return versioned && secret ? { secret, version: versioned.version } : null;
  };
  const { signInExpiresAt, refreshSignIn } = runtime;
  if (!signInExpiresAt || !refreshSignIn) return null;
  const near = (expiresAt: string | null): boolean =>
    expiresAt !== null &&
    new Date(expiresAt).getTime() - d.clock.now().getTime() < SIGN_IN_REFRESH_WINDOW_SECONDS * 1000;
  const seen = await read();
  if (!seen) return null;
  const { type, value } = seen.secret;
  const expiresAt = signInExpiresAt({ type, value });
  if (!near(expiresAt)) return { type, value, expiresAt };
  // A refresh token is spent once: the others wait here and then read what the first one stored.
  return d.lock(`signin-refresh:${name}`, async () => {
    const current = await read();
    if (!current) return null;
    const { type, value, baseUrl } = current.secret;
    const expiresAt = signInExpiresAt({ type, value });
    if (!near(expiresAt)) return { type, value, expiresAt };
    let next: { value: string; expiresAt: string | null };
    try {
      next = await refreshSignIn({ type, value });
    } catch (err) {
      if (translatePluginError(err) instanceof ProviderReauthRequiredError) {
        d.warn("an agent's sign-in needs to be set again", { agentPlugin });
        throw ApplicationFailure.nonRetryable(`the ${agentPlugin} sign-in needs to be set again`, 'AgentSignInReauth');
      }
      // A plugin's message may quote what it sent: only the kind of failure goes on.
      throw ApplicationFailure.retryable('the agent sign-in refresh failed', 'AgentSignInRefresh');
    }
    const data = credentialSecretData(type, next.value, baseUrl);
    if ((await d.secrets.replaceIfVersion(name, data, current.version)) === 'replaced') return { type, ...next };
    // Another run refreshed first, or the person set a new file: theirs is the one to use.
    const winner = await read();
    if (!winner) return null;
    const { secret } = winner;
    return { type: secret.type, value: secret.value, expiresAt: signInExpiresAt(secret) };
  });
}

/** Refreshes the sign-in when it is near expiry and puts the stored access token into the run's grant. */
export async function refreshAgentSignInFile(
  d: AgentSignInRefreshDeps,
  run: AgentSignIn & { runId: string },
  runtime: SignInRuntime,
  agentPlugin: string,
): Promise<TokenRefreshPlan> {
  const signIn = await freshSignIn(d, run, runtime, agentPlugin);
  // An agent switched to another kind of credential meanwhile has nothing for this run's sign-in.
  if (signIn?.type !== 'auth_json') return {};
  // Another refresh writes the same grant: read and write it under one lock, so neither undoes the other.
  await d.lock(`grant:${run.runId}`, async () => {
    const grant = await d.grantReader.readFresh(grantSecretName(run.orgId, 'run', run.runId));
    if (grant) {
      const credential = { type: signIn.type, value: signIn.value };
      const access = parsePodAccess(runtime.podAccess?.({ credential, baseUrl: run.baseUrl }));
      const values = { ...grant.values };
      for (const c of access?.credentials ?? []) {
        if (Object.hasOwn(values, `agent:${c.id}`)) values[`agent:${c.id}`] = c.value;
      }
      if (Object.entries(values).some(([key, value]) => grant.values[key] !== value)) {
        await d.grants.write({ ...grant, values });
      }
    }
  });
  return signInPlan(signIn.expiresAt, d.clock);
}

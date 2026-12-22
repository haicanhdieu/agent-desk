import type { Config } from '@agentdesk/core';

/** The broker is given this long to answer its health URL (ADR 0107). */
export const BROKER_HEALTH_TIMEOUT_MS = 2000;

/** Type-only for workflow code: the activity a run or setup test asks before it requests a slot. */
export interface BrokerHealthActivities {
  /** One GET of `BROKER_HEALTH_URL`, no retries inside; always healthy when the credential broker is off. */
  checkBrokerHealth(): Promise<{ healthy: boolean }>;
}

export interface BrokerHealthDeps {
  config: Pick<Config, 'RUN_CREDENTIAL_BROKER'> & Partial<Pick<Config, 'BROKER_HEALTH_URL'>>;
  /** Test seam; defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** Test seam; defaults to `BROKER_HEALTH_TIMEOUT_MS`. */
  timeoutMs?: number;
}

/**
 * Healthy when the broker answers 200 on its health URL within the timeout. Any other answer, a refused connection
 * or a timeout is unhealthy. A broker that is off is always healthy; one that is on with no health URL fails closed
 * (unhealthy), though `assertBrokerConfig` refuses that setup at boot.
 */
export async function checkBrokerHealth(deps: BrokerHealthDeps): Promise<{ healthy: boolean }> {
  const url = deps.config.BROKER_HEALTH_URL;
  if (deps.config.RUN_CREDENTIAL_BROKER !== 'on') return { healthy: true };
  if (url === undefined) return { healthy: false };
  const doFetch = deps.fetch ?? fetch;
  try {
    const res = await doFetch(url, { signal: AbortSignal.timeout(deps.timeoutMs ?? BROKER_HEALTH_TIMEOUT_MS) });
    await res.body?.cancel();
    return { healthy: res.status === 200 };
  } catch {
    return { healthy: false };
  }
}

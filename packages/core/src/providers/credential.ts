/** Name of the Secret holding one connection's credential (also the Kubernetes Secret name). */
export function connectionSecretName(orgId: string, connectionId: string): string {
  return `org-${orgId}-connection-${connectionId}`;
}

/** Name of the Secret holding the webhook secret of one connection. Kept apart from the credential a plugin sees. */
export function connectionWebhookSecretName(orgId: string, connectionId: string): string {
  return `org-${orgId}-connection-${connectionId}-webhook`;
}

/** Name of the Secret holding the setup values a project typed before the provider redirect, until the connection is made. */
export function connectSetupSecretName(orgId: string, projectId: string, provider: string): string {
  return `org-${orgId}-connect-setup-${projectId}-${provider}`;
}

/** A credential counts as expiring this long before it does, so a call does not start with a token about to lapse. */
export const REFRESH_WINDOW_MS = 60_000;

/** True when `expiresAt` (an ISO time, or null for a credential that never expires) is within the refresh window of `now`. */
export function isExpiring(expiresAt: string | null, now: Date): boolean {
  if (expiresAt === null) return false;
  const at = Date.parse(expiresAt);
  if (Number.isNaN(at)) return false;
  return at - now.getTime() <= REFRESH_WINDOW_MS;
}

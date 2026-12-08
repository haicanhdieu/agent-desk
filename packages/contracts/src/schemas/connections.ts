import { z } from 'zod';
import { ConnectionHealth, Provider, TriggerMode, WebhookDelivery, WebhookReason } from '../enums';
import { Id, Timestamp } from './common';

export const ConnectionDto = z.object({
  id: Id,
  provider: Provider,
  capabilities: z.object({ code: z.boolean(), board: z.boolean() }),
  accountName: z.string(),
  status: z.enum(['active', 'suspended', 'revoked']),
  /** Whether the connection works, needs a person to reconnect it, or its provider is unavailable. */
  health: ConnectionHealth,
  /** How the connection was made (a connect method of its provider); null when not recorded. */
  method: z.object({ id: z.string(), label: z.string() }).nullable(),
  /** The account the connection acts as when it acts as a person; null when it does not or is not known. */
  actingAs: z.string().nullable(),
  /** Display name of the person who connected it; null when not known. */
  connectedBy: z.string().nullable(),
  /** The provider's page for changing which repositories this installation can access; null when it is not known. */
  manageUrl: z.string().nullable(),
  /** How the connection's provider delivers webhooks, whether they can work now, and why not. */
  webhook: z.object({ delivery: WebhookDelivery, available: z.boolean(), reason: WebhookReason.nullable() }),
  createdAt: Timestamp,
});
export type ConnectionDto = z.infer<typeof ConnectionDto>;

export const InstallResponse = z.object({ url: z.string() });
export type InstallResponse = z.infer<typeof InstallResponse>;

export const ConnectStartResponse = InstallResponse;
export type ConnectStartResponse = InstallResponse;

export const InstallRequest = z.object({ method: z.string().min(1).optional() });
export type InstallRequest = z.infer<typeof InstallRequest>;

/**
 * What the web landing page sends when a provider hands its result back in the address fragment (which never reaches a
 * server): the signed `state` that came back in the query, and the provider's own values, e.g. a token. The values go in
 * the body, never in a URL.
 */
export const ReturnRequest = z.object({
  state: z.string().min(1).max(2048),
  params: z.record(z.string().max(64), z.string().max(4096)),
});
export type ReturnRequest = z.infer<typeof ReturnRequest>;

/** Where the page goes next: an absolute address on this app's own origin. */
export const ReturnResponse = z.object({ location: z.string().min(1) });
export type ReturnResponse = z.infer<typeof ReturnResponse>;

export const ConnectFormRequest = z.object({
  method: z.string().min(1),
  fields: z.record(z.string(), z.string().max(4096)),
});
export type ConnectFormRequest = z.infer<typeof ConnectFormRequest>;

export const ReconnectRequest = ConnectFormRequest.partial();
export type ReconnectRequest = z.infer<typeof ReconnectRequest>;

export const ReconnectResponse = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('redirect'), url: z.string() }),
  z.object({ kind: z.literal('connected'), connection: ConnectionDto }),
]);
export type ReconnectResponse = z.infer<typeof ReconnectResponse>;

export const RepoDto = z.object({
  repoPath: z.string(),
  private: z.boolean(),
  defaultBranch: z.string(),
  /** The trigger modes this repository can use now; never empty. */
  triggerModes: z.array(TriggerMode).min(1),
  /** Why webhook is not offered; null when it is or when no reason applies. */
  webhookReason: WebhookReason.nullable(),
});
export type RepoDto = z.infer<typeof RepoDto>;

export const BoardDto = z.object({
  path: z.string(),
  name: z.string(),
  /** Open tickets on the board; null when the provider does not say. */
  openTickets: z.number().int().nullable(),
  /** The trigger modes this board can use now; never empty. */
  triggerModes: z.array(TriggerMode).min(1),
  /** Why webhook is not offered; null when it is or when no reason applies. */
  webhookReason: WebhookReason.nullable(),
});
export type BoardDto = z.infer<typeof BoardDto>;

import { z } from 'zod';
import { ConnectionHealth, Provider, TriggerMode, WebhookDelivery, WebhookReason } from '../enums';
import { Id, Timestamp } from './common';

/** A labelled, non-secret value a plugin shows about a connection (for example an App ID). */
export const DisplayValueDto = z.object({ label: z.string(), value: z.string() });
export type DisplayValueDto = z.infer<typeof DisplayValueDto>;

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
  /** Labelled, non-secret values the plugin shows about the connection; empty when it gives none. */
  displayValues: z.array(DisplayValueDto),
  createdAt: Timestamp,
});
export type ConnectionDto = z.infer<typeof ConnectionDto>;

/** A project's connection with what the project uses it for. */
export const ProjectConnectionItemDto = ConnectionDto.extend({
  usedBy: z.object({ code: z.boolean(), board: z.boolean() }),
});
export type ProjectConnectionItemDto = z.infer<typeof ProjectConnectionItemDto>;

export const InstallResponse = z.object({ url: z.string() });
export type InstallResponse = z.infer<typeof InstallResponse>;

export const ConnectStartResponse = InstallResponse;
export type ConnectStartResponse = InstallResponse;

export const InstallRequest = z.object({ method: z.string().min(1).optional() });
export type InstallRequest = z.infer<typeof InstallRequest>;

export const ConnectFormRequest = z.object({
  method: z.string().min(1),
  fields: z.record(z.string(), z.string().max(4096)),
});
export type ConnectFormRequest = z.infer<typeof ConnectFormRequest>;

const projectFieldValues = z.record(z.string(), z.string().max(16384));

export const ProjectConnectFormRequest = z.object({
  provider: Provider,
  method: z.string().min(1),
  fields: projectFieldValues,
});
export type ProjectConnectFormRequest = z.infer<typeof ProjectConnectFormRequest>;

/** Starts a redirect connect (`setup` holds the method's setup fields) or, with `connectionId`, a reconnect. */
export const ConnectionRequestBody = z.object({
  provider: Provider,
  method: z.string().min(1).optional(),
  setup: projectFieldValues.optional(),
  connectionId: Id.optional(),
});
export type ConnectionRequestBody = z.infer<typeof ConnectionRequestBody>;

export const CredentialUpdateRequest = z.object({
  method: z.string().min(1).optional(),
  fields: projectFieldValues,
});
export type CredentialUpdateRequest = z.infer<typeof CredentialUpdateRequest>;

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

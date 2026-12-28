import { z } from 'zod';
import { ConnectionHealth, Provider, TriggerMode, WebhookNotReady } from '../enums';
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
  /** Whether the provider can send webhooks, and whether a person has set the webhook up by hand (and when). */
  webhook: z.object({ available: z.boolean(), configured: z.boolean(), configuredAt: Timestamp.nullable() }),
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

/** A labelled value a person copies into the provider's webhook form. */
export const WebhookValueDto = z.object({ label: z.string(), value: z.string() });
export type WebhookValueDto = z.infer<typeof WebhookValueDto>;

/** Why a managed webhook could not be created or read; shown from `WebhookSetupDto.managed.messages` when the plugin gives text. */
export const ManagedWebhookReason = z.enum([
  'webhook_board_missing',
  'webhook_secret_missing',
  'webhook_unreachable',
  'reauth',
]);
export type ManagedWebhookReason = z.infer<typeof ManagedWebhookReason>;

/** A signing secret the provider issues and the person copies back into the desk (GitLab's signing token). */
export const IssuedSecretDto = z.object({
  label: z.string().min(1),
  help: z.string().min(1),
  pattern: z.string().optional(),
  invalid: z.string().optional(),
});
export type IssuedSecretDto = z.infer<typeof IssuedSecretDto>;

/** The provider's webhook form: values to copy, the steps to follow, and whether it takes a secret. */
export const WebhookSetupDto = z.object({
  values: z.array(WebhookValueDto),
  steps: z.array(z.string()),
  usesSecret: z.boolean(),
  /** Present when the provider issues the secret; absent means the person chooses one. */
  issuedSecret: IssuedSecretDto.optional(),
  /** Present when the desk creates and removes the webhook itself; absent means the manual flow. */
  managed: z
    .object({
      listensFor: z.string().min(1),
      messages: z.partialRecord(ManagedWebhookReason, z.string().min(1)).optional(),
    })
    .optional(),
});
export type WebhookSetupDto = z.infer<typeof WebhookSetupDto>;

/** The secret is put-only: it is never returned. */
export const UpdateWebhookConfigurationRequest = z.object({ secret: z.string().min(16).max(256) });
export type UpdateWebhookConfigurationRequest = z.infer<typeof UpdateWebhookConfigurationRequest>;

export const CreateWebhookRequestSchema = z.object({ connectionId: z.string().uuid() });
export type CreateWebhookRequest = z.infer<typeof CreateWebhookRequestSchema>;

export const WebhookConfigurationDto = z.object({
  url: z.string(),
  values: z.array(WebhookValueDto),
  steps: z.array(z.string()),
  usesSecret: z.boolean(),
  issuedSecret: IssuedSecretDto.optional(),
  configured: z.boolean(),
  configuredAt: Timestamp.nullable(),
  lastEventAt: Timestamp.nullable(),
  /** Present for a provider whose webhook the desk manages; absent means the manual flow. */
  managed: z
    .object({
      board: z.object({ path: z.string(), name: z.string() }).nullable(),
      listensFor: z.string(),
      webhooks: z.array(
        z.object({ id: z.string(), board: z.object({ path: z.string(), name: z.string() }), current: z.boolean() }),
      ),
      secretSet: z.boolean(),
    })
    .nullable()
    .optional(),
});
export type WebhookConfigurationDto = z.infer<typeof WebhookConfigurationDto>;

export const InstallResponse = z.object({ url: z.string() });
export type InstallResponse = z.infer<typeof InstallResponse>;

/**
 * `url` is the provider's page. With `requestId` the provider may never send the person back, so the web opens `url` in
 * a new tab and reads the request until it can be completed.
 */
export const ConnectStartResponse = InstallResponse.extend({ requestId: Id.optional() });
export type ConnectStartResponse = z.infer<typeof ConnectStartResponse>;

/** An account of the provider a started connect can be completed on. */
export const ConnectAccountDto = z.object({ id: z.string().min(1).max(200), name: z.string().min(1) });
export type ConnectAccountDto = z.infer<typeof ConnectAccountDto>;

/**
 * Where a started connect is: `waiting` for the person (or, with `approval`, for somebody who has to approve it at the
 * provider), `found` once it can be completed (`accountId` is the account to use without asking; null when the person
 * has to choose), `confirm` while the person has to prove at `url` that they may use it, then `connected`.
 */
export const ConnectionRequestDto = z.discriminatedUnion('status', [
  z.object({ status: z.literal('waiting'), approval: z.boolean() }),
  z.object({
    status: z.literal('found'),
    accounts: z.array(ConnectAccountDto).min(1),
    accountId: z.string().nullable(),
  }),
  z.object({ status: z.literal('confirm'), url: z.string() }),
  z.object({ status: z.literal('connected'), connectionId: Id }),
]);
export type ConnectionRequestDto = z.infer<typeof ConnectionRequestDto>;

/** Completes a started connect on one of the accounts it was found on. */
export const ConnectionCompletionBody = z.object({ accountId: ConnectAccountDto.shape.id });
export type ConnectionCompletionBody = z.infer<typeof ConnectionCompletionBody>;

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
  webhookReason: WebhookNotReady.nullable(),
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
  webhookReason: WebhookNotReady.nullable(),
});
export type BoardDto = z.infer<typeof BoardDto>;

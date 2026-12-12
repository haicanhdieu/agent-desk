import { z } from 'zod';

export const CapabilitySchema = z.enum(['code', 'board', 'identity']);
export type Capability = z.infer<typeof CapabilitySchema>;
export const TicketKindSchema = z.enum(['issue', 'pr']);
export type TicketKind = z.infer<typeof TicketKindSchema>;
export const TicketSideSchema = z.enum(['board', 'code']);
export type TicketSide = z.infer<typeof TicketSideSchema>;
export const IntakeModeSchema = z.enum(['webhook', 'polling']);

export const WebhookSkipReasonSchema = z.enum(['no_permission', 'key_not_deployment', 'secret_missing']);
export type WebhookSkipReason = z.infer<typeof WebhookSkipReasonSchema>;

export const WebhookTargetResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('registered'), scope: z.enum(['target', 'account']) }),
  z.object({
    status: z.literal('skipped'),
    reason: WebhookSkipReasonSchema,
    scope: z.enum(['target', 'connection']),
  }),
]);
export type WebhookTargetResult = z.infer<typeof WebhookTargetResultSchema>;
export type IntakeMode = z.infer<typeof IntakeModeSchema>;
/** Same literals as the contracts `PrState`; the SDK may not import contracts. */
export const PrStateSchema = z.enum(['open', 'draft', 'merged', 'closed']);
export type PrState = z.infer<typeof PrStateSchema>;

export const CredentialSchema = z.record(z.string(), z.string());
export type Credential = z.infer<typeof CredentialSchema>;

export const ConnectionContextSchema = z.object({
  connectionId: z.string(),
  externalId: z.string(),
  config: z.record(z.string(), z.unknown()),
  credential: CredentialSchema,
});
export type ConnectionContext = z.infer<typeof ConnectionContextSchema>;

export const CompletedConnectionSchema = z.object({
  externalId: z.string(),
  accountName: z.string(),
  capabilities: z.object({ code: z.boolean(), board: z.boolean() }),
  config: z.record(z.string(), z.unknown()),
  credential: CredentialSchema,
  actingAs: z.object({ login: z.string() }).nullable(),
  manageUrl: z.string().nullable(),
  webhookSecret: z.string().min(1).optional(),
  displayValues: z.array(z.object({ label: z.string().min(1).max(40), value: z.string().max(200) })).optional(),
});
export type CompletedConnection = z.infer<typeof CompletedConnectionSchema>;

export const TicketEventSchema = z.object({
  deliveryId: z.string(),
  commentId: z.string(),
  externalId: z.string(),
  /** Repo path or board path. */
  path: z.string(),
  ticketRef: z.string(),
  ticketKind: TicketKindSchema.optional(),
  body: z.string(),
  author: z.string(),
  authorId: z.string().optional(),
  /**
   * Whether the author is the connection's own account, decided by the plugin on the provider's stable account id.
   * Set (true or false) by a provider whose display text is not unique; when absent the core falls back to comparing
   * `author` with the bot login. Never inferred from a display name.
   */
  authorIsDesk: z.boolean().optional(),
  authorTrusted: z.boolean(),
  createdAt: z.string(),
});
export type TicketEvent = z.infer<typeof TicketEventSchema>;

export const ParsedWebhookSchema = z.object({ side: TicketSideSchema, event: TicketEventSchema });
export type ParsedWebhook = z.infer<typeof ParsedWebhookSchema>;

export const TicketSchema = z.object({
  ref: z.string(),
  kind: TicketKindSchema,
  title: z.string(),
  url: z.string(),
  labels: z.array(z.object({ name: z.string(), color: z.string() })),
  linkedRefs: z.array(z.string()),
});
export type Ticket = z.infer<typeof TicketSchema>;

export const PollCursorSchema = z.object({ since: z.string(), etag: z.string().nullable() });
export type PollCursor = z.infer<typeof PollCursorSchema>;

export const PollResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('events'), events: z.array(TicketEventSchema), cursor: PollCursorSchema }),
  z.object({ kind: z.literal('not_modified') }),
]);
export type PollResult = z.infer<typeof PollResultSchema>;

export const BoardInfoSchema = z.object({ path: z.string(), name: z.string(), openTickets: z.number().nullable() });
export type BoardInfo = z.infer<typeof BoardInfoSchema>;

export const RepoInfoSchema = z.object({
  repoPath: z.string(),
  private: z.boolean(),
  defaultBranch: z.string(),
  updatedAt: z.string().nullable(),
});

/** A user as the provider knows them, for mapping a provider account to an Agent Desk member. */
export const ProviderUserSchema = z.object({
  providerUserId: z.string().min(1),
  login: z.string(),
  displayName: z.string(),
});
export type ProviderUser = z.infer<typeof ProviderUserSchema>;
export type RepoInfo = z.infer<typeof RepoInfoSchema>;

export const RepoTargetSchema = z.object({
  repoPath: z.string(),
  defaultBranch: z.string().optional(),
  skillFolders: z.array(z.string()).readonly().optional(),
  /** The agents' own skill folders: where a skill in the shared store gets a symlink. Empty or absent: no links. */
  linkFolders: z.array(z.string()).readonly().optional(),
});
export type RepoTarget = z.infer<typeof RepoTargetSchema>;

export const RunnerToolSchema = z.object({
  name: z.string(),
  version: z.string(),
  tokenEnv: z.string(),
  artifacts: z.array(z.object({ arch: z.enum(['amd64', 'arm64']), url: z.string(), sha256: z.string() })),
});
export type RunnerTool = z.infer<typeof RunnerToolSchema>;

export const SkillChangeResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('commit'), commitSha: z.string(), targetBranch: z.string() }),
  z.object({
    kind: z.literal('change_request'),
    sourceBranch: z.string(),
    targetBranch: z.string(),
    url: z.string(),
    id: z.string(),
  }),
]);
export type SkillChangeResult = z.infer<typeof SkillChangeResultSchema>;

/** One agent folder's link to one shared skill. `conflict`: the path is taken by something that is not that link. */
export interface SkillLink {
  folder: string;
  name: string;
  state: 'linked' | 'missing' | 'conflict';
}

/** What a link creation did: the change that carries the links, and which links it covers or left alone. */
export interface SkillLinksResult {
  /** Null when nothing needed creating. */
  change: SkillChangeResult | null;
  created: { folder: string; name: string }[];
  conflicts: { folder: string; name: string }[];
}

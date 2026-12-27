import { z } from 'zod';
import type { ProviderManifest } from './manifest';
import type { PodAccess, PodAccessRun } from './pod-access';
import { captureGroups } from './regex';
import type {
  BoardInfo,
  CompletedConnection,
  ConnectionContext,
  Credential,
  ParsedWebhook,
  PollCursor,
  PollResult,
  PrState,
  ProviderUser,
  RepoInfo,
  RepoTarget,
  RunnerTool,
  SkillChangeResult,
  SkillLink,
  SkillLinksResult,
  Ticket,
  TicketKind,
  WebhookTargetResult,
} from './values';

export interface PluginDeps {
  config: Record<string, unknown>;
  fetch: typeof fetch;
  now: () => Date;
  publicOrigin: string;
  log: { warn(fields: Record<string, string | number>, msg: string): void };
}

/** An account a redirect connect can be completed on. `id` is what `completeConnect` takes as `account`. */
export interface ConnectAccount {
  id: string;
  name: string;
}

export interface ConnectPart {
  /**
   * `lookup: true` says the provider may never send the browser back, so the host asks `lookupConnect` with the same
   * setup values instead of only waiting for the callback. It needs the method's setup fields and `lookupConnect`.
   */
  startConnect(i: {
    methodId: string;
    state: string;
    redirectUri: string;
    setup?: Record<string, string>;
  }): Promise<{ url: string; lookup?: boolean }>;
  /**
   * The accounts a started connect can be completed on now, read with the setup values alone; none while the person is
   * not done at the provider. `approval` says someone else has to approve it there first. Called again and again.
   */
  lookupConnect?(i: {
    methodId: string;
    setup: Record<string, string>;
  }): Promise<{ accounts: ConnectAccount[]; approval?: boolean }>;
  /**
   * The provider page where the person proves they may use the account, when these setup values ask for that; null when
   * nothing has to be proven. `account` is the one chosen, else the one the callback `params` name; it is given back so
   * that the host can hand it to `completeConnect` when the person returns.
   */
  confirmConnect?(i: {
    methodId: string;
    state: string;
    redirectUri: string;
    setup: Record<string, string>;
    account?: string;
    params?: Record<string, string>;
  }): Promise<{ url: string; account: string } | null>;
  /**
   * Completes a connect from the callback `params`, a form's `fields`, or the `account` chosen from `lookupConnect`. A
   * callback that lacks the proof `confirmConnect` asks for throws `conflict` with reason `confirmation_required`; one
   * that says somebody has to approve first throws `conflict` with reason `approval_pending`.
   */
  completeConnect(i: {
    methodId: string;
    params?: Record<string, string>;
    fields?: Record<string, string>;
    redirectUri: string;
    setup?: Record<string, string>;
    account?: string;
  }): Promise<CompletedConnection>;
  checkConnection(ctx: ConnectionContext): Promise<'ok' | 'reauth' | 'unavailable'>;
  /**
   * Whether the connection's stored credential really is the connect method `methodId`. The host does not call it at
   * present. MUST verify the credential, never trust the caller; false when it cannot be confirmed. An outage throws
   * `PluginError('unavailable')`, which is not a "no".
   */
  confirmMethod?(ctx: ConnectionContext, methodId: string): Promise<boolean>;
  refreshCredential?(ctx: ConnectionContext): Promise<{ credential: Credential; expiresAt: string | null }>;
  credentialExpiresAt?(credential: Credential): string | null;
  /** @deprecated the host no longer registers webhooks; see the manifest `webhookSetup` */
  registerWebhook?(ctx: ConnectionContext, i: { url: string; secret: string }): Promise<void>;
  /**
   * @deprecated the host no longer registers webhooks; a person configures them from the manifest `webhookSetup`.
   *
   * Registers the delivery hook for one target. Throws `PluginError` to mean failed. MUST NOT create a hook when one
   * for `url` already exists on that target. `path` `''` means account-wide.
   */
  registerWebhookTarget?(
    ctx: ConnectionContext,
    i: { url: string; secret: string; path: string },
  ): Promise<WebhookTargetResult>;
}

export interface WebhookPart {
  /** False when the deployment cannot receive this provider's webhooks (for example no reachable public origin). */
  deploymentReady?(): boolean;
  verifyWebhook(i: {
    headers: Record<string, string>;
    rawBody: string;
    secret: string | null;
    /** The URL the delivery was sent to (per-connection route only), for providers that sign it with the body. */
    callbackUrl?: string;
    /** The connection's credential (per-connection route only), for providers that sign with an app-level secret. */
    credential?: Credential;
  }): Promise<'ok' | 'bad_signature'>;
  parseWebhook(i: {
    headers: Record<string, string>;
    rawBody: string;
    /** The connection the delivery arrived for (per-connection route only). */
    connection?: { connectionId: string; externalId: string; config?: Record<string, unknown> };
    /** The connection's credential (per-connection route only), for lookups such as author trust. */
    credential?: Credential;
  }): Promise<ParsedWebhook | null>;
}

export interface BoardPart {
  listBoards(ctx: ConnectionContext): Promise<BoardInfo[]>;
  pollEvents(ctx: ConnectionContext, i: { boardPath: string; cursor: PollCursor }): Promise<PollResult>;
  getTicket(ctx: ConnectionContext, i: { boardPath: string; ref: string }): Promise<Ticket>;
  comment(ctx: ConnectionContext, i: { boardPath: string; ref: string; text: string }): Promise<{ commentId: string }>;
  /**
   * Ignored by the host: the pod gets nothing from it (a log line names a plugin that still defines it). The pod's
   * board access is `podAccess` only, with the broker holding the values.
   * @deprecated Use `podAccess`. Removed the release after.
   */
  podEnv?(ctx: ConnectionContext): Record<string, string>;
  /**
   * What the credential broker may send on for this board in a run: routes and the credentials they use. The values
   * go to the broker only, never to the pod. Omit it, or return null, when the pod needs no board access.
   */
  podAccess?(ctx: ConnectionContext, i: { run: PodAccessRun }): Promise<PodAccess | null>;
}

/**
 * How a code plugin's provider spells the id of a comment its CLI just posted, so a run pod can report it. A `link`
 * is a regex source with exactly one capture group applied to the tool result text (the comment URL). A `json` takes
 * `field` of a JSON object in the result, only when that object also has the key `whenKey` (a comment, not an issue).
 */
export const CommentIdShape = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('link'),
    pattern: z
      .string()
      .refine((p) => captureGroups(p) === 1, 'pattern must be a valid regex with exactly one capture group'),
  }),
  z.strictObject({ kind: z.literal('json'), field: z.string().min(1).max(64), whenKey: z.string().min(1).max(64) }),
]);
export type CommentIdShape = z.infer<typeof CommentIdShape>;
export const CommentIdShapes = z.array(CommentIdShape).max(8);

/**
 * A command of the provider's CLI that posts a comment, as the words it starts with. With one of the `notWith` words
 * after them (a flag such as `--web`, or a subcommand) it posts nothing.
 */
export const CommentCommand = z.strictObject({
  words: z.array(z.string().min(1).max(64)).min(1).max(8),
  notWith: z.array(z.string().min(1).max(64)).max(16).optional(),
});
export type CommentCommand = z.infer<typeof CommentCommand>;
export const CommentCommands = z.array(CommentCommand).max(16);

const commandWords = z.array(z.string().min(1).max(64)).min(1).max(8);
const commandFlags = z.array(z.string().min(1).max(64)).max(16);
const pattern = z
  .string()
  .min(1)
  .max(512)
  .refine((p) => captureGroups(p) !== null, 'pattern must be a valid regex');

/**
 * A command of the provider's CLI that creates or edits a change request, as the words it starts with; with one of the
 * `notWith` words after them it does neither. `link` finds the change request's link in the output, `ref` matches the
 * word right after `words`, and with a flag of `otherRepo` (another repository) only the link counts.
 */
export const ChangeRequestCommand = z.strictObject({
  words: commandWords,
  notWith: commandFlags.optional(),
  link: pattern,
  ref: pattern.optional(),
  otherRepo: commandFlags.optional(),
  /** This command creates a change request. An edit is never a creation. */
  creates: z.boolean().optional(),
  /** A line of the output that matches this says the change request was already there: nothing was created. */
  existing: pattern.optional(),
});
export type ChangeRequestCommand = z.infer<typeof ChangeRequestCommand>;
export const ChangeRequestCommands = z.array(ChangeRequestCommand).max(16);

/** Where a change request came from: its link, when it was created and by whom, as the code host says. */
export interface ChangeRequestOrigin {
  url: string;
  /** ISO 8601. */
  createdAt: string;
  /** The same author facts as a `TicketEvent`, so the desk's own account is recognised the same way. */
  author: string;
  authorIsDesk?: boolean;
}

export interface CodePart {
  /**
   * Shapes of the ids of comments the provider CLI posts. Data, not a method. Omitted means no comment claims (fail
   * closed).
   */
  readonly commentIdShapes?: readonly CommentIdShape[];
  /**
   * The commands that post a comment. Data, not a method. In a run whose comment ids are not collected by the broker,
   * one that hides its output is refused before it runs. Omitted means nothing is refused.
   */
  readonly commentCommands?: readonly CommentCommand[];
  /**
   * The commands that create or edit a change request. Data, not a method. The run pod reports which one such a command
   * touched. Omitted means nothing is reported.
   */
  readonly changeRequestCommands?: readonly ChangeRequestCommand[];
  listRepos(ctx: ConnectionContext): Promise<RepoInfo[]>;
  /**
   * What the credential broker may send on for this repository in a run, including the workspace token. The values go
   * to the broker only, never to the pod. Omit it, or return null, when the pod needs no extra access.
   */
  podAccess?(ctx: ConnectionContext, i: { run: PodAccessRun; workspaceToken: string }): Promise<PodAccess | null>;
  /** @deprecated For pod use: the broker attaches the workspace token itself (`podAccess`). Removed the release after. */
  mintWorkspaceToken(ctx: ConnectionContext, i: { repoPath: string }): Promise<{ token: string; expiresAt: string }>;
  repoUrl(ctx: ConnectionContext, i: { repoPath: string }): Promise<string>;
  fileUrlBase(ctx: ConnectionContext, i: { repoPath: string; ref: string }): Promise<string | null>;
  gitCredentialUsername(): string;
  cliTokenEnvName(): string;
  /** The command-line client of the provider that the agent is told to use for tickets (`gh`, `glab`). */
  cliName(): string;
  checkoutRef(i: { kind: TicketKind; ref: string; defaultBranch?: string }): string;
  commitIdentity(i: { login: string; externalId: string }): { name: string; email: string } | null;
  listSkills(ctx: ConnectionContext, t: RepoTarget): Promise<{ name: string; description: string; folder: string }[]>;
  readSkill(
    ctx: ConnectionContext,
    t: RepoTarget,
    name: string,
  ): Promise<{ name: string; body: string; sha: string; folder: string }>;
  writeSkill(
    ctx: ConnectionContext,
    t: RepoTarget,
    i: { name: string; body: string; message: string; sha?: string },
  ): Promise<SkillChangeResult>;
  deleteSkill(ctx: ConnectionContext, t: RepoTarget, i: { name: string; message: string }): Promise<SkillChangeResult>;
  /**
   * The state of each shared skill's symlink in each of `t.linkFolders`. `t.linkFolders` empty: no links, so none
   * listed. A path that exists but is not the expected relative link to the shared skill is a `conflict`.
   */
  listSkillLinks(ctx: ConnectionContext, t: RepoTarget): Promise<SkillLink[]>;
  /** Creates the given missing links in one change (a commit, or a change request on a protected branch). */
  createSkillLinks(
    ctx: ConnectionContext,
    t: RepoTarget,
    i: { links: { folder: string; name: string }[]; message: string },
  ): Promise<SkillLinksResult>;
  readRepoFile(ctx: ConnectionContext, t: RepoTarget, path: string): Promise<string | null>;
  changeRequestStates(
    ctx: ConnectionContext,
    i: { repoPath: string; refs: string[] },
  ): Promise<{ states: Record<string, PrState>; unresolved: string[] }>;
  findChangeRequest(
    ctx: ConnectionContext,
    i: { repoPath: string; branch: string },
  ): Promise<{ ref: string; url: string } | null>;
  getChangeRequest(ctx: ConnectionContext, i: { repoPath: string; ref: string }): Promise<Ticket>;
  /**
   * Where a change request's head lives: `same_repo` when its branch is in the repository it targets, `fork` when it
   * is in another repository (or one the provider no longer knows). A fork's code is written by someone outside the
   * repository, so the host never checks it out in a run pod, which holds the project's credentials (ADR 0107).
   * Omitted: the host treats every change request as a fork.
   */
  changeRequestSource?(ctx: ConnectionContext, i: { repoPath: string; ref: string }): Promise<'same_repo' | 'fork'>;
  commentOnChangeRequest(
    ctx: ConnectionContext,
    i: { repoPath: string; ref: string; text: string },
  ): Promise<{ commentId: string }>;
  /**
   * Makes the change request's description end with `line`, replacing every line that starts with `prefix`
   * (`withClosingLine`); with `onlyIfMissing`, a description that has such a line is left alone. Writes only when the
   * text changes. Omitted: the host writes no line.
   */
  ensureChangeRequestLine?(
    ctx: ConnectionContext,
    i: { repoPath: string; ref: string; prefix: string; line: string; onlyIfMissing: boolean },
  ): Promise<void>;
  /**
   * The ref a link or a plain ref names in this repository; null for another repository or anything else. Takes no
   * connection context and calls no one. Omitted: the host takes no ref from a run pod.
   */
  changeRequestRefOf?(i: { repoPath: string; text: string }): string | null;
  /**
   * Who created a change request of this repository and when: what the host checks before it saves a link a run pod
   * reported as the one the run created. Null when there is no such change request. Omitted: no reported link is saved.
   */
  changeRequestOrigin?(
    ctx: ConnectionContext,
    i: { repoPath: string; ref: string },
  ): Promise<ChangeRequestOrigin | null>;
  /**
   * New comments on the repository's change requests since the cursor. With `issues`, comments on the repository's
   * issues too (the host asks when the board is somewhere else or not set). Each event names its `ticketKind`. A plugin
   * that keeps two positions puts the second one in the cursor's `etag`.
   */
  pollChangeRequestEvents(
    ctx: ConnectionContext,
    i: { repoPath: string; cursor: PollCursor; issues?: boolean },
  ): Promise<PollResult>;
  runnerTools: RunnerTool[];
}

/** Lists and looks up the provider's users, so an admin can map them to Agent Desk members. */
export interface DirectoryPart {
  /** `scope` narrows the listing (a repository, board or project path); empty lists the whole connection, which is all the API asks for today. */
  listUsers(ctx: ConnectionContext, input: { scope: string; search?: string; limit: number }): Promise<ProviderUser[]>;
  lookupUser(ctx: ConnectionContext, input: { ref: string }): Promise<ProviderUser | null>;
}

/**
 * Lists, creates and removes the provider's own webhooks for a connection. Present when the manifest declares
 * `webhookSetup.managed`. `url` is the callback URL the host listens on; only webhooks with that URL are listed.
 * `remove` of an id the provider no longer has throws `PluginError('not_found')`; an unreachable callback URL on
 * `create` throws `PluginError('conflict', { reason: 'webhook_unreachable' })`.
 */
export interface WebhookAdminPart {
  list(ctx: ConnectionContext, input: { url: string }): Promise<{ id: string; path: string }[]>;
  create(ctx: ConnectionContext, input: { url: string; path: string }): Promise<{ id: string }>;
  remove(ctx: ConnectionContext, input: { id: string }): Promise<void>;
}

export interface ProviderRuntime {
  connect: ConnectPart;
  webhook?: WebhookPart;
  webhookAdmin?: WebhookAdminPart;
  code?: CodePart;
  board?: BoardPart;
  directory?: DirectoryPart;
}

export interface ProviderPackage {
  manifest: ProviderManifest;
  config: z.ZodObject<z.ZodRawShape>;
  create(deps: PluginDeps): ProviderRuntime;
}

/** A placeholder package: valid manifest, `create()` refuses until the named task replaces it. */
export function notImplementedPackage(manifest: ProviderManifest, replacedBy: string): ProviderPackage {
  return {
    manifest,
    config: z.object({}),
    create() {
      throw new Error(`not implemented: replaced by ${replacedBy}`);
    },
  };
}

import {
  skillFolders,
  type PrState,
  type Provider,
  type RepoDto,
  type SkillDto,
  type SkillSummaryDto,
  type TicketKind,
} from '@agentdesk/contracts';

export type { Provider };

export interface TicketEvent {
  provider: Provider;
  deliveryId: string;
  commentId: string;
  /** Provider-side id of the connection (installation, workspace, ...); used for cross-tenant project resolution. */
  externalId: string;
  repoPath: string;
  ticketRef: string;
  ticketKind?: TicketKind;
  body: string;
  author: string;
  /** The author's user id at the provider, as a string; absent when unknown (e.g. a deleted account). */
  authorId?: string;
  authorAssociation: string;
  createdAt: string;
}

export interface Ticket {
  ref: string;
  kind: TicketKind;
  number: number;
  title: string;
  url: string;
  labels: { name: string; color: string }[];
  /** Same-repo issue refs this PR is linked to (closing references); [] for issues. Untrusted: normalised by normalizeLinkedRefs. */
  linkedRefs: string[];
}

export interface PollCursor {
  since: string;
  etag: string | null;
}

export type PollResult =
  | { kind: 'events'; events: TicketEvent[]; cursor: PollCursor }
  | { kind: 'not_modified' }
  | { kind: 'rate_limited'; resetAt: Date }
  | { kind: 'revoked' };

/** The slice of a project that adapters need. */
export interface AdapterProject {
  repoPath: string;
  /** `externalId` of the connection that grants access to the repo. */
  connectionExternalId: string;
  defaultBranch?: string;
  /**
   * Repo folders that hold the project's skills, in precedence order (the default agent's folder first). New skills go
   * to the first. Absent means the folders of Claude Code, the default agent kind.
   */
  skillFolders?: readonly string[];
}

/** The folders to search for a project's skills, highest precedence first. */
export function skillFoldersOf(project: AdapterProject): readonly string[] {
  return project.skillFolders ?? skillFolders('claude');
}

export interface AdapterConnection {
  externalId: string;
}

export interface NewConnection {
  provider: Provider;
  externalId: string;
  accountName: string;
  capabilities: { code: boolean; board: boolean };
  /** The provider's page for managing which repositories the installation can access, when it reports one. */
  manageUrl?: string | null;
}

export interface InstallUser {
  userId: string;
  /** Organization the connection is being installed for. */
  orgId?: string;
  /** OAuth token of the user's linked account at this provider, if any. */
  linkedAccountToken: string | null;
}

export interface CheckoutTicket {
  kind: TicketKind;
  number: number;
  defaultBranch?: string;
}

export type WebhookHeaders = Record<string, string | string[] | undefined>;
/** Resolves the webhook signing secret (undefined when none is configured). */
export type SecretLookup = () => Promise<string | undefined>;

export interface PrStatesResult {
  states: Map<string, PrState>;
  unresolved: Set<string>;
}

export interface BoardAdapter {
  verifyAndParseWebhook(
    headers: WebhookHeaders,
    rawBody: Buffer | string,
    secretLookup: SecretLookup,
  ): Promise<TicketEvent | null | 'bad_signature'>;
  pollEvents(project: AdapterProject, cursor: PollCursor): Promise<PollResult>;
  getTicket(project: AdapterProject, ref: string): Promise<Ticket>;
  /** Returns the new comment's id. */
  comment(project: AdapterProject, ref: string, text: string): Promise<string>;
  /** Live state of each PR among `refs` (ticket numbers) in the project's repo. Refs that are not PRs, are not found or
   *  have an unknown state are left out of `states`. `unresolved` holds the refs the provider authoritatively has no
   *  PR state for; a ref missing from both was not ruled on (a partial answer) and must be asked again.
   *  Rejects when the provider cannot be asked. Stores nothing. */
  prStates(project: AdapterProject, refs: string[]): Promise<PrStatesResult>;
}

/** Outcome of a skill create/update/delete: a direct commit, or a pending change request for review. Provider-neutral. */
export type SkillChangeResult =
  | { kind: 'commit'; commitSha: string; targetBranch: string }
  | { kind: 'change_request'; sourceBranch: string; targetBranch: string; url: string; id: string };

export interface CodeHostAdapter {
  installUrl(orgId: string, state: string): string;
  completeInstall(params: Record<string, string>, user: InstallUser): Promise<NewConnection>;
  /** Installations the user's own linked account can already see (installed earlier, so no install callback). */
  listInstallations(user: InstallUser): Promise<NewConnection[]>;
  listRepos(connection: AdapterConnection): Promise<RepoDto[]>;
  mintWorkspaceToken(project: AdapterProject): Promise<{ token: string; expiresAt: Date }>;
  /** The repo's clone URL. Carries no credential: the run pod reads the workspace token from a mounted file (ADR 0021). */
  repoUrl(project: AdapterProject): string;
  /** Browser URL prefix for a file at `ref`, ending with `/`; null when there is no safe browser URL. Provider-specific file addressing stays here. */
  fileUrlBase(project: AdapterProject, ref: string): string | null;
  /** Username git sends with the workspace token (for GitHub, `x-access-token`). */
  gitCredentialUsername(): string;
  /** Name of the env var the code host's CLI reads its token from (for GitHub, `GH_TOKEN`); the runner's CLI wrapper exports it from the token file. */
  cliTokenEnvName(): string;
  /** The git author/committer identity that credits a person (the provider's own noreply form, so commits attribute to them). Null when the login or id is not valid for the provider. */
  commitIdentity(user: { login: string; externalId: string }): { name: string; email: string } | null;
  checkoutRef(ticket: CheckoutTicket): string;
  listSkills(project: AdapterProject): Promise<SkillSummaryDto[]>;
  readSkill(project: AdapterProject, name: string): Promise<SkillDto>;
  writeSkill(
    project: AdapterProject,
    name: string,
    body: string,
    message: string,
    sha?: string,
  ): Promise<SkillChangeResult>;
  deleteSkill(project: AdapterProject, name: string, message: string): Promise<SkillChangeResult>;
  /**
   * Text of a file at the project's default branch, or null when it does not exist. Throws `RepoFileError` when the
   * path is not a readable text file (a directory, too large, unexpected encoding). The text is untrusted repo content.
   */
  readRepoFile(project: AdapterProject, path: string): Promise<string | null>;
}

/** Thrown when a repo path exists but cannot be read as a text file. Carries no file content. */
export class RepoFileError extends Error {
  constructor(reason: string) {
    super(`repo file unreadable: ${reason}`);
    this.name = 'RepoFileError';
  }
}

/** Thrown by adapters when a skill write races another write (sha mismatch). */
export class SkillConflictError extends Error {
  constructor(name: string) {
    super(`skill ${name} changed since it was read`);
    this.name = 'SkillConflictError';
  }
}

/** Thrown when the change-request branch name is already taken (a retry picks a new one). */
export class SkillBranchExistsError extends Error {
  constructor(name: string) {
    super(`change request branch for skill ${name} already exists`);
    this.name = 'SkillBranchExistsError';
  }
}

/**
 * Thrown when a skill change could not be turned into a change request. `stage` says what failed; the message never
 * carries provider text.
 */
export class SkillChangeRequestError extends Error {
  constructor(
    readonly stage: 'branch' | 'commit' | 'change_request' | 'permission',
    name: string,
  ) {
    super(`skill ${name} change request failed at ${stage}`);
    this.name = 'SkillChangeRequestError';
  }
}

/** Thrown when a skill does not exist. */
export class SkillNotFoundError extends Error {
  constructor(name: string) {
    super(`skill ${name} not found`);
    this.name = 'SkillNotFoundError';
  }
}

/**
 * Thrown when the provider rejects the user's own token (revoked, expired, or no longer refreshable). Retrying cannot
 * help: the user must connect that account again. Carries no provider detail.
 */
export class ProviderReauthRequiredError extends Error {
  constructor() {
    super('the provider rejected the linked account token');
    this.name = 'ProviderReauthRequiredError';
  }
}

/**
 * Thrown when the provider could not answer (server error, network failure) or is limiting requests. Retrying later
 * may work. `upstreamStatus` is the provider's HTTP status when it gave one; no provider message is kept.
 */
export class ProviderUnavailableError extends Error {
  readonly rateLimited: boolean;
  readonly upstreamStatus: number | undefined;
  /** Rate limits: when the provider lifts the limit (ISO time), when it said so. */
  readonly retryAfter: string | undefined;
  constructor(opts: { rateLimited: boolean; upstreamStatus?: number | undefined; retryAfter?: string | undefined }) {
    super(opts.rateLimited ? 'the provider is rate limiting requests' : 'the provider is unavailable');
    this.name = 'ProviderUnavailableError';
    this.rateLimited = opts.rateLimited;
    this.upstreamStatus = opts.upstreamStatus;
    this.retryAfter = opts.retryAfter;
  }
}

export interface AdapterRegistry {
  board(provider: Provider): BoardAdapter;
  codeHost(provider: Provider): CodeHostAdapter;
  providers(): Provider[];
}

/** Extracts `description:` from SKILL.md front-matter ('' when absent). */
export function skillDescription(body: string): string {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(body);
  if (!m?.[1]) return '';
  const line = m[1].split(/\r?\n/).find((l) => l.startsWith('description:'));
  if (!line) return '';
  const v = line.slice('description:'.length).trim();
  return v.replace(/^(["'])(.*)\1$/, '$2');
}

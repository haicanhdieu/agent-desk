import type { Provider } from '@agentdesk/contracts';

export type { Provider };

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

/** Extracts `description:` from SKILL.md front-matter ('' when absent). */
export function skillDescription(body: string): string {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(body);
  if (!m?.[1]) return '';
  const line = m[1].split(/\r?\n/).find((l) => l.startsWith('description:'));
  if (!line) return '';
  const v = line.slice('description:'.length).trim();
  return v.replace(/^(["'])(.*)\1$/, '$2');
}

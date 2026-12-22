import { isPluginError, type PluginError } from '@agentdesk/plugin-sdk';
import {
  ProviderReauthRequiredError,
  ProviderUnavailableError,
  RepoFileError,
  SkillBranchExistsError,
  SkillChangeRequestError,
  SkillConflictError,
  SkillNotFoundError,
} from '../adapters/types';

export {
  ProviderReauthRequiredError,
  ProviderUnavailableError,
  RepoFileError,
  SkillBranchExistsError,
  SkillChangeRequestError,
  SkillConflictError,
  SkillNotFoundError,
};

/** No installed plugin serves the capability asked for (the plugin was removed, or never offered it). */
export class ConnectionUnavailableError extends Error {
  constructor(message = 'no installed provider plugin serves this connection') {
    super(message);
    this.name = 'ConnectionUnavailableError';
  }
}

/** A board plugin answered `podEnv` with a variable name the pod cannot take. The message never holds a value. */
export class PodEnvInvalidError extends Error {
  constructor(message = 'the board plugin gave a pod variable with a malformed name') {
    super(message);
    this.name = 'PodEnvInvalidError';
  }
}

/** The skill name a bound call was made for: the first string argument, or the first `name` field of an object one. */
function skillNameOf(args: readonly unknown[]): string {
  for (const a of args) {
    if (typeof a === 'string') return a;
    if (a !== null && typeof a === 'object' && 'name' in a && typeof a.name === 'string') return a.name;
  }
  return 'skill';
}

/**
 * The error callers know for a plugin failure, or null when `e` is not a PluginError (it then passes through).
 * `reauth` is mapped to ProviderReauthRequiredError here, but marking the connection revoked is the host's job.
 */
export function translatePluginError(e: unknown, args: readonly unknown[] = []): Error | null {
  if (!isPluginError(e)) return null;
  const name = skillNameOf(args);
  const byReason = reasonError(e, name);
  if (byReason) return byReason;
  switch (e.code) {
    case 'reauth':
      return new ProviderReauthRequiredError();
    case 'unavailable':
    case 'rate_limited':
      return new ProviderUnavailableError({
        rateLimited: e.code === 'rate_limited',
        upstreamStatus: e.upstreamStatus,
        retryAfter: e.retryAfter,
      });
    case 'not_found':
      return new SkillNotFoundError(name);
    case 'conflict':
      return new SkillConflictError(name);
    case 'bad_signature':
      return null;
  }
}

function reasonError(e: PluginError, name: string): Error | null {
  switch (e.reason) {
    case 'skill_branch_exists':
      return new SkillBranchExistsError(name);
    case 'skill_cr_branch':
      return new SkillChangeRequestError('branch', name);
    case 'skill_cr_commit':
      return new SkillChangeRequestError('commit', name);
    case 'skill_cr_change_request':
      return new SkillChangeRequestError('change_request', name);
    case 'skill_cr_permission':
      return new SkillChangeRequestError('permission', name);
    case 'skill_not_found':
      return new SkillNotFoundError(name);
    case 'repo_file_unreadable':
      return new RepoFileError('unreadable');
    case 'setup_field_invalid':
    case 'webhook_unreachable':
      return null;
    case undefined:
      return null;
  }
}

/** A plugin answered `podAccess` with something `PodAccessSchema` refuses. The message never holds a credential value. */
export class PodAccessInvalidError extends Error {
  constructor(message = 'the plugin gave a malformed podAccess declaration') {
    super(message);
    this.name = 'PodAccessInvalidError';
  }
}

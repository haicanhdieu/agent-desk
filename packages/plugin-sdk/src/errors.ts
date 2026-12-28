export type PluginErrorCode = 'reauth' | 'unavailable' | 'rate_limited' | 'not_found' | 'conflict' | 'bad_signature';
export type PluginErrorReason =
  | 'skill_branch_exists'
  | 'skill_cr_branch'
  | 'skill_cr_commit'
  | 'skill_cr_change_request'
  | 'skill_cr_permission'
  | 'skill_not_found'
  | 'repo_file_unreadable'
  | 'setup_field_invalid'
  | 'confirmation_required'
  | 'approval_pending'
  | 'webhook_unreachable';

export interface PluginErrorDetails {
  reason?: PluginErrorReason;
  retryAfter?: string;
  upstreamStatus?: number;
  /** The setup field key a `setup_field_invalid` conflict is about. */
  field?: string;
}

/**
 * The only error a plugin throws. The message is always the code: provider text (which can carry tokens or untrusted
 * input) never travels in an error.
 */
export class PluginError extends Error {
  readonly code: PluginErrorCode;
  readonly reason?: PluginErrorReason;
  readonly retryAfter?: string;
  readonly upstreamStatus?: number;
  readonly field?: string;

  constructor(code: PluginErrorCode, details: PluginErrorDetails = {}) {
    super(code);
    this.name = 'PluginError';
    this.code = code;
    this.reason = details.reason;
    this.retryAfter = details.retryAfter;
    this.upstreamStatus = details.upstreamStatus;
    this.field = details.field;
  }
}

export function isPluginError(e: unknown): e is PluginError {
  return e instanceof PluginError;
}

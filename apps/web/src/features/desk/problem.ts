import { ApiError } from '@agentdesk/contracts/client';
import { ORG_SWITCHED_MESSAGE, isOrgMismatch } from '../auth/orgResync';

export interface ProblemErrors {
  fields: Record<string, string>;
  form?: string;
}

export const GENERIC_FORM_ERROR = 'Something went wrong. Try again.';

/** The field a JSON Pointer names: the pointer itself, else its first segment (`/labelFilter/0` → `/labelFilter`). */
function fieldOf(pointer: string, map: Record<string, string>): string | undefined {
  // The longest mapped prefix wins, so a nested pointer (/trigger/labelFilter/0) still reaches its field.
  const parts = pointer.split('/').slice(1);
  for (let n = parts.length; n > 0; n--) {
    const field = map[`/${parts.slice(0, n).join('/')}`];
    if (field !== undefined) return field;
  }
  return undefined;
}

/**
 * Spreads a problem+json error over a form: each `errors[]` JSON Pointer that `map` knows becomes that
 * field's message (the first one wins). Unmapped pointers, an ApiError without field errors, and anything that is
 * not an ApiError become the form-level message.
 */
export function fieldErrorsFromProblem(e: unknown, map: Record<string, string>): ProblemErrors {
  if (isOrgMismatch(e)) return { fields: {}, form: ORG_SWITCHED_MESSAGE };
  if (!(e instanceof ApiError)) return { fields: {}, form: GENERIC_FORM_ERROR };
  const fields: Record<string, string> = {};
  const unmapped: string[] = [];
  for (const err of e.errors ?? []) {
    const field = fieldOf(err.pointer, map);
    if (field === undefined) unmapped.push(err.detail);
    else fields[field] ??= err.detail;
  }
  if (Object.keys(fields).length > 0 && unmapped.length === 0) return { fields };
  return { fields, form: [e.detail ?? e.title, ...unmapped].join(' ') };
}

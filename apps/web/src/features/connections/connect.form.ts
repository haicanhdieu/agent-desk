import {
  PROVIDER_REAUTH_REQUIRED_PROBLEM_TYPE,
  PROVIDER_UNAVAILABLE_PROBLEM_TYPE,
  SECRET_FILE_MAX_BYTES,
} from '@agentdesk/contracts';
import type {
  ConnectFieldDto,
  ConnectFormRequest,
  ConnectMethodDto,
  ConnectRegistrationDto,
  ProviderDto,
} from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { z } from 'zod';

/** What the person sees under a field that is empty or wrong, built from what the provider declares. */
function fieldMessage(field: ConnectFieldDto, raw: string | undefined): string | undefined {
  const value = (raw ?? '').trim();
  if (field.type === 'url') {
    return /^https?:\/\/[^\s/]+\S*$/.test(value)
      ? undefined
      : `Enter a full URL${field.example !== undefined ? `, like ${field.example}` : ''}.`;
  }
  if (field.key === 'email') return value.includes('@') ? undefined : 'Enter an email address.';
  return value === '' ? `Enter the ${field.label}.` : undefined;
}

/**
 * The request a provider's connect form sends: a form method the provider declares, and a value for each field that
 * method declares. A refused field is an issue at `fields.<key>`, with the message the person reads under the field.
 * Values are checked trimmed but sent as typed.
 */
export function connectFormSchema(provider: ProviderDto): z.ZodType<ConnectFormRequest> {
  return z
    .object({ method: z.string().min(1), fields: z.record(z.string(), z.string().max(4096)) })
    .superRefine((value, ctx) => {
      const method = provider.connect.find((m) => m.id === value.method);
      if (method === undefined || method.kind !== 'form') {
        ctx.addIssue({
          code: 'custom',
          path: ['method'],
          message: `${provider.displayName} has no such way to connect.`,
        });
        return;
      }
      for (const field of method.fields) {
        const message = fieldMessage(field, value.fields[field.key]);
        if (message !== undefined) ctx.addIssue({ code: 'custom', path: ['fields', field.key], message });
      }
    });
}

/** The message for each refused field of a form, by field key; empty when the form is fine. */
export function connectFieldErrors(provider: ProviderDto, request: ConnectFormRequest): Record<string, string> {
  const parsed = connectFormSchema(provider).safeParse(request);
  if (parsed.success) return {};
  const errors: Record<string, string> = {};
  for (const issue of parsed.error.issues) {
    const [head, key] = issue.path;
    if (head === 'fields' && typeof key === 'string') errors[key] ??= issue.message;
  }
  return errors;
}

const FIELD_POINTER = /^\/(?:fields|setup)\/([^/]+)$/;

/** A failed request's problem+json pointers into `fields`, by field key; anything else is the form's own error. */
export function fieldErrorsFromProblem(error: unknown): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!(error instanceof ApiError)) return errors;
  for (const err of error.errors ?? []) {
    const key = FIELD_POINTER.exec(err.pointer)?.[1];
    if (key !== undefined) errors[key] ??= err.detail;
  }
  return errors;
}

/** Why a connect failed as a whole, for the dialog's banner: the provider refused, did not answer, or something else. */
export function connectFailureOf(error: unknown): 'refused' | 'unavailable' | 'other' {
  if (!(error instanceof ApiError)) return 'other';
  if (error.type.endsWith(PROVIDER_UNAVAILABLE_PROBLEM_TYPE)) return 'unavailable';
  if (error.type.endsWith(PROVIDER_REAUTH_REQUIRED_PROBLEM_TYPE)) return 'refused';
  return 'other';
}

/** A file the person picked for a `secret-file` field: its size and the text read in the browser. */
export interface SetupFile {
  size: number;
  text: string;
}

/** True when `pattern` (a plugin-declared regular expression) matches; a pattern that does not compile is left to the server. */
function matches(pattern: string | undefined, text: string): boolean {
  if (pattern === undefined) return true;
  try {
    return new RegExp(pattern).test(text);
  } catch {
    return true;
  }
}

/**
 * What is wrong with the setup fields of a redirect method, by field key, in the plugin's own words
 * (`messages.required` and `messages.invalid`). Empty when the method has no setup or every field passes.
 */
export function setupFieldErrors(
  method: ConnectMethodDto,
  values: Record<string, string>,
  files: Record<string, SetupFile | undefined>,
): Record<string, string> {
  const errors: Record<string, string> = {};
  if (method.kind !== 'redirect') return errors;
  for (const field of method.setup ?? []) {
    const required = field.messages?.required ?? `Enter ${field.label}.`;
    const invalid = field.messages?.invalid ?? `Check ${field.label}.`;
    if (field.type === 'secret-file') {
      const file = files[field.key];
      if (file === undefined) {
        if (field.optional !== true) errors[field.key] = required;
      } else if (file.size > (field.maxBytes ?? SECRET_FILE_MAX_BYTES) || !matches(field.pattern, file.text)) {
        errors[field.key] = invalid;
      }
      continue;
    }
    const value = (values[field.key] ?? '').trim();
    if (value === '') {
      if (field.optional !== true) errors[field.key] = required;
    } else if (!matches(field.pattern, value)) {
      errors[field.key] = invalid;
    }
  }
  return errors;
}

/** What the person sees under a field with a `link`: the link itself, or a hint while the field it needs is empty. */
export type FieldLink = { kind: 'link'; label: string; href: string } | { kind: 'hint'; text: string };

const LINK_PLACEHOLDER = /\{([^{}]+)\}/g;

/**
 * The link a field declares. `{fieldKey}` in its url takes the trimmed, URL-encoded value of a text field only: a
 * secret, an unknown field or a url that does not end up https drops the link, so a secret never reaches a href.
 * While a source field is empty the person gets a hint instead.
 */
export function fieldLink(
  field: ConnectFieldDto,
  fields: readonly ConnectFieldDto[],
  values: Record<string, string>,
): FieldLink | undefined {
  if (field.link === undefined) return undefined;
  const { label, url } = field.link;
  let missing: ConnectFieldDto | undefined;
  let unusable = false;
  const href = url.replace(LINK_PLACEHOLDER, (_whole, key: string) => {
    const source = fields.find((f) => f.key === key);
    if (source === undefined || (source.type !== 'text' && source.type !== 'url')) {
      unusable = true;
      return '';
    }
    const value = (values[key] ?? '').trim();
    if (value === '') missing ??= source;
    return encodeURIComponent(value);
  });
  if (unusable || !href.startsWith('https://')) return undefined;
  if (missing !== undefined) return { kind: 'hint', text: `Enter the ${missing.label} to get the link.` };
  return { kind: 'link', label, href };
}

/** The provider's form for a new app: the organization's own form once one is typed, else the person's. */
export function registrationHref(registration: ConnectRegistrationDto, owner: string): string {
  const name = owner.trim();
  return name === '' || registration.owner === undefined
    ? registration.create.url
    : registration.owner.url.replaceAll('{owner}', encodeURIComponent(name));
}

/** A form method's required fields (not `optional`) that are empty or only spaces, in the plugin's own words. */
export function requiredFieldErrors(method: ConnectMethodDto, values: Record<string, string>): Record<string, string> {
  const errors: Record<string, string> = {};
  if (method.kind !== 'form') return errors;
  for (const field of method.fields) {
    if (field.optional === true || field.type === 'secret-file') continue;
    if ((values[field.key] ?? '').trim() === '')
      errors[field.key] = field.messages?.required ?? `Enter the ${field.label}.`;
  }
  return errors;
}

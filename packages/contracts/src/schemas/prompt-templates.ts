import { z } from 'zod';
import type { RuleTriggerType } from '../enums';
import { Id, Timestamp } from './common';

export const PROMPT_PURPOSES = ['ticket-execution', 'schedule-execution'] as const;
export const PromptPurpose = z.enum(PROMPT_PURPOSES);
export type PromptPurpose = z.infer<typeof PromptPurpose>;

/** The prompt a run gets is chosen by the type of its trigger, never by its source. */
export const PROMPT_PURPOSE_BY_TRIGGER: Record<RuleTriggerType, PromptPurpose> = {
  command: 'ticket-execution',
  schedule: 'schedule-execution',
};

export const PROMPT_TEMPLATE_MAX_CHARS = 8000;

export const PROMPT_PLACEHOLDERS = [
  {
    name: 'ticket_url',
    token: '{{ticket_url}}',
    meaning: 'URL of the issue or pull request',
    sample: 'https://github.com/acme/app/issues/42',
  },
  {
    name: 'repository',
    token: '{{repository}}',
    meaning: 'Repository full name',
    sample: 'acme/app',
  },
  {
    name: 'user_args',
    token: '{{user_args}}',
    meaning: 'Text after the slash command',
    sample: 'fix the flaky login test',
  },
] as const;

export type PromptPlaceholderToken = (typeof PROMPT_PLACEHOLDERS)[number]['token'];

export const PROMPT_PREVIEW_VALUES = {
  ticketUrl: 'https://github.com/acme/widgets/issues/7',
  repository: 'acme/widgets',
  userArgs: 'fix the flaky login test',
} as const;

export const DEFAULT_TICKET_PROMPT_TEMPLATE = [
  'Ticket: {{ticket_url}} in {{repository}}. Read it and all its comments before you start, and read it again as you work, because it can change.',
  'Arguments from the user: {{user_args}}',
].join('\n');

/** The prompt of a scheduled run: no ticket exists, so it names only the repository. */
export const DEFAULT_SCHEDULE_PROMPT_TEMPLATE =
  'Repository: {{repository}}. This run was started by a schedule and has no ticket. Work in the checked-out repository.';

export const DEFAULT_PROMPT_TEMPLATES: Record<PromptPurpose, string> = {
  'ticket-execution': DEFAULT_TICKET_PROMPT_TEMPLATE,
  'schedule-execution': DEFAULT_SCHEDULE_PROMPT_TEMPLATE,
};

const PLACEHOLDER_NAMES: Record<PromptPurpose, readonly (typeof PROMPT_PLACEHOLDERS)[number]['name'][]> = {
  'ticket-execution': ['ticket_url', 'repository', 'user_args'],
  'schedule-execution': ['repository'],
};

/** The placeholders a purpose requires and offers, in PROMPT_PLACEHOLDERS order. */
export function placeholdersOf(purpose: PromptPurpose): readonly (typeof PROMPT_PLACEHOLDERS)[number][] {
  return PROMPT_PLACEHOLDERS.filter((p) => PLACEHOLDER_NAMES[purpose].includes(p.name));
}

export type TemplateValidation =
  | { ok: true }
  | { ok: false; reason: 'blank' | 'too_long' | 'missing_placeholders'; missing: PromptPlaceholderToken[] }
  | { ok: false; reason: 'unavailable_placeholders'; unavailable: PromptPlaceholderToken[] };

/** Checks blank, then length, then missing, then unavailable placeholders, so each input has one reason. */
export function validateTemplate(purpose: PromptPurpose, text: string): TemplateValidation {
  if (text.trim() === '') return { ok: false, reason: 'blank', missing: [] };
  if (text.length > PROMPT_TEMPLATE_MAX_CHARS) return { ok: false, reason: 'too_long', missing: [] };
  const offered = placeholdersOf(purpose);
  const missing = offered.filter((p) => !text.includes(p.token)).map((p) => p.token);
  if (missing.length > 0) return { ok: false, reason: 'missing_placeholders', missing };
  const unavailable = PROMPT_PLACEHOLDERS.filter((p) => !offered.includes(p) && text.includes(p.token)).map(
    (p) => p.token,
  );
  if (unavailable.length > 0) return { ok: false, reason: 'unavailable_placeholders', unavailable };
  return { ok: true };
}

const REASON_MESSAGE = {
  blank: 'The template must not be blank.',
  too_long: `The template must be at most ${PROMPT_TEMPLATE_MAX_CHARS} characters.`,
} as const;

/** The message the web and the API both show, or undefined when the text is valid. */
export function templateProblem(purpose: PromptPurpose, text: string): string | undefined {
  const r = validateTemplate(purpose, text);
  if (r.ok) return undefined;
  if (r.reason === 'missing_placeholders') return `Missing required placeholders: ${r.missing.join(', ')}`;
  if (r.reason === 'unavailable_placeholders') {
    const them = r.unavailable.length === 1 ? 'it' : 'them';
    return `Not available in scheduled runs: ${r.unavailable.join(', ')}. Remove ${them}.`;
  }
  return REASON_MESSAGE[r.reason];
}

/** Blank and length only: the placeholder check needs the purpose, which an update does not carry. */
const templateText = z.string().superRefine((text, ctx) => {
  if (text.trim() === '') ctx.addIssue({ code: 'custom', message: REASON_MESSAGE.blank });
  else if (text.length > PROMPT_TEMPLATE_MAX_CHARS) ctx.addIssue({ code: 'custom', message: REASON_MESSAGE.too_long });
});

const checkForPurpose = ({ purpose, template }: { purpose: PromptPurpose; template: string }, ctx: z.RefinementCtx) => {
  const message = templateProblem(purpose, template);
  if (message !== undefined) ctx.addIssue({ code: 'custom', path: ['template'], message });
};

export const PromptTemplateBody = z.object({ template: templateText });
export type PromptTemplateBody = z.infer<typeof PromptTemplateBody>;

export const CreatePromptTemplateRequest = z
  .object({ purpose: PromptPurpose, template: z.string() })
  .superRefine(checkForPurpose);
export type CreatePromptTemplateRequest = z.infer<typeof CreatePromptTemplateRequest>;

export const PromptTemplateDto = z.object({
  id: Id,
  purpose: PromptPurpose,
  template: z.string(),
  updatedAt: Timestamp,
  updatedBy: Id,
  updatedByName: z.string().optional(),
});
export type PromptTemplateDto = z.infer<typeof PromptTemplateDto>;

export const PromptPreviewRequest = z
  .object({ purpose: PromptPurpose.default('ticket-execution'), template: z.string() })
  .superRefine(checkForPurpose);
export type PromptPreviewRequest = z.infer<typeof PromptPreviewRequest>;

export const PromptPreviewResponse = z.object({ text: z.string() });
export type PromptPreviewResponse = z.infer<typeof PromptPreviewResponse>;

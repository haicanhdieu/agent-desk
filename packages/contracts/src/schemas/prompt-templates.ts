import { z } from 'zod';
import { Id, Timestamp } from './common';

export const PROMPT_PURPOSES = ['ticket-execution'] as const;
export const PromptPurpose = z.enum(PROMPT_PURPOSES);
export type PromptPurpose = z.infer<typeof PromptPurpose>;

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
  "Ticket: {{ticket_url}} in {{repository}}. Read it and all its comments before you start, and read it again as you work, because it can change. For a ticket on the code host use its command-line client (for example gh); for a ticket on a board use the board's own API with the credentials your environment gives you (the environment variable AGENTDESK_ACCESS_HELP, when set, says how); if your environment gives none for that board, say so in your report and do not guess.",
  'Arguments from the user: {{user_args}}',
  'When done, report back on the ticket. Never start a comment with a slash: a comment that starts with / is a command to Agent Desk.',
  'RULE: RAM is capped (/sys/fs/cgroup/memory.max); exceeding it kills the pod. You MUST check memory before heavy tasks and order parallel work to fit, and MUST kill unused processes and shells and delete temp files.',
  'Before you end a turn, run `agentdesk-status done "<one-line summary>"` if the task is complete, or `agentdesk-status needs_input "<your question>"` if you need an answer from the human.',
].join('\n');

/** The prompt of a scheduled run: no ticket exists, so it names only the repository. */
export const DEFAULT_SCHEDULE_PROMPT_TEMPLATE = [
  'Repository: {{repository}}. This run was started by a schedule and has no ticket. Work in the checked-out repository.',
  'RULE: RAM is capped (/sys/fs/cgroup/memory.max); exceeding it kills the pod. You MUST check memory before heavy tasks and order parallel work to fit, and MUST kill unused processes and shells and delete temp files.',
  'Before you end a turn, run `agentdesk-status done "<one-line summary>"` if the task is complete, or `agentdesk-status needs_input "<your question>"` if you need an answer from the human.',
].join('\n');

export type TemplateValidation =
  | { ok: true }
  | { ok: false; reason: 'blank' | 'too_long' | 'missing_placeholders'; missing: PromptPlaceholderToken[] };

/** Checks blank, then length, then placeholders, so each input has one deterministic reason. */
export function validateTemplate(text: string): TemplateValidation {
  if (text.trim() === '') return { ok: false, reason: 'blank', missing: [] };
  if (text.length > PROMPT_TEMPLATE_MAX_CHARS) return { ok: false, reason: 'too_long', missing: [] };
  const missing = PROMPT_PLACEHOLDERS.filter((p) => !text.includes(p.token)).map((p) => p.token);
  if (missing.length > 0) return { ok: false, reason: 'missing_placeholders', missing };
  return { ok: true };
}

const REASON_MESSAGE = {
  blank: 'The template must not be blank.',
  too_long: `The template must be at most ${PROMPT_TEMPLATE_MAX_CHARS} characters.`,
} as const;

const templateText = z.string().superRefine((text, ctx) => {
  const r = validateTemplate(text);
  if (r.ok) return;
  ctx.addIssue({
    code: 'custom',
    message:
      r.reason === 'missing_placeholders'
        ? `Missing required placeholders: ${r.missing.join(', ')}`
        : REASON_MESSAGE[r.reason],
  });
});

export const PromptTemplateBody = z.object({ template: templateText });
export type PromptTemplateBody = z.infer<typeof PromptTemplateBody>;

export const CreatePromptTemplateRequest = z.object({ purpose: PromptPurpose, template: templateText });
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

export const PromptPreviewRequest = PromptTemplateBody;
export type PromptPreviewRequest = z.infer<typeof PromptPreviewRequest>;

export const PromptPreviewResponse = z.object({ text: z.string() });
export type PromptPreviewResponse = z.infer<typeof PromptPreviewResponse>;

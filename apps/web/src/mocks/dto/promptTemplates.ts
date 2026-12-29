import {
  DEFAULT_SCHEDULE_PROMPT_TEMPLATE,
  DEFAULT_TICKET_PROMPT_TEMPLATE,
  PromptTemplateDto,
} from '@agentdesk/contracts';
import { MOCK_NOW } from './ids';

/** The platform admin recorded as the editor of a template (the contract wants a UUID; mock sessions use other ids). */
export const PROMPT_EDITOR_ID = 'c4000000-0000-4000-8000-0000000000a1';

/** The id of the nth prompt template row. */
export const promptTemplateId = (n: number) => `c4000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// Fixtures for the platform prompt templates (System prompt page), one per purpose. The built-in defaults have no row,
// so the list is empty until someone saves a custom text.

/** The custom text a customized scenario starts with: all three placeholders, so it saves again unchanged. */
export const customTemplateText = [
  'Work on {{ticket_url}} in {{repository}}.',
  'The person asked: {{user_args}}',
  'Keep the change small and report on the ticket when done.',
].join('\n');

/** The stored custom template, as the API returns it. */
export const promptTemplateDto: PromptTemplateDto = PromptTemplateDto.parse({
  id: promptTemplateId(1),
  purpose: 'ticket-execution',
  template: customTemplateText,
  updatedAt: MOCK_NOW,
  updatedBy: PROMPT_EDITOR_ID,
  updatedByName: 'Alice Moreau',
});

/** The text the page shows for the built-in default. */
export const defaultTemplateText = DEFAULT_TICKET_PROMPT_TEMPLATE;

// The scheduled-run prompt.

/** The built-in scheduled default. */
export const scheduledDefaultTemplateText = DEFAULT_SCHEDULE_PROMPT_TEMPLATE;

/** The custom text a customized scheduled scenario starts with. */
export const scheduledCustomTemplateText = [
  'Work in {{repository}}. A schedule started this run, so there is no ticket.',
  'Open a pull request for any change you make.',
].join('\n');

/** The stored scheduled custom template, as the API returns it. */
export const scheduledPromptTemplateDto: PromptTemplateDto = PromptTemplateDto.parse({
  id: promptTemplateId(2),
  purpose: 'schedule-execution',
  template: scheduledCustomTemplateText,
  updatedAt: MOCK_NOW,
  updatedBy: PROMPT_EDITOR_ID,
  updatedByName: 'Alice Moreau',
});

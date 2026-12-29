import { describe, expect, it } from 'vitest';
import {
  CreatePromptTemplateRequest,
  DEFAULT_PROMPT_TEMPLATES,
  DEFAULT_SCHEDULE_PROMPT_TEMPLATE,
  DEFAULT_TICKET_PROMPT_TEMPLATE,
  placeholdersOf,
  PROMPT_PLACEHOLDERS,
  PROMPT_PREVIEW_VALUES,
  PROMPT_PURPOSE_BY_TRIGGER,
  PROMPT_PURPOSES,
  PROMPT_TEMPLATE_MAX_CHARS,
  PromptPreviewRequest,
  PromptPreviewResponse,
  PromptPurpose,
  PromptTemplateBody,
  PromptTemplateDto,
  templateProblem,
  validateTemplate,
} from './prompt-templates';
import { RuleTriggerType } from '../enums';

const ALL_TOKENS = '{{ticket_url}} {{repository}} {{user_args}}';

describe('validateTemplate', () => {
  it('accepts the default template', () => {
    expect(validateTemplate('ticket-execution', DEFAULT_TICKET_PROMPT_TEMPLATE)).toEqual({ ok: true });
  });

  it.each(['', ' \n '])('rejects %j as blank', (text) => {
    expect(validateTemplate('ticket-execution', text)).toEqual({ ok: false, reason: 'blank', missing: [] });
  });

  it('rejects 8001 characters as too_long and accepts exactly 8000', () => {
    const pad = (n: number) => `${ALL_TOKENS}${'x'.repeat(n - ALL_TOKENS.length)}`;
    expect(PROMPT_TEMPLATE_MAX_CHARS).toBe(8000);
    expect(validateTemplate('ticket-execution', pad(8000))).toEqual({ ok: true });
    expect(validateTemplate('ticket-execution', pad(8001))).toEqual({ ok: false, reason: 'too_long', missing: [] });
  });

  it('checks blank before length before placeholders', () => {
    expect(validateTemplate('ticket-execution', 'x'.repeat(8001))).toMatchObject({ reason: 'too_long' });
    expect(validateTemplate('ticket-execution', 'short with no tokens')).toMatchObject({
      reason: 'missing_placeholders',
    });
  });

  it('reports the missing tokens in placeholder order', () => {
    expect(validateTemplate('ticket-execution', 'only {{repository}} here')).toEqual({
      ok: false,
      reason: 'missing_placeholders',
      missing: ['{{ticket_url}}', '{{user_args}}'],
    });
  });

  it('treats {{ticketurl}} as a missing {{ticket_url}}', () => {
    const r = validateTemplate('ticket-execution', '{{ticketurl}} {{repository}} {{user_args}}');
    expect(r).toEqual({ ok: false, reason: 'missing_placeholders', missing: ['{{ticket_url}}'] });
  });

  it('accepts a template holding all three tokens', () => {
    expect(validateTemplate('ticket-execution', ALL_TOKENS)).toEqual({ ok: true });
  });
});

describe('DEFAULT_TICKET_PROMPT_TEMPLATE (BR-13)', () => {
  it('is exactly the ticket line and the arguments line (#694)', () => {
    expect(DEFAULT_TICKET_PROMPT_TEMPLATE.split('\n')).toEqual([
      'Ticket: {{ticket_url}} in {{repository}}. Read it and all its comments before you start, and read it again as you work, because it can change.',
      'Arguments from the user: {{user_args}}',
    ]);
  });

  it('no longer says how to read a ticket on the code host or on a board, and names no provider (#694)', () => {
    const t = DEFAULT_TICKET_PROMPT_TEMPLATE;
    for (const gone of ['command-line client', "board's own API", 'AGENTDESK_ACCESS_HELP', 'do not guess']) {
      expect(t).not.toContain(gone);
    }
    expect(t).not.toContain('{{cli}}');
    expect(t.toLowerCase()).not.toContain('github');
  });

  it.each(['{{ticket_url}}', '{{repository}}', '{{user_args}}'])(
    'still requires %s: the default without it is refused (#694)',
    (token) => {
      expect(validateTemplate('ticket-execution', DEFAULT_TICKET_PROMPT_TEMPLATE.replaceAll(token, ''))).toEqual({
        ok: false,
        reason: 'missing_placeholders',
        missing: [token],
      });
    },
  );
});

describe('prompt per trigger type', () => {
  const S = 'schedule-execution';

  it('the Scheduled default is exactly the repository line', () => {
    expect(DEFAULT_SCHEDULE_PROMPT_TEMPLATE).toBe(
      'Repository: {{repository}}. This run was started by a schedule and has no ticket. Work in the checked-out repository.',
    );
  });

  it('every trigger type has a purpose and a default that passes its own validation', () => {
    expect(PROMPT_PURPOSE_BY_TRIGGER).toEqual({ command: 'ticket-execution', schedule: 'schedule-execution' });
    for (const type of RuleTriggerType.options) {
      const purpose = PROMPT_PURPOSE_BY_TRIGGER[type];
      expect(validateTemplate(purpose, DEFAULT_PROMPT_TEMPLATES[purpose])).toEqual({ ok: true });
    }
  });

  it.each([
    ['', 'The template must not be blank.'],
    [' \n ', 'The template must not be blank.'],
    [`{{repository}}${'a'.repeat(7987)}`, 'The template must be at most 8000 characters.'],
    ['Run the schedule.', 'Missing required placeholders: {{repository}}'],
    ['{{ repository }}', 'Missing required placeholders: {{repository}}'],
    ['{{ticket_url}} {{user_args}}', 'Missing required placeholders: {{repository}}'],
    ['{{repository}} {{ticket_url}}', 'Not available in scheduled runs: {{ticket_url}}. Remove it.'],
    ['{{repository}} {{user_args}}', 'Not available in scheduled runs: {{user_args}}. Remove it.'],
    [
      '{{user_args}} {{repository}} {{ticket_url}}',
      'Not available in scheduled runs: {{ticket_url}}, {{user_args}}. Remove them.',
    ],
  ])('schedule: %j is refused with one reason', (text, message) => {
    expect(templateProblem(S, text)).toBe(message);
  });

  it.each([`{{repository}}${'a'.repeat(7986)}`, '{{repository}}', '{{repository}} {{branch}}'])(
    'schedule: a valid text is accepted (%#)',
    (text) => expect(templateProblem(S, text)).toBeUndefined(),
  );

  it('schedule: an unavailable placeholder has its own reason', () => {
    expect(validateTemplate(S, '{{repository}} {{ticket_url}}')).toEqual({
      ok: false,
      reason: 'unavailable_placeholders',
      unavailable: ['{{ticket_url}}'],
    });
  });

  it.each([
    ['', 'The template must not be blank.'],
    [`${ALL_TOKENS}${'a'.repeat(8001 - ALL_TOKENS.length)}`, 'The template must be at most 8000 characters.'],
    ['{{repository}} {{user_args}}', 'Missing required placeholders: {{ticket_url}}'],
    ['{{ticket_url}} {{user_args}}', 'Missing required placeholders: {{repository}}'],
    ['{{ticket_url}} {{repository}}', 'Missing required placeholders: {{user_args}}'],
    ['Do the work.', 'Missing required placeholders: {{ticket_url}}, {{repository}}, {{user_args}}'],
  ])('ticket trigger type: %j keeps its reason', (text, message) => {
    expect(templateProblem('ticket-execution', text)).toBe(message);
  });

  it('each trigger type offers its own placeholders', () => {
    expect(placeholdersOf(S).map((p) => p.token)).toEqual(['{{repository}}']);
    expect(placeholdersOf('ticket-execution')).toEqual(PROMPT_PLACEHOLDERS);
  });

  it('CreatePromptTemplateRequest checks each trigger type at the template path', () => {
    const scheduled = { purpose: S, template: '{{repository}}' };
    expect(CreatePromptTemplateRequest.parse(scheduled)).toEqual(scheduled);
    for (const purpose of PROMPT_PURPOSES) {
      const bad = CreatePromptTemplateRequest.safeParse({ purpose, template: 'nothing here' });
      expect(bad.error?.issues.map((i) => [i.path, i.message])).toEqual([
        [['template'], templateProblem(purpose, 'nothing here')],
      ]);
    }
  });

  it('PromptPreviewRequest checks the schedule trigger type and defaults to the ticket prompt', () => {
    expect(PromptPreviewRequest.parse({ template: ALL_TOKENS }).purpose).toBe('ticket-execution');
    expect(PromptPreviewRequest.safeParse({ purpose: S, template: '{{repository}}' }).success).toBe(true);
    expect(PromptPreviewRequest.safeParse({ template: '{{repository}}' }).success).toBe(false);
    const bad = PromptPreviewRequest.safeParse({ purpose: S, template: ALL_TOKENS });
    expect(bad.error?.issues[0]?.path).toEqual(['template']);
  });
});

describe('prompt constants', () => {
  it('lists the three placeholders with their samples', () => {
    expect(PROMPT_PURPOSES).toEqual(['ticket-execution', 'schedule-execution']);
    expect(PromptPurpose.parse('ticket-execution')).toBe('ticket-execution');
    expect(PromptPurpose.safeParse('x').success).toBe(false);
    expect(PROMPT_PLACEHOLDERS.map((p) => [p.name, p.token, p.sample])).toEqual([
      ['ticket_url', '{{ticket_url}}', 'https://github.com/acme/app/issues/42'],
      ['repository', '{{repository}}', 'acme/app'],
      ['user_args', '{{user_args}}', 'fix the flaky login test'],
    ]);
    for (const p of PROMPT_PLACEHOLDERS) expect(p.meaning.length).toBeGreaterThan(0);
  });

  it('fixes the preview values', () => {
    expect(PROMPT_PREVIEW_VALUES).toEqual({
      ticketUrl: 'https://github.com/acme/widgets/issues/7',
      repository: 'acme/widgets',
      userArgs: 'fix the flaky login test',
    });
  });
});

describe('prompt template schemas', () => {
  it('PromptTemplateBody checks blank and length only, on the template path', () => {
    expect(PromptTemplateBody.safeParse({ template: 'nothing here' }).success).toBe(true);
    for (const template of ['', 'a'.repeat(8001)]) {
      const bad = PromptTemplateBody.safeParse({ template });
      expect(bad.error?.issues.map((i) => i.path)).toEqual([['template']]);
    }
  });

  it('CreatePromptTemplateRequest needs a purpose and a valid template', () => {
    expect(CreatePromptTemplateRequest.safeParse({ purpose: 'ticket-execution', template: ALL_TOKENS }).success).toBe(
      true,
    );
    expect(CreatePromptTemplateRequest.safeParse({ template: ALL_TOKENS }).success).toBe(false);
    const bad = CreatePromptTemplateRequest.safeParse({ purpose: 'ticket-execution', template: '' });
    expect(bad.error?.issues[0]?.path).toEqual(['template']);
  });

  it('PromptTemplateDto parses with and without updatedByName', () => {
    const dto = {
      id: '00000000-0000-4000-8000-000000000001',
      purpose: 'ticket-execution',
      template: ALL_TOKENS,
      updatedAt: '2026-12-05T10:00:00.000Z',
      updatedBy: '00000000-0000-4000-8000-000000000002',
    };
    expect(PromptTemplateDto.safeParse(dto).success).toBe(true);
    expect(PromptTemplateDto.safeParse({ ...dto, updatedByName: 'Ada' }).success).toBe(true);
    expect(PromptTemplateDto.safeParse({ ...dto, purpose: 'x' }).success).toBe(false);
  });

  it('preview request takes a template and the response holds text', () => {
    expect(PromptPreviewRequest.safeParse({ template: ALL_TOKENS }).success).toBe(true);
    expect(PromptPreviewResponse.parse({ text: 'hi' })).toEqual({ text: 'hi' });
  });
});

import { describe, expect, it } from 'vitest';
import {
  CreatePromptTemplateRequest,
  DEFAULT_SCHEDULE_PROMPT_TEMPLATE,
  DEFAULT_TICKET_PROMPT_TEMPLATE,
  PROMPT_PLACEHOLDERS,
  PROMPT_PREVIEW_VALUES,
  PROMPT_PURPOSES,
  PROMPT_TEMPLATE_MAX_CHARS,
  PromptPreviewRequest,
  PromptPreviewResponse,
  PromptPurpose,
  PromptTemplateBody,
  PromptTemplateDto,
  validateTemplate,
} from './prompt-templates';

const ALL_TOKENS = '{{ticket_url}} {{repository}} {{user_args}}';

describe('validateTemplate', () => {
  it('accepts the default template', () => {
    expect(validateTemplate(DEFAULT_TICKET_PROMPT_TEMPLATE)).toEqual({ ok: true });
  });

  it.each(['', ' \n '])('rejects %j as blank', (text) => {
    expect(validateTemplate(text)).toEqual({ ok: false, reason: 'blank', missing: [] });
  });

  it('rejects 8001 characters as too_long and accepts exactly 8000', () => {
    const pad = (n: number) => `${ALL_TOKENS}${'x'.repeat(n - ALL_TOKENS.length)}`;
    expect(PROMPT_TEMPLATE_MAX_CHARS).toBe(8000);
    expect(validateTemplate(pad(8000))).toEqual({ ok: true });
    expect(validateTemplate(pad(8001))).toEqual({ ok: false, reason: 'too_long', missing: [] });
  });

  it('checks blank before length before placeholders', () => {
    expect(validateTemplate('x'.repeat(8001))).toMatchObject({ reason: 'too_long' });
    expect(validateTemplate('short with no tokens')).toMatchObject({ reason: 'missing_placeholders' });
  });

  it('reports the missing tokens in placeholder order', () => {
    expect(validateTemplate('only {{repository}} here')).toEqual({
      ok: false,
      reason: 'missing_placeholders',
      missing: ['{{ticket_url}}', '{{user_args}}'],
    });
  });

  it('treats {{ticketurl}} as a missing {{ticket_url}}', () => {
    const r = validateTemplate('{{ticketurl}} {{repository}} {{user_args}}');
    expect(r).toEqual({ ok: false, reason: 'missing_placeholders', missing: ['{{ticket_url}}'] });
  });

  it('accepts a template holding all three tokens', () => {
    expect(validateTemplate(ALL_TOKENS)).toEqual({ ok: true });
  });
});

describe('DEFAULT_TICKET_PROMPT_TEMPLATE (BR-13)', () => {
  it('is the agreed ticket and args lines, then the report, RAM and status lines (#694)', () => {
    expect(DEFAULT_TICKET_PROMPT_TEMPLATE.split('\n')).toEqual([
      'Ticket: {{ticket_url}} in {{repository}}. Read it and all its comments before you start, and read it again as you work, because it can change.',
      'Arguments from the user: {{user_args}}',
      'When done, report back on the ticket. Never start a comment with a slash: a comment that starts with / is a command to Agent Desk.',
      'RULE: RAM is capped (/sys/fs/cgroup/memory.max); exceeding it kills the pod. You MUST check memory before heavy tasks and order parallel work to fit, and MUST kill unused processes and shells and delete temp files.',
      'Before you end a turn, run `agentdesk-status done "<one-line summary>"` if the task is complete, or `agentdesk-status needs_input "<your question>"` if you need an answer from the human.',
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
      expect(validateTemplate(DEFAULT_TICKET_PROMPT_TEMPLATE.replaceAll(token, ''))).toEqual({
        ok: false,
        reason: 'missing_placeholders',
        missing: [token],
      });
    },
  );
});

describe('DEFAULT_SCHEDULE_PROMPT_TEMPLATE', () => {
  const t = DEFAULT_SCHEDULE_PROMPT_TEMPLATE;
  it('uses the repository placeholder only and has no ticket line', () => {
    expect(t).toContain('{{repository}}');
    expect(t.match(/\{\{[a-z_]+\}\}/g)).toEqual(['{{repository}}']);
    expect(t).not.toContain('{{ticket_url}}');
    expect(t).not.toContain('{{user_args}}');
    expect(t).not.toContain('report back on the ticket');
    expect(t).not.toContain('Ticket:');
  });
  it('keeps the RAM and agentdesk-status lines', () => {
    expect(t).toContain('/sys/fs/cgroup/memory.max');
    expect(t).toContain('agentdesk-status done');
    expect(t).toContain('agentdesk-status needs_input');
  });
});

describe('prompt constants', () => {
  it('lists the three placeholders with their samples', () => {
    expect(PROMPT_PURPOSES).toEqual(['ticket-execution']);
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
  it('PromptTemplateBody refines with validateTemplate on the template path', () => {
    expect(PromptTemplateBody.safeParse({ template: ALL_TOKENS }).success).toBe(true);
    const bad = PromptTemplateBody.safeParse({ template: 'nothing here' });
    expect(bad.success).toBe(false);
    expect(bad.error?.issues[0]?.path).toEqual(['template']);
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

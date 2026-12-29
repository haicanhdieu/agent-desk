import { describe, expect, it, vi } from 'vitest';
import type { Ticket, TicketEvent } from '@agentdesk/plugin-sdk';
import {
  DEFAULT_SCHEDULE_PROMPT_TEMPLATE,
  DEFAULT_TICKET_PROMPT_TEMPLATE,
  PROMPT_PREVIEW_VALUES,
  type CommandTriggerConfig,
  type TriggerConfig,
} from '@agentdesk/contracts';
import { buildPrompt, promptSourceOf, renderPromptTemplate } from '../src/router/prompt';
import { parseCommand } from '../src/router/parse-command';
import { parseReply } from '../src/router/parse-reply';
import { routeEvent, type OwnerCheck, type RouteInput, type RuleRow } from '../src/router/route-event';

const rule = (
  over: Partial<Omit<RuleRow, 'trigger'>> & Partial<CommandTriggerConfig> & { trigger?: TriggerConfig } = {},
): RuleRow => {
  const { command, labelFilter, target, trigger, ...rest } = over;
  return {
    id: 'r1',
    name: 'code-review',
    agentId: 'a1',
    model: null,
    effort: null,
    skillName: 'code-review',
    prompt: null,
    enabled: true,
    ...rest,
    trigger: trigger ?? {
      type: 'command',
      command: command ?? 'code-review',
      labelFilter: labelFilter ?? [],
      target: target ?? 'any',
    },
  };
};

const event = (over: Partial<TicketEvent> = {}): TicketEvent => ({
  deliveryId: 'd1',
  commentId: 'c1',
  externalId: 'x1',
  path: 'acme/app',
  ticketRef: 'acme/app#7',
  ticketKind: 'issue',
  body: '/code-review fast',
  author: 'alice',
  authorTrusted: true,
  createdAt: '2026-11-12T00:00:00Z',
  ...over,
});

const ticketOf = (over: Partial<Ticket> = {}): Ticket => ({
  ref: 'acme/app#7',
  kind: 'issue',
  title: 't',
  url: 'u',
  labels: [],
  linkedRefs: [],
  ...over,
});

const OWNER_OK: OwnerCheck = { kind: 'ok', userId: 'u1', originRunId: null };

function input(over: Partial<RouteInput> = {}) {
  const ticket = vi.fn(async () => ticketOf());
  const base: RouteInput = {
    event: event(),
    project: { id: 'p1', maxRunsPerTicket: 3 },
    rules: [rule()],
    ticket,
    counts: { runsForTicket: 0, activeSkillsOnTicket: [], activeRuleIdsOnTicket: [] },
    botLogin: 'agentdesk[bot]',
    owner: async () => OWNER_OK,
    ...over,
  };
  return { base, ticket: base.ticket as unknown as ReturnType<typeof vi.fn> };
}

describe('parseCommand', () => {
  it.each([
    ['/code-review fast', { command: 'code-review', args: 'fast' }],
    ['/code-review', { command: 'code-review', args: '' }],
    ['/code-review   spaced out  ', { command: 'code-review', args: 'spaced out' }],
    ['/a1-b\nsecond line', { command: 'a1-b', args: '' }],
    ['/x\targ', { command: 'x', args: 'arg' }],
    ['/x $(rm -rf /) `id`', { command: 'x', args: '$(rm -rf /) `id`' }],
    ['/x a\r\nnext', { command: 'x', args: 'a' }],
    ['hi\n/code-review', null],
    ['/Code', null],
    ['/', null],
    ['/code_review', null],
    ['/code-review: now', null],
    [' /code-review', null],
    ['', null],
  ])('parses %j', (body, expected) => {
    expect(parseCommand(body)).toEqual(expected);
  });
});

describe('parseCommand hardening', () => {
  it('parses a 65k adversarial padded line quickly', () => {
    const t = performance.now();
    expect(parseCommand('/x' + ' '.repeat(65000) + 'a\rb')).toBeNull();
    expect(performance.now() - t).toBeLessThan(200);
    const t2 = performance.now();
    expect(parseCommand('/x' + ' '.repeat(900) + 'a\rb')).toEqual({ command: 'x', args: 'a' });
    expect(performance.now() - t2).toBeLessThan(200);
  });

  it.each([
    ['/x a\u2028b', { command: 'x', args: 'a' }],
    ['/x a\u2029b', { command: 'x', args: 'a' }],
    ['/x a\rb', { command: 'x', args: 'a' }],
    ['/x\rfoo', { command: 'x', args: '' }],
    ['/x\u2028foo', { command: 'x', args: '' }],
  ])('cuts the first line at %j', (body, expected) => {
    expect(parseCommand(body)).toEqual(expected);
  });

  it('rejects first lines over 1000 chars and accepts exactly 1000', () => {
    expect(parseCommand('/x ' + 'a'.repeat(997))).toEqual({ command: 'x', args: 'a'.repeat(997) });
    expect(parseCommand('/x ' + 'a'.repeat(998))).toBeNull();
  });
});

describe('routeEvent', () => {
  it('routes an authorized comment to a run', async () => {
    const { base } = input();
    const d = await routeEvent(base);
    expect(d).toMatchObject({ kind: 'run', command: 'code-review', args: 'fast' });
    if (d.kind === 'run') {
      expect(d.rule.id).toBe('r1');
      expect(d.ticket).toBeNull();
    }
  });

  it('ignores a comment without a command', async () => {
    const d = await routeEvent(input({ event: event({ body: 'hi\n/code-review' }) }).base);
    expect(d).toMatchObject({ kind: 'ignored', outcome: 'ignored_no_command' });
  });

  it('checks the command before authorization', async () => {
    const d = await routeEvent(input({ event: event({ body: 'hello', authorTrusted: false }) }).base);
    expect(d).toMatchObject({ outcome: 'ignored_no_command' });
  });

  it('rejects an author the plugin did not mark trusted', async () => {
    const d = await routeEvent(input({ event: event({ authorTrusted: false }) }).base);
    expect(d).toMatchObject({ kind: 'ignored', outcome: 'ignored_unauthorized' });
  });

  it('accepts an author the plugin marked trusted', async () => {
    const d = await routeEvent(input({ event: event({ authorTrusted: true }) }).base);
    expect(d.kind).toBe('run');
  });

  it('accepts the bot author when it is not trusted', async () => {
    const d = await routeEvent(input({ event: event({ author: 'agentdesk[bot]', authorTrusted: false }) }).base);
    expect(d.kind).toBe('run');
  });

  it('does not treat an empty botLogin as matching an empty author', async () => {
    const d = await routeEvent(input({ event: event({ author: '', authorTrusted: false }), botLogin: '' }).base);
    expect(d).toMatchObject({ outcome: 'ignored_unauthorized' });
  });

  it('checks authorization before rule lookup', async () => {
    const d = await routeEvent(input({ event: event({ authorTrusted: false }), rules: [] }).base);
    expect(d).toMatchObject({ outcome: 'ignored_unauthorized' });
  });

  it('ignores an unknown command', async () => {
    const d = await routeEvent(input({ rules: [rule({ command: 'other' })] }).base);
    expect(d).toMatchObject({ outcome: 'ignored_no_rule' });
  });

  it('ignores a disabled rule', async () => {
    const d = await routeEvent(input({ rules: [rule({ enabled: false })] }).base);
    expect(d).toMatchObject({ outcome: 'ignored_rule_disabled' });
  });

  it('a schedule spawner never matches a comment, even one named like its name', async () => {
    const schedule = rule({ name: 'code-review', trigger: { type: 'schedule', cron: '0 9 * * 1', timeZone: 'UTC' } });
    const d = await routeEvent(input({ rules: [schedule] }).base);
    expect(d).toMatchObject({ outcome: 'ignored_no_rule' });
  });

  it('a command spawner matches by its trigger command, not its name', async () => {
    const d = await routeEvent(input({ rules: [rule({ name: 'Nightly review', command: 'code-review' })] }).base);
    expect(d).toMatchObject({ kind: 'run', rule: { id: 'r1' } });
  });

  it('matches the rule by command and reports it when disabled', async () => {
    const d = await routeEvent(input({ rules: [rule({ command: 'x' }), rule({ enabled: false })] }).base);
    expect(d).toMatchObject({ outcome: 'ignored_rule_disabled' });
  });

  it.each([
    ['pr', 'issue', 'ignored_target'],
    ['issue', 'pr', 'ignored_target'],
    ['issue', 'issue', 'run'],
    ['pr', 'pr', 'run'],
    ['any', 'issue', 'run'],
    ['any', 'pr', 'run'],
  ] as const)('rule target %s on a %s', async (target, kind, expected) => {
    const d = await routeEvent(input({ event: event({ ticketKind: kind }), rules: [rule({ target })] }).base);
    expect(d.kind === 'run' ? 'run' : d.outcome).toBe(expected);
  });

  it('reports the missing label', async () => {
    const { base } = input({ rules: [rule({ labelFilter: ['ready', 'bug'] })] });
    (base.ticket as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(
      ticketOf({ labels: [{ name: 'ready', color: 'fff' }] }),
    );
    const d = await routeEvent(base);
    expect(d).toMatchObject({ outcome: 'ignored_labels' });
    expect(d.kind === 'ignored' && d.detail).toContain('bug');
  });

  it('requires every label, compares case-insensitively and returns the ticket', async () => {
    const { base } = input({ rules: [rule({ labelFilter: ['Ready', 'bug'] })] });
    const t = ticketOf({
      labels: [
        { name: 'READY', color: 'fff' },
        { name: 'Bug', color: 'fff' },
        { name: 'extra', color: 'fff' },
      ],
    });
    (base.ticket as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(t);
    const d = await routeEvent(base);
    expect(d.kind).toBe('run');
    if (d.kind === 'run') expect(d.ticket).toEqual(t);
  });

  it('ignores at max runs, allows below it', async () => {
    const at = await routeEvent(
      input({ counts: { runsForTicket: 3, activeSkillsOnTicket: [], activeRuleIdsOnTicket: [] } }).base,
    );
    expect(at).toMatchObject({ outcome: 'ignored_max_runs' });
    const over = await routeEvent(
      input({ counts: { runsForTicket: 4, activeSkillsOnTicket: [], activeRuleIdsOnTicket: [] } }).base,
    );
    expect(over).toMatchObject({ outcome: 'ignored_max_runs' });
    const below = await routeEvent(
      input({ counts: { runsForTicket: 2, activeSkillsOnTicket: [], activeRuleIdsOnTicket: [] } }).base,
    );
    expect(below.kind).toBe('run');
  });

  it('a zero limit means unlimited: allows a run however many the ticket already has', async () => {
    for (const runsForTicket of [0, 3, 10, 51, 500]) {
      const d = await routeEvent(
        input({
          project: { id: 'p1', maxRunsPerTicket: 0 },
          counts: { runsForTicket, activeSkillsOnTicket: [], activeRuleIdsOnTicket: [] },
        }).base,
      );
      expect(d.kind).toBe('run');
    }
  });

  it('a zero limit still ignores while the same skill is active', async () => {
    const d = await routeEvent(
      input({
        project: { id: 'p1', maxRunsPerTicket: 0 },
        counts: { runsForTicket: 60, activeSkillsOnTicket: ['code-review'], activeRuleIdsOnTicket: [] },
      }).base,
    );
    expect(d).toMatchObject({ outcome: 'ignored_active_run' });
  });

  it('ignores while the same skill is active, not other skills', async () => {
    const same = await routeEvent(
      input({ counts: { runsForTicket: 0, activeSkillsOnTicket: ['code-review'], activeRuleIdsOnTicket: [] } }).base,
    );
    expect(same).toMatchObject({ outcome: 'ignored_active_run' });
    const other = await routeEvent(
      input({ counts: { runsForTicket: 0, activeSkillsOnTicket: ['triage'], activeRuleIdsOnTicket: [] } }).base,
    );
    expect(other.kind).toBe('run');
  });

  it('a prompt rule is blocked by its own active run, by rule id', async () => {
    const promptRule = rule({ id: 'p1', command: 'triage', skillName: null, prompt: 'Triage this.' });
    const base = input({
      event: event({ body: '/triage' }),
      rules: [promptRule],
      counts: { runsForTicket: 0, activeSkillsOnTicket: [], activeRuleIdsOnTicket: ['p1'] },
    }).base;
    expect(await routeEvent(base)).toEqual({
      kind: 'ignored',
      outcome: 'ignored_active_run',
      detail: 'rule /triage already has an active run on this ticket',
    });
  });

  it('an active prompt run blocks neither another prompt rule nor a skill rule', async () => {
    const other = rule({ id: 'p2', command: 'triage', skillName: null, prompt: 'Triage this.' });
    const counts = { runsForTicket: 0, activeSkillsOnTicket: [], activeRuleIdsOnTicket: ['p1'] };
    const promptRun = await routeEvent(input({ event: event({ body: '/triage' }), rules: [other], counts }).base);
    expect(promptRun.kind).toBe('run');
    const skillRun = await routeEvent(input({ rules: [rule()], counts }).base);
    expect(skillRun.kind).toBe('run');
  });

  it('a prompt rule is not blocked by an active skill of the same name', async () => {
    const promptRule = rule({ id: 'p1', command: 'code-review', skillName: null, prompt: 'Review.' });
    const counts = { runsForTicket: 0, activeSkillsOnTicket: ['code-review'], activeRuleIdsOnTicket: [] };
    const d = await routeEvent(input({ rules: [promptRule], counts }).base);
    expect(d.kind).toBe('run');
  });

  it('applies max runs before the active-run guard', async () => {
    const d = await routeEvent(
      input({ counts: { runsForTicket: 3, activeSkillsOnTicket: ['code-review'], activeRuleIdsOnTicket: [] } }).base,
    );
    expect(d).toMatchObject({ outcome: 'ignored_max_runs' });
  });

  it('does not call ticket() when the event carries a kind and the rule has no labels', async () => {
    const { base, ticket } = input();
    await routeEvent(base);
    expect(ticket).not.toHaveBeenCalled();
  });

  it('calls ticket() once when the kind is unknown and the rule has labels, and uses its kind', async () => {
    const { base, ticket } = input({
      event: event({ ticketKind: undefined }),
      rules: [rule({ target: 'pr', labelFilter: ['ready'] })],
    });
    ticket.mockResolvedValue(ticketOf({ kind: 'pr', labels: [{ name: 'ready', color: 'fff' }] }));
    const d = await routeEvent(base);
    expect(d.kind).toBe('run');
    expect(ticket).toHaveBeenCalledTimes(1);
  });

  it('fetches the ticket for the kind when the rule has no labels', async () => {
    const { base, ticket } = input({ event: event({ ticketKind: undefined }), rules: [rule({ target: 'pr' })] });
    const d = await routeEvent(base);
    expect(d).toMatchObject({ outcome: 'ignored_target' });
    expect(ticket).toHaveBeenCalledTimes(1);
  });

  it('fetches the ticket when the kind is unknown even if the rule targets any, so the caller gets it', async () => {
    const { base, ticket } = input({ event: event({ ticketKind: undefined }) });
    const d = await routeEvent(base);
    expect(d.kind === 'run' && d.ticket).toBeTruthy();
    expect(ticket).toHaveBeenCalledTimes(1);
  });

  it('does not call ticket() for events rejected before the target step', async () => {
    const { base, ticket } = input({
      event: event({ ticketKind: undefined, authorTrusted: false }),
      rules: [rule({ labelFilter: ['x'] })],
    });
    await routeEvent(base);
    expect(ticket).not.toHaveBeenCalled();
  });

  it('an untrusted author is ignored_unauthorized and the owner lookup never runs', async () => {
    const owner = vi.fn(async () => OWNER_OK);
    const d = await routeEvent(input({ event: event({ authorTrusted: false }), owner }).base);
    expect(d).toMatchObject({ kind: 'ignored', outcome: 'ignored_unauthorized' });
    expect(owner).not.toHaveBeenCalled();
  });

  it('a comment without a command never runs the owner lookup', async () => {
    const owner = vi.fn(async () => OWNER_OK);
    await routeEvent(input({ event: event({ body: 'hello' }), owner }).base);
    expect(owner).not.toHaveBeenCalled();
  });

  it('an unlinked owner is ignored_owner_unlinked even when no rule exists (owner before rule)', async () => {
    const owner = vi.fn(async (): Promise<OwnerCheck> => ({
      kind: 'ignored',
      outcome: 'ignored_owner_unlinked',
      detail: 'not linked',
    }));
    const d = await routeEvent(input({ rules: [], owner }).base);
    expect(d).toEqual({ kind: 'ignored', outcome: 'ignored_owner_unlinked', detail: 'not linked' });
    expect(owner).toHaveBeenCalledTimes(1);
  });

  it('an owner without run:create is ignored_owner_not_permitted and the ticket is not fetched', async () => {
    const owner = async (): Promise<OwnerCheck> => ({
      kind: 'ignored',
      outcome: 'ignored_owner_not_permitted',
      detail: 'no permission',
    });
    const { base, ticket } = input({ event: event({ ticketKind: undefined }), owner });
    const d = await routeEvent(base);
    expect(d).toMatchObject({ kind: 'ignored', outcome: 'ignored_owner_not_permitted' });
    expect(ticket).not.toHaveBeenCalled();
  });

  it('a permitted owner is carried on the run decision, with its origin run', async () => {
    const owner = async (): Promise<OwnerCheck> => ({ kind: 'ok', userId: 'u9', originRunId: 'run-1' });
    const d = await routeEvent(input({ owner }).base);
    expect(d).toMatchObject({ kind: 'run', owner: { userId: 'u9', originRunId: 'run-1' } });
  });

  it('keeps args as untrusted text', async () => {
    const d = await routeEvent(input({ event: event({ body: '/code-review ${HOME}; rm -rf /' }) }).base);
    expect(d).toMatchObject({ kind: 'run', args: '${HOME}; rm -rf /' });
  });
});

const TEMPLATE = 'Ticket: {{ticket_url}} in {{repository}}.\nArgs: {{user_args}}\nDone.';

const baseInput = {
  template: TEMPLATE,
  ticketKind: 'issue' as const,
  ticketRef: '#7',
  ticketUrl: 'https://example.test/acme/app/issues/7',
  repoPath: 'acme/app',
  args: 'fast',
};

describe('renderPromptTemplate', () => {
  const v = { ticketUrl: 'https://example.test/i/7', repository: 'acme/app', userArgs: 'fast' };

  it('fills the three placeholders', () => {
    expect(renderPromptTemplate('{{ticket_url}}|{{repository}}|{{user_args}}', v)).toBe(
      'https://example.test/i/7|acme/app|fast',
    );
  });

  it('keeps an unknown placeholder literal', () => {
    expect(renderPromptTemplate('a {{x}} b', v)).toBe('a {{x}} b');
  });

  it('keeps placeholders typed inside args literal', () => {
    expect(renderPromptTemplate('{{user_args}}', { ...v, userArgs: 'see {{ticket_url}} and {{x}}' })).toBe(
      'see {{ticket_url}} and {{x}}',
    );
  });

  it('does not expand a placeholder inside a value again', () => {
    expect(renderPromptTemplate('{{ticket_url}} {{user_args}}', { ...v, ticketUrl: '{{repository}}' })).toBe(
      '{{repository}} fast',
    );
  });

  it('inserts $&, $1 and backticks as typed', () => {
    expect(renderPromptTemplate('{{user_args}}', { ...v, userArgs: '$& $1 $$ `x`' })).toBe('$& $1 $$ `x`');
  });

  it('collapses multi-line values to one line', () => {
    const out = renderPromptTemplate('{{user_args}}', { ...v, userArgs: 'l1\nl2\r\nl3 l4' });
    expect(out).toBe('l1 l2 l3 l4');
  });

  it('renders empty args as an empty value', () => {
    expect(renderPromptTemplate('Args: {{user_args}}', { ...v, userArgs: '' })).toBe('Args: ');
  });

  it('renders the default template', () => {
    const out = renderPromptTemplate(DEFAULT_TICKET_PROMPT_TEMPLATE, PROMPT_PREVIEW_VALUES);
    expect(out).toContain('Ticket: https://github.com/acme/widgets/issues/7 in acme/widgets.');
    expect(out).toContain('Arguments from the user: fix the flaky login test');
    expect(out).not.toContain('{{');
  });
});

describe('buildPrompt', () => {
  it('puts the skill line first, then the rendered template', () => {
    expect(buildPrompt({ ...baseInput, skillName: 'code-review' })).toBe(
      [
        'Use the skill "code-review" on issue #7 in acme/app.',
        'Ticket: https://example.test/acme/app/issues/7 in acme/app.',
        'Args: fast',
        'Done.',
      ].join('\n'),
    );
  });

  it('puts a custom prompt as written first, then the rendered template', () => {
    expect(buildPrompt({ ...baseInput, customPrompt: 'Triage this.\nAdd labels.' })).toBe(
      [
        'Triage this.',
        'Add labels.',
        'Ticket: https://example.test/acme/app/issues/7 in acme/app.',
        'Args: fast',
        'Done.',
      ].join('\n'),
    );
  });

  it('says pull request for a pr and keeps the ref as the provider writes it', () => {
    const out = buildPrompt({ ...baseInput, skillName: 's', ticketKind: 'pr', ticketRef: '!5', repoPath: 'g/p' });
    expect(out.split('\n')[0]).toBe('Use the skill "s" on pull request !5 in g/p.');
  });

  it('keeps the skill line to one line', () => {
    const out = buildPrompt({ ...baseInput, skillName: 'a\nb\r\nc d', ticketRef: '#1', repoPath: 'x\ny/z' });
    expect(out.split('\n')[0]).toBe('Use the skill "a b c d" on issue #1 in x y/z.');
  });

  it('renders args literally and on one line in the template', () => {
    const out = buildPrompt({ ...baseInput, skillName: 's', args: 'see {{ticket_url}} $&\nnext' });
    expect(out).toContain('Args: see {{ticket_url}} $& next');
  });

  describe('a ticketless run (BR-23)', () => {
    const ticketless = { ticket: null, repository: 'acme/app', template: DEFAULT_SCHEDULE_PROMPT_TEMPLATE } as const;

    it('puts the skill line first, with no ticket in it, then the schedule template', () => {
      const out = buildPrompt({ ...ticketless, skillName: 'update-docs' });
      const lines = out.split('\n');
      expect(lines[0]).toBe('Use the skill "update-docs" in acme/app.');
      expect(lines.slice(1).join('\n')).toBe(
        renderPromptTemplate(DEFAULT_SCHEDULE_PROMPT_TEMPLATE, {
          ticketUrl: '',
          repository: 'acme/app',
          userArgs: '',
        }),
      );
      expect(out).toContain('Repository: acme/app. This run was started by a schedule and has no ticket.');
    });

    it('names no ticket, issue or pull request anywhere in the skill line', () => {
      const first = buildPrompt({ ...ticketless, skillName: 's' }).split('\n')[0] ?? '';
      expect(first).not.toMatch(/issue|pull request|#\d/);
    });

    it('puts a custom prompt as written first, then the schedule template', () => {
      const out = buildPrompt({ ...ticketless, customPrompt: 'Tidy the docs.\nOpen a PR.' });
      expect(out.split('\n').slice(0, 2)).toEqual(['Tidy the docs.', 'Open a PR.']);
      expect(out).toContain('has no ticket');
    });

    it('uses the schedule template, never the ticket one', () => {
      const out = buildPrompt({ ...ticketless, skillName: 's' });
      expect(out).not.toContain('Ticket:');
      expect(out).not.toContain('Arguments from the user');
      expect(out).not.toContain('{{');
    });

    it('keeps the skill line to one line and drops the repository part when there is none', () => {
      expect(buildPrompt({ ...ticketless, repository: 'x\ny/z', skillName: 'a\nb' }).split('\n')[0]).toBe(
        'Use the skill "a b" in x y/z.',
      );
      expect(buildPrompt({ ...ticketless, repository: '', skillName: 's' }).split('\n')[0]).toBe('Use the skill "s".');
    });

    it('renders the given template as the body, not the built-in one', () => {
      const out = buildPrompt({ ...ticketless, template: 'OWN TEXT {{repository}}', customPrompt: 'Tidy.' });
      expect(out).toBe('Tidy.\nOWN TEXT acme/app');
    });

    it('renders a repository with $& and a line break literally on one line', () => {
      const out = buildPrompt({
        ...ticketless,
        repository: 'a$&b\nc/d',
        template: 'R={{repository}}',
        customPrompt: 'p',
      });
      expect(out).toBe('p\nR=a$&b c/d');
    });
  });
});

describe('promptSourceOf', () => {
  it('picks the skill, else the prompt, and throws on neither', () => {
    expect(promptSourceOf({ skillName: 's', prompt: null })).toEqual({ skillName: 's' });
    expect(promptSourceOf({ skillName: null, prompt: 'p' })).toEqual({ customPrompt: 'p' });
    expect(() => promptSourceOf({ skillName: null, prompt: null })).toThrow('run has neither a skill nor a prompt');
  });
});

describe('parseReply', () => {
  it('returns the text after /reply', () => {
    expect(parseReply('/reply Use Postgres')).toEqual({ kind: 'reply', text: 'Use Postgres' });
  });
  it('keeps later lines, including CRLF and a /stop line', () => {
    expect(parseReply('/reply a\r\nb\n/stop')).toEqual({ kind: 'reply', text: 'a\r\nb\n/stop' });
  });
  it('is empty for a bare /reply or whitespace', () => {
    expect(parseReply('/reply')).toEqual({ kind: 'empty' });
    expect(parseReply('/reply   ')).toEqual({ kind: 'empty' });
    expect(parseReply('/reply \n  ')).toEqual({ kind: 'empty' });
  });
  it('is null for anything else', () => {
    for (const body of ['/Reply x', 'Thanks\n/reply x', '/replyx', '/review x', 'hi']) {
      expect(parseReply(body)).toBeNull();
    }
  });
  it('parses a first line of 20,000 characters', () => {
    const text = 'y'.repeat(20_000);
    expect(parseReply(`/reply ${text}`)).toEqual({ kind: 'reply', text });
  });
  it('returns shell metacharacters verbatim', () => {
    expect(parseReply('/reply $(x) "q"')).toEqual({ kind: 'reply', text: '$(x) "q"' });
  });
  it('accepts U+2028 as the end of the first line and keeps what follows', () => {
    expect(parseReply('/reply a b')).toEqual({ kind: 'reply', text: 'a b' });
  });
});

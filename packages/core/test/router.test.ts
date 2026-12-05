import { describe, expect, it, vi } from 'vitest';
import type { Ticket, TicketEvent } from '@agentdesk/plugin-sdk';
import {
  PROMPT_PREVIEW_ARGS,
  PROMPT_PREVIEW_TICKET,
  buildPrompt,
  promptSourceOf,
  promptSystemLines,
} from '../src/router/prompt';
import { parseCommand } from '../src/router/parse-command';
import { parseReply } from '../src/router/parse-reply';
import { routeEvent, type OwnerCheck, type RouteInput, type RuleRow } from '../src/router/route-event';

const rule = (over: Partial<RuleRow> = {}): RuleRow => ({
  id: 'r1',
  command: 'code-review',
  labelFilter: [],
  target: 'any',
  agentId: 'a1',
  model: null,
  effort: null,
  skillName: 'code-review',
  prompt: null,
  enabled: true,
  ...over,
});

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

const RESOURCE_RULE_LINE =
  'RULE: RAM is capped (/sys/fs/cgroup/memory.max); exceeding it kills the pod. You MUST check memory before heavy tasks and order parallel work to fit, and MUST kill unused processes and shells and delete temp files.';

describe('buildPrompt', () => {
  it('renders the six-line template for an issue', () => {
    expect(
      buildPrompt({
        skillName: 'code-review',
        ticketKind: 'issue',
        ticketRef: '#7',
        cli: 'gh',
        repoPath: 'acme/app',
        args: 'fast',
      }),
    ).toBe(
      [
        'Use the skill "code-review" on issue #7 in acme/app.',
        'Read the ticket and all its comments with the gh CLI before you start.',
        'Arguments from the user: fast',
        'When done, report on the ticket as the skill instructs.',
        RESOURCE_RULE_LINE,
        'Before you end a turn, run `agentdesk-status done "<one-line summary>"` if the task is complete, or `agentdesk-status needs_input "<your question>"` if you need an answer from the human.',
      ].join('\n'),
    );
  });

  it('always yields six lines even with newline-bearing values', () => {
    const out = buildPrompt({
      skillName: 'a\nb\r\nc\u2028d',
      ticketKind: 'issue',
      ticketRef: '#1',
      cli: 'gh',
      repoPath: 'x\ny/z',
      args: 'l1\nl2\u2029l3',
    });
    expect(out.split('\n')).toHaveLength(6);
    expect(out).toContain('Use the skill "a b c d" on issue #1 in x y/z.');
    expect(out).toContain('Arguments from the user: l1 l2 l3');
  });

  it('renders pull request for pr', () => {
    expect(
      buildPrompt({ skillName: 's', ticketKind: 'pr', ticketRef: '#1', cli: 'gh', repoPath: 'a/b', args: '' }),
    ).toContain('on pull request #1 in a/b.');
  });
});

const STATUS_LINE =
  'Before you end a turn, run `agentdesk-status done "<one-line summary>"` if the task is complete, or `agentdesk-status needs_input "<your question>"` if you need an answer from the human.';

describe('buildPrompt with a custom prompt', () => {
  it('renders a custom prompt as written, then the five system lines', () => {
    expect(
      buildPrompt({
        customPrompt: 'Triage this.\nAdd labels.',
        ticketKind: 'issue',
        ticketRef: '#7',
        cli: 'gh',
        repoPath: 'acme/app',
        args: 'fast',
      }),
    ).toBe(
      [
        'Triage this.',
        'Add labels.',
        'Ticket: issue #7 in acme/app. Read it and all its comments with the gh CLI before you start.',
        'Arguments from the user: fast',
        'When done, report on the ticket.',
        RESOURCE_RULE_LINE,
        STATUS_LINE,
      ].join('\n'),
    );
  });

  it('keeps line breaks in the custom prompt but collapses args and repo to one line', () => {
    const out = buildPrompt({
      customPrompt: 'a\nb',
      ticketKind: 'issue',
      ticketRef: '#7',
      cli: 'gh',
      repoPath: 'x\ny/z',
      args: 'l1\nl2 l3',
    });
    expect(out.startsWith('a\nb\n')).toBe(true);
    expect(out).toContain('Arguments from the user: l1 l2 l3');
    expect(out.split('\n').slice(-5)).toEqual(
      promptSystemLines({ ticket: 'issue #7', repoPath: 'x y/z', args: 'l1\nl2 l3', cli: 'gh' }),
    );
  });

  it('names the ticket as the provider writes it and the CLI of the plugin (GitLab merge request !5)', () => {
    const skill = buildPrompt({
      skillName: 's',
      ticketKind: 'pr',
      ticketRef: '!5',
      cli: 'glab',
      repoPath: 'g/p',
      args: '',
    });
    expect(skill).toContain('on pull request !5 in g/p.');
    expect(skill).toContain('with the glab CLI');
    expect(skill).not.toContain('#0');
    expect(skill).not.toContain('gh CLI');
    const custom = buildPrompt({
      customPrompt: 'p',
      ticketKind: 'pr',
      ticketRef: '!5',
      cli: 'glab',
      repoPath: 'g/p',
      args: '',
    });
    expect(custom).toContain('Ticket: pull request !5 in g/p. Read it and all its comments with the glab CLI');
  });

  it('says pull request for a pr in a custom prompt', () => {
    expect(
      buildPrompt({ customPrompt: 'p', ticketKind: 'pr', ticketRef: '#3', cli: 'gh', repoPath: 'a/b', args: '' }),
    ).toContain('Ticket: pull request #3 in a/b.');
  });
});

describe('promptSystemLines', () => {
  it('renders the preview placeholders', () => {
    const lines = promptSystemLines({
      ticket: PROMPT_PREVIEW_TICKET,
      repoPath: 'acme/app',
      args: PROMPT_PREVIEW_ARGS,
      cli: 'gh',
    });
    expect(lines).toEqual([
      'Ticket: <issue or PR #number> in acme/app. Read it and all its comments with the gh CLI before you start.',
      'Arguments from the user: <text after /command>',
      'When done, report on the ticket.',
      RESOURCE_RULE_LINE,
      STATUS_LINE,
    ]);
    expect(lines[4]).toMatch(/^Before you end a turn, run `agentdesk-status done/);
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

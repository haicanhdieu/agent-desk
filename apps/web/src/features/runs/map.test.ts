import type { IgnoredEventDto, LinkedTicketDto, ProjectConnectionDto, RunDto, RunListItem } from '@agentdesk/contracts';
import { describe, expect, it } from 'vitest';
import type { ConnectionStatus, TicketGroup } from '@/mocks/types';
import { providerFixtures } from '@/mocks/dto/providers';
import { queuedRunFixtures, runFixtures } from '@/mocks/dto/runs';
import {
  chainNoteOf,
  formatDuration,
  groupByTicket,
  groupKeyOf,
  idleSlotNote,
  capacityOf,
  linkedTicketsByRun,
  listRefsOf,
  numberOfRef,
  prRefsOf,
  runRefsOf,
  safeHref,
  startOfLocalDay,
  ticketRunCounts,
  toIgnored,
  toConnectionWarning,
  todaySummary,
  toRunSummary,
  withPrState,
  withPrStates,
} from './map';

const base = runFixtures.find((r) => r.number === 60);
if (!base) throw new Error('run 60 fixture missing');

/** A local-time ISO string, so HH:mm assertions hold in any time zone. */
const local = (h: number, m: number, s = 0) => new Date(2026, 10, 12, h, m, s).toISOString();
const now = new Date(2026, 10, 12, 14, 20);

const run = (over: Partial<RunDto>): RunDto => ({ ...base, ...over });

describe('ticket refs as the provider gives them (the DTO has no ticket number)', () => {
  it('reads the number a screen draws from the trailing digits of any provider ref', () => {
    expect(numberOfRef('#142')).toBe(142);
    expect(numberOfRef('!5')).toBe(5);
    expect(numberOfRef('FB-12')).toBe(12);
    expect(numberOfRef('owner/repo#7')).toBe(7);
    expect(numberOfRef('142')).toBe(142);
    expect(numberOfRef('draft')).toBe(0);
  });

  it('a run summary of a fake-board ticket takes its number from the ref FB-12', () => {
    const s = toRunSummary(run({ ticket: base.ticket && { ...base.ticket, ref: 'FB-12' } }), now);
    expect(s.ticket?.number).toBe(12);
  });
});

describe('toRunSummary, failed in setup', () => {
  it('a null start time gives the queue time, no duration and the failure reason as the note', () => {
    const s = toRunSummary(
      run({
        status: 'failed',
        startedAt: null,
        queuedAt: local(13, 2),
        finishedAt: local(13, 3),
        failureStage: 'setup',
        failureReason: 'setup failed (exit 1)',
        setupScriptVersion: 5,
      }),
      now,
    );
    expect(s.startedAt).toBe('13:02');
    expect(s.duration).toBeUndefined();
    expect(s.statusNote).toBe('setup failed (exit 1)');
    expect(JSON.stringify(s)).not.toMatch(/NaN|Invalid/);
  });
});

describe('toRunSummary, started column date', () => {
  it('shows the time only for a run started today', () => {
    const s = toRunSummary(run({ status: 'succeeded', startedAt: local(9, 5), finishedAt: local(9, 30) }), now);
    expect(s.startedAt).toBe('09:05');
  });

  it('shows the date and time for a run started before today', () => {
    const earlier = new Date(2026, 10, 11, 23, 58).toISOString();
    const s = toRunSummary(run({ status: 'succeeded', startedAt: earlier, finishedAt: local(0, 10) }), now);
    expect(s.startedAt).toBe('11 Nov, 23:58');
  });

  it('shows the date and time for a queued run whose queue time is before today', () => {
    const earlier = new Date(2026, 9, 3, 8, 1).toISOString();
    const s = toRunSummary(run({ status: 'queued', startedAt: null, queuedAt: earlier, finishedAt: null }), now);
    expect(s.startedAt).toBe('3 Oct, 08:01');
  });
});

describe('toRunSummary, paused and expired', () => {
  it('paused: the duration stops at the pause and the note says how long it can be resumed', () => {
    const s = toRunSummary(
      run({
        status: 'paused',
        startedAt: local(13, 2),
        finishedAt: null,
        pausedAt: local(13, 14, 4),
        podSeconds: 724,
        lastPodSeconds: 724,
        sessionExpiresAt: new Date(now.getTime() + 3 * 24 * 3_600_000).toISOString(),
      }),
      now,
    );
    expect(s.duration).toBe('12m 4s');
    expect(s.statusNote).toBe('Can be resumed for 3 days');
  });

  it('expired: its note says the saved session was deleted', () => {
    const s = toRunSummary(
      run({
        status: 'expired',
        startedAt: local(13, 2),
        finishedAt: local(13, 14, 4),
        sessionExpiresAt: null,
        podSeconds: 724,
        lastPodSeconds: 724,
      }),
      now,
    );
    expect(s.statusNote).toBe('The saved session was deleted');
    expect(s.duration).toBe('12m 4s');
  });
});

describe('toRunSummary, prompt run', () => {
  it('shows Custom prompt where a prompt run has no skill', () => {
    const s = toRunSummary(run({ ruleKind: 'prompt', skillName: null, prompt: 'Triage this.' }), now);
    expect(s.skill).toBe('Custom prompt');
  });
});

describe('toRunSummary, routing rule command', () => {
  it('maps an empty command to an empty string, not a bare slash', () => {
    expect(toRunSummary(run({ command: '' }), now).command).toBe('');
  });

  it('maps a non-empty command to /<command>', () => {
    expect(toRunSummary(run({ command: 'code-build' }), now).command).toBe('/code-build');
  });
});

describe('toRunSummary', () => {
  it('maps a final run: number, slash command, ticket, local start time, "12m 4s" duration', () => {
    const s = toRunSummary(
      run({
        number: 7,
        command: 'code-build',
        status: 'succeeded',
        startedAt: local(13, 2),
        finishedAt: local(13, 14, 4),
        podSeconds: 724,
        lastPodSeconds: 724,
      }),
      now,
    );
    expect(s.id).toBe(7);
    expect(s.command).toBe('/code-build');
    expect(s.skill).toBe('code-build');
    expect(s.startedAt).toBe('13:02');
    expect(s.duration).toBe('12m 4s');
    expect(s.ticket).toEqual({
      kind: 'issue',
      number: 142,
      title: 'Export invoices as CSV from the billing page',
      labels: [{ name: 'user-story', color: '#7c8fd8' }],
      href: 'https://github.com/harbor-labs/invoicer-api/issues/142',
    });
    expect(s.triggeredBy).toEqual({ login: 'kim-hale', bot: false });
  });

  it('queued: start time from queuedAt, "Waiting for a slot", no duration', () => {
    const s = toRunSummary(
      run({ status: 'queued', queuedAt: local(14, 12), startedAt: null, finishedAt: null, exitCode: null }),
      now,
    );
    expect(s.startedAt).toBe('14:12');
    expect(s.statusNote).toBe('Waiting for a slot');
    expect(s.duration).toBeUndefined();
  });

  it('idle: elapsed duration and the wait note; failed: the failure reason', () => {
    const idle = toRunSummary(
      run({
        status: 'idle',
        startedAt: local(14, 9),
        finishedAt: null,
        podStartedAt: local(14, 9),
        idleSince: local(14, 17),
      }),
      now,
    );
    expect(idle.duration).toBe('11m');
    expect(idle.statusNote).toBe('Waiting 3m. Pauses after 30m unattended');
    const tenMinutes = toRunSummary(
      run({ status: 'idle', startedAt: local(14, 9), finishedAt: null, idleSince: local(14, 17), idleEndSeconds: 600 }),
      now,
    );
    expect(tenMinutes.statusNote).toBe('Waiting 3m. Pauses after 10m unattended');
    const failed = toRunSummary(run({ status: 'failed', failureReason: 'API authentication failed (401)' }), now);
    expect(failed.statusNote).toBe('API authentication failed (401)');
  });

  it('marks bot authors and keeps only http(s) ticket links', () => {
    expect(toRunSummary(run({ triggeredBy: 'agent-desk[bot]' }), now).triggeredBy).toEqual({
      login: 'agent-desk[bot]',
      bot: true,
    });
    const js = toRunSummary(run({ ticket: base.ticket && { ...base.ticket, url: 'javascript:alert(1)' } }), now);
    expect(js.ticket?.href).toBe('');
    expect(safeHref('http://example.test/x')).toBe('http://example.test/x');
    expect(safeHref('//evil.test')).toBe('');
    expect(safeHref('not a url')).toBe('');
  });

  it('drops label colours that are not hex', () => {
    const s = toRunSummary(
      run({ ticket: base.ticket && { ...base.ticket, labels: [{ name: 'x', color: 'red;background:url(x)' }] } }),
      now,
    );
    expect(s.ticket?.labels).toEqual([{ name: 'x', color: '' }]);
  });
});

describe('toRunSummary, agent state notes', () => {
  it('running has no note in the list, with or without background work (#563)', () => {
    for (const waitingOn of ['background', null] as const) {
      const s = toRunSummary(run({ status: 'running', waitingOn, finishedAt: null }), now);
      expect(s.statusNote).toBeUndefined();
    }
  });

  it('done: how long ago and the auto-finish time', () => {
    const s = toRunSummary(
      run({ status: 'done', startedAt: local(14, 9), finishedAt: null, idleSince: local(14, 17) }),
      now,
    );
    expect(s.statusNote).toBe('Done 3m ago. Auto-finish after 30m unattended');
    const short = toRunSummary(
      run({ status: 'done', startedAt: local(14, 9), finishedAt: null, idleSince: local(14, 17), idleEndSeconds: 900 }),
      now,
    );
    expect(short.statusNote).toBe('Done 3m ago. Auto-finish after 15m unattended');
  });
});

describe('toRunSummary, the task line of the run list', () => {
  const task = (text: string, activeHelpers = 0) => ({
    activity: { currentTask: { text, source: 'declared' as const }, activeHelpers },
  });
  const idle = { status: 'idle', startedAt: local(14, 9), finishedAt: null, idleSince: local(14, 17) } as const;
  const note = (over: Partial<RunDto>) => toRunSummary(run({ finishedAt: null, ...over }), now);

  it('a running run shows the task text alone, with no prefix and no background note (#563)', () => {
    const s = note({ status: 'running', waitingOn: 'background', ...task('Add the CSV export', 1) });
    expect(s.taskNote).toBe('Add the CSV export');
    expect(s.statusNote).toBeUndefined();
  });

  it('a running run whose question was answered shows the task and no question', () => {
    const s = note({ status: 'running', agentNote: 'Which format?', ...task('Add the CSV export') });
    expect(s.taskNote).toBe('Add the CSV export');
  });

  it('a running run without activity has no task line', () => {
    expect(note({ status: 'running', activity: null }).taskNote).toBeUndefined();
  });

  it('an idle run with a question and an active helper shows both (BR-25)', () => {
    const s = note({ ...idle, agentNote: 'Which format?', ...task('Review the migration', 1) });
    expect(s.taskNote).toBe('Needs you: Which format? (still on Review the migration)');
    expect(s.statusNote).toBe('Waiting 3m. Pauses after 30m unattended');
  });

  it('an idle run with a question only shows the question, with no suffix (BR-25)', () => {
    expect(note({ ...idle, agentNote: 'Which format?', ...task('Add the CSV export', 0) }).taskNote).toBe(
      'Needs you: Which format?',
    );
    expect(note({ ...idle, agentNote: 'Which format?', activity: null }).taskNote).toBe('Needs you: Which format?');
  });

  it('an idle run with an active helper and no question shows "Still on {task}" (BR-30)', () => {
    expect(note({ ...idle, agentNote: null, ...task('Review the migration', 1) }).taskNote).toBe(
      'Still on Review the migration',
    );
  });

  it('an idle run with a task and no helper and no question has no task line', () => {
    expect(note({ ...idle, agentNote: null, ...task('Add the CSV export', 0) }).taskNote).toBeUndefined();
  });

  it.each(['queued', 'done', 'paused', 'succeeded', 'failed', 'cancelled'] as const)(
    'a %s run has no task line',
    (status) => {
      expect(note({ status, agentNote: 'Which format?', ...task('Add the CSV export', 1) }).taskNote).toBeUndefined();
    },
  );

  it('cuts a long task to a short single line and keeps markup as plain text (BR-27)', () => {
    const long = `<b>${'x'.repeat(300)}</b>`;
    const s = note({ ...idle, agentNote: null, ...task(long, 1) });
    expect(s.taskNote).toHaveLength('Still on '.length + 120);
    expect(s.taskNote?.endsWith('…')).toBe(true);
    expect(s.taskNote?.startsWith('Still on <b>xxx')).toBe(true);
  });
});

describe('groupByTicket', () => {
  const summary = (number: number, ticketNumber: number) =>
    toRunSummary(
      run({
        number,
        ticket: base.ticket && { ...base.ticket, ref: `#${ticketNumber}` },
      }),
      now,
    );

  it('groups runs of one ticket, oldest first, with runsUsed and runsMax', () => {
    const groups = groupByTicket([summary(14, 12), summary(9, 12)], 10);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.ticket?.number).toBe(12);
    expect(groups[0]?.runs.map((r) => r.id)).toEqual([9, 14]);
    expect(groups[0]?.runsUsed).toBe(2);
    expect(groups[0]?.runsMax).toBe(10);
  });

  it('takes runsUsed from the server ticket counts, even when fewer runs are on the list', () => {
    const t12 = base.ticket && { ...base.ticket, ref: '#12' };
    const queued = run({ number: 9, ticket: t12, status: 'queued', startedAt: null, finishedAt: null });
    const used = ticketRunCounts([{ ...queued, ticketRunCount: 9, linkedTickets: [] }]);
    const groups = groupByTicket([toRunSummary(queued, now)], 10, used);
    expect(groups[0]?.runs.map((r) => r.id)).toEqual([9]);
    expect(groups[0]?.runsUsed).toBe(9);
    expect(groups[0]?.runsMax).toBe(10);
  });

  it('orders groups by their newest run', () => {
    const groups = groupByTicket([summary(3, 5), summary(8, 6), summary(10, 5)], 10);
    expect(groups.map((g) => g.ticket?.number)).toEqual([5, 6]);
  });
});

describe('runRefsOf, mixed projects', () => {
  const board = {
    ticket: base.ticket && { ...base.ticket, ref: 'FB-12', kind: 'issue' as const },
    ticketProvider: 'fake-board' as const,
  };
  const cr = { ref: '#7', url: 'https://fake.example.com/r/7', provider: 'fake' as const };

  it('gives the board ticket head and the change request with each provider own names', () => {
    const refs = runRefsOf(run({ ...board, changeRequest: cr }), providerFixtures);
    expect(refs?.ticketRef).toBe('FB-12');
    expect(refs?.ticketProvider.displayName).toBe('Fake Board');
    expect(refs?.changeRequest).toEqual({
      ref: '#7',
      url: 'https://fake.example.com/r/7',
      provider: { displayName: 'Fake', changeRequestLabel: 'Pull request' },
    });
  });

  it('has no change request while the run opened none', () => {
    expect(runRefsOf(run({ ...board, changeRequest: null }), providerFixtures)?.changeRequest).toBeNull();
  });

  it('has no refs until the provider catalog has loaded', () => {
    expect(runRefsOf(run({ ...board, changeRequest: cr }), [])).toBeUndefined();
  });

  it('does not repeat a pull request that is itself the ticket', () => {
    const pr = { ref: '#7', url: 'https://fake.example.com/r/7' };
    const refs = runRefsOf(
      run({
        ticket: base.ticket && { ...base.ticket, ...pr, kind: 'pr' },
        ticketProvider: 'fake',
        changeRequest: { ...pr, provider: 'fake' },
      }),
      providerFixtures,
    );
    expect(refs?.changeRequest).toBeNull();
  });

  it('a change-request-only run gets its own group, apart from a board ticket run', () => {
    const prOnly = toRunSummary(
      run({
        number: 20,
        ticket: base.ticket && { ...base.ticket, ref: '#7', kind: 'pr' },
        ticketProvider: 'fake',
        changeRequest: null,
      }),
      now,
    );
    const onBoard = toRunSummary(run({ number: 21, ...board, changeRequest: cr }), now);
    const groups = groupByTicket([prOnly, onBoard], 10);
    expect(groups.map((g) => g.runs.map((r) => r.id))).toEqual([[21], [20]]);
    expect(groups.map((g) => g.ticket?.kind)).toEqual(['issue', 'pr']);
  });
});

describe('listRefsOf, the runs list refs', () => {
  const board = {
    ticket: base.ticket && { ...base.ticket, ref: 'FB-12', kind: 'issue' as const },
    ticketProvider: 'fake-board' as const,
  };
  const cr = { ref: '#7', url: 'https://fake.example.com/r/7', provider: 'fake' as const };
  const item = (r: RunDto): RunListItem => ({ ...r, ticketRunCount: 1, linkedTickets: [] });

  it('a ticket run shows the board ticket head and its change request', () => {
    const r = run({ number: 21, ...board, changeRequest: cr });
    const { refsOf } = listRefsOf([item(r)], providerFixtures);
    const refs = refsOf(toRunSummary(r, now));
    expect(refs.ticketRef).toBe('FB-12');
    expect(refs.ticketProvider?.displayName).toBe('Fake Board');
    expect(refs.changeRequest?.ref).toBe('#7');
    expect(refs.changeRequest?.provider.displayName).toBe('Fake');
  });

  it('a group header takes the lead ticket ref and provider', () => {
    const r = run({ number: 21, ...board, changeRequest: cr });
    const [group] = groupByTicket([toRunSummary(r, now)], 10);
    if (!group) throw new Error('no group');
    const head = listRefsOf([item(r)], providerFixtures).groupRefsOf(group);
    expect(head.ticketRef).toBe('FB-12');
    expect(head.ticketProvider?.displayName).toBe('Fake Board');
    expect('changeRequest' in head).toBe(false);
  });

  it('a change-request-only group uses its own provider words', () => {
    const r = run({
      number: 20,
      ticket: base.ticket && { ...base.ticket, ref: '#7', kind: 'pr' },
      ticketProvider: 'fake',
      changeRequest: null,
    });
    const [group] = groupByTicket([toRunSummary(r, now)], 10);
    if (!group) throw new Error('no group');
    const head = listRefsOf([item(r)], providerFixtures).groupRefsOf(group);
    expect(head.ticketRef).toBe('#7');
    expect(head.ticketProvider?.displayName).toBe('Fake');
  });

  it('draws the number-built text until the provider catalog has loaded', () => {
    const r = run({ number: 21, ...board, changeRequest: cr });
    const { refsOf } = listRefsOf([item(r)], []);
    expect(refsOf(toRunSummary(r, now))).toEqual({});
  });
});

describe('groupByTicket, linked tickets', () => {
  const entry = (kind: 'issue' | 'pr', number: number, ticketRunCount = 1, over: Partial<LinkedTicketDto> = {}) => ({
    ref: `#${number}`,
    kind,
    title: `${kind} ${number} title`,
    url: `https://github.com/acme/invoicer-api/${kind === 'pr' ? 'pull' : 'issues'}/${number}`,
    labels: [{ name: 'user-story', color: '0e8a16' }],
    ticketRunCount,
    ...over,
  });
  const sum = (number: number, kind: 'issue' | 'pr', ticketNumber: number) =>
    toRunSummary(run({ number, ticket: base.ticket && { ...base.ticket, kind, ref: `#${ticketNumber}` } }), now);
  const links = (...pairs: [number, LinkedTicketDto[]][]) => new Map(pairs);

  it('puts runs of an issue and its linked PR under one group, each with its own run count', () => {
    const groups = groupByTicket(
      [sum(62, 'pr', 148), sum(60, 'issue', 142)],
      10,
      undefined,
      links([60, [entry('pr', 148)]], [62, [entry('issue', 142)]]),
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]?.ticket?.number).toBe(142);
    expect(groups[0]?.runsUsed).toBe(1);
    expect(groups[0]?.linked).toEqual([{ ticket: { kind: 'pr', number: 148 }, runsUsed: 1 }]);
    expect(groups[0]?.chainNote).toBe('Issue #142 (1 of 10 runs) → PR #148 (1 of 10 runs)');
    expect(groups[0]?.runs.map((r) => r.id)).toEqual([60, 62]);
  });

  it("a page with only the PR's linked runs is led by the issue, with title, labels and url from linkedTickets", () => {
    const groups = groupByTicket([sum(62, 'pr', 148)], 10, undefined, links([62, [entry('issue', 142, 3)]]));
    expect(groups).toHaveLength(1);
    expect(groups[0]?.ticket).toEqual({
      kind: 'issue',
      number: 142,
      title: 'issue 142 title',
      labels: [{ name: 'user-story', color: '#0e8a16' }],
      href: 'https://github.com/acme/invoicer-api/issues/142',
    });
    expect(groups[0]?.runsUsed).toBe(3);
    expect(groups[0]?.chainNote).toBe('Issue #142 (3 of 10 runs) → PR #148 (1 of 10 runs)');
  });

  it("a page with only the issue's runs shows the merged header with the PR counts", () => {
    const groups = groupByTicket([sum(60, 'issue', 142)], 10, undefined, links([60, [entry('pr', 148, 4)]]));
    expect(groups[0]?.ticket?.number).toBe(142);
    expect(groups[0]?.linked).toEqual([{ ticket: { kind: 'pr', number: 148 }, runsUsed: 4 }]);
    expect(groups[0]?.chainNote).toBe('Issue #142 (1 of 10 runs) → PR #148 (4 of 10 runs)');
  });

  it("an issue with two PRs lists both in number order, even when only one PR's runs are on the page", () => {
    const groups = groupByTicket(
      [sum(70, 'pr', 150)],
      10,
      undefined,
      links([70, [entry('issue', 142), entry('pr', 150, 2), entry('pr', 148)]]),
    );
    expect(groups[0]?.linked?.map((l) => l.ticket.number)).toEqual([148, 150]);
    expect(groups[0]?.chainNote).toBe('Issue #142 (1 of 10 runs) → PR #148 (1 of 10 runs), PR #150 (2 of 10 runs)');
  });

  it('runs are oldest first across tickets and the group sits by its newest run', () => {
    const groups = groupByTicket(
      [sum(80, 'issue', 5), sum(62, 'pr', 148), sum(60, 'issue', 142), sum(50, 'issue', 5)],
      10,
      undefined,
      links([60, [entry('pr', 148)]], [62, [entry('issue', 142)]]),
    );
    expect(groups.map((g) => g.ticket?.number)).toEqual([5, 142]);
    expect(groups[1]?.runs.map((r) => r.id)).toEqual([60, 62]);
  });

  it('an unlinked PR keeps its own group with no chain note', () => {
    const groups = groupByTicket([sum(62, 'pr', 148)], 10, undefined, links([62, []]));
    expect(groups[0]?.ticket?.kind).toBe('pr');
    expect(groups[0]?.chainNote).toBeUndefined();
    expect(groups[0]?.linked ?? []).toEqual([]);
  });

  it('an issue and a PR with the same number and no link stay apart', () => {
    const groups = groupByTicket([sum(2, 'pr', 7), sum(1, 'issue', 7)], 10);
    expect(groups).toHaveLength(2);
  });

  it('a PR whose linked tickets name two issues joins the lowest-numbered one', () => {
    const groups = groupByTicket(
      [sum(62, 'pr', 148)],
      10,
      undefined,
      links([62, [entry('issue', 150), entry('issue', 142)]]),
    );
    expect(groups[0]?.ticket?.number).toBe(142);
  });

  it('a PR run with [] keeps its own group, even when another run of the PR is merged; the two group keys differ', () => {
    const merged = [entry('issue', 142)];
    const groups = groupByTicket(
      [sum(62, 'pr', 148), sum(40, 'pr', 148)],
      10,
      undefined,
      links([62, merged], [40, []]),
    );
    expect(groups.map((g) => `${g.ticket?.kind}:${g.ticket?.number}`).sort()).toEqual(['issue:142', 'pr:148']);
    expect(groupKeyOf(sum(62, 'pr', 148), merged)).not.toBe(groupKeyOf(sum(40, 'pr', 148), []));
  });

  it('counts are per ticket and never summed', () => {
    const groups = groupByTicket(
      [sum(60, 'issue', 142), sum(62, 'pr', 148)],
      10,
      undefined,
      links([60, [entry('pr', 148, 2)]], [62, [entry('issue', 142, 3)]]),
    );
    const g = groups[0];
    expect(g?.runsUsed).toBe(3);
    expect(g?.linked?.[0]?.runsUsed).toBe(2);
    expect([g?.runsUsed, g?.linked?.[0]?.runsUsed]).not.toContain(5);
  });

  it("groupKeyOf ignores pr entries in a PR run's linked tickets", () => {
    expect(groupKeyOf(sum(62, 'pr', 148), [entry('pr', 140), entry('pr', 150)])).toBe('pr:148');
    expect(groupKeyOf(sum(62, 'pr', 148), [entry('pr', 140), entry('issue', 142)])).toBe('issue:142');
    expect(groupKeyOf(sum(60, 'issue', 142), [entry('issue', 5)])).toBe('issue:142');
  });

  it('a lead taken from linked tickets goes through safeHref and labelColor', () => {
    const bad = entry('issue', 142, 1, { url: 'javascript:alert(1)', labels: [{ name: 'x', color: 'red' }] });
    const groups = groupByTicket([sum(62, 'pr', 148)], 10, undefined, links([62, [bad]]));
    expect(groups[0]?.ticket?.href).toBe('');
    expect(groups[0]?.ticket?.labels).toEqual([{ name: 'x', color: '' }]);
  });
});

describe('listRefsOf, a group led by a ticket with no run on the page', () => {
  it("does not borrow a change-request run's ref as the ticket ref", () => {
    const pr = run({
      number: 62,
      ticket: base.ticket && { ...base.ticket, ref: 'pr-13', kind: 'pr' },
      ticketProvider: 'fake',
      changeRequest: null,
    });
    const linkedIssue = {
      ref: '#12',
      kind: 'issue' as const,
      title: 'issue 12 title',
      url: 'https://fake.example.com/i/12',
      labels: [],
      ticketRunCount: 1,
    };
    const [group] = groupByTicket([toRunSummary(pr, now)], 10, undefined, new Map([[62, [linkedIssue]]]));
    if (!group) throw new Error('no group');
    expect(group.ticket?.kind).toBe('issue');
    expect(
      listRefsOf([{ ...pr, ticketRunCount: 1, linkedTickets: [linkedIssue] }], providerFixtures).groupRefsOf(group),
    ).toEqual({});
  });
});

describe('linkedTicketsByRun', () => {
  it('maps each run number to its linked tickets', () => {
    const e = { ref: '#1', kind: 'issue' as const, title: 't', url: '', labels: [], ticketRunCount: 1 };
    const item = (number: number, linkedTickets: LinkedTicketDto[]): RunListItem => ({
      ...run({ number }),
      ticketRunCount: 1,
      linkedTickets,
    });
    const m = linkedTicketsByRun([item(1, [e]), item(2, [])]);
    expect(m.get(1)).toEqual([e]);
    expect(m.get(2)).toEqual([]);
  });
});

describe('chainNoteOf', () => {
  it('writes "runs" for one and lists PRs in the given order', () => {
    const pr = (number: number, runsUsed: number) => ({ ticket: { kind: 'pr' as const, number }, runsUsed });
    expect(chainNoteOf({ kind: 'issue', number: 142 }, 1, [pr(148, 1)], 10)).toBe(
      'Issue #142 (1 of 10 runs) → PR #148 (1 of 10 runs)',
    );
    expect(chainNoteOf({ kind: 'issue', number: 142 }, 1, [pr(148, 1), pr(150, 2)], 10)).toBe(
      'Issue #142 (1 of 10 runs) → PR #148 (1 of 10 runs), PR #150 (2 of 10 runs)',
    );
  });
});

describe('chainNoteOf unlimited', () => {
  it('omits the count suffix when runsMax is 0', () => {
    const pr = (number: number, runsUsed: number) => ({ ticket: { kind: 'pr' as const, number }, runsUsed });
    expect(chainNoteOf({ kind: 'issue', number: 303 }, 4, [pr(304, 2), pr(305, 1)], 0)).toBe(
      'Issue #303 → PR #304, PR #305',
    );
  });
});

describe('ticketRunCounts', () => {
  it('maps each ticket key to the server ticketRunCount', () => {
    const item = (number: number, ticketNumber: number, ticketRunCount: number): RunListItem => ({
      ...run({ number, ticket: base.ticket && { ...base.ticket, ref: `#${ticketNumber}` } }),
      ticketRunCount,
      linkedTickets: [],
    });
    const counts = ticketRunCounts([item(1, 5, 3), item(2, 5, 3), item(3, 6, 1)]);
    expect(counts.get(`${base.ticket?.kind}:5`)).toBe(3);
    expect(counts.get(`${base.ticket?.kind}:6`)).toBe(1);
  });
});

describe('todaySummary', () => {
  it('reads the server counts, singular for one run, failures only when there are some', () => {
    expect(todaySummary({ total: 9, failed: 1 })).toBe('Today: 9 runs, 1 failed');
    expect(todaySummary({ total: 1, failed: 0 })).toBe('Today: 1 run');
    expect(todaySummary({ total: 0, failed: 0 })).toBe('Today: 0 runs');
  });
});

describe('startOfLocalDay', () => {
  it('is local midnight as an ISO timestamp', () => {
    expect(startOfLocalDay(new Date(2026, 10, 19, 15, 4))).toBe(new Date(2026, 10, 19).toISOString());
  });
});

describe('toIgnored', () => {
  const dto = (outcome: string, over: Partial<IgnoredEventDto> = {}): IgnoredEventDto => ({
    id: 'f0000000-0000-4000-8000-000000000001',
    receivedAt: local(14, 16),
    ticketRef: '160',
    ticketKind: 'issue',
    command: 'code-build',
    author: 'octo-visitor',
    outcome,
    detail: 'octo-visitor is not a collaborator on the repo.',
    pendingTriggerId: null,
    ...over,
  });
  const repo = 'https://github.com/harbor-labs/invoicer-api';

  it.each([
    ['ignored_unauthorized', 'Not a collaborator'],
    ['ignored_no_rule', 'No rule for this command'],
    ['ignored_labels', "Ticket labels don't match"],
    ['ignored_target', "Rule doesn't apply to this ticket kind"],
    ['ignored_max_runs', 'Ticket reached its run limit'],
    ['ignored_active_run', 'Same skill already running'],
    ['ignored_rule_disabled', 'Rule is off'],
    ['ignored_no_command', 'Not a command'],
  ])('%s → %s', (outcome, reason) => {
    expect(toIgnored(dto(outcome), repo).reason).toBe(reason);
  });

  it('maps the row: local time, ticket, slash command, author, detail, ticket link', () => {
    expect(toIgnored(dto('ignored_unauthorized'), repo)).toEqual({
      at: '14:16',
      ticket: { kind: 'issue', number: 160 },
      command: '/code-build',
      author: 'octo-visitor',
      reason: 'Not a collaborator',
      detail: 'octo-visitor is not a collaborator on the repo.',
      href: `${repo}/issues/160`,
    });
    expect(toIgnored(dto('ignored_max_runs', { ticketKind: 'pr', ticketRef: '133' }), repo).href).toBe(
      `${repo}/pull/133`,
    );
  });

  it('shows a stored first line that is not a command name as is (the API keeps it for ignored_no_command)', () => {
    expect(toIgnored(dto('ignored_no_command', { command: '/Code-Review now' }), repo).command).toBe(
      '/Code-Review now',
    );
    expect(toIgnored(dto('ignored_no_command', { command: 'please review' }), repo).command).toBe('please review');
    expect(toIgnored(dto('ignored_no_rule', { command: 'docs-fix' }), repo).command).toBe('/docs-fix');
  });

  it('reads a legacy owner/repo#n ticket ref too', () => {
    expect(toIgnored(dto('ignored_no_rule', { ticketRef: 'x/y#77' }), repo).ticket.number).toBe(77);
  });

  it('has no link for a project with no repository', () => {
    expect(toIgnored(dto('ignored_no_rule'), null).href).toBeNull();
  });

  it('tolerates missing fields and unknown outcomes', () => {
    const row = toIgnored(
      dto('something_new', { ticketRef: null, ticketKind: null, command: null, author: null, detail: null }),
      repo,
    );
    expect(row).toMatchObject({ reason: 'Ignored', command: '—', author: '—', detail: '', href: repo });
  });
});

describe('formatDuration', () => {
  const s = 1000;
  const m = 60 * s;
  const h = 60 * m;
  const d = 24 * h;
  it.each([
    [0, '0s'],
    [-5 * s, '0s'],
    [48 * s, '48s'],
    [59 * s, '59s'],
    [60 * s, '1m'],
    [30 * m, '30m'],
    [10 * m + 1 * s, '10m 1s'],
    [4 * m + 5 * s, '4m 5s'],
    [37 * m + 48 * s, '37m 48s'],
    [59 * m + 59 * s, '59m 59s'],
    [60 * m, '1h'],
    [60 * m + 59 * s, '1h'],
    [237 * m + 48 * s, '3h 57m'],
    [3 * h + 5 * s, '3h'],
    [23 * h + 59 * m + 59 * s, '23h 59m'],
    [24 * h, '1d'],
    [1500 * m + 20 * s, '1d 1h'],
    [2 * d + 3 * h + 5 * m, '2d 3h 5m'],
    [2 * d + 5 * m, '2d 5m'],
  ])('%i ms -> %s', (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });
});

describe('toRunSummary durations', () => {
  const pods = (over: Partial<RunDto>): RunDto =>
    run({ startedAt: local(9, 0, 0), finishedAt: null, podStartedAt: null, podSeconds: 0, lastPodSeconds: 0, ...over });

  it('a final run of 3h 57m reads in hours and minutes', () => {
    const s = toRunSummary(
      pods({ status: 'succeeded', finishedAt: local(12, 57, 48), podSeconds: 14268, lastPodSeconds: 14268 }),
      now,
    );
    expect(s.duration).toBe('3h 57m');
    expect(s.totalDuration).toBeUndefined();
  });

  it('a running run counts its live pod up to now in the same compact format', () => {
    const started = pods({ status: 'running', podStartedAt: local(10, 20, 0) });
    expect(toRunSummary(started, now).duration).toBe('4h');
    expect(toRunSummary(started, new Date(now.getTime() + 61_000)).duration).toBe('4h 1m');
  });

  it('a stopped run keeps its last pod time and does not grow while no pod is up (#641)', () => {
    const paused = pods({ status: 'paused', pausedAt: local(9, 12, 4), podSeconds: 724, lastPodSeconds: 724 });
    expect(toRunSummary(paused, now).duration).toBe('12m 4s');
    expect(toRunSummary(paused, new Date(now.getTime() + 3 * 3_600_000)).duration).toBe('12m 4s');
    expect(toRunSummary(paused, now).totalDuration).toBeUndefined();
  });

  it('a resumed run shows the new pod as the last run and every pod together as the total, minus the pause (#641)', () => {
    const resumed = pods({
      status: 'running',
      podStartedAt: local(14, 10, 0),
      podSeconds: 600,
      lastPodSeconds: 600,
    });
    const s = toRunSummary(resumed, now);
    expect(s.duration).toBe('10m');
    expect(s.totalDuration).toBe('20m');
  });

  it('a queued resume has no live pod: the last pod time stays and the total is the stopped pods', () => {
    const queued = pods({ status: 'queued', podSeconds: 900, lastPodSeconds: 300 });
    const s = toRunSummary(queued, now);
    expect(s.duration).toBe('5m');
    expect(s.totalDuration).toBe('15m');
  });
});

describe('toRunSummary, run owner', () => {
  it('does not carry the owner id into the row the list shows', () => {
    const s = toRunSummary(run({ ownerUserId: 'user-owner-id-1' }), now);
    expect(JSON.stringify(s)).not.toContain('user-owner-id-1');
  });
});

describe('PR states', () => {
  const states = new Map<string, 'merged' | 'open'>([
    ['148', 'merged'],
    ['142', 'open'],
  ]);

  it('prRefsOf keeps PRs only, as numbers', () => {
    expect(
      prRefsOf([
        { kind: 'pr', number: 148 },
        { kind: 'issue', number: 142 },
        { kind: 'pr', number: 9 },
      ]),
    ).toEqual(['148', '9']);
  });

  it('withPrState sets a known PR, leaves an unknown PR without the key and an issue unchanged', () => {
    expect(withPrState({ kind: 'pr', number: 148 }, states)).toEqual({ kind: 'pr', number: 148, prState: 'merged' });
    expect('prState' in withPrState({ kind: 'pr', number: 7 }, states)).toBe(false);
    const issue = { kind: 'issue' as const, number: 142 };
    expect(withPrState(issue, states)).toBe(issue);
  });
});

describe('withPrStates', () => {
  const states = new Map<string, 'merged' | 'open'>([
    ['148', 'merged'],
    ['133', 'open'],
  ]);
  const summary = toRunSummary(base, now);
  const row = (kind: 'pr' | 'issue', number: number) => ({
    ...summary,
    ticket: summary.ticket && { ...summary.ticket, kind, number },
  });
  const group = (kind: 'pr' | 'issue', number: number, runs: ReturnType<typeof row>[]): TicketGroup => ({
    ticket: summary.ticket && { ...summary.ticket, kind, number },
    runsUsed: runs.length,
    runsMax: 5,
    runs,
  });

  it('a PR-led group gives its header and rows the state', () => {
    const [g] = withPrStates([group('pr', 148, [row('pr', 148)])], states);
    expect(g?.ticket?.prState).toBe('merged');
    expect(g?.runs[0]?.ticket?.prState).toBe('merged');
  });

  it('a merged group keeps its issue header and its chain note, and colours the PR rows', () => {
    const merged: TicketGroup = {
      ...group('issue', 142, [row('issue', 142), row('pr', 148)]),
      chainNote: '2 of 5 runs on #142, 1 on PR #148',
      linked: [{ ticket: { kind: 'pr', number: 148 }, runsUsed: 1 }],
    };
    const [g] = withPrStates([merged], states);
    expect('prState' in (g?.ticket ?? {})).toBe(false);
    expect(g?.chainNote).toBe('2 of 5 runs on #142, 1 on PR #148');
    expect(g?.linked).toEqual(merged.linked);
    expect(g?.runs.map((r) => r.ticket?.prState)).toEqual([undefined, 'merged']);
  });

  it('two rows of one PR get the same state', () => {
    const [g] = withPrStates([group('pr', 133, [row('pr', 133), row('pr', 133)])], states);
    expect(g?.runs.map((r) => r.ticket?.prState)).toEqual(['open', 'open']);
  });
});

describe('ticketless runs (BR-24, BR-39)', () => {
  const schedule = runFixtures.find((r) => r.number === 175);
  const manual = runFixtures.find((r) => r.number === 176);
  if (!schedule || !manual) throw new Error('ticketless run fixtures missing');
  const item = (r: RunDto): RunListItem => ({ ...r, ticketRunCount: 0, linkedTickets: [] });

  it('a schedule run has no ticket, its frozen spawner name, a Schedule source and the owner as the actor', () => {
    const s = toRunSummary(schedule, now);
    expect(s.ticket).toBeNull();
    expect(s.ruleName).toBe(schedule.ruleName);
    expect(s.ruleName).toBeTruthy();
    expect(s.command).toBe('');
    expect(s.triggerSource).toBe('schedule');
    expect(s.triggeredBy).toEqual({ login: 'kim-hale', bot: false });
  });

  it('a Run now run has no ticket and the spawner name, but no schedule source', () => {
    const s = toRunSummary(manual, now);
    expect(s.ticket).toBeNull();
    expect(s.ruleName).toBe(manual.ruleName);
    expect(s.triggerSource).toBeUndefined();
  });

  it('a renamed spawner keeps the name each run was spawned with, in a group of its own', () => {
    const old = toRunSummary({ ...schedule, number: 70, ruleName: 'Old name' }, now);
    const renamed = toRunSummary({ ...schedule, number: 71, ruleName: 'New name' }, now);
    const groups = groupByTicket([old, renamed], 10);
    expect(groups.map((g) => g.ruleName)).toEqual(['New name', 'Old name']);
    expect(groups.every((g) => g.ticket === null)).toBe(true);
  });

  it('the ticketless runs of one spawner share a group with no count and no limit, oldest first', () => {
    const a = toRunSummary({ ...schedule, number: 70 }, now);
    const b = toRunSummary({ ...schedule, number: 71 }, now);
    const [group, ...rest] = groupByTicket([b, a], 10);
    expect(rest).toEqual([]);
    expect(group).toMatchObject({ ticket: null, ruleName: schedule.ruleName, runsUsed: 0, runsMax: 0 });
    expect(group?.runs.map((r) => r.id)).toEqual([70, 71]);
  });

  it('ticketless runs and ticketed runs group apart', () => {
    const groups = groupByTicket([toRunSummary(base, now), toRunSummary(schedule, now)], 10);
    expect(groups.map((g) => g.ticket?.number ?? null)).toEqual([null, 142]);
  });

  it('a ticketless run counts toward no ticket and has no provider refs', () => {
    expect(ticketRunCounts([item(schedule)]).size).toBe(0);
    expect(runRefsOf(schedule, providerFixtures)).toBeUndefined();
    const [group] = groupByTicket([toRunSummary(schedule, now)], 10);
    if (!group) throw new Error('no group');
    const refs = listRefsOf([item(schedule)], providerFixtures);
    expect(refs.groupRefsOf(group)).toEqual({});
  });

  it('withPrStates leaves a ticketless group and its rows without a ticket', () => {
    const groups = groupByTicket([toRunSummary(schedule, now)], 10);
    const [g] = withPrStates(groups, new Map([['148', 'merged']]));
    expect(g?.ticket).toBeNull();
    expect(g?.runs[0]?.ticket).toBeNull();
  });
});

describe('toRunSummary, usage', () => {
  it('carries the Usage cell of the list payload', () => {
    const usage = {
      inputTokens: 6120,
      cacheReadTokens: 38400,
      cacheWriteTokens: 2100,
      outputTokens: 1593,
      reasoningTokens: null,
      totalInputTokens: 46620,
      totalTokens: 48213,
      modelCount: 1,
      estimatedCostUsd: 0.42,
      partial: false,
    };
    expect(
      toRunSummary(
        run({ usage: { ...usage, models: [], priceAsOfEarliest: null, priceAsOfLatest: null, priceSource: null } }),
        now,
      ).usage,
    ).toEqual({
      text: '48.2k · ~$0.42',
      title: '48,213 tokens in total, estimated cost $0.42, 1 model',
      srSuffix: ' tokens, estimated cost',
    });
  });

  it('shows no usage data for a run without usage', () => {
    expect(toRunSummary(run({ usage: null }), now).usage).toEqual({
      text: '—',
      title: 'No usage data',
      srSuffix: 'No usage data',
    });
  });
});

describe('toConnectionWarning links (BR-60)', () => {
  const agentHref = '/o/alice/p/p1/desk/agent';
  const silent: ConnectionStatus = { mode: 'webhook', tone: 'err', text: 'No webhooks' };
  const silentDto: ProjectConnectionDto = {
    mode: 'webhook',
    modes: ['webhook'],
    webhookReady: { ready: true, reason: null },
    code: null,
    webhook: { lastEventAt: null, lastEventAction: null },
    polling: null,
  };
  const failing: ConnectionStatus = { mode: 'polling', tone: 'err', text: 'Polling failed' };
  const failingDto: ProjectConnectionDto = {
    mode: 'polling',
    modes: ['polling'],
    webhookReady: { ready: true, reason: null },
    code: null,
    webhook: null,
    polling: { intervalSeconds: 300, lastCheckedAt: null, lastError: 'x', pausedReason: null, nextPollAt: null },
  };

  const jiraProviders = providerFixtures.map((p) =>
    p.id === 'jira' ? { ...p, webhookTip: 'Needs a site admin to allow webhooks.' } : p,
  );
  const sides = { codeProvider: 'github', boardProvider: 'jira' } as const;

  it('silent webhook banner names the provider from the catalog and uses its tip', () => {
    const w = toConnectionWarning(silent, silentDto, agentHref, now, jiraProviders, sides);
    const jira = jiraProviders.find((p) => p.id === 'jira')?.displayName ?? '';
    expect(w?.title).toBe(`No webhooks from ${jira} yet`);
    expect(w?.body).toBe(
      'Comments posted since then have not started runs. Needs a site admin to allow webhooks. Or switch this board to polling, which needs no public URL.',
    );
  });

  it('no tip: the tip sentence is left out', () => {
    const noTip = providerFixtures.map((p) => (p.id === 'jira' ? { ...p, webhookTip: null } : p));
    const w = toConnectionWarning(silent, silentDto, agentHref, now, noTip, sides);
    expect(w?.body).toBe(
      'Comments posted since then have not started runs. Or switch this board to polling, which needs no public URL.',
    );
  });

  it('names no GitHub and no relay in a Jira banner', () => {
    const texts = [silent, failing].map((s, i) => {
      const w = toConnectionWarning(s, i === 0 ? silentDto : failingDto, agentHref, now, jiraProviders, sides);
      return `${w?.title} ${w?.body}`;
    });
    for (const t of texts) expect(t).not.toMatch(/github|relay/i);
  });

  it('mixed project: the banner is for the failing code side', () => {
    const mixedDto: ProjectConnectionDto = {
      ...failingDto,
      code: {
        mode: 'webhook',
        modes: ['webhook'],
        webhookReady: { ready: true, reason: null },
        webhook: { lastEventAt: null, lastEventAction: null },
        polling: null,
      },
    };
    const w = toConnectionWarning({ ...silent, side: 'code' }, mixedDto, agentHref, now, providerFixtures, sides);
    expect(w?.title).toBe('No webhooks from GitHub yet');
    expect(w?.body).toContain('switch this repository to polling');
  });

  it('a silent webhook: Switch to polling and Connection details open the GitHub connection tab', () => {
    const w = toConnectionWarning(silent, silentDto, agentHref, now, providerFixtures, sides);
    expect(w?.actions.filter((a) => a.href).map((a) => [a.label, a.href])).toEqual([
      ['Switch to polling', `${agentHref}?tab=github`],
      ['Connection details', `${agentHref}?tab=github`],
    ]);
  });

  it('failing polling: Connection details opens the GitHub connection tab', () => {
    const w = toConnectionWarning(failing, failingDto, agentHref, now, providerFixtures, sides);
    expect(w?.actions.filter((a) => a.href).map((a) => [a.label, a.href])).toEqual([
      ['Connection details', `${agentHref}?tab=github`],
    ]);
  });

  it('without the Desk page, no action links there', () => {
    expect(
      toConnectionWarning(silent, silentDto, undefined, now, providerFixtures, sides)?.actions.some((a) => a.href),
    ).toBe(false);
  });
});

describe('toRunSummary, capacity reasons (#367)', () => {
  const queued = (over: Partial<RunDto>) =>
    run({ status: 'queued', startedAt: null, finishedAt: null, exitCode: null, ...over });

  it('a queued run names the full level and its place in the queue', () => {
    expect(toRunSummary(queued({ waitReason: 'org_full', queuePosition: 2 }), now).statusNote).toBe(
      'Waiting for capacity: organization is full. Queue position: 2',
    );
    expect(toRunSummary(queued({ waitReason: 'project_full', queuePosition: null }), now).statusNote).toBe(
      'Waiting for capacity: project is full',
    );
    expect(toRunSummary(queued({ waitReason: 'platform_full', queuePosition: 1 }), now).statusNote).toBe(
      'Waiting for capacity: platform is full. Queue position: 1',
    );
  });

  it('a blocked run shows its one blocked reason', () => {
    expect(toRunSummary(queued({ waitReason: 'pool_unset', queuePosition: 1 }), now).statusNote).toBe(
      'Blocked: platform capacity is not set',
    );
    expect(toRunSummary(queued({ waitReason: 'no_allocation_org', queuePosition: 1 }), now).statusNote).toBe(
      'Blocked: no capacity allocated to this organization',
    );
    expect(toRunSummary(queued({ waitReason: 'no_allocation_project', queuePosition: 1 }), now).statusNote).toBe(
      'Blocked: no capacity allocated to this project',
    );
  });

  it('a run blocked on the credential broker shows its note from the fixture, with no position', () => {
    expect(toRunSummary(queuedRunFixtures.broker_unavailable, now).statusNote).toBe(
      'Blocked: the credential broker is unavailable',
    );
  });

  it('a queued run without a reason keeps the plain note', () => {
    expect(toRunSummary(queued({ waitReason: null }), now).statusNote).toBe('Waiting for a slot');
  });

  it('a run that failed for being bigger than a maximum shows the run_exceeds_allocation copy', () => {
    const failed = run({
      status: 'failed',
      failureCode: 'run_exceeds_allocation',
      failureReason: 'raw reason text',
    });
    expect(toRunSummary(failed, now).statusNote).toBe("Failed: run size is larger than this project's maximum");
  });
});

describe('idleSlotNote, derived concurrency (#367)', () => {
  it('names the number of slots when the project has a limit', () => {
    expect(idleSlotNote(1, undefined, 1800)).toContain('your only slot');
    expect(idleSlotNote(3, undefined, 1800)).toContain('one of your 3 slots');
  });

  it('says nothing about a count when the limit is unlimited (null)', () => {
    expect(idleSlotNote(null, undefined, 1800)).toBe(
      'It holds one of your slots. It ends on its own after 30 minutes with nobody attached.',
    );
  });
});

describe('capacityOf, the Runs header line (#555)', () => {
  const dto = {
    cpuMillicores: { used: 2000, total: 6000 },
    memoryMiB: { used: 4096, total: 9216 },
    free: [
      { id: 'a', name: 'dev-build', count: 1 },
      { id: 'b', name: 'dev-review', count: 2 },
    ],
  };

  it('shows CPU in cores and RAM in GiB, used of total', () => {
    expect(capacityOf(dto).usage).toBe('CPU 2 / 6 cores · RAM 4 / 9 GiB');
  });

  it('keeps a fraction of a core or a GiB, and nothing more', () => {
    const c = capacityOf({ ...dto, cpuMillicores: { used: 500, total: 1500 }, memoryMiB: { used: 1536, total: 2048 } });
    expect(c.usage).toBe('CPU 0.5 / 1.5 cores · RAM 1.5 / 2 GiB');
  });

  it('names how many more runs each active spawner can start', () => {
    expect(capacityOf(dto).free).toBe('free for 1 dev-build, 2 dev-review');
  });

  it('says so when no spawner is active', () => {
    expect(capacityOf({ ...dto, free: [] }).free).toBe('no active spawner');
  });
});

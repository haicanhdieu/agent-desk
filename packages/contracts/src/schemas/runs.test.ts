import { describe, expect, it } from 'vitest';
import { RunStatusEvent } from './events';
import { PauseReason, STOPPABLE_RUN_STATUSES } from '../enums';
import {
  LinkedTicketDto,
  RunDto,
  RunListItem,
  RunStatsDto,
  RunStatsQuery,
  parseRunTriggerConfig,
  runTriggerConfigColumns,
  toScheduledFor,
} from './runs';

const ID = '11111111-1111-4111-8111-111111111111';
const NOW = '2026-11-16T10:00:00.000Z';

const run = {
  id: ID,
  number: 1,
  projectId: ID,
  ruleId: null,
  command: 'triage',
  ruleName: null,
  ruleKind: 'skill',
  skillName: 'triage',
  prompt: null,
  finalPrompt: null,
  agent: { id: ID, name: 'a', model: 'm', provider: 'claude' },
  effort: null,
  ticket: { ref: '#1', kind: 'issue', title: 't', url: 'https://example.test/1', labels: [] },
  args: null,
  status: 'paused',
  triggerSource: 'manual',
  triggeredBy: null,
  ownerUserId: null,
  queuedAt: NOW,
  startedAt: null,
  finishedAt: null,
  exitCode: null,
  failureReason: null,
  failureStage: null,
  failureCode: null,
  runner: null,
  runnerMaxConcurrentRuns: null,
  setupScriptVersion: null,
  costUsd: null,
  timeoutSeconds: 3600,
  idleEndSeconds: 300,
  idleEndsAt: null,
  sessionExtensionsLeft: 0,
  pausedKeepSeconds: 604800,
  idleSince: null,
  waitingOn: null,
  agentNote: null,
  activity: null,
  pausedAt: NOW,
  podStartedAt: null,
  podSeconds: 0,
  lastPodSeconds: 0,
  sessionExpiresAt: NOW,
  sessionEndingAt: null,
  pauseReason: null,
  reopenedAt: null,
  usage: null,
  waitReason: null,
  queuePosition: null,
  ticketSide: 'board',
  ticketProvider: 'github',
  changeRequest: null,
  changeRequests: [],
  blockedSiteCount: 0,
};

const event = {
  runId: ID,
  number: 1,
  status: 'paused',
  seq: 3,
  exitCode: null,
  failureReason: null,
  waitingOn: null,
  agentNote: null,
  pausedAt: NOW,
  podStartedAt: null,
  podSeconds: 0,
  lastPodSeconds: 0,
  sessionExpiresAt: NOW,
  sessionEndingAt: null,
  pauseReason: null,
  reopenedAt: null,
  idleEndsAt: null,
  sessionExtensionsLeft: 0,
  blockedSiteCount: 0,
};

describe('RunDto blocked sites', () => {
  it('carries the blocked site count on a run, not on a list item', () => {
    expect(RunDto.shape.blockedSiteCount.safeParse(3).success).toBe(true);
    expect(RunDto.shape.blockedSiteCount.safeParse(-1).success).toBe(false);
    expect('blockedSiteCount' in RunListItem.shape).toBe(false);
  });
});

describe('RunDto ticket ref, side and change request', () => {
  const changeRequest = { ref: '!7', url: 'https://git.example.com/a/b/-/merge_requests/7', provider: 'gitlab' };

  it('carries the ticket ref as the provider gives it and no ticket number', () => {
    const r = RunDto.safeParse({ ...run, ticket: { ...run.ticket, ref: 'FB-12', number: 12 } });
    expect(r.success && r.data.ticket?.ref).toBe('FB-12');
    expect(r.success && r.data.ticket !== null && 'number' in r.data.ticket).toBe(false);
  });

  it('requires ticketSide and ticketProvider', () => {
    expect(RunDto.safeParse({ ...run, ticketSide: 'code', ticketProvider: 'gitlab' }).success).toBe(true);
    expect(RunDto.safeParse({ ...run, ticketSide: 'other' }).success).toBe(false);
    const { ticketSide: _s, ...noSide } = run;
    const { ticketProvider: _p, ...noProvider } = run;
    expect(RunDto.safeParse(noSide).success).toBe(false);
    expect(RunDto.safeParse(noProvider).success).toBe(false);
  });

  it('requires changeRequest and accepts null or a ref, an https URL and a provider', () => {
    expect(RunDto.safeParse({ ...run, changeRequest }).success).toBe(true);
    const { changeRequest: _c, ...noCr } = run;
    expect(RunDto.safeParse(noCr).success).toBe(false);
  });

  it('changeRequest rejects http and javascript URLs and a missing ref', () => {
    expect(
      RunDto.safeParse({ ...run, changeRequest: { ...changeRequest, url: 'http://git.example.com/a/b/1' } }).success,
    ).toBe(false);
    expect(RunDto.safeParse({ ...run, changeRequest: { ...changeRequest, url: 'javascript:alert(1)' } }).success).toBe(
      false,
    );
    expect(RunDto.safeParse({ ...run, changeRequest: { url: changeRequest.url, provider: 'gitlab' } }).success).toBe(
      false,
    );
  });
});

describe('RunDto idle end', () => {
  it('takes a null or set idle deadline and at most 2 extensions left', () => {
    expect(RunDto.safeParse({ ...run, idleEndsAt: null, sessionExtensionsLeft: 0 }).success).toBe(true);
    expect(RunDto.safeParse({ ...run, idleEndsAt: NOW, sessionExtensionsLeft: 2 }).success).toBe(true);
    expect(RunDto.safeParse({ ...run, sessionExtensionsLeft: 3 }).success).toBe(false);
    expect(RunDto.safeParse({ ...run, sessionExtensionsLeft: -1 }).success).toBe(false);
  });

  it('carries the agent idle end in seconds', () => {
    const r = RunDto.safeParse({ ...run, idleEndSeconds: 600 });
    expect(r.success && r.data.idleEndSeconds).toBe(600);
  });

  it('requires it', () => {
    const { idleEndSeconds: _omit, ...rest } = run;
    expect(RunDto.safeParse(rest).success).toBe(false);
  });
});

describe('RunDto session ending and pause reason', () => {
  it('parses with both fields null', () => {
    expect(RunDto.safeParse(run).success).toBe(true);
  });

  it('parses a pod_lost pause with an ending time', () => {
    const r = RunDto.safeParse({ ...run, pauseReason: 'pod_lost', sessionEndingAt: NOW });
    expect(r.success && r.data.pauseReason).toBe('pod_lost');
    expect(r.success && r.data.sessionEndingAt).toBe(NOW);
  });

  it('parses an agent_crashed pause', () => {
    const r = RunDto.safeParse({ ...run, pauseReason: 'agent_crashed' });
    expect(r.success && r.data.pauseReason).toBe('agent_crashed');
  });

  it('rejects an unknown pause reason', () => {
    expect(RunDto.safeParse({ ...run, pauseReason: 'oom' }).success).toBe(false);
  });

  it('requires all three fields to be present', () => {
    const { sessionEndingAt: _a, ...noEnding } = run;
    const { pauseReason: _b, ...noReason } = run;
    const { reopenedAt: _c, ...noReopened } = run;
    expect(RunDto.safeParse(noEnding).success).toBe(false);
    expect(RunDto.safeParse(noReason).success).toBe(false);
    expect(RunDto.safeParse(noReopened).success).toBe(false);
  });

  it("carries when a succeeded run's session was reopened", () => {
    const r = RunDto.safeParse({ ...run, status: 'done', reopenedAt: NOW });
    expect(r.success && r.data.reopenedAt).toBe(NOW);
    expect(RunStatusEvent.safeParse({ ...event, status: 'done', reopenedAt: NOW }).success).toBe(true);
  });
});

describe('RunStatusEvent session ending and pause reason', () => {
  it('parses with both fields null and with idle_timeout', () => {
    expect(RunStatusEvent.safeParse(event).success).toBe(true);
    expect(RunStatusEvent.safeParse({ ...event, pauseReason: 'idle_timeout', sessionEndingAt: NOW }).success).toBe(
      true,
    );
  });

  it('parses an agent_crashed pause', () => {
    const r = RunStatusEvent.safeParse({ ...event, pauseReason: 'agent_crashed' });
    expect(r.success && r.data.pauseReason).toBe('agent_crashed');
  });

  it('rejects an unknown pause reason', () => {
    expect(RunStatusEvent.safeParse({ ...event, pauseReason: 'oom' }).success).toBe(false);
  });
});

describe('stopped runs', () => {
  it('knows the stopped pause reason', () => {
    expect(PauseReason.parse('stopped')).toBe('stopped');
  });
  it('lists the stoppable statuses', () => {
    expect([...STOPPABLE_RUN_STATUSES]).toEqual(['running', 'idle', 'done']);
  });
  it('requires pausedKeepSeconds', () => {
    const { pausedKeepSeconds: _omit, ...rest } = run;
    expect(RunDto.safeParse(rest).success).toBe(false);
  });
});

describe('RunListItem ticketRunCount', () => {
  const { prompt: _p, finalPrompt: _f, ...item } = run;

  it('requires the count of runs the ticket has had', () => {
    expect(RunListItem.safeParse({ ...item, linkedTickets: [] }).success).toBe(false);
    expect(RunListItem.safeParse({ ...item, ticketRunCount: 0, linkedTickets: [] }).success).toBe(false);
    const ok = RunListItem.safeParse({ ...item, ticketRunCount: 3, linkedTickets: [] });
    expect(ok.success && ok.data.ticketRunCount).toBe(3);
  });

  describe('RunStatsDto', () => {
    const stats = {
      counts: { needs_you: 2, active: 4, queued: 1, ended: 6, all: 12, ignored: 3 },
      today: { total: 2, failed: 1 },
      idleRun: { ...item, ticketRunCount: 1, linkedTickets: [] },
      nextQueuedNumber: 7,
      capacity: {
        cpuMillicores: { used: 2000, total: 6000 },
        memoryMiB: { used: 4096, total: 9216 },
        free: [{ id: ID, name: 'dev-build', count: 1 }],
      },
    };

    it('needs the capacity line: CPU, RAM and how many runs each spawner can still start', () => {
      expect(RunStatsDto.safeParse({ ...stats, capacity: undefined }).success).toBe(false);
      expect(RunStatsDto.safeParse({ ...stats, capacity: { ...stats.capacity, free: [] } }).success).toBe(true);
      expect(
        RunStatsDto.safeParse({ ...stats, capacity: { ...stats.capacity, free: [{ id: ID, name: 'x', count: -1 }] } })
          .success,
      ).toBe(false);
    });

    it('parses a full example and null idleRun and nextQueuedNumber', () => {
      expect(RunStatsDto.safeParse(stats).success).toBe(true);
      expect(RunStatsDto.safeParse({ ...stats, idleRun: null, nextQueuedNumber: null }).success).toBe(true);
    });

    it('rejects a negative count', () => {
      expect(RunStatsDto.safeParse({ ...stats, today: { total: -1, failed: 0 } }).success).toBe(false);
    });

    it('needs a since timestamp', () => {
      expect(RunStatsQuery.safeParse({}).success).toBe(false);
      expect(RunStatsQuery.safeParse({ since: 'yesterday' }).success).toBe(false);
      expect(RunStatsQuery.safeParse({ since: NOW }).success).toBe(true);
    });
  });
});

describe('LinkedTicketDto and RunListItem.linkedTickets', () => {
  const { prompt: _p, finalPrompt: _f, ...item } = run;
  const entry = {
    ref: '#142',
    kind: 'issue',
    title: 'Group runs',
    url: 'https://example.test/142',
    labels: [{ name: 'user-story', color: '0e8a16' }],
    ticketSide: 'board',
    ticketRunCount: 2,
  };

  it('parses a full entry', () => {
    expect(LinkedTicketDto.safeParse(entry).success).toBe(true);
  });

  it.each(['ref', 'kind', 'title', 'url', 'labels', 'ticketSide', 'ticketRunCount'])(
    'rejects an entry without %s',
    (key) => {
      const { [key]: _omit, ...rest } = entry as Record<string, unknown>;
      expect(LinkedTicketDto.safeParse(rest).success).toBe(false);
    },
  );

  it('rejects a ticketRunCount of 0', () => {
    expect(LinkedTicketDto.safeParse({ ...entry, ticketRunCount: 0 }).success).toBe(false);
  });

  it('requires linkedTickets on a list item and round-trips an entry', () => {
    const base = { ...item, ticketRunCount: 1 };
    expect(RunListItem.safeParse(base).success).toBe(false);
    expect(RunListItem.safeParse({ ...base, linkedTickets: [] }).success).toBe(true);
    const ok = RunListItem.safeParse({ ...base, linkedTickets: [entry] });
    expect(ok.success && ok.data.linkedTickets).toEqual([entry]);
  });

  it('parses RunStatsDto with an idleRun that carries linked tickets', () => {
    const r = RunStatsDto.safeParse({
      counts: { needs_you: 0, active: 0, queued: 0, ended: 0, all: 0, ignored: 0 },
      today: { total: 0, failed: 0 },
      idleRun: { ...item, ticketRunCount: 1, linkedTickets: [entry] },
      nextQueuedNumber: null,
      capacity: { cpuMillicores: { used: 0, total: 0 }, memoryMiB: { used: 0, total: 0 }, free: [] },
    });
    expect(r.success).toBe(true);
  });
});

describe('RunDto owner', () => {
  it('accepts a null owner and an owner id', () => {
    expect(RunDto.safeParse(run).success).toBe(true);
    expect(RunDto.parse({ ...run, ownerUserId: 'user_1' }).ownerUserId).toBe('user_1');
  });

  it('rejects a run without an ownerUserId', () => {
    const withoutOwner: Record<string, unknown> = { ...run };
    delete withoutOwner['ownerUserId'];
    expect(RunDto.safeParse(withoutOwner).success).toBe(false);
  });
});

describe('run usage on the DTOs', () => {
  const summary = {
    inputTokens: 1,
    cacheReadTokens: 2,
    cacheWriteTokens: 3,
    outputTokens: 4,
    reasoningTokens: null,
    totalInputTokens: 6,
    totalTokens: 10,
    modelCount: 1,
    estimatedCostUsd: 0.5,
    partial: false,
  };
  const detail = {
    ...summary,
    models: [],
    priceAsOfEarliest: '2026-01-01T12:00:00Z',
    priceAsOfLatest: '2026-06-01T12:00:00+02:00',
    priceSource: 'litellm',
  };
  const { prompt: _p, finalPrompt: _f, usage: _u, ...item } = run;
  const listItem = { ...item, ticketRunCount: 1, linkedTickets: [] };

  it('RunDto accepts null usage and a detail with models and dates', () => {
    expect(RunDto.safeParse({ ...run, usage: null }).success).toBe(true);
    expect(RunDto.safeParse({ ...run, usage: detail }).success).toBe(true);
  });

  it('RunDto requires the usage key', () => {
    const { usage: _x, ...rest } = run;
    expect(RunDto.safeParse(rest).success).toBe(false);
  });

  it('RunDto refuses a detail without models', () => {
    const { models: _m, ...noModels } = detail;
    expect(RunDto.safeParse({ ...run, usage: noModels }).success).toBe(false);
  });

  it('RunDto refuses a date without a time', () => {
    expect(RunDto.safeParse({ ...run, usage: { ...detail, priceAsOfEarliest: '2026-11-21' } }).success).toBe(false);
  });

  it('RunListItem carries the summary and drops the detail fields', () => {
    const r = RunListItem.parse({ ...listItem, usage: detail });
    expect(r.usage).toEqual(summary);
    expect(r.usage).not.toHaveProperty('models');
    expect(r.usage).not.toHaveProperty('priceAsOfEarliest');
    expect(r.usage).not.toHaveProperty('priceSource');
  });

  it('RunListItem accepts null usage and refuses a bad summary', () => {
    expect(RunListItem.safeParse({ ...listItem, usage: null }).success).toBe(true);
    expect(RunListItem.safeParse({ ...listItem, usage: { ...summary, inputTokens: 'x' } }).success).toBe(false);
  });

  it('RunStatsDto.idleRun.usage is the summary', () => {
    const stats = RunStatsDto.parse({
      counts: { needs_you: 0, active: 0, queued: 0, ended: 0, all: 0, ignored: 0 },
      today: { total: 0, failed: 0 },
      idleRun: { ...listItem, usage: detail },
      nextQueuedNumber: null,
      capacity: { cpuMillicores: { used: 0, total: 0 }, memoryMiB: { used: 0, total: 0 }, free: [] },
    });
    expect(stats.idleRun?.usage).toEqual(summary);
  });
});

describe('RunDto effort', () => {
  it('requires the effort key and accepts null or a level', () => {
    const { effort: _e, ...noEffort } = run;
    expect(RunDto.safeParse(noEffort).success).toBe(false);
    expect(RunDto.safeParse({ ...run, effort: null }).success).toBe(true);
    expect(RunDto.safeParse({ ...run, effort: 'high' }).success).toBe(true);
    expect(RunDto.safeParse({ ...run, effort: 'a b' }).success).toBe(false);
  });
});

describe('RunDto agent id and failure code', () => {
  it('carries the agent id, null when the agent row is gone', () => {
    const r = RunDto.safeParse({ ...run, agent: { id: null, name: 'a', model: 'm', provider: null } });
    expect(r.success && r.data.agent.id).toBeNull();
    expect(RunDto.safeParse({ ...run, agent: { name: 'a', model: 'm', provider: null } }).success).toBe(false);
  });

  it('carries the agent provider as a plugin id, null when the agent row is gone, and refuses a malformed or missing one', () => {
    const r = RunDto.safeParse({ ...run, agent: { id: ID, name: 'a', model: 'm', provider: 'opencode' } });
    expect(r.success && r.data.agent.provider).toBe('opencode');
    // The value set is the installed plugins at runtime (a removed plugin's id stays readable), so any plugin id parses.
    expect(
      RunDto.safeParse({ ...run, agent: { id: ID, name: 'a', model: 'm', provider: 'removed-agent' } }).success,
    ).toBe(true);
    expect(
      RunDto.safeParse({ ...run, agent: { id: ID, name: 'a', model: 'm', provider: 'Not A Plugin' } }).success,
    ).toBe(false);
    expect(RunDto.safeParse({ ...run, agent: { id: ID, name: 'a', model: 'm' } }).success).toBe(false);
  });

  it('carries a structured failure code, null otherwise', () => {
    const r = RunDto.safeParse({ ...run, failureCode: 'no_credential' });
    expect(r.success && r.data.failureCode).toBe('no_credential');
    expect(RunDto.safeParse({ ...run, failureCode: 'other' }).success).toBe(false);
    const { failureCode: _omit, ...rest } = run;
    expect(RunDto.safeParse(rest).success).toBe(false);
  });

  it('keeps both on a list item', () => {
    const { prompt: _p, finalPrompt: _f, usage: _u, ...base } = run;
    const r = RunListItem.safeParse({
      ...base,
      usage: null,
      ticketRunCount: 1,
      linkedTickets: [],
      failureCode: 'no_credential',
    });
    expect(r.success && r.data.failureCode).toBe('no_credential');
  });
});

describe('ticketless runs (BR-23)', () => {
  it('a DTO with ticket null, command null and a ruleName parses', () => {
    const r = RunDto.safeParse({
      ...run,
      ticket: null,
      command: null,
      ruleName: 'Nightly',
      triggerSource: 'schedule',
    });
    expect(r.success).toBe(true);
  });
  it('triggerSource schedule parses and an unknown source does not', () => {
    expect(RunDto.safeParse({ ...run, ruleName: null, triggerSource: 'schedule' }).success).toBe(true);
    expect(RunDto.safeParse({ ...run, ruleName: null, triggerSource: 'cron' }).success).toBe(false);
  });
  it('requires ruleName', () => {
    expect(RunDto.safeParse({ ...run, ruleName: undefined }).success).toBe(false);
  });
});

describe('parseRunTriggerConfig and runTriggerConfigColumns', () => {
  it.each([
    ['extra key', 'command', { command: 'a', other: 1 }],
    ['args not a string', 'command', { command: 'a', args: 5 }],
    [
      'scheduledFor with milliseconds',
      'schedule',
      { cron: '0 * * * *', timeZone: 'UTC', scheduledFor: '2026-01-01T00:00:00.000Z' },
    ],
    [
      'scheduledFor with an offset',
      'schedule',
      { cron: '0 * * * *', timeZone: 'UTC', scheduledFor: '2026-01-01T00:00:00+01:00' },
    ],
    ['unknown type', 'other', {}],
  ])('rejects a bad row: %s', (_n, type, config) => {
    expect(() => parseRunTriggerConfig(type, config)).toThrow();
  });

  it('accepts a schedule snapshot with and without scheduledFor, and a command snapshot', () => {
    const withFor = { cron: '0 * * * *', timeZone: 'UTC', scheduledFor: '2026-01-01T00:00:00Z' };
    expect(parseRunTriggerConfig('schedule', withFor)).toEqual({ type: 'schedule', ...withFor });
    expect(parseRunTriggerConfig('schedule', { cron: '0 * * * *', timeZone: 'UTC' }).type).toBe('schedule');
    expect(parseRunTriggerConfig('command', { command: 'a', args: 'x' })).toEqual({
      type: 'command',
      command: 'a',
      args: 'x',
    });
  });

  it('round-trips through the column helper', () => {
    const t = { type: 'schedule', cron: '0 * * * *', timeZone: 'UTC', scheduledFor: '2026-01-01T00:00:00Z' } as const;
    const cols = runTriggerConfigColumns(t);
    expect(cols.triggerType).toBe('schedule');
    expect(parseRunTriggerConfig(cols.triggerType, cols.triggerConfig)).toEqual(t);
  });

  it('toScheduledFor drops milliseconds and is UTC', () => {
    expect(toScheduledFor(new Date('2026-01-01T09:30:00.789+02:00'))).toBe('2026-01-01T07:30:00Z');
  });
});

describe('RunDto runner', () => {
  it('requires runner, nullable, with a nullable id and a name', () => {
    const { runner: _omit, ...rest } = run;
    expect(RunDto.safeParse(rest).success).toBe(false);
    expect(RunDto.safeParse({ ...run, runner: { id: ID, name: 'Large', size: null } }).success).toBe(true);
    expect(RunDto.safeParse({ ...run, runner: { id: null, name: 'Large', size: null } }).success).toBe(true);
    expect(RunDto.safeParse({ ...run, runner: { id: ID, name: 'L', size: null, extra: 1 } }).success).toBe(false);
  });

  it('carries the size the run was given, or null for the platform default', () => {
    const size = { cpuMillicores: 2000, memoryMiB: 4096 };
    expect(RunDto.safeParse({ ...run, runner: { id: ID, name: 'Large', size } }).success).toBe(true);
    expect(RunDto.safeParse({ ...run, runner: { id: ID, name: 'Large' } }).success).toBe(false);
    const zero = { cpuMillicores: 0, memoryMiB: 1 };
    expect(RunDto.safeParse({ ...run, runner: { id: ID, name: 'Large', size: zero } }).success).toBe(false);
    expect(RunDto.safeParse({ ...run, runnerMaxConcurrentRuns: 2 }).success).toBe(true);
    const { runnerMaxConcurrentRuns: _omitSlots, ...noSlots } = run;
    expect(RunDto.safeParse(noSlots).success).toBe(false);
  });
});

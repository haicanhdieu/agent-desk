import {
  AGENT_KIND_CAPABILITIES,
  AgentKind,
  type AgentDto,
  type BoardDto,
  type ConnectionDto,
  type ProjectConnectionDto,
  type RegistrationDto,
  type RepoDto,
  type TriggerSideDto,
} from '@agentdesk/contracts';
import { describe, expect, it } from 'vitest';
import { DEFAULT_POLL_INTERVAL, webhookReasonCopy } from '@/mocks/connection';
import { agentsFixture } from '@/mocks/dto/agents';
import { setupConnections } from '@/mocks/dto/boards';
import { providerFixtures } from '@/mocks/dto/providers';
import {
  afterCreateStateOf,
  boardConnectionsOf,
  codeConnectionsOf,
  credentialDetail,
  defaultBoardConnectionId,
  readySidesOf,
  modeGroupsOf,
  triggerModesFor,
  webhookStatusOf,
  type ModeGroupsInput,
} from './map';

const base = agentsFixture[0];
if (!base) throw new Error('agent fixture missing');

const agentOf = (provider: AgentKind, model: string, set = true): AgentDto => ({
  ...base,
  provider,
  model,
  credential: set
    ? {
        set: true,
        type: AGENT_KIND_CAPABILITIES[provider].credentialTypes[0]?.type ?? null,
        updatedAt: null,
        setBy: null,
      }
    : { set: false, type: null, updatedAt: null, setBy: null },
});

describe('credentialDetail', () => {
  it.each(AgentKind.options)('%s with a model reads "<label>, <model>" from the capability table', (kind) => {
    expect(credentialDetail(agentOf(kind, 'some-model'))).toBe(`${AGENT_KIND_CAPABILITIES[kind].label}, some-model`);
  });

  it('uses the model it is given over the agent row', () => {
    expect(credentialDetail(agentOf('codex', 'old'), 'gpt-6-sol')).toBe('OpenAI Codex, gpt-6-sol');
  });

  it('OpenCode with a model reads "OpenCode, <model>"', () => {
    expect(credentialDetail(agentOf('opencode', 'anthropic/claude-sonnet-4-5'))).toBe(
      'OpenCode, anthropic/claude-sonnet-4-5',
    );
  });

  it('OpenCode with no model reads "OpenCode", with or without a credential', () => {
    expect(credentialDetail(agentOf('opencode', ''))).toBe('OpenCode');
    expect(credentialDetail(agentOf('opencode', '', false))).toBe('OpenCode');
  });

  it.each(['claude', 'codex'] as const)('%s with no credential has no detail', (kind) => {
    expect(credentialDetail(agentOf(kind, 'm', false))).toBeUndefined();
  });
});

describe('repository and board pickers', () => {
  const { githubWorking, githubCodeOnly, jiraWorking } = setupConnections;
  const all = [githubCodeOnly, githubWorking, jiraWorking];

  it('lists the connections that offer code and those that offer a board', () => {
    expect(codeConnectionsOf(all).map((c) => c.id)).toEqual([githubCodeOnly.id, githubWorking.id]);
    expect(boardConnectionsOf(all).map((c) => c.id)).toEqual([githubWorking.id, jiraWorking.id]);
  });

  it('defaults the board to the code connection when it offers board', () => {
    expect(defaultBoardConnectionId(githubWorking.id, all)).toBe(githubWorking.id);
  });

  it('defaults the board to the first board connection when the code connection offers none', () => {
    expect(defaultBoardConnectionId(githubCodeOnly.id, all)).toBe(githubWorking.id);
    expect(defaultBoardConnectionId('', all)).toBe(githubWorking.id);
  });

  it('has no board default when nothing offers a board', () => {
    expect(defaultBoardConnectionId(githubCodeOnly.id, [githubCodeOnly])).toBe('');
  });

  it('offers only the intake modes the board provider declares', () => {
    expect(triggerModesFor(providerFixtures, jiraWorking)).toEqual(['polling']);
    expect(triggerModesFor(providerFixtures, setupConnections.trelloWorking)).toEqual(['webhook', 'polling']);
  });

  it('offers no mode without a board connection or for a provider that is not installed', () => {
    expect(triggerModesFor(providerFixtures, undefined)).toEqual([]);
    expect(triggerModesFor([], jiraWorking)).toEqual([]);
  });
});

describe('modeGroupsOf', () => {
  const { githubWorking, githubCodeOnly, trelloWorking } = setupConnections;
  const hookable = (c: ConnectionDto): ConnectionDto => ({
    ...c,
    webhook: { delivery: 'per_target', available: true, reason: null },
  });
  const repoWith = (over: Partial<RepoDto> = {}): RepoDto => ({
    repoPath: 'harbor-labs/infra-k8s',
    private: true,
    defaultBranch: 'main',
    triggerModes: ['webhook', 'polling'],
    webhookReason: null,
    ...over,
  });
  const boardWith = (over: Partial<BoardDto> = {}): BoardDto => ({
    path: 'sprint',
    name: 'sprint',
    openTickets: null,
    triggerModes: ['webhook', 'polling'],
    webhookReason: null,
    ...over,
  });
  const input = (over: Partial<ModeGroupsInput> = {}): ModeGroupsInput => ({
    code: hookable(githubCodeOnly),
    board: hookable(trelloWorking),
    repo: repoWith(),
    boardPick: boardWith(),
    providers: providerFixtures,
    picks: {},
    ...over,
  });

  it('setup preselects Polling even when Webhook is offered', () => {
    const groups = modeGroupsOf(input());
    expect(groups.map((g) => g.value)).toEqual([
      { mode: 'polling', interval: DEFAULT_POLL_INTERVAL },
      { mode: 'polling', interval: DEFAULT_POLL_INTERVAL },
    ]);
    expect(groups.every((g) => g.modes.includes('webhook'))).toBe(true);
  });

  it('BR-9: each group carries its own provider tip and guide, whatever its state', () => {
    const providers = providerFixtures.map((p) => ({
      ...p,
      webhookTip: `Tip of ${p.id}.`,
      docsUrl: `https://docs.example.test/${p.id}`,
    }));
    const groups = modeGroupsOf(input({ providers }));
    expect(groups.find((g) => g.side === 'code')?.guide).toEqual({
      tip: 'Tip of github.',
      href: 'https://docs.example.test/github',
    });
    expect(groups.find((g) => g.side === 'board')?.guide).toEqual({
      tip: 'Tip of trello.',
      href: 'https://docs.example.test/trello',
    });
  });

  it('BR-9: a provider with no tip and no guide gives the group no guide', () => {
    const providers = providerFixtures.map((p) => ({ ...p, webhookTip: null, docsUrl: null }));
    expect(modeGroupsOf(input({ providers })).every((g) => g.guide === undefined)).toBe(true);
  });

  it('keeps a Webhook pick the person made', () => {
    const groups = modeGroupsOf(input({ picks: { board: { mode: 'webhook', interval: '5 min' } } }));
    expect(groups.find((g) => g.side === 'board')?.value).toEqual({ mode: 'webhook', interval: '5 min' });
    expect(groups.find((g) => g.side === 'code')?.value.mode).toBe('polling');
  });

  it('same connection → one group; mixed → one per side', () => {
    const same = hookable(githubWorking);
    expect(modeGroupsOf(input({ code: same, board: same })).map((g) => g.side)).toEqual(['both']);
    expect(modeGroupsOf(input()).map((g) => g.side)).toEqual(['code', 'board']);
  });

  it('the one group of the same connection offers only the modes both picks can use', () => {
    const same = hookable(githubWorking);
    const [group] = modeGroupsOf(
      input({ code: same, board: same, boardPick: boardWith({ triggerModes: ['polling'] }) }),
    );
    expect(group?.modes).toEqual(['polling']);
  });

  it('no board connection → no board group', () => {
    expect(modeGroupsOf(input({ board: null, boardPick: null })).map((g) => g.side)).toEqual(['code']);
  });

  it('a connection that needs reconnect has no group', () => {
    const groups = modeGroupsOf(input({ code: { ...githubCodeOnly, health: 'needs_reconnect' } }));
    expect(groups.map((g) => g.side)).toEqual(['board']);
  });

  it('webhookReason shows the last-failure line with Webhook still offered', () => {
    const [code] = modeGroupsOf(input({ repo: repoWith({ webhookReason: 'no_permission' }) }));
    expect(code?.modes).toContain('webhook');
    expect(code?.unavailable).toBeUndefined();
    expect(code?.lastFailure?.reason).toBe(webhookReasonCopy('no_permission', 'repository', 'GitHub').reason);
  });

  it('a side that cannot use Webhook lists Polling only, with the reason, fix and provider tip', () => {
    const providers = providerFixtures.map((p) =>
      p.id === 'trello' ? { ...p, webhookTip: 'Needs a Trello key.', docsUrl: 'https://docs.example.test/trello' } : p,
    );
    const groups = modeGroupsOf(
      input({ providers, boardPick: boardWith({ triggerModes: ['polling'], webhookReason: 'secret_missing' }) }),
    );
    const board = groups.find((g) => g.side === 'board');
    expect(board?.modes).toEqual(['polling']);
    expect(board?.lastFailure).toBeUndefined();
    expect(board?.unavailable).toMatchObject({
      reason: webhookReasonCopy('secret_missing', 'board', 'Trello').reason,
      tip: 'Needs a Trello key.',
      href: 'https://docs.example.test/trello',
    });
  });

  it('before a pick, Webhook is offered when the connection and its provider can use it', () => {
    const groups = modeGroupsOf(input({ repo: null, boardPick: null, board: trelloWorking }));
    expect(groups.find((g) => g.side === 'code')?.modes).toEqual(['webhook', 'polling']);
    expect(groups.find((g) => g.side === 'board')?.modes).toEqual(['polling']);
  });

  it('puts a failed save under the side it names', () => {
    const problem = { ...webhookReasonCopy('no_permission', 'board', 'Trello') };
    const groups = modeGroupsOf(input({ errors: { board: problem } }));
    expect(groups.find((g) => g.side === 'board')?.error).toEqual(problem);
    expect(groups.find((g) => g.side === 'code')?.error).toBeUndefined();
  });
});

describe('afterCreateStateOf', () => {
  const reg = (status: RegistrationDto['status'], reason: RegistrationDto['reason'] = null): RegistrationDto => ({
    status,
    reason,
    checkedAt: null,
  });

  it.each([
    ['registered', reg('registered'), 'waiting', null],
    ['not applicable (the app delivers)', reg('not_applicable'), 'waiting', null],
    ['pending', reg('pending'), 'checking', null],
    ['failed with a reason', reg('failed', 'no_permission'), 'failed', 'no_permission'],
    ['a connection-wide skip', reg('skipped', 'secret_missing'), 'failed', 'secret_missing'],
  ] as const)('%s on Webhook reads %s', (_name, registration, state, reason) => {
    const out = afterCreateStateOf(registration, 'webhook', null);
    expect(out).toEqual({ status: { state }, reason });
    expect(JSON.stringify(out)).not.toMatch(/ping|relay/i);
  });

  it('the first comment wins over the registration', () => {
    expect(afterCreateStateOf(reg('registered'), 'webhook', '2026-12-08T14:01:37.000Z')).toEqual({
      status: { state: 'received', at: '14:01:37' },
      reason: null,
    });
  });

  it('Polling has no webhook display', () => {
    expect(afterCreateStateOf(reg('not_applicable'), 'polling', null)).toBeNull();
  });
});

describe('webhookStatusOf', () => {
  const side = (over: Partial<TriggerSideDto>): TriggerSideDto => ({
    mode: 'webhook',
    modes: ['webhook', 'polling'],
    delivery: 'per_target',
    registration: { status: 'registered', reason: null, checkedAt: null },
    webhook: { lastEventAt: null, lastEventAction: null },
    polling: null,
    ...over,
  });
  const conn = (over: Partial<ProjectConnectionDto>): ProjectConnectionDto => ({ ...side({}), code: null, ...over });

  it('is nothing when both sides poll', () => {
    expect(webhookStatusOf(conn({ mode: 'polling', webhook: null }))).toBeNull();
  });

  it('a failed side wins and names its reason per side', () => {
    const out = webhookStatusOf(
      conn({ code: side({ registration: { status: 'failed', reason: 'no_permission', checkedAt: null } }) }),
    );
    expect(out).toEqual({ status: { state: 'failed' }, reasons: { code: 'no_permission' } });
  });

  it('reads waiting until every Webhook side has heard a comment', () => {
    const heard = side({ webhook: { lastEventAt: '2026-12-08T14:01:37.000Z', lastEventAction: 'comment' } });
    expect(webhookStatusOf(conn({ ...heard, code: side({}) }))?.status).toEqual({ state: 'waiting' });
    expect(webhookStatusOf(conn({ ...heard, code: null }))?.status).toEqual({ state: 'received', at: '14:01:37' });
  });
});

describe('readySidesOf', () => {
  const now = new Date('2026-12-08T14:02:00.000Z');
  const side = (over: Partial<TriggerSideDto>): TriggerSideDto => ({
    mode: 'webhook',
    modes: ['webhook', 'polling'],
    registration: { status: 'registered', reason: null, checkedAt: null },
    webhook: { lastEventAt: null, lastEventAction: null },
    polling: null,
    ...over,
  });
  const intervals = { pollIntervalSeconds: 300, codePollIntervalSeconds: 600 } as const;

  it('is null when one connection serves both sides', () => {
    expect(readySidesOf(intervals, { ...side({}), code: null }, now)).toBeNull();
  });

  it('gives a trigger row and a listening part per side when the sides differ', () => {
    const connection: ProjectConnectionDto = {
      ...side({}),
      code: side({
        mode: 'polling',
        webhook: null,
        polling: {
          intervalSeconds: 600,
          lastCheckedAt: '2026-12-08T14:01:40.000Z',
          lastError: null,
          pausedReason: null,
          nextPollAt: null,
        },
      }),
    };
    const out = readySidesOf(intervals, connection, now);
    expect(out?.triggers).toEqual([
      { label: 'Repository trigger', value: 'Polling every 10 min' },
      { label: 'Board trigger', value: 'Webhook' },
    ]);
    expect(out?.lastEvent).toEqual({
      sides: [
        { label: 'Board', text: 'Webhook set up, no comment yet' },
        { label: 'Repository', text: 'last checked just now (polling)' },
      ],
    });
  });

  // A saved Webhook side whose hook failed or was skipped is not "set up": the line says there is no webhook.
  it.each(['failed', 'skipped'] as const)('a Webhook side with registration %s reads as no webhook', (status) => {
    const connection: ProjectConnectionDto = {
      ...side({ registration: { status, reason: 'no_permission', checkedAt: null } }),
      code: side({}),
    };
    const out = readySidesOf(intervals, connection, now);
    expect(out?.lastEvent.sides[0]).toEqual({ label: 'Board', text: 'no webhook' });
    expect(out?.lastEvent.sides[1]).toEqual({ label: 'Repository', text: 'Webhook set up, no comment yet' });
  });
});

import type { ProjectConnectionDto, ProjectDto, WebhookReadyDto } from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { describe, expect, it } from 'vitest';
import { repositoryBoardCopy, triggerSideCopy } from '@/mocks/connection';
import { projectConnectionItems } from '@/mocks/dto/connections';
import { providerFixtures, trelloManaged } from '@/mocks/dto/providers';
import { projectFixtures } from '@/mocks/dto/projects';
import {
  boardLineOf,
  boardStatusOf,
  commentsLabelOf,
  oldWebhookNoteOf,
  sideBlockOf,
  sideOf,
  sidePatchOf,
  sharedNoteOf,
  webhookLeftBy,
  webhookNoteOf,
  webhookReadyForPick,
  type BoardFacts,
  pollIntervalLabel,
  projectNoticesOf,
  refusedReasonOf,
  triggerSaveFailureOf,
  toConnectionStatus,
  toProject,
  toProjectMenuItems,
  worseSideStatus,
} from './map';

const now = new Date('2026-11-12T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();

const project = {
  triggerMode: 'webhook',
  pollIntervalSeconds: 300,
  createdAt: ago(30 * DAY),
} as const;
const polling = (over: Partial<NonNullable<ProjectConnectionDto['polling']>> = {}): ProjectConnectionDto => ({
  mode: 'polling',
  modes: ['polling'],
  webhookReady: { ready: true, reason: null },
  code: null,
  webhook: null,
  polling: {
    intervalSeconds: 300,
    lastCheckedAt: ago(60_000),
    lastError: null,
    pausedReason: null,
    nextPollAt: null,
    ...over,
  },
});
const webhook = (lastEventAt: string | null): ProjectConnectionDto => ({
  mode: 'webhook',
  modes: ['webhook'],
  webhookReady: { ready: true, reason: null },
  code: null,
  webhook: {
    lastEventAt,
    lastEventAction: lastEventAt ? 'issue_comment' : null,
  },
  polling: null,
});

describe('pollIntervalLabel', () => {
  it.each([
    [300, '5 min'],
    [600, '10 min'],
    [900, '15 min'],
    [1800, '30 min'],
  ] as const)('%i s is %s', (seconds, label) => {
    expect(pollIntervalLabel(seconds)).toBe(label);
  });
});

describe('toConnectionStatus', () => {
  it.each([
    ['healthy polling', polling(), { ...project, triggerMode: 'polling' }, 'polling', 'ok', 'Polling every 5 min'],
    [
      'revoked token',
      polling({ pausedReason: 'token_revoked' }),
      project,
      'polling',
      'err',
      'Polling failed: token revoked',
    ],
    ['last error', polling({ lastError: 'rate limited' }), project, 'polling', 'err', 'Polling failed: rate limited'],
    ['webhook silent for 3 days', webhook(ago(3 * DAY)), project, 'webhook', 'warn', 'No webhooks for 2 days'],
    ['webhook never heard, project old', webhook(null), project, 'webhook', 'warn', 'No webhooks for 2 days'],
    ['webhook recent', webhook(ago(DAY)), project, 'webhook', 'ok', 'Connected'],
    ['webhook silent exactly 2 days', webhook(ago(2 * DAY)), project, 'webhook', 'warn', 'No webhooks for 2 days'],
    ['webhook silent 2 days minus 1 ms', webhook(ago(2 * DAY - 1)), project, 'webhook', 'ok', 'Connected'],
    [
      'webhook never heard, project exactly 2 days old',
      webhook(null),
      { ...project, createdAt: ago(2 * DAY) },
      'webhook',
      'warn',
      'No webhooks for 2 days',
    ],
    [
      'webhook never heard, project new',
      webhook(null),
      { ...project, createdAt: ago(DAY) },
      'webhook',
      'ok',
      'Connected',
    ],
  ] as const)('%s', (_name, dto, proj, mode, tone, text) => {
    expect(toConnectionStatus(dto, proj, now)).toEqual({ mode, tone, text });
  });

  it('uses the polling interval from the connection', () => {
    expect(toConnectionStatus(polling({ intervalSeconds: 900 }), project, now).text).toBe('Polling every 15 min');
  });
});

describe('toProject', () => {
  const dto: ProjectDto = {
    id: 'p1',
    name: 'invoicer-api',
    repoPath: 'harbor-labs/invoicer-api',
    repoUrl: 'https://github.com/harbor-labs/invoicer-api',
    skillFileBaseUrl: 'https://github.com/harbor-labs/invoicer-api/blob/main/',
    codeProvider: 'github',
    codeConnectionId: 'c1',
    boardConnectionId: 'c1',
    boardProvider: 'github',
    boardPath: 'harbor-labs/invoicer-api',
    boardName: null,
    codeHealth: 'working',
    boardHealth: 'working',
    boardAccountName: null,
    codeAccountName: null,
    boardConnectionMissing: false,
    codeConnectionMissing: false,
    triggerMode: 'webhook',
    pollIntervalSeconds: 300,
    codeTriggerMode: 'webhook',
    codePollIntervalSeconds: 300,
    maxConcurrentRuns: 2,
    runnerSize: null,
    defaultRunnerSize: { cpuMillicores: 1000, memoryMiB: 2048 },
    maxRunsPerTicket: 10,
    timeoutSeconds: 86400,
    pausedKeepSeconds: 604800,
    doneKeepSeconds: 86400,
    idleEndSeconds: 300,
    keptDoneSessionsMax: 10,
    autoRequeue: false,
    autoResumeMax: 5,
    setupStep: 'ready',
    createdAt: ago(30 * DAY),
    counts: { needsYou: 1, running: 2, queued: 3 },
    lastRunAt: ago(2 * 60_000),
    defaultBranch: 'main',
  };
  const conn = { mode: 'webhook', tone: 'ok', text: 'Connected' } as const;

  it('maps names, counts (running without the idle runs, as needs you holds them) and a relative last run', () => {
    expect(toProject(dto, conn, 'alice', now)).toEqual({
      id: 'p1',
      org: 'alice',
      name: 'invoicer-api',
      repo: 'harbor-labs/invoicer-api',
      connection: conn,
      needsYou: 1,
      running: 1,
      queued: 3,
      lastRun: '2 min ago',
    });
  });

  it('shows a dash when the project never ran', () => {
    expect(toProject({ ...dto, lastRunAt: null }, conn, 'alice', now).lastRun).toBe('—');
  });
});

describe('toProjectMenuItems', () => {
  const base = {
    codeConnectionId: 'c1',
    boardConnectionId: 'c1',
    boardProvider: 'github',
    boardPath: 'harbor-labs/invoicer-api',
    boardName: null,
    codeHealth: 'working',
    boardHealth: 'working',
    boardAccountName: null,
    codeAccountName: null,
    boardConnectionMissing: false,
    codeConnectionMissing: false,
    triggerMode: 'webhook',
    pollIntervalSeconds: 300,
    codeTriggerMode: 'webhook',
    codePollIntervalSeconds: 300,
    maxConcurrentRuns: 2,
    runnerSize: null,
    defaultRunnerSize: { cpuMillicores: 1000, memoryMiB: 2048 },
    maxRunsPerTicket: 10,
    timeoutSeconds: 86400,
    pausedKeepSeconds: 604800,
    doneKeepSeconds: 86400,
    idleEndSeconds: 300,
    keptDoneSessionsMax: 10,
    autoRequeue: false,
    autoResumeMax: 5,
    setupStep: 'ready',
    createdAt: ago(30 * DAY),
    lastRunAt: null,
    defaultBranch: 'main',
  } as const;
  const dtos: ProjectDto[] = [
    {
      ...base,
      id: 'p1',
      name: 'invoicer-api',
      repoPath: 'o/invoicer-api',
      repoUrl: 'https://github.com/o/invoicer-api',
      skillFileBaseUrl: 'https://github.com/o/invoicer-api/blob/main/',
      codeProvider: 'github',
      counts: { needsYou: 2, running: 2, queued: 0 },
    },
    {
      ...base,
      id: 'p2',
      name: 'docs-site',
      repoPath: 'o/docs-site',
      repoUrl: 'https://github.com/o/docs-site',
      skillFileBaseUrl: 'https://github.com/o/docs-site/blob/main/',
      codeProvider: 'github',
      counts: { needsYou: 0, running: 0, queued: 0 },
    },
  ];

  it('marks the current project and links each row through the given href', () => {
    expect(toProjectMenuItems(dtos, 'p2', (id) => `/runs/${id}`)).toEqual([
      { name: 'invoicer-api', needsYou: 2, current: false, href: '/runs/p1' },
      { name: 'docs-site', needsYou: 0, current: true, href: '/runs/p2' },
    ]);
  });

  it('gives an empty list for no projects', () => {
    expect(toProjectMenuItems([], 'p1', (id) => id)).toEqual([]);
  });
});

describe('project health from its two connections', () => {
  const sides = (over: Partial<ProjectDto> = {}) =>
    ({
      codeProvider: 'github',
      boardProvider: 'jira',
      codeHealth: 'working',
      boardHealth: 'working',
      boardPath: 'OPS',
      boardAccountName: 'ops-bot',
      codeAccountName: 'harbor-labs',
      repoPath: 'harbor-labs/invoicer-api',
      defaultBranch: 'main',
      ...over,
    }) satisfies Parameters<typeof projectNoticesOf>[0];
  const names = (list: readonly { displayName: string }[]) => list.map((p) => p.displayName);

  it('has no notice while both sides work', () => {
    expect(projectNoticesOf(sides(), providerFixtures)).toEqual({ needsReconnect: [], unavailable: [], missing: [] });
  });

  it('names the board side as missing, with its provider', () => {
    const { missing } = projectNoticesOf(sides({ boardConnectionMissing: true }), providerFixtures);
    expect(missing.map((m) => [m.provider.displayName, m.kind])).toEqual([['Jira', 'board']]);
  });

  it('names the repository side as missing, with its provider', () => {
    const { missing } = projectNoticesOf(sides({ codeConnectionMissing: true }), providerFixtures);
    expect(missing.map((m) => [m.provider.displayName, m.kind])).toEqual([['GitHub', 'repository']]);
  });

  it('lists both sides when both connections are missing, and none for a side with no provider', () => {
    const both = projectNoticesOf(
      sides({ boardConnectionMissing: true, codeConnectionMissing: true }),
      providerFixtures,
    );
    expect(both.missing.map((m) => m.kind)).toEqual(['repository', 'board']);
    const none = projectNoticesOf(sides({ boardProvider: null, boardConnectionMissing: true }), providerFixtures);
    expect(none.missing).toEqual([]);
  });

  it('names the provider of a side that needs reconnect', () => {
    const notices = projectNoticesOf(sides({ boardHealth: 'needs_reconnect' }), providerFixtures);
    expect(names(notices.needsReconnect)).toEqual(['Jira']);
    expect(notices.unavailable).toEqual([]);
  });

  it('names a provider once when both sides are one connection', () => {
    const both = sides({ boardProvider: 'github', codeHealth: 'needs_reconnect', boardHealth: 'needs_reconnect' });
    expect(names(projectNoticesOf(both, providerFixtures).needsReconnect)).toEqual(['GitHub']);
  });

  it('marks only the side whose plugin is gone as unavailable, named from its id when it is not installed', () => {
    const gone = providerFixtures.filter((p) => p.id !== 'trello');
    const notices = projectNoticesOf(sides({ boardProvider: 'trello', boardHealth: 'unavailable' }), gone);
    expect(names(notices.unavailable)).toEqual(['Trello']);
    expect(notices.needsReconnect).toEqual([]);
  });

  it('reads the board line from the board connection: the account is the owner of a bare board path', () => {
    expect(boardLineOf(sides(), providerFixtures)).toEqual({
      provider: 'Jira',
      owner: 'ops-bot',
      name: 'OPS',
      health: 'working',
    });
    expect(boardLineOf(sides({ boardHealth: 'needs_reconnect' }), providerFixtures)?.health).toBe('needs_reconnect');
  });

  it('links the board when it is the code host own issues, and only then', () => {
    const own = sides({ boardProvider: 'github', boardPath: 'harbor-labs/invoicer-api' });
    expect(boardLineOf(own, providerFixtures)?.url).toBe('https://github.com/harbor-labs/invoicer-api/issues');
    expect(boardLineOf(sides(), providerFixtures)?.url).toBeUndefined();
  });

  it('names the owner once when the board path already holds it', () => {
    const line = boardLineOf(
      sides({ boardProvider: 'github', boardPath: 'harbor-labs/invoicer-web', boardAccountName: 'harbor-labs' }),
      providerFixtures,
    );
    expect(line).toEqual({ provider: 'GitHub', owner: 'harbor-labs', name: 'invoicer-web', health: 'working' });
  });

  it('has no owner when a bare board path has no account', () => {
    expect(boardLineOf(sides({ boardAccountName: null }), providerFixtures)).toEqual({
      provider: 'Jira',
      name: 'OPS',
      health: 'working',
    });
  });

  it('reads "same repository" when the board is the repository, on the same connection', () => {
    const same = {
      boardProvider: 'github',
      boardPath: 'harbor-labs/invoicer-api',
      codeConnectionId: 'c1',
      boardConnectionId: 'c1',
    } as const;
    expect(boardLineOf(sides(same), providerFixtures)?.sameRepository).toBe(true);
    expect(boardLineOf(sides({ ...same, boardConnectionId: 'c2' }), providerFixtures)?.sameRepository).toBeUndefined();
    expect(
      boardLineOf(sides({ ...same, boardPath: 'harbor-labs/other' }), providerFixtures)?.sameRepository,
    ).toBeUndefined();
  });

  it('has no board line when the board connection is missing', () => {
    expect(boardLineOf(sides({ boardProvider: null }), providerFixtures)).toBeUndefined();
  });

  it('reads each side of the project with its own connection health', () => {
    const p = { ...fixture, ...sides({ boardHealth: 'unavailable' }) };
    expect(sideOf(p, 'code')).toMatchObject({
      provider: 'github',
      path: 'harbor-labs/invoicer-api',
      health: 'working',
    });
    expect(sideOf(p, 'board')).toMatchObject({ provider: 'jira', path: 'OPS', health: 'unavailable' });
  });

  it('shows a side as not chosen when its connection was removed, and chosen otherwise', () => {
    const p = { ...sidesProject(), boardConnectionMissing: true };
    expect(sideOf(p, 'board').chosen).toBe(false);
    expect(sideOf(p, 'code').chosen).toBe(true);
  });
});

describe('worseSideStatus', () => {
  const projectFields = { ...project, codeTriggerMode: 'polling', codePollIntervalSeconds: 900 } as const;
  const failingCode = {
    ...webhook(ago(1000)),
    code: {
      mode: 'polling' as const,
      modes: ['polling' as const],
      webhookReady: { ready: true, reason: null },
      webhook: null,
      polling: {
        intervalSeconds: 900 as const,
        lastCheckedAt: null,
        lastError: 'boom',
        pausedReason: null,
        nextPollAt: null,
      },
    },
  };

  it('prefixes the failing side in a mixed project', () => {
    expect(worseSideStatus(failingCode, projectFields, now)).toMatchObject({
      side: 'code',
      tone: 'err',
      text: 'Repository: Polling failed: boom',
    });
  });

  it('keeps the board status, with no prefix, when every side is fine', () => {
    const ok = {
      ...failingCode,
      code: { ...failingCode.code, polling: { ...failingCode.code.polling, lastError: null } },
    };
    expect(worseSideStatus(ok, projectFields, now)).toMatchObject({ side: null, tone: 'ok', text: 'Connected' });
  });

  it('prefixes the board when the board is the failing one', () => {
    const s = worseSideStatus(
      {
        ...failingCode,
        webhook: { lastEventAt: ago(3 * DAY), lastEventAction: 'x' },
        code: { ...failingCode.code, polling: { ...failingCode.code.polling, lastError: null } },
      },
      projectFields,
      now,
    );
    expect(s).toMatchObject({ side: 'board', tone: 'warn', text: 'Board: No webhooks for 2 days' });
  });

  it('has no prefix on a project with one side', () => {
    expect(worseSideStatus(polling({ lastError: 'x' }), { ...project, triggerMode: 'polling' }, now)).toMatchObject({
      side: null,
      text: 'Polling failed: x',
    });
  });
});

describe('a Webhook side without a hook', () => {
  const noHook = (reason: 'not_configured' | 'deployment_not_ready'): ProjectConnectionDto => ({
    ...webhook(ago(1000)),
    webhookReady: { ready: false, reason },
  });

  it.each(['not_configured', 'deployment_not_ready'] as const)('says "No webhook on {Provider}" when %s', (reason) => {
    expect(toConnectionStatus(noHook(reason), project, now, 'board', 'GitHub')).toEqual({
      mode: 'webhook',
      tone: 'warn',
      text: 'No webhook on GitHub',
    });
  });

  it('names the provider in the compact status of a mixed project, with the "Board: " prefix', () => {
    const mixed = {
      ...noHook('not_configured'),
      code: {
        mode: 'polling' as const,
        modes: ['polling' as const],
        webhookReady: { ready: true, reason: null },
        webhook: null,
        polling: {
          intervalSeconds: 900 as const,
          lastCheckedAt: null,
          lastError: null,
          pausedReason: null,
          nextPollAt: null,
        },
      },
    };
    expect(
      worseSideStatus(
        mixed,
        { ...project, codePollIntervalSeconds: 900, boardProvider: 'jira' },
        now,
        providerFixtures,
      ),
    ).toMatchObject({ side: 'board', tone: 'warn', text: 'Board: No webhook on Jira' });
  });
});

describe('refusedReasonOf', () => {
  const refused = (errors: ConstructorParameters<typeof ApiError>[0]['errors']) =>
    new ApiError({ status: 400, type: 'about:blank', title: 'Bad request', errors });

  it('reads the reason first', () => {
    // The wire issue carries a reason beside the typed pointer and detail; a variable is not an excess-checked literal.
    const issue = { pointer: '/boardTriggerMode', detail: 'd', reason: 'no_permission' };
    expect(refusedReasonOf(refused([issue]), '/boardTriggerMode')).toBe('no_permission');
  });

  it('falls back to the detail when there is no reason', () => {
    expect(
      refusedReasonOf(refused([{ pointer: '/boardTriggerMode', detail: 'secret_missing' }]), '/boardTriggerMode'),
    ).toBe('secret_missing');
  });

  it('is undefined for another pointer or no errors', () => {
    expect(refusedReasonOf(refused([{ pointer: '/other', detail: 'x' }]), '/boardTriggerMode')).toBeUndefined();
    expect(refusedReasonOf(refused(undefined), '/boardTriggerMode')).toBeUndefined();
  });
});

describe('triggerSaveFailureOf', () => {
  // TC-27.8: a save that never reached the server reads as the generic save failure, not "Network error".
  it('words a network failure as the save-failed text', () => {
    const e = new ApiError({ status: 0, type: 'network', title: 'Network error' });
    expect(triggerSaveFailureOf(e, 'board')).toEqual({
      error: repositoryBoardCopy.saveFailed,
    });
  });

  // TC-27.8: a server error reads the same; a 4xx problem keeps its own title.
  it('words a 5xx failure as the save-failed text, and keeps a 4xx title', () => {
    const server = new ApiError({ status: 503, type: 'about:blank', title: 'Service Unavailable' });
    expect(triggerSaveFailureOf(server, 'board')).toEqual({
      error: repositoryBoardCopy.saveFailed,
    });
    const refused = new ApiError({ status: 403, type: 'about:blank', title: 'Forbidden' });
    expect(triggerSaveFailureOf(refused, 'board')).toEqual({ error: 'Forbidden' });
  });

  // BR-12: a 400 webhook_not_configured says what to do, per side.
  it.each([
    ['board', '/triggerMode'],
    ['code', '/codeTriggerMode'],
  ] as const)('words a webhook_not_configured refusal on the %s side as the configure-first line', (side, pointer) => {
    // The wire issue carries a reason beside the typed pointer and detail; a variable is not an excess-checked literal.
    const issue = { pointer, detail: 'd', reason: 'webhook_not_configured' };
    const e = new ApiError({ status: 400, type: 'about:blank', title: 'Bad request', errors: [issue] });
    expect(triggerSaveFailureOf(e, side)).toEqual({ error: triggerSideCopy.webhookNotConfiguredError });
  });
});

const { githubBoth: gh, jiraBoardOnly: jira } = projectConnectionItems;
const [fixture] = projectFixtures;
if (!fixture) throw new Error('no project fixture');
const sidesProject = (over: Partial<ProjectDto> = {}): ProjectDto => ({
  ...fixture,
  codeProvider: 'github',
  codeConnectionId: gh.id,
  codeAccountName: 'harbor-labs',
  codeHealth: 'working',
  repoPath: 'harbor-labs/invoicer-api',
  boardProvider: 'jira',
  boardConnectionId: jira.id,
  boardAccountName: 'acme.atlassian.net',
  boardHealth: 'working',
  boardPath: 'ACME',
  boardName: 'Acme product board',
  triggerMode: 'polling',
  pollIntervalSeconds: 600,
  codeTriggerMode: 'webhook',
  codePollIntervalSeconds: 600,
  boardConnectionMissing: false,
  codeConnectionMissing: false,
  ...over,
});
const sidesConnection = (
  board: Partial<NonNullable<ProjectConnectionDto['polling']>> = {},
  code: Partial<NonNullable<ProjectConnectionDto['code']>> = {},
): ProjectConnectionDto => ({
  ...polling({ intervalSeconds: 600, ...board }),
  modes: ['webhook', 'polling'],
  code: {
    mode: 'webhook',
    modes: ['webhook', 'polling'],
    webhookReady: { ready: true, reason: null },
    webhook: { lastEventAt: ago(3 * 60 * 60 * 1000), lastEventAction: 'created' },
    polling: null,
    ...code,
  },
});
const facts = (over: Partial<BoardFacts> = {}): BoardFacts => ({
  project: sidesProject(),
  connection: sidesConnection(),
  providers: providerFixtures,
  connections: [gh, jira],
  mappingCounts: {},
  ...over,
});
const noRepository = { codeProvider: null, codeConnectionId: null, repoPath: null } as const;
const noBoard = { boardProvider: null, boardConnectionId: null, boardPath: null, boardName: null } as const;
const notReady: WebhookReadyDto = { ready: false, reason: 'not_configured' };
const copy = repositoryBoardCopy.status;

describe('boardStatusOf: the first state that applies (BR-14)', () => {
  it.each<[string, Partial<BoardFacts>, string, string]>([
    [
      'nothing connected',
      { project: sidesProject({ ...noRepository, ...noBoard }), connections: [] },
      copy.notSetUp,
      'warn',
    ],
    ['no repository', { project: sidesProject(noRepository) }, copy.noRepository, 'err'],
    ['no board', { project: sidesProject(noBoard) }, copy.working, 'ok'],
    [
      'repository needs reconnect before the board',
      { project: sidesProject({ codeHealth: 'needs_reconnect', boardHealth: 'needs_reconnect' }) },
      copy.repositoryReconnect('GitHub'),
      'err',
    ],
    [
      'board needs reconnect',
      { project: sidesProject({ boardHealth: 'needs_reconnect' }) },
      copy.boardReconnect('Jira'),
      'err',
    ],
    [
      'repository plugin gone',
      { project: sidesProject({ codeHealth: 'unavailable' }) },
      copy.repositoryUnavailable('GitHub'),
      'err',
    ],
    ['board plugin gone', { project: sidesProject({ boardHealth: 'unavailable' }) }, copy.unavailable('Jira'), 'err'],
    [
      'webhook not set up',
      { connection: sidesConnection({}, { webhookReady: notReady }) },
      copy.webhookNotSetUp('repository'),
      'warn',
    ],
    ['nobody matched', { mappingCounts: { [jira.id]: 0 } }, copy.nobodyMatched('Jira'), 'warn'],
    [
      'polling paused',
      { connection: sidesConnection({ pausedReason: 'rate_limited' }) },
      copy.delayed('board'),
      'warn',
    ],
    ['last check failed', { connection: sidesConnection({ lastError: 'boom' }) }, copy.delayed('board'), 'warn'],
    [
      'webhook, no comment yet',
      { connection: sidesConnection({}, { webhook: { lastEventAt: null, lastEventAction: null } }) },
      copy.waitingComment('repository'),
      'ok',
    ],
    ['first check not done', { connection: sidesConnection({ lastCheckedAt: null }) }, copy.firstCheck('10 min'), 'ok'],
    ['all good', {}, copy.working, 'ok'],
  ])('%s', (_name, over, text, tone) => {
    expect(boardStatusOf(facts(over))).toMatchObject({ text, tone });
  });
});

const blockInput = {
  now,
  canEdit: true,
  canConnect: true,
  canCheck: true,
  connectionsHref: '/c',
  onEdit: () => undefined,
  onSetUpWebhook: () => undefined,
  onUsePolling: () => undefined,
  onCheckNow: () => undefined,
};
const shared = () =>
  facts({
    project: sidesProject({
      boardProvider: 'github',
      boardConnectionId: gh.id,
      boardPath: 'harbor-labs/invoicer-api',
      codeHealth: 'needs_reconnect',
      boardHealth: 'needs_reconnect',
    }),
  });

describe('#772: nobody matched on a side with no automatic trigger', () => {
  const offSides = (boardMode: 'none' | 'polling', codeMode: 'none' | 'webhook'): ProjectConnectionDto => {
    const dto = sidesConnection();
    return { ...dto, mode: boardMode, code: dto.code && { ...dto.code, mode: codeMode } };
  };

  it('#772: does not warn for a side that is off, so the status says it has no automatic trigger', () => {
    const status = boardStatusOf(
      facts({ connection: offSides('none', 'none'), mappingCounts: { [jira.id]: 0, [gh.id]: 0 } }),
    );
    expect(status.text).toBe(repositoryBoardCopy.status.workingNoTrigger);
  });

  it('#772: still warns on a shared connection while the board takes comments', () => {
    const block = sideBlockOf(
      { ...shared(), connection: offSides('polling', 'none'), mappingCounts: { [gh.id]: 0 } },
      'code',
      blockInput,
    );
    expect(block.problems?.map((p) => p.text)).toContain(repositoryBoardCopy.status.nobodyMatched('GitHub'));
  });
});

describe('sideBlockOf', () => {
  it('BR-13: a shared connection problem shows once, on Repository, with Reconnect', () => {
    const code = sideBlockOf(shared(), 'code', blockInput);
    expect(code.problems).toEqual([
      {
        tone: 'warn',
        text: repositoryBoardCopy.noLongerAccepts('GitHub'),
        actions: [{ label: 'Reconnect', primary: true, href: `/c?reconnect=${gh.id}` }],
      },
    ]);
    expect(sideBlockOf(shared(), 'board', blockInput).problems ?? []).toEqual([]);
  });

  it('BR-21: a view-only reader gets no Edit, fix button or Check now, and is told who can fix it', () => {
    const view = { ...blockInput, canEdit: false, canConnect: false, canCheck: false };
    const code = sideBlockOf(facts({ project: sidesProject({ codeHealth: 'needs_reconnect' }) }), 'code', view);
    expect(code.onEdit).toBeUndefined();
    expect(code.problems?.[0]?.actions ?? []).toEqual([]);
    expect(code.problems?.[0]?.text).toContain('Ask an admin of this project to fix it.');
    expect(sideBlockOf(facts(), 'board', view).trigger?.checkNow).toBeUndefined();
    expect(sideBlockOf(facts({ project: sidesProject(noBoard) }), 'board', view).empty?.action).toBeUndefined();
  });

  it('webhook not set up offers Set up webhook and Use Polling on the block that has it', () => {
    const block = sideBlockOf(
      facts({ connection: sidesConnection({}, { webhookReady: notReady }) }),
      'code',
      blockInput,
    );
    expect(block.problems?.[0]?.actions?.map((a) => a.label)).toEqual(['Set up webhook', 'Use Polling, every 10 min']);
  });

  it('a deployment that takes no webhooks offers Use Polling only', () => {
    const connection = sidesConnection({}, { webhookReady: { ready: false, reason: 'deployment_not_ready' } });
    const block = sideBlockOf(facts({ connection }), 'code', blockInput);
    expect(block.problems?.[0]?.text).toBe(triggerSideCopy.webhookTip.deployment_not_ready);
    expect(block.problems?.[0]?.actions?.map((a) => a.label)).toEqual(['Use Polling, every 10 min']);
  });

  it('Match people opens the people list of the connection', () => {
    const block = sideBlockOf(facts({ mappingCounts: { [jira.id]: 0 } }), 'board', blockInput);
    expect(block.problems?.[0]?.actions?.[0]).toMatchObject({ label: 'Match people', href: `/c/${jira.id}/people` });
  });

  it('paused says when checks start again, and a failed check when it tries again', () => {
    const paused = sideBlockOf(
      facts({ connection: sidesConnection({ pausedReason: 'rate_limited', nextPollAt: '2026-11-12T14:40:00.000Z' }) }),
      'board',
      blockInput,
    );
    expect(paused.problems?.[0]?.text).toMatch(/^Paused: Jira is limiting requests\. Checks start again at \d\d:40\.$/);
    const connection = sidesConnection({ lastError: 'x', nextPollAt: ago(-14 * 60_000) });
    const failed = sideBlockOf(facts({ connection }), 'board', blockInput);
    expect(failed.problems?.[0]?.text).toBe(repositoryBoardCopy.checkFailed('14 min'));
  });

  it('BR-20: a webhook side that heard nothing says to write a comment, never that it works', () => {
    const connection = sidesConnection({}, { webhook: { lastEventAt: null, lastEventAction: null } });
    const block = sideBlockOf(facts({ connection }), 'code', blockInput);
    expect(block.trigger).toMatchObject({ mode: 'Webhook', activity: repositoryBoardCopy.noCommentYet });
    expect(block.trigger?.checkNow).toBeUndefined();
  });

  it('a polling side shows its interval, last and next check and Check now', () => {
    const connection = sidesConnection({ nextPollAt: ago(-8 * 60_000) });
    const block = sideBlockOf(facts({ connection }), 'board', blockInput);
    expect(block.choice).toEqual({
      name: 'Acme product board',
      provider: 'Jira',
      account: 'acme.atlassian.net',
      health: 'working',
    });
    expect(block.trigger).toMatchObject({
      label: 'Trigger mode for ticket comments',
      mode: 'Polling every 10 min',
      activity: 'Last checked 1 min ago · next in 8 min',
      checkNow: { label: 'Check now' },
    });
  });

  it('an unchosen board is optional with Choose board; nothing connected opens Connections', () => {
    const board = sideBlockOf(facts({ project: sidesProject(noBoard) }), 'board', blockInput);
    expect(board.empty).toMatchObject({ text: repositoryBoardCopy.board.optional, action: { label: 'Choose board' } });
    const nothing = facts({ project: sidesProject({ ...noRepository, ...noBoard }), connections: [] });
    expect(sideBlockOf(nothing, 'code', blockInput).empty).toMatchObject({
      text: repositoryBoardCopy.code.connectFirst,
      action: { label: 'Open Connections', href: '/c' },
    });
  });
});

describe('commentsLabelOf (BR-12)', () => {
  it("names issues and the plugin's change requests, only the latter when the board is the repository", () => {
    expect(commentsLabelOf(sidesProject(), 'code', providerFixtures)).toBe('issue and pull request comments');
    const same = sidesProject({
      boardConnectionId: gh.id,
      boardProvider: 'github',
      boardPath: 'harbor-labs/invoicer-api',
    });
    expect(commentsLabelOf(same, 'code', providerFixtures)).toBe('pull request comments');
    const gitlab = sidesProject({ codeProvider: 'gitlab' });
    expect(commentsLabelOf(gitlab, 'code', providerFixtures)).toBe('issue and merge request comments');
    expect(commentsLabelOf(sidesProject(), 'board', providerFixtures)).toBe('ticket comments');
  });
});

describe('the Edit pane notes', () => {
  const picked = { connectionId: gh.id, path: 'harbor-labs/invoicer-api', mode: 'polling' } as const;

  it('BR-17: the old-webhook note shows only when the save leaves a webhook behind', () => {
    expect(oldWebhookNoteOf(facts(), 'code', { ...picked, mode: 'webhook' })).toBeUndefined();
    expect(oldWebhookNoteOf(facts(), 'code', picked)).toBe(repositoryBoardCopy.oldWebhook('GitHub'));
    expect(
      oldWebhookNoteOf(facts(), 'board', { connectionId: jira.id, path: 'BILL', mode: 'polling' }),
    ).toBeUndefined();
  });

  it('BR-17: it says to keep the webhook while the other side uses it', () => {
    const both = facts({
      project: sidesProject({ boardConnectionId: gh.id, boardProvider: 'github', triggerMode: 'webhook' }),
      connection: { ...webhook(null), code: sidesConnection().code },
    });
    expect(oldWebhookNoteOf(both, 'code', picked)).toBe(repositoryBoardCopy.keepWebhook('GitHub', 'board'));
  });

  it('says the other side uses the connection too', () => {
    const p = sidesProject({ boardConnectionId: gh.id });
    const pick = { connectionId: gh.id, path: 'harbor-labs/invoicer-api' };
    expect(sharedNoteOf(facts({ project: p }), 'code', pick)).toBe(repositoryBoardCopy.shared('board', 'repository'));
    expect(sharedNoteOf(facts(), 'code', pick)).toBeUndefined();
  });

  it('a picked connection takes Webhook only when its webhook is configured', () => {
    const hook = (available: boolean, configured: boolean) => ({
      ...jira,
      webhook: { available, configured, configuredAt: configured ? ago(0) : null },
    });
    expect(webhookReadyForPick(hook(true, false))).toEqual({ ready: false, reason: 'not_configured' });
    expect(webhookReadyForPick(hook(true, true))).toEqual({ ready: true, reason: null });
    expect(webhookReadyForPick(hook(false, false))).toEqual({ ready: false, reason: 'deployment_not_ready' });
  });
});

describe('one webhook for both sides of a shared connection', () => {
  const none = { lastEventAt: null, lastEventAction: null };
  const heard = { ...none, sharedLastEventAt: ago(60_000) };
  const shared = () =>
    facts({
      project: sidesProject({ boardConnectionId: gh.id, boardProvider: 'github', triggerMode: 'webhook' }),
      connection: { ...webhook(ago(60_000)), code: { ...sidesConnection().code!, webhook: heard } },
    });

  it('a delivery on either side ends the silence warning', () => {
    const old = { ...project, createdAt: ago(10 * DAY) };
    expect(toConnectionStatus({ ...webhook(null), webhook: heard }, old, now)).toMatchObject({
      tone: 'ok',
      text: 'Connected',
    });
  });

  it('the page does not wait for a first comment on the side that has none of its own', () => {
    expect(boardStatusOf(shared())).toMatchObject({ kind: 'working' });
    const block = sideBlockOf(shared(), 'code', {
      now,
      canEdit: true,
      canConnect: true,
      canCheck: true,
      connectionsHref: '/c',
      onEdit: () => undefined,
      onSetUpWebhook: () => undefined,
      onUsePolling: () => undefined,
      onCheckNow: () => undefined,
    });
    expect(block.trigger?.activity).toBeUndefined();
  });

  it('BR-17: per-repository webhooks of two repositories are not kept by the other side', () => {
    const issued = providerFixtures.find((p) => p.webhookSetup?.issuedSecret !== undefined)?.id ?? '';
    const two = (boardPath: string) =>
      facts({
        project: sidesProject({
          codeProvider: issued,
          boardProvider: issued,
          boardConnectionId: gh.id,
          boardPath,
          triggerMode: 'webhook',
        }),
        connection: { ...webhook(null), code: sidesConnection().code },
      });
    expect(webhookLeftBy(two('acme/other'), 'code')).toBe('manual');
    expect(webhookLeftBy(two('harbor-labs/invoicer-api'), 'code')).toBe('shared');
  });
});

describe('one personal token, two repositories: a webhook each', () => {
  const two = (method: string, boardPath: string) =>
    facts({
      project: sidesProject({ boardConnectionId: gh.id, boardProvider: 'github', boardPath, triggerMode: 'webhook' }),
      connection: { ...webhook(null), code: sidesConnection().code },
      connections: [{ ...gh, method: { id: method, label: method } }],
    });

  it('BR-17: the other side does not keep the webhook of another repository', () => {
    expect(webhookLeftBy(two('pat', 'acme/other'), 'code')).toBe('manual');
    expect(webhookLeftBy(two('pat', 'harbor-labs/invoicer-api'), 'code')).toBe('shared');
    expect(webhookLeftBy(two('app', 'acme/other'), 'code')).toBe('shared');
  });

  it('the pane says each repository needs its own webhook, not one for both', () => {
    const note = (method: string, path: string | null) =>
      sharedNoteOf(two(method, 'acme/other'), 'code', { connectionId: gh.id, path });
    const own = repositoryBoardCopy.sharedPerRepository('board', 'repository');
    const once = repositoryBoardCopy.shared('board', 'repository');
    expect(note('pat', 'harbor-labs/invoicer-api')).toBe(own);
    expect(note('pat', null)).toBe(own);
    expect(note('pat', 'acme/other')).toBe(once);
    expect(note('app', 'harbor-labs/invoicer-api')).toBe(once);
  });
});

describe('webhookNoteOf (open point 2)', () => {
  const issued = providerFixtures.find((p) => p.webhookSetup?.issuedSecret !== undefined);

  it('says one connection holds one secret when the provider issues a secret per repository', () => {
    const p = sidesProject({
      codeProvider: issued?.id ?? null,
      boardProvider: issued?.id ?? null,
      boardConnectionId: gh.id,
    });
    expect(webhookNoteOf(p, providerFixtures, 'code', { connectionId: gh.id, path: 'a/b' })).toBe(
      repositoryBoardCopy.oneSecret(issued?.displayName ?? ''),
    );
    expect(webhookNoteOf(p, providerFixtures, 'code', { connectionId: gh.id, path: 'ACME' })).toBeUndefined();
    expect(
      webhookNoteOf(sidesProject(), providerFixtures, 'code', { connectionId: gh.id, path: 'a/b' }),
    ).toBeUndefined();
  });
});

describe('sidePatchOf (BR-15)', () => {
  const saved = { connectionId: gh.id, path: 'a/b', mode: 'webhook', intervalSeconds: 600 } as const;

  it('sends the choice and the trigger mode in one body, on the edited side only', () => {
    expect(sidePatchOf('code', saved, { ...saved, path: 'a/c', mode: 'polling' })).toEqual({
      repository: { connectionId: gh.id, path: 'a/c' },
      codeTriggerMode: 'polling',
      codePollIntervalSeconds: 600,
    });
    expect(sidePatchOf('board', saved, { ...saved, mode: 'polling', intervalSeconds: 900 })).toEqual({
      triggerMode: 'polling',
      pollIntervalSeconds: 900,
    });
    expect(sidePatchOf('board', saved, saved)).toEqual({});
  });
});

describe('webhookLeftBy: what a removal leaves at the provider (BR-17)', () => {
  const polled = () => facts({ connection: sidesConnection() });
  const managed = () =>
    facts({
      project: sidesProject({ boardProvider: trelloManaged.id }),
      providers: [...providerFixtures, trelloManaged],
    });

  it("a managed board's webhook stays also while the board is on Polling (BR-37)", () => {
    expect(webhookLeftBy(managed(), 'board')).toBe('managed');
    expect(oldWebhookNoteOf(managed(), 'board', { connectionId: jira.id, path: 'BILL', mode: 'polling' })).toBe(
      repositoryBoardCopy.managedWebhook(trelloManaged.displayName),
    );
  });

  it('a hand-made webhook is left only by a side on Webhook', () => {
    expect(webhookLeftBy(polled(), 'board')).toBeUndefined();
    expect(webhookLeftBy(polled(), 'code')).toBe('manual');
  });
});

describe('a side with no automatic trigger', () => {
  const off = { mode: 'none' as const, webhook: null, polling: null };
  const offConnection = (): ProjectConnectionDto => ({ ...sidesConnection({}, off), ...off });

  it('reads as No automatic trigger in its block, with no activity and no Check now', () => {
    const block = sideBlockOf(facts({ connection: offConnection() }), 'board', blockInput);
    expect(block.trigger).toMatchObject({ mode: 'No automatic trigger' });
    expect(block.trigger?.activity).toBeUndefined();
    expect(block.trigger?.checkNow).toBeUndefined();
  });

  it('with no automatic trigger on any side the page status says so', () => {
    expect(boardStatusOf(facts({ connection: offConnection() }))).toMatchObject({
      text: copy.workingNoTrigger,
      tone: 'ok',
    });
  });

  it('gives the project the status of the side that still has a trigger', () => {
    const connection = { ...sidesConnection(), ...off };
    const status = worseSideStatus(connection, { ...project, triggerMode: 'none' }, now);
    expect(status).toMatchObject({ mode: 'webhook', tone: 'ok', side: null });
    expect(worseSideStatus(offConnection(), project, now)).toMatchObject({
      mode: 'none',
      tone: 'ok',
      text: 'No automatic trigger',
    });
  });

  it('gives a repository-only project the status of its repository, not of the unset board', () => {
    // The unset board keeps its stored default, Polling.
    const connection = sidesConnection({}, off);
    const repositoryOnly = {
      ...project,
      triggerMode: 'polling',
      codeTriggerMode: 'none',
      boardProvider: null,
    } as const;
    expect(worseSideStatus(connection, repositoryOnly, now)).toMatchObject({
      mode: 'none',
      tone: 'ok',
      side: null,
      text: 'No automatic trigger',
    });
  });
});

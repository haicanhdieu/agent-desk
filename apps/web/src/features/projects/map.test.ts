import type { ProjectConnectionDto, ProjectDto, WebhookReadyDto } from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { describe, expect, it } from 'vitest';
import { triggerSideCopy } from '@/mocks/connection';
import { connectionFixtures } from '@/mocks/dto/connections';
import { providerFixtures, trelloManaged } from '@/mocks/dto/providers';
import { projectFixtures } from '@/mocks/dto/projects';
import {
  boardLineOf,
  connectionPanelOf,
  pollIntervalLabel,
  projectNoticesOf,
  refusedReasonOf,
  sectionViewOf,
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
    idleEndSeconds: 1800,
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
    idleEndSeconds: 1800,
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

  it('fills the Repository and board panel with both sides and their health', () => {
    const panel = connectionPanelOf(sides({ boardHealth: 'unavailable' }), providerFixtures, 'issue_comment, 14:12');
    expect(panel.repository.state).toBe('set');
    expect(panel.repository.summary).toEqual({
      provider: 'GitHub',
      account: 'harbor-labs',
      path: 'harbor-labs/invoicer-api',
      health: 'working',
    });
    expect(panel.board.state).toBe('set');
    expect(panel.board.summary).toEqual({ provider: 'Jira', account: 'ops-bot', path: 'OPS', health: 'unavailable' });
  });

  it('shows a side as not set when its connection was removed, and set otherwise', () => {
    const removed = { boardConnectionMissing: true, codeConnectionMissing: false };
    const panel = connectionPanelOf(sides(), providerFixtures, undefined, undefined, removed);
    expect(panel.board.state).toBe('not_set');
    expect(panel.repository.state).toBe('set');
  });
});

describe('per-side trigger views in the Repository and board panel', () => {
  const sides = {
    codeProvider: 'github',
    boardProvider: 'github',
    codeHealth: 'working',
    boardHealth: 'working',
    boardPath: 'OPS',
    boardAccountName: 'harbor-labs',
    codeAccountName: 'harbor-labs',
    repoPath: 'harbor-labs/invoicer-api',
    defaultBranch: 'main',
  } as const;
  const same = {
    codeConnectionId: '00000000-0000-4000-8000-000000000001',
    boardConnectionId: '00000000-0000-4000-8000-000000000001',
    triggerMode: 'webhook',
    pollIntervalSeconds: 300,
    codeTriggerMode: 'webhook',
    codePollIntervalSeconds: 300,
  } as const;
  const mixedProject = {
    ...same,
    boardConnectionId: '00000000-0000-4000-8000-000000000002',
    codeTriggerMode: 'polling',
    codePollIntervalSeconds: 900,
  } as const;
  const boardPolling = { ...same, triggerMode: 'polling' } as const;
  const side = (over: Partial<NonNullable<ProjectConnectionDto['code']>> = {}) => ({
    mode: 'webhook' as const,
    modes: ['webhook', 'polling'] as ('webhook' | 'polling')[],
    webhookReady: { ready: true, reason: null } as WebhookReadyDto,
    webhook: { lastEventAt: ago(2 * 60_000), lastEventAction: 'comment' },
    polling: null,
    ...over,
  });
  const conn = (over: Partial<ProjectConnectionDto> = {}): ProjectConnectionDto => ({ ...side(), code: null, ...over });
  const panel = (
    project: typeof same | typeof mixedProject | typeof boardPolling,
    connection: ProjectConnectionDto,
    canEdit = true,
  ) => connectionPanelOf(sides, providerFixtures, undefined, { project, connection, canEdit, now });

  it('same connection: both sides show the one shared trigger', () => {
    const p = panel(same, conn());
    expect(p.sameConnection).toBe(true);
    expect(p.board.trigger).toMatchObject({ mode: 'webhook', interval: '5 min', readOnly: false });
    expect(p.repository.trigger).toEqual(p.board.trigger);
  });

  it('same connection: the repository reads the board setting, not its own unused one', () => {
    const stale = { ...same, triggerMode: 'polling', codePollIntervalSeconds: 900 } as const;
    const p = connectionPanelOf(sides, providerFixtures, undefined, {
      project: stale,
      connection: conn({ mode: 'polling' }),
      canEdit: true,
      now,
      sides: { board: { error: 'Could not save.' } },
    });
    expect(p.repository.trigger).toMatchObject({ mode: 'polling', interval: '5 min', error: 'Could not save.' });
  });

  it('mixed: a trigger view on each side, from its own mode and interval', () => {
    const code = side({
      mode: 'polling',
      webhook: null,
      polling: {
        intervalSeconds: 900,
        lastCheckedAt: ago(20_000),
        lastError: null,
        pausedReason: null,
        nextPollAt: null,
      },
    });
    const p = panel(mixedProject, conn({ code }));
    expect(p.sameConnection).toBe(false);
    expect(p.repository.trigger).toMatchObject({
      mode: 'polling',
      interval: '15 min',
      lastChecked: 'just now (polling)',
    });
    expect(p.board.trigger).toMatchObject({
      mode: 'webhook',
      interval: '5 min',
      lastEvent: 'comment, 2 min ago (webhook)',
    });
  });

  it('Webhook side ready: no warning', () => {
    const p = panel(same, conn());
    expect(p.board.trigger?.webhookReady).toEqual({ ready: true, reason: null });
    expect(p.board.trigger?.warning).toBeUndefined();
  });

  it('Webhook side not configured: a warning titled for the provider, with the reason and the fix (BR-9)', () => {
    const p = panel(same, conn({ webhookReady: { ready: false, reason: 'not_configured' } }));
    const view = p.board.trigger;
    expect(view?.warning?.title).toBe('No webhook on GitHub');
    expect(view?.warning?.body).toContain(
      'The webhook is not configured for this connection. Configure it from the connection menu, or use Polling.',
    );
    expect(view?.webhookReady).toEqual({ ready: false, reason: 'not_configured' });
  });

  it('Webhook side on a deployment that is not ready: a warning, not Connected', () => {
    const notReady = { ready: false, reason: 'deployment_not_ready' } as const;
    const p = panel(same, conn({ webhookReady: notReady }));
    expect(p.board.trigger?.warning?.title).toBe('No webhook on GitHub');
    expect(
      toConnectionStatus({ ...webhook(ago(1000)), webhookReady: notReady }, project, now, 'board', 'GitHub'),
    ).toEqual({
      mode: 'webhook',
      tone: 'warn',
      text: 'No webhook on GitHub',
    });
  });

  it('a Polling side that is not ready has no warning: Webhook is just off (BR-8)', () => {
    const p = panel(
      boardPolling,
      conn({ mode: 'polling', webhook: null, webhookReady: { ready: false, reason: 'not_configured' } }),
    );
    expect(p.board.trigger?.warning).toBeUndefined();
    expect(p.board.trigger?.webhookReady.ready).toBe(false);
  });

  it('a side whose plugin offers no Webhook says why, under the control', () => {
    const p = panel(
      same,
      conn({
        modes: ['polling'],
        mode: 'polling',
        webhook: null,
        webhookReady: { ready: false, reason: 'deployment_not_ready' },
      }),
    );
    expect(p.board.trigger?.unavailable).toEqual({
      reason: 'webhooks are not set up on this deployment',
      fix: 'Ask your operator to set them up, or use Polling.',
    });
  });

  it('tip and docsUrl come from the provider', () => {
    const providers = providerFixtures.map((x) =>
      x.id === 'github' ? { ...x, webhookTip: 'Needs admin rights.', docsUrl: 'https://docs.example.com/hooks' } : x,
    );
    const p = connectionPanelOf(sides, providers, undefined, { project: same, connection: conn(), canEdit: true, now });
    expect(p.board.trigger).toMatchObject({ tip: 'Needs admin rights.', docsUrl: 'https://docs.example.com/hooks' });
  });

  it('a viewer without project:update gets read-only views', () => {
    expect(panel(same, conn(), false).board.trigger?.readOnly).toBe(true);
  });

  it('shows the pick, the saving state and the error of a side', () => {
    const p = connectionPanelOf(sides, providerFixtures, undefined, {
      project: same,
      connection: conn(),
      canEdit: true,
      now,
      sides: { board: { pick: { mode: 'polling', interval: '10 min' }, saving: true, error: 'Nope' } },
    });
    expect(p.board.trigger).toMatchObject({ mode: 'polling', interval: '10 min', saving: true, error: 'Nope' });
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
      error: 'Something went wrong. Try again.',
    });
  });

  // TC-27.8: a server error reads the same; a 4xx problem keeps its own title.
  it('words a 5xx failure as the save-failed text, and keeps a 4xx title', () => {
    const server = new ApiError({ status: 503, type: 'about:blank', title: 'Service Unavailable' });
    expect(triggerSaveFailureOf(server, 'board')).toEqual({
      error: 'Something went wrong. Try again.',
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

describe('the webhook of a Repository or board section', () => {
  const [first] = projectFixtures;
  if (first === undefined) throw new Error('no project fixture');
  const noHook = (webhookReady: WebhookReadyDto): ProjectConnectionDto => ({
    mode: 'webhook',
    modes: ['webhook', 'polling'],
    webhookReady,
    webhook: { lastEventAt: null, lastEventAction: null },
    polling: null,
    code: null,
  });
  const view = (webhookReady: WebhookReadyDto) =>
    sectionViewOf(first, [], 'board', providerFixtures, {}, noHook(webhookReady));

  it('not configured: carries the reason for the warning', () => {
    const { webhook } = view({ ready: false, reason: 'not_configured' });
    expect(webhook).toEqual({ reason: 'the webhook is not configured for this connection' });
  });

  it('ready: no webhook state', () => {
    expect(view({ ready: true, reason: null }).webhook).toBeUndefined();
  });

  it('a side on Polling has no webhook state even when it is not ready', () => {
    const polling = {
      ...noHook({ ready: false, reason: 'not_configured' }),
      mode: 'polling' as const,
    };
    expect(sectionViewOf(first, [], 'board', providerFixtures, {}, polling).webhook).toBeUndefined();
  });
});

describe('the managed webhook of a section (BR-37)', () => {
  const [first] = projectFixtures;
  if (first === undefined) throw new Error('no project fixture');
  const onTrello = { ...first, boardProvider: trelloManaged.id };
  const trigger = (ready: boolean): ProjectConnectionDto => ({
    mode: 'polling',
    modes: ['webhook', 'polling'],
    webhookReady: ready ? { ready: true, reason: null } : { ready: false, reason: 'not_configured' },
    webhook: null,
    polling: null,
    code: null,
  });
  const view = (project: ProjectDto, ready: boolean, providers = [...providerFixtures, trelloManaged]) =>
    sectionViewOf(project, [], 'board', providers, {}, trigger(ready));

  it('a managed provider whose board has a webhook marks the section', () => {
    expect(view(onTrello, true).managedWebhook).toBe(true);
  });

  it('a managed provider whose board has no webhook does not', () => {
    expect(view(onTrello, false).managedWebhook).toBeUndefined();
  });

  it('a provider without a managed webhook does not, even when its webhook is ready', () => {
    expect(view({ ...first, boardProvider: providerFixtures[0]?.id ?? null }, true).managedWebhook).toBeUndefined();
  });
});

describe('sectionViewOf state', () => {
  const [first] = projectFixtures;
  if (first === undefined) throw new Error('no project fixture');
  const harbor = first.codeConnectionId;
  if (harbor === null) throw new Error('fixture has no connection');
  const items = connectionFixtures
    .filter((c) => c.id === harbor)
    .map((c) => ({ ...c, usedBy: { code: true, board: first.boardConnectionId === c.id } }));
  const unset = { ...first, repoPath: null, boardPath: null, codeConnectionId: null, boardConnectionId: null };

  it.each([
    { name: 'no connection offers the side: connect first', connections: [], expected: 'connect_first' },
    { name: 'a connection offers the side but none is chosen: not set', connections: items, expected: 'not_set' },
  ] as const)('$name', ({ connections, expected }) => {
    expect(sectionViewOf(unset, connections, 'code', providerFixtures).state).toBe(expected);
  });

  it('a connection and a path chosen: set', () => {
    expect(sectionViewOf(first, items, 'code', providerFixtures).state).toBe('set');
  });

  it('the mapping count defaults to 1 when unknown and takes a known count', () => {
    expect(sectionViewOf(first, items, 'code', providerFixtures, {}).mappingCount).toBe(1);
    expect(sectionViewOf(first, items, 'code', providerFixtures, { [harbor]: 4 }).mappingCount).toBe(4);
    expect(sectionViewOf(unset, [], 'code', providerFixtures, { [harbor]: 4 }).mappingCount).toBe(1);
  });
});

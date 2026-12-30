import {
  type ConnectionHealth,
  type ProjectConnectionDto,
  type ProjectConnectionItemDto,
  type ProjectDto,
  type ProviderDto,
  type TriggerSideDto,
  type UpdateProjectRequest,
  type WebhookReadyDto,
} from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import type { ProjectMenuProps, RepoBlockProps } from '@/components';
import { connectionCopy, projectNoticeCopy, repositoryBoardCopy, triggerSideCopy } from '@/mocks/connection';
import type { MissingConnection } from '@/components/ProjectNotices';
import type { ConnectionStatus, PollInterval, Project, TriggerMode } from '@/mocks/types';
import type { BlockAction, BlockProblem, SideBlockProps } from '@/components/SideBlock';
import { relativeTime, timeLeft } from '../relativeTime';
import { clockTime, repoUrlOf } from '../runs/map';

const DAY_MS = 24 * 60 * 60 * 1000;
/** A webhook project that has heard nothing for this long is probably misconfigured. */
const WEBHOOK_SILENT_MS = 2 * DAY_MS;

const POLL_LABELS = {
  300: '5 min',
  600: '10 min',
  900: '15 min',
  1800: '30 min',
} as const satisfies Record<number, PollInterval>;

export function pollIntervalLabel(seconds: 300 | 600 | 900 | 1800): PollInterval {
  return POLL_LABELS[seconds];
}

/** The slice of a project the connection status depends on. */
export interface ConnectionProject {
  triggerMode: ProjectDto['triggerMode'];
  pollIntervalSeconds: ProjectDto['pollIntervalSeconds'];
  /** The code side's own interval, when the repository sits on another connection than the board. */
  codePollIntervalSeconds?: ProjectDto['codePollIntervalSeconds'];
  createdAt: string;
  /** The providers of each side, to name them in a "no webhook" status. */
  boardProvider?: ProjectDto['boardProvider'];
  codeProvider?: ProjectDto['codeProvider'];
}

export type TriggerSide = 'board' | 'code';

/**
 * A saved Webhook side delivers nothing new when its connection's webhook is not ready (not configured, or the
 * deployment cannot take webhooks). Intake does not look at this: a side already saved as Webhook keeps delivering.
 */
export function webhookSideNeedsWarning(ready: WebhookReadyDto): boolean {
  return !ready.ready;
}

/** When a side's webhook last delivered: on a shared hook a delivery on either side shows that it works. */
function heardAt(hook: ProjectConnectionDto['webhook'] | undefined): string | null {
  const own = hook?.lastEventAt ?? null;
  const shared = hook?.sharedLastEventAt ?? null;
  if (own === null || shared === null) return own ?? shared;
  return Date.parse(own) >= Date.parse(shared) ? own : shared;
}

export function toConnectionStatus(
  full: ProjectConnectionDto,
  project: ConnectionProject,
  now: Date,
  side: TriggerSide = 'board',
  providerName?: string,
): ConnectionStatus {
  // The code side reads its own mode, polling state and interval; without a code side the board's cover both.
  const codeSide = side === 'code' && full.code !== null;
  const dto = codeSide && full.code ? full.code : full;
  const interval = codeSide
    ? (project.codePollIntervalSeconds ?? project.pollIntervalSeconds)
    : project.pollIntervalSeconds;
  if (dto.mode === 'polling') {
    const polling = dto.polling;
    if (polling?.pausedReason === 'token_revoked') {
      return {
        mode: 'polling',
        tone: 'err',
        text: 'Polling failed: token revoked',
      };
    }
    if (polling?.pausedReason)
      return {
        mode: 'polling',
        tone: 'err',
        text: `Polling failed: ${polling.pausedReason}`,
      };
    if (polling?.lastError)
      return {
        mode: 'polling',
        tone: 'err',
        text: `Polling failed: ${polling.lastError}`,
      };
    const seconds = polling?.intervalSeconds ?? interval;
    return {
      mode: 'polling',
      tone: 'ok',
      text: `Polling every ${pollIntervalLabel(seconds)}`,
    };
  }
  if (dto.mode === 'none') return { mode: 'none', tone: 'ok', text: connectionCopy.noTrigger };
  // A Webhook side whose connection is not ready has no hook set up: that is known at once, not after two silent days.
  if (webhookSideNeedsWarning(dto.webhookReady)) {
    return { mode: 'webhook', tone: 'warn', text: `No webhook on ${providerName ?? 'the provider'}` };
  }
  // With no event yet, the project's age stands in for "time since the last event".
  const since = heardAt(dto.webhook) ?? project.createdAt;
  if (now.getTime() - new Date(since).getTime() >= WEBHOOK_SILENT_MS) {
    return { mode: 'webhook', tone: 'warn', text: 'No webhooks for 2 days' };
  }
  return { mode: 'webhook', tone: 'ok', text: 'Connected' };
}

const TONE_RANK = { ok: 0, warn: 1, err: 2, off: 0 } as const;
const SIDE_PREFIX = { board: 'Board: ', code: 'Repository: ' } as const;

/**
 * The worse of the two sides' statuses, for the compact surfaces. With a repository (the connection has a code side)
 * a status that is not ok names its side ("Board: ", "Repository: "); with one side nothing is added and `side` is null.
 */
export function worseSideStatus(
  dto: ProjectConnectionDto,
  project: ConnectionProject,
  now: Date,
  providers: readonly ProviderDto[] = [],
): ConnectionStatus & { side: TriggerSide | null } {
  const nameOf = (id: string | null | undefined) =>
    id === null || id === undefined ? undefined : providerDisplayName(id, providers);
  const board = toConnectionStatus(dto, project, now, 'board', nameOf(project.boardProvider));
  if (dto.code === null) return { ...board, side: null };
  const code = toConnectionStatus(dto, project, now, 'code', nameOf(project.codeProvider));
  // With no board, the board side only holds its stored default: the repository speaks for the project.
  const noBoard = project.boardProvider === null;
  const worst =
    noBoard || TONE_RANK[code.tone] > TONE_RANK[board.tone]
      ? { status: code, side: 'code' as const }
      : { status: board, side: 'board' as const };
  // Both work: the board's line, unless only the repository side has an automatic trigger.
  if (worst.status.tone === 'ok') return { ...(noBoard || board.mode === 'none' ? code : board), side: null };
  return { ...worst.status, text: `${SIDE_PREFIX[worst.side]}${worst.status.text}`, side: worst.side };
}

export function toProject(dto: ProjectDto, connection: ConnectionStatus, org: string, now: Date): Project {
  return {
    id: dto.id,
    org,
    name: dto.name,
    repo: dto.repoPath ?? '',
    connection,
    needsYou: dto.counts.needsYou,
    // counts.running includes idle runs (needsYou); the projects list shows them once, under needs you.
    running: Math.max(0, dto.counts.running - dto.counts.needsYou),
    queued: dto.counts.queued,
    lastRun: dto.lastRunAt ? relativeTime(dto.lastRunAt, now) : '—',
  };
}

/** The slice of a project that tells its repository side and its board side apart. */
export type ProjectSides = Pick<
  ProjectDto,
  | 'codeProvider'
  | 'boardProvider'
  | 'codeHealth'
  | 'boardHealth'
  | 'boardPath'
  | 'boardAccountName'
  | 'codeAccountName'
  | 'repoPath'
  | 'defaultBranch'
>;

/** A provider's name from its plugin; one that is not installed any more is named from its id ("trello" is "Trello"). */
export const providerDisplayName = (id: string, providers: readonly ProviderDto[]): string =>
  providers.find((p) => p.id === id)?.displayName ?? `${id.charAt(0).toUpperCase()}${id.slice(1)}`;

/** The two lists the project banners are drawn from: each provider once, by what its connection needs. */
export function projectNoticesOf(
  dto: ProjectSides & Partial<Pick<ProjectDto, 'boardConnectionMissing' | 'codeConnectionMissing'>>,
  providers: readonly ProviderDto[],
): { needsReconnect: ProviderDto[]; unavailable: ProviderDto[]; missing: MissingConnection[] } {
  const needsReconnect: ProviderDto[] = [];
  const unavailable: ProviderDto[] = [];
  const missing: MissingConnection[] = [];
  const providerOf = (provider: string): ProviderDto =>
    // A plugin that is gone has no entry in the catalog: the notice still names it, from its id.
    providers.find((p) => p.id === provider) ?? {
      id: provider,
      displayName: providerDisplayName(provider, providers),
      logo: null,
      changeRequestLabel: 'Change request',
      capabilities: { code: false, board: false, directory: false },
      connect: [],
      webhookSetup: null,
      intake: [],
      webhookTip: null,
      docsUrl: null,
    };
  const add = (
    provider: string | null,
    health: ConnectionHealth,
    isMissing: boolean,
    kind: MissingConnection['kind'],
  ) => {
    if (provider === null) return;
    // A removed connection has no health to report: its own notice says so.
    if (isMissing) {
      missing.push({ provider: providerOf(provider), kind });
      return;
    }
    if (health === 'working') return;
    const list = health === 'needs_reconnect' ? needsReconnect : unavailable;
    if (list.some((p) => p.id === provider)) return;
    list.push(providerOf(provider));
  };
  add(dto.codeProvider, dto.codeHealth, dto.codeConnectionMissing === true, 'repository');
  add(dto.boardProvider, dto.boardHealth, dto.boardConnectionMissing === true, 'board');
  return { needsReconnect, unavailable, missing };
}

/**
 * The board line of the side menu: `owner/name` with the owner named once (a path that holds its owner keeps it; a bare
 * path takes the board account), and `sameRepository` when the board is the repository on the repository's connection.
 * The name links (`url`) only when the board is the code host's own issues; none while the connection is missing.
 */
export function boardLineOf(
  dto: ProjectSides & Partial<Pick<ProjectDto, 'codeConnectionId' | 'boardConnectionId' | 'boardName'>>,
  providers: readonly ProviderDto[],
): RepoBlockProps['board'] {
  if (dto.boardProvider === null) return undefined;
  const path = dto.boardPath ?? '';
  const slash = path.indexOf('/');
  const owner = slash > 0 ? path.slice(0, slash) : (dto.boardAccountName ?? undefined);
  const same =
    dto.codeConnectionId !== null &&
    dto.codeConnectionId !== undefined &&
    dto.codeConnectionId === dto.boardConnectionId &&
    path !== '' &&
    path === dto.repoPath;
  // Only a board that is the code host's own (same provider, same path) has a known page: its issues.
  const repoUrl =
    dto.boardProvider === dto.codeProvider && dto.boardPath === dto.repoPath ? repoUrlOf(dto.repoPath) : null;
  return {
    provider: providerDisplayName(dto.boardProvider, providers),
    ...(owner !== undefined && { owner }),
    name: slash > 0 ? path.slice(slash + 1) : (dto.boardName ?? path),
    health: dto.boardHealth,
    ...(repoUrl !== null && { url: `${repoUrl}/issues` }),
    ...(same && { sameRepository: true }),
  };
}

/** What the Repository block shows for a repository side that does not work; a working side keeps its trigger status. */
export function repoSideStatus(health: ConnectionHealth, working: RepoBlockProps['status']): RepoBlockProps['status'] {
  if (health === 'needs_reconnect') return { tone: 'warn', text: 'Needs reconnect', connection: true };
  if (health === 'unavailable') return { tone: 'off', text: 'Unavailable', connection: true };
  return working;
}

/** What the status of "Sources" and its blocks are decided from. */
export interface BoardFacts {
  project: ProjectDto;
  connection: ProjectConnectionDto;
  providers: readonly ProviderDto[];
  /** The project's connections; absent while not read (or for a reader without `connection:read`). */
  connections?: readonly ProjectConnectionItemDto[] | undefined;
  /** How many people each connection maps; a connection it does not list is not called unmatched. */
  mappingCounts?: Readonly<Record<string, number>> | undefined;
}

const NOUN = { board: 'board', code: 'repository' } as const satisfies Record<TriggerSide, string>;
const OTHER = { board: 'code', code: 'board' } as const satisfies Record<TriggerSide, TriggerSide>;

/** One side of the project row. A side is chosen while it names a connection that still exists and a path. */
export function sideOf(project: ProjectDto, side: TriggerSide) {
  const code = side === 'code';
  const connectionId = code ? project.codeConnectionId : project.boardConnectionId;
  const path = code ? project.repoPath : project.boardPath;
  const missing = code ? project.codeConnectionMissing : project.boardConnectionMissing;
  return {
    chosen: connectionId !== null && path !== null && path !== '' && !missing,
    connectionId,
    path,
    provider: code ? project.codeProvider : project.boardProvider,
    account: code ? project.codeAccountName : project.boardAccountName,
    health: code ? project.codeHealth : project.boardHealth,
    mode: code ? project.codeTriggerMode : project.triggerMode,
    intervalSeconds: code ? project.codePollIntervalSeconds : project.pollIntervalSeconds,
  };
}

/** What the server says about one side. A project with no repository has no code side: the board's covers it. */
export function sideStateOf(connection: ProjectConnectionDto, side: TriggerSide): TriggerSideDto {
  return side === 'code' && connection.code ? connection.code : connection;
}

/** Whether both sides are chosen on one connection. */
function sharesConnection(project: ProjectDto): boolean {
  const code = sideOf(project, 'code');
  const board = sideOf(project, 'board');
  return code.chosen && board.chosen && code.connectionId === board.connectionId;
}

const nameOfSide = (facts: BoardFacts, side: TriggerSide): string => {
  const { provider } = sideOf(facts.project, side);
  return provider === null ? 'the provider' : providerDisplayName(provider, facts.providers);
};

/** The problems of one side, in the order of the States table. */
export type SideProblemKind =
  'reconnect' | 'unavailable' | 'webhook_not_set_up' | 'nobody_matched' | 'paused' | 'check_failed';

const PROBLEM_ORDER: readonly SideProblemKind[] = [
  'reconnect',
  'unavailable',
  'webhook_not_set_up',
  'nobody_matched',
  'paused',
  'check_failed',
];

export function sideProblemsOf(facts: BoardFacts, side: TriggerSide): SideProblemKind[] {
  const own = sideOf(facts.project, side);
  if (!own.chosen || own.connectionId === null) return [];
  const state = sideStateOf(facts.connection, side);
  const paused = state.mode === 'polling' ? state.polling?.pausedReason : undefined;
  const found = new Set<SideProblemKind>();
  // A problem of the connection itself shows once on a shared connection, on Repository (BR-13).
  if (side === 'code' || !sharesConnection(facts.project)) {
    if (own.health === 'needs_reconnect' || paused === 'token_revoked') found.add('reconnect');
    if (own.health === 'unavailable') found.add('unavailable');
    // A side that is off takes no comment, so nobody has to be matched for it; on a shared connection, for neither.
    const off = (s: TriggerSide) => sideStateOf(facts.connection, s).mode === 'none';
    const unused = off(side) && (!sharesConnection(facts.project) || off('board'));
    if (!unused && facts.mappingCounts?.[own.connectionId] === 0) found.add('nobody_matched');
  }
  if (own.health === 'working') {
    if (state.mode === 'webhook' && !state.webhookReady.ready) found.add('webhook_not_set_up');
    if (paused === 'rate_limited') found.add('paused');
    else if (state.mode === 'polling' && paused !== 'token_revoked' && (paused || state.polling?.lastError))
      found.add('check_failed');
  }
  return PROBLEM_ORDER.filter((kind) => found.has(kind));
}

export type BoardStatusKind =
  SideProblemKind | 'not_set_up' | 'no_repository' | 'waiting_comment' | 'first_check' | 'working';

export interface BoardStatus {
  kind: BoardStatusKind;
  tone: 'ok' | 'warn' | 'err';
  text: string;
}

function problemStatus(facts: BoardFacts, kind: SideProblemKind, side: TriggerSide): BoardStatus {
  const copy = repositoryBoardCopy.status;
  const name = nameOfSide(facts, side);
  const at = (tone: 'warn' | 'err', text: string) => ({ kind, tone, text });
  switch (kind) {
    case 'reconnect':
      return at('err', side === 'code' ? copy.repositoryReconnect(name) : copy.boardReconnect(name));
    case 'unavailable':
      return at('err', side === 'code' ? copy.repositoryUnavailable(name) : copy.unavailable(name));
    case 'webhook_not_set_up':
      return at('warn', copy.webhookNotSetUp(NOUN[side]));
    case 'nobody_matched':
      return at('warn', copy.nobodyMatched(name));
    case 'paused':
    case 'check_failed':
      return at('warn', copy.delayed(NOUN[side]));
  }
}

/**
 * The one decision of what is wrong on "Sources": the first state that applies (BR-14). The side menu mark and
 * the Runs banner use it; the page itself shows each problem in its block.
 */
export function boardStatusOf(facts: BoardFacts): BoardStatus {
  const copy = repositoryBoardCopy.status;
  const code = sideOf(facts.project, 'code');
  const board = sideOf(facts.project, 'board');
  if (
    !code.chosen &&
    !board.chosen &&
    facts.connections?.some((c) => c.capabilities.code || c.capabilities.board) === false
  )
    return { kind: 'not_set_up', tone: 'warn', text: copy.notSetUp };
  if (!code.chosen) return { kind: 'no_repository', tone: 'err', text: copy.noRepository };

  const sides = ['code', 'board'] as const;
  const problems = sides.flatMap((side) => sideProblemsOf(facts, side).map((kind) => ({ kind, side })));
  // Stable: within one kind the repository comes first.
  problems.sort((a, b) => PROBLEM_ORDER.indexOf(a.kind) - PROBLEM_ORDER.indexOf(b.kind));
  const [first] = problems;
  if (first) return problemStatus(facts, first.kind, first.side);

  const chosen = sides.filter((side) => sideOf(facts.project, side).chosen);
  const silent = chosen.find((side) => {
    const state = sideStateOf(facts.connection, side);
    return state.mode === 'webhook' && !heardAt(state.webhook);
  });
  if (silent) return { kind: 'waiting_comment', tone: 'ok', text: copy.waitingComment(NOUN[silent]) };
  const unchecked = chosen.find((side) => {
    const state = sideStateOf(facts.connection, side);
    return state.mode === 'polling' && !state.polling?.lastCheckedAt;
  });
  if (unchecked) {
    const interval = pollIntervalLabel(sideOf(facts.project, unchecked).intervalSeconds);
    return { kind: 'first_check', tone: 'ok', text: copy.firstCheck(interval) };
  }
  const off = chosen.every((side) => sideStateOf(facts.connection, side).mode === 'none');
  return { kind: 'working', tone: 'ok', text: off ? copy.workingNoTrigger : copy.working };
}

/** The label of a side's trigger mode, following the side rule (BR-12). */
export function commentsLabelOf(project: ProjectDto, side: TriggerSide, providers: readonly ProviderDto[]): string {
  if (side === 'board') return 'ticket comments';
  const noun = (
    providers.find((p) => p.id === project.codeProvider)?.changeRequestLabel ?? 'Change request'
  ).toLowerCase();
  const boardIsRepository =
    sideOf(project, 'board').chosen &&
    project.boardProvider === project.codeProvider &&
    project.boardPath === project.repoPath;
  return boardIsRepository ? `${noun} comments` : `issue and ${noun} comments`;
}

export interface SideBlockInput {
  now: Date;
  /** `project:update`. */
  canEdit: boolean;
  /** `connection:create`. */
  canConnect: boolean;
  /** `run:create`. */
  canCheck: boolean;
  /** The project's Connections page. */
  connectionsHref: string;
  onEdit(): void;
  onSetUpWebhook(connectionId: string): void;
  onUsePolling(): void;
  onCheckNow(): void;
  checking?: boolean;
  checkError?: string | undefined;
}

function problemOf(facts: BoardFacts, side: TriggerSide, kind: SideProblemKind, input: SideBlockInput): BlockProblem {
  const copy = repositoryBoardCopy;
  const own = sideOf(facts.project, side);
  const state = sideStateOf(facts.connection, side);
  const name = nameOfSide(facts, side);
  const connectionId = own.connectionId ?? '';
  const nextPollAt = state.polling?.nextPollAt;
  const warn = (text: string, actions: BlockAction[]): BlockProblem =>
    // Nothing this reader can press: say who can fix it.
    actions.length > 0
      ? { tone: 'warn', text, actions }
      : { tone: 'warn', text: `${text} ${projectNoticeCopy.askAdmin}` };
  switch (kind) {
    case 'reconnect':
      return warn(
        copy.noLongerAccepts(name),
        input.canConnect
          ? [
              {
                label: copy.reconnect,
                primary: true,
                href: `${input.connectionsHref}?reconnect=${encodeURIComponent(connectionId)}`,
              },
            ]
          : [],
      );
    case 'unavailable':
      return { tone: 'off', text: copy.notInstalled(name) };
    case 'webhook_not_set_up': {
      const deployment = state.webhookReady.reason === 'deployment_not_ready';
      return warn(deployment ? triggerSideCopy.webhookTip.deployment_not_ready : copy.webhookNotSetUp(name), [
        ...(input.canConnect && !deployment
          ? [{ label: copy.setUpWebhook, primary: true, onClick: () => input.onSetUpWebhook(connectionId) }]
          : []),
        ...(input.canEdit ? [{ label: copy.usePolling('10 min'), onClick: input.onUsePolling }] : []),
      ]);
    }
    case 'nobody_matched':
      // Counted only for a reader who may open the mappings.
      return warn(copy.status.nobodyMatched(name), [
        {
          label: copy.matchPeople,
          primary: true,
          href: `${input.connectionsHref}/${encodeURIComponent(connectionId)}/people`,
        },
      ]);
    case 'paused':
      return { tone: 'warn', text: copy.paused(name, nextPollAt ? clockTime(nextPollAt) : 'the next check') };
    case 'check_failed':
      return {
        tone: 'warn',
        text: copy.checkFailed(nextPollAt ? timeLeft(nextPollAt, input.now) : pollIntervalLabel(own.intervalSeconds)),
      };
  }
}

/** One block of "Sources": the choice, its trigger mode and its problems with their fixes (BR-11). */
export function sideBlockOf(facts: BoardFacts, side: TriggerSide, input: SideBlockInput): SideBlockProps {
  const copy = repositoryBoardCopy;
  const own = sideOf(facts.project, side);
  const base = { title: copy[side].title, description: copy[side].description };

  if (!own.chosen) {
    const connectFirst = facts.connections !== undefined && !facts.connections.some((c) => c.capabilities[side]);
    const action: BlockAction | undefined = connectFirst
      ? input.canConnect
        ? { label: copy.openConnections, primary: true, href: input.connectionsHref }
        : undefined
      : input.canEdit
        ? { label: copy[side].choose, ...(side === 'code' && { primary: true }), onClick: input.onEdit }
        : undefined;
    const text = connectFirst ? copy[side].connectFirst : side === 'code' ? copy.code.required : copy.board.optional;
    const ask = action === undefined && (side === 'code' || connectFirst) ? ` ${projectNoticeCopy.askAdmin}` : '';
    return { ...base, empty: { text: `${text}${ask}`, ...(action && { action }) } };
  }

  const state = sideStateOf(facts.connection, side);
  const polling = state.mode === 'polling' ? state.polling : null;
  const lastEventAt = state.webhook?.lastEventAt;
  const activity =
    state.mode === 'webhook'
      ? lastEventAt
        ? `Last comment ${relativeTime(lastEventAt, input.now)}`
        : // A shared hook that already delivered needs no test comment.
          state.webhookReady.ready && !heardAt(state.webhook)
          ? copy.noCommentYet
          : undefined
      : polling?.lastCheckedAt
        ? [
            `Last checked ${relativeTime(polling.lastCheckedAt, input.now)}`,
            polling.nextPollAt && !polling.pausedReason ? `next in ${timeLeft(polling.nextPollAt, input.now)}` : '',
          ]
            .filter(Boolean)
            .join(' · ')
        : undefined;
  const interval = pollIntervalLabel(own.intervalSeconds);
  const problems = sideProblemsOf(facts, side).map((kind) => problemOf(facts, side, kind, input));
  return {
    ...base,
    choice: {
      name: (side === 'board' ? facts.project.boardName : null) || (own.path ?? ''),
      provider: nameOfSide(facts, side),
      account: own.account ?? facts.connections?.find((c) => c.id === own.connectionId)?.accountName ?? '',
      health: own.health,
    },
    trigger: {
      label: copy.triggerLabel(commentsLabelOf(facts.project, side, facts.providers)),
      mode: state.mode === 'none' ? copy.noTrigger : state.mode === 'webhook' ? copy.webhook : copy.polling(interval),
      ...(activity && { activity }),
      ...(state.mode === 'polling' &&
        input.canCheck &&
        own.health === 'working' && {
          checkNow: {
            label: input.checking ? copy.checking : copy.checkNow,
            ...(input.checking && { busy: true }),
            ...(input.checkError !== undefined && { error: input.checkError }),
            onClick: input.onCheckNow,
          },
        }),
    },
    ...(problems.length > 0 && { problems }),
    ...(input.canEdit && { onEdit: input.onEdit }),
  };
}

/** What a side's Edit pane holds. */
export interface SidePick {
  connectionId: string | null;
  path: string | null;
  mode: TriggerMode;
}

/** Whether a connection picked in the pane can take Webhook now. */
export function webhookReadyForPick(connection: Pick<ProjectConnectionItemDto, 'webhook'>): WebhookReadyDto {
  if (!connection.webhook.available) return { ready: false, reason: 'deployment_not_ready' };
  return connection.webhook.configured ? { ready: true, reason: null } : { ready: false, reason: 'not_configured' };
}

/**
 * Whether each repository on this connection has its own webhook: the provider makes it or issues its secret, or a
 * person's own credential has it added by hand. Another repository's is then another hook.
 */
function hookPerRepository(facts: BoardFacts, providerId: string | null, connectionId: string | null): boolean {
  const provider = facts.providers.find((p) => p.id === providerId);
  const methodId = facts.connections?.find((c) => c.id === connectionId)?.method?.id;
  const setup = provider?.webhookSetup;
  return (
    setup?.managed !== undefined ||
    setup?.issuedSecret !== undefined ||
    provider?.connect.find((m) => m.id === methodId)?.personCredential === true
  );
}

/**
 * The webhook that stays at the provider when a side leaves it: `managed` (Agent Desk made it, so it exists whatever the
 * mode), `manual` (made by hand for a side on Webhook), `shared` (the other side still uses it), or none.
 */
export function webhookLeftBy(facts: BoardFacts, side: TriggerSide): 'managed' | 'manual' | 'shared' | undefined {
  const own = sideOf(facts.project, side);
  if (!own.chosen) return undefined;
  const state = sideStateOf(facts.connection, side);
  const setup = facts.providers.find((p) => p.id === own.provider)?.webhookSetup;
  const managed = setup?.managed !== undefined;
  const perRepository = hookPerRepository(facts, own.provider, own.connectionId);
  if (!state.webhookReady.ready || (!managed && state.mode !== 'webhook')) return undefined;
  const other = sideOf(facts.project, OTHER[side]);
  if (
    other.chosen &&
    other.connectionId === own.connectionId &&
    (!perRepository || other.path === own.path) &&
    sideStateOf(facts.connection, OTHER[side]).mode === 'webhook'
  )
    return 'shared';
  return managed ? 'managed' : 'manual';
}

/** The note shown before a Save that leaves a webhook behind at the provider (BR-17). */
export function oldWebhookNoteOf(facts: BoardFacts, side: TriggerSide, next: SidePick): string | undefined {
  const own = sideOf(facts.project, side);
  const left = webhookLeftBy(facts, side);
  if (left === undefined) return undefined;
  // The same choice keeps its webhook in use, unless a hand-made one is given up for Polling.
  const moved = next.connectionId !== own.connectionId || next.path !== own.path;
  if (!moved && (next.mode === 'webhook' || next.mode === own.mode)) return undefined;
  const name = nameOfSide(facts, side);
  if (left === 'shared') return repositoryBoardCopy.keepWebhook(name, NOUN[OTHER[side]]);
  return left === 'managed' ? repositoryBoardCopy.managedWebhook(name) : repositoryBoardCopy.oldWebhook(name);
}

/** Said in the pane when the picked connection also serves the other side. */
export function sharedNoteOf(
  facts: BoardFacts,
  side: TriggerSide,
  pick: Pick<SidePick, 'connectionId' | 'path'>,
): string | undefined {
  const other = sideOf(facts.project, OTHER[side]);
  if (!other.chosen || other.connectionId !== pick.connectionId) return undefined;
  const own = other.path !== pick.path && hookPerRepository(facts, other.provider, other.connectionId);
  return repositoryBoardCopy[own ? 'sharedPerRepository' : 'shared'](NOUN[OTHER[side]], NOUN[side]);
}

/**
 * Said next to Webhook when the provider issues each webhook's secret and both sides use one connection for different
 * repositories: a connection holds one secret, so only one of them can use Webhook.
 */
export function webhookNoteOf(
  project: ProjectDto,
  providers: readonly ProviderDto[],
  side: TriggerSide,
  pick: Pick<SidePick, 'connectionId' | 'path'>,
): string | undefined {
  const other = sideOf(project, OTHER[side]);
  if (!other.chosen || other.connectionId !== pick.connectionId || other.path === pick.path) return undefined;
  const provider = providers.find((p) => p.id === other.provider);
  return provider?.webhookSetup?.issuedSecret ? repositoryBoardCopy.oneSecret(provider.displayName) : undefined;
}

/** The one PATCH of a pane's Save: what changed of the choice and the trigger mode, together (BR-15). */
export function sidePatchOf(
  side: TriggerSide,
  saved: SidePick & { intervalSeconds: 300 | 600 | 900 | 1800 },
  next: SidePick & { intervalSeconds: 300 | 600 | 900 | 1800 },
): UpdateProjectRequest {
  const moved = next.connectionId !== saved.connectionId || next.path !== saved.path;
  const changed =
    next.mode !== saved.mode || (next.mode === 'polling' && next.intervalSeconds !== saved.intervalSeconds);
  const target =
    moved && next.connectionId !== null && next.path !== null
      ? { connectionId: next.connectionId, path: next.path }
      : undefined;
  const code = side === 'code';
  return {
    ...(target && (code ? { repository: target } : { board: target })),
    ...((moved || changed) && (code ? { codeTriggerMode: next.mode } : { triggerMode: next.mode })),
    ...((moved || changed) &&
      next.mode === 'polling' &&
      (code ? { codePollIntervalSeconds: next.intervalSeconds } : { pollIntervalSeconds: next.intervalSeconds })),
  };
}

/** The webhook reason a refused save carries at `pointer`: the API sends it as `reason` (older answers put it in `detail`). */
export function refusedReasonOf(e: ApiError, pointer: string): unknown {
  const issue = e.errors?.find((x) => x.pointer === pointer);
  if (!issue) return undefined;
  return 'reason' in issue ? issue.reason : issue.detail;
}

/**
 * What a failed save of one side shows: a 400 whose problem pointer names this side and whose reason is a
 * webhook reason becomes the reason block ("Could not set up the webhook: …"); anything else shows the problem title.
 */
export function triggerSaveFailureOf(e: unknown, side: TriggerSide): { error: string } {
  // A network or server failure reads as the generic text (TC-27.8); a 4xx keeps its problem title.
  if (!(e instanceof ApiError) || e.type === 'network' || e.status === 0 || e.status >= 500)
    return { error: repositoryBoardCopy.saveFailed };
  const pointer = side === 'board' ? '/triggerMode' : '/codeTriggerMode';
  // Webhook on a connection that is not ready (BR-12): the error line says what to do.
  if (refusedReasonOf(e, pointer) === 'webhook_not_configured') {
    return { error: triggerSideCopy.webhookNotConfiguredError };
  }
  return { error: e.title };
}

/** The top bar's project menu rows: the org's projects, the current one marked, each linking to `hrefFor(its id)`. */
export function toProjectMenuItems(
  dtos: ProjectDto[],
  currentId: string,
  hrefFor: (projectId: string) => string,
): ProjectMenuProps['items'] {
  return dtos.map((dto) => ({
    name: dto.name,
    needsYou: dto.counts.needsYou,
    current: dto.id === currentId,
    href: hrefFor(dto.id),
  }));
}

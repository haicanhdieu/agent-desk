import {
  type ConnectionHealth,
  type ProjectConnectionDto,
  type ProjectConnectionItemDto,
  type ProjectDto,
  type ProviderDto,
  type TriggerSideDto,
  type WebhookReadyDto,
} from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import type { ProjectMenuProps, RepoBlockProps } from '@/components';
import { triggerSideCopy, webhookReasonCopy, type SideNoun } from '@/mocks/connection';
import type { MissingConnection } from '@/components/ProjectNotices';
import type { ConnectionStatus, PollInterval, Project, TriggerMode } from '@/mocks/types';
import type { SidePickerProps } from '@/components/SidePicker';
import type { ConnectionPanelProps, SectionView, SideTriggerView } from '@/screens/DeskAgentPanels';
import { relativeTime, timeLeft } from '../relativeTime';
import { repoUrlOf } from '../runs/map';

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
  // A Webhook side whose connection is not ready has no hook set up: that is known at once, not after two silent days.
  if (webhookSideNeedsWarning(dto.webhookReady)) {
    return { mode: 'webhook', tone: 'warn', text: `No webhook on ${providerName ?? 'the provider'}` };
  }
  // With no event yet, the project's age stands in for "time since the last event".
  const since = dto.webhook?.lastEventAt ?? project.createdAt;
  if (now.getTime() - new Date(since).getTime() >= WEBHOOK_SILENT_MS) {
    return { mode: 'webhook', tone: 'warn', text: 'No webhooks for 2 days' };
  }
  return { mode: 'webhook', tone: 'ok', text: 'Connected' };
}

const TONE_RANK = { ok: 0, warn: 1, err: 2, off: 0 } as const;
const SIDE_PREFIX = { board: 'Board: ', code: 'Repository: ' } as const;

/**
 * The worse of the two sides' statuses, for the compact surfaces. In a mixed project (the connection has a code side)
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
  const worst =
    TONE_RANK[code.tone] > TONE_RANK[board.tone]
      ? { status: code, side: 'code' as const }
      : { status: board, side: 'board' as const };
  if (worst.status.tone === 'ok') return { ...board, side: null };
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
  dto: ProjectSides & Partial<Pick<ProjectDto, 'codeConnectionId' | 'boardConnectionId'>>,
  providers: readonly ProviderDto[],
  boardName?: string,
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
    name: boardName || (slash > 0 ? path.slice(slash + 1) : path),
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

/** The Repository and board panel: both sides with their connection, health, and the board's last event line. */
export function connectionPanelOf(
  dto: ProjectSides,
  providers: readonly ProviderDto[],
  _lastEvent?: string,
  triggers?: PanelTriggerInput,
  removed: Partial<Pick<ProjectDto, 'boardConnectionMissing' | 'codeConnectionMissing'>> = {},
): Pick<ConnectionPanelProps, 'repository' | 'board' | 'sameConnection'> {
  // Placeholder until this reads the project's own connections: each side is `set` while the project row names a
  // connection, and `not_set` otherwise. The pickers are inert and nobody is flagged as unmapped.
  const sameConnection = triggers
    ? triggers.project.codeConnectionId === triggers.project.boardConnectionId
    : undefined;
  const view = (side: TriggerSide) => (triggers ? sideTriggerOf(side, dto, providers, triggers) : undefined);
  const codeTrigger = view('code');
  const boardTrigger = view('board');
  const picker = (side: TriggerSide): SidePickerProps => ({
    side,
    connections: [],
    providers: [...providers],
    value: { connectionId: null, path: null },
    items: { state: 'idle', list: [] },
    onConnectionChange: () => undefined,
    onPathChange: () => undefined,
  });
  const section = (
    side: TriggerSide,
    provider: string | null,
    account: string | null,
    path: string | null,
    health: ConnectionHealth,
    gone: boolean | undefined,
    trigger: SideTriggerView | undefined,
  ): SectionView => {
    const set = provider !== null && path !== null && path !== '' && gone !== true;
    return {
      state: set ? 'set' : 'not_set',
      ...(set && {
        summary: { provider: providerDisplayName(provider, providers), account: account ?? '', path, health },
      }),
      picker: picker(side),
      saving: false,
      mappingCount: 1,
      ...(set && trigger && { trigger }),
    };
  };
  return {
    ...(sameConnection !== undefined && { sameConnection }),
    repository: section(
      'code',
      dto.codeProvider,
      dto.codeAccountName,
      dto.repoPath,
      dto.codeHealth,
      removed.codeConnectionMissing,
      codeTrigger,
    ),
    board: section(
      'board',
      dto.boardProvider,
      dto.boardAccountName,
      dto.boardPath,
      dto.boardHealth,
      removed.boardConnectionMissing,
      boardTrigger,
    ),
  };
}

/**
 * One section of Repository and board from the project row and the project's connections: `set` while the project
 * names a connection and a path, `connect_first` while no connection of the project offers this side, else `not_set`.
 * The summary names the connection the project points at (its health is the connection's own). `mappingCounts` holds
 * how many people each connection maps; a connection it does not list shows no "No people mapped yet" hint.
 */
export function sectionViewOf(
  project: ProjectDto,
  connections: readonly ProjectConnectionItemDto[],
  side: TriggerSide,
  providers: readonly ProviderDto[] = [],
  mappingCounts: Readonly<Record<string, number>> = {},
  trigger?: ProjectConnectionDto,
): Omit<SectionView, 'picker' | 'saving'> {
  const connectionId = side === 'code' ? project.codeConnectionId : project.boardConnectionId;
  const path = side === 'code' ? project.repoPath : project.boardPath;
  const mappingCount = connectionId === null ? 1 : (mappingCounts[connectionId] ?? 1);
  if (connectionId !== null && path !== null && path !== '') {
    const connection = connections.find((c) => c.id === connectionId);
    // The project row carries what the API read from the connection; the list fills what the row leaves null.
    const provider = (side === 'code' ? project.codeProvider : project.boardProvider) ?? connection?.provider ?? null;
    const providerName = provider === null ? '' : providerDisplayName(provider, providers);
    // One connection for both sides has one Trigger mode row, on the board: its webhook state shows once, there.
    const sharedHook = side === 'code' && project.codeConnectionId === project.boardConnectionId;
    const webhook = sharedHook ? undefined : sectionWebhookOf(side, trigger, providerName);
    // The desk manages this provider's webhook and the side has one: Clear leaves it at the provider (BR-37).
    const managedWebhook =
      providers.find((p) => p.id === provider)?.webhookSetup?.managed !== undefined &&
      trigger !== undefined &&
      (side === 'code' && trigger.code ? trigger.code : trigger).webhookReady.ready;
    return {
      state: 'set',
      ...(managedWebhook && { managedWebhook }),
      summary: {
        provider: providerName,
        account:
          (side === 'code' ? project.codeAccountName : project.boardAccountName) ?? connection?.accountName ?? '',
        path,
        health: side === 'code' ? project.codeHealth : project.boardHealth,
      },
      mappingCount,
      ...(webhook !== undefined && { webhook }),
    };
  }
  return { state: connections.some((c) => c.capabilities[side]) ? 'not_set' : 'connect_first', mappingCount: 1 };
}

/** A saved Webhook side: still registering, or with no working hook (the provider's reason, worded). */
function sectionWebhookOf(
  side: TriggerSide,
  connection: ProjectConnectionDto | undefined,
  providerName: string,
): SectionView['webhook'] {
  if (connection === undefined) return undefined;
  // A mixed project whose API answer lacks the code side reads it as the board's (as sideTriggerOf does).
  const sideDto: TriggerSideDto = side === 'code' && connection.code ? connection.code : connection;
  if (sideDto.mode !== 'webhook') return undefined;
  const { ready, reason } = sideDto.webhookReady;
  if (ready) return undefined;
  const copy = webhookReasonCopy(reason ?? 'not_configured', SIDE_NOUN[side], providerName || 'the provider');
  return { reason: copy.reason };
}

/** What the route knows about one side while it saves: the pick shown, the save in flight, the problem to show. */
export interface SideUiState {
  pick?: { mode: TriggerMode; interval: PollInterval };
  saving?: boolean;
  error?: string;
}

export interface PanelTriggerInput {
  project: Pick<
    ProjectDto,
    | 'codeConnectionId'
    | 'boardConnectionId'
    | 'triggerMode'
    | 'pollIntervalSeconds'
    | 'codeTriggerMode'
    | 'codePollIntervalSeconds'
  >;
  connection: ProjectConnectionDto;
  /** The session holds `project:update`; without it the modes are text. */
  canEdit: boolean;
  now: Date;
  sides?: Partial<Record<TriggerSide, SideUiState>>;
}

const SIDE_NOUN = { board: 'board', code: 'repository' } as const satisfies Record<TriggerSide, SideNoun>;

/** The Trigger mode view of one side, worded for the panel (Repository and board tab). */
function sideTriggerOf(
  side: TriggerSide,
  dto: ProjectSides,
  providers: readonly ProviderDto[],
  input: PanelTriggerInput,
): SideTriggerView {
  const { project, connection, now } = input;
  // A shared connection has one setting, saved on the board: both sides read it and keep their own wording.
  const source: TriggerSide = project.codeConnectionId === project.boardConnectionId ? 'board' : side;
  // A mixed project whose API answer lacks the code side reads it as the board's.
  const sideDto: TriggerSideDto = source === 'code' && connection.code ? connection.code : connection;
  const intervalSeconds = source === 'code' ? project.codePollIntervalSeconds : project.pollIntervalSeconds;
  const providerId = side === 'code' ? dto.codeProvider : dto.boardProvider;
  const provider = providers.find((p) => p.id === providerId);
  const providerName = providerId === null ? 'the provider' : providerDisplayName(providerId, providers);
  const noun = SIDE_NOUN[side];
  const ui = input.sides?.[source];
  const { webhookReady } = sideDto;
  const copy = webhookReady.reason ? webhookReasonCopy(webhookReady.reason, noun, providerName) : undefined;
  const mode = ui?.pick?.mode ?? sideDto.mode;
  const tip = provider?.webhookTip ?? undefined;
  const lastEventAt = sideDto.webhook?.lastEventAt;
  const lastCheckedAt = sideDto.polling?.lastCheckedAt;
  const nextPollAt = sideDto.polling?.nextPollAt;
  return {
    mode,
    interval: ui?.pick?.interval ?? pollIntervalLabel(intervalSeconds),
    modes: sideDto.modes,
    webhookReady,
    // Why Webhook is not offered at all (the plugin takes none, or the deployment cannot): the line under the control.
    ...(copy && !sideDto.modes.includes('webhook') && { unavailable: { reason: copy.reason, fix: copy.fix } }),
    ...(sideDto.mode === 'webhook' &&
      webhookSideNeedsWarning(webhookReady) &&
      copy && {
        warning: {
          title: triggerSideCopy.warningTitle(providerName),
          body: triggerSideCopy.warningBody(noun, copy.reason, copy.fix, tip),
        },
      }),
    ...(lastEventAt && {
      lastEvent: `${sideDto.webhook?.lastEventAction ?? 'event'}, ${relativeTime(lastEventAt, now)} (webhook)`,
    }),
    ...(lastCheckedAt && { lastChecked: `${relativeTime(lastCheckedAt, now)} (polling)` }),
    ...(nextPollAt && !sideDto.polling?.pausedReason && { nextCheck: `in ${timeLeft(nextPollAt, now)}` }),
    ...(tip && { tip }),
    ...(provider?.docsUrl && { docsUrl: provider.docsUrl }),
    readOnly: !input.canEdit,
    ...(ui?.saving && { saving: true }),
    ...(ui?.error && { error: ui.error }),
  };
}

const SAVE_FAILED = 'Something went wrong. Try again.';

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
export function triggerSaveFailureOf(e: unknown, side: TriggerSide): Pick<SideUiState, 'error'> {
  // A network or server failure reads as the generic text (TC-27.8); a 4xx keeps its problem title.
  if (!(e instanceof ApiError) || e.type === 'network' || e.status === 0 || e.status >= 500)
    return { error: SAVE_FAILED };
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

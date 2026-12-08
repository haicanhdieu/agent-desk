import type { ConnectionHealth, ProjectConnectionDto, ProjectDto, ProviderDto } from '@agentdesk/contracts';
import type { ProjectMenuProps, RepoBlockProps } from '@/components';
import type { ConnectionStatus, PollInterval, Project } from '@/mocks/types';
import type { ConnectionPanelProps } from '@/screens/DeskAgentPanels';
import { relativeTime } from '../relativeTime';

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
  createdAt: string;
}

export function toConnectionStatus(dto: ProjectConnectionDto, project: ConnectionProject, now: Date): ConnectionStatus {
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
    const seconds = polling?.intervalSeconds ?? project.pollIntervalSeconds;
    return {
      mode: 'polling',
      tone: 'ok',
      text: `Polling every ${pollIntervalLabel(seconds)}`,
    };
  }
  // With no event yet, the project's age stands in for "time since the last event".
  const since = dto.webhook?.lastEventAt ?? project.createdAt;
  if (now.getTime() - new Date(since).getTime() >= WEBHOOK_SILENT_MS) {
    return { mode: 'webhook', tone: 'warn', text: 'No webhooks for 2 days' };
  }
  return { mode: 'webhook', tone: 'ok', text: 'Connected' };
}

export function toProject(dto: ProjectDto, connection: ConnectionStatus, org: string, now: Date): Project {
  return {
    id: dto.id,
    org,
    name: dto.name,
    repo: dto.repoPath,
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
  dto: ProjectSides,
  providers: readonly ProviderDto[],
): { needsReconnect: ProviderDto[]; unavailable: ProviderDto[] } {
  const needsReconnect: ProviderDto[] = [];
  const unavailable: ProviderDto[] = [];
  const add = (provider: string | null, health: ConnectionHealth) => {
    if (provider === null || health === 'working') return;
    const list = health === 'needs_reconnect' ? needsReconnect : unavailable;
    if (list.some((p) => p.id === provider)) return;
    // A plugin that is gone has no entry in the catalog: the notice still names it, from its id.
    list.push(
      providers.find((p) => p.id === provider) ?? {
        id: provider,
        displayName: providerDisplayName(provider, providers),
        logo: null,
        changeRequestLabel: 'Change request',
        capabilities: { code: false, board: false, identity: false },
        connect: [],
        intake: [],
        webhookTip: null,
        docsUrl: null,
      },
    );
  };
  add(dto.codeProvider, dto.codeHealth);
  add(dto.boardProvider, dto.boardHealth);
  return { needsReconnect, unavailable };
}

/** The side menu's Board block: "{Provider} · {account} / {board}" with its health; none while the connection is missing. */
export function boardLineOf(dto: ProjectSides, providers: readonly ProviderDto[]): RepoBlockProps['board'] {
  if (dto.boardProvider === null) return undefined;
  return {
    provider: providerDisplayName(dto.boardProvider, providers),
    account: dto.boardAccountName ?? '—',
    name: dto.boardPath,
    health: dto.boardHealth,
  };
}

/** What the Repository block shows for a repository side that does not work; a working side keeps its trigger status. */
export function repoSideStatus(health: ConnectionHealth, working: RepoBlockProps['status']): RepoBlockProps['status'] {
  if (health === 'needs_reconnect') return { tone: 'warn', text: 'Needs reconnect' };
  if (health === 'unavailable') return { tone: 'off', text: 'Unavailable' };
  return working;
}

const connectionName = (provider: string | null, account: string | null, providers: readonly ProviderDto[]) => {
  const name = provider === null ? 'Not connected' : providerDisplayName(provider, providers);
  return account === null ? name : `${name}, ${account}`;
};

/** The Repository and board panel: both sides with their connection, health, and the board's last event line. */
export function connectionPanelOf(
  dto: ProjectSides,
  providers: readonly ProviderDto[],
  lastEvent?: string,
): Pick<ConnectionPanelProps, 'repository' | 'board'> {
  return {
    repository: {
      connection: connectionName(dto.codeProvider, dto.codeAccountName, providers),
      health: dto.codeHealth,
      repo: dto.repoPath,
      defaultBranch: dto.defaultBranch ?? '—',
    },
    board: {
      connection: connectionName(dto.boardProvider, dto.boardAccountName, providers),
      health: dto.boardHealth,
      name: dto.boardPath,
      ...(lastEvent !== undefined && { lastEvent }),
    },
  };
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

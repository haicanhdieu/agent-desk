import type { BoardDto, ConnectionDto, RepoDto } from '@agentdesk/contracts';
import { connectionShowcase, projectConnectionItems } from './connections';
import { ids } from './ids';

const setupId = (n: number) => `c0000000-0000-4000-8000-${String(200 + n).padStart(12, '0')}`;

const base = {
  status: 'active',
  connectedBy: 'Kim Hale',
  createdAt: '2026-10-20T10:00:00.000Z',
  webhook: { available: false, configured: false, configuredAt: null },
  displayValues: [] as ConnectionDto['displayValues'],
} as const;

/**
 * The connections of the setup, project menu and desk boards, one per case. Kept apart from
 * `connectionFixtures` so the seeded store (and the projects that pick from it) stays as it was.
 */
export const setupConnections = {
  githubWorking: connectionShowcase.githubWorking,
  gitlabWorking: {
    ...base,
    id: setupId(1),
    provider: 'gitlab',
    capabilities: { code: true, board: true },
    accountName: 'harbor-labs',
    health: 'working',
    method: { id: 'pat', label: 'Personal access token', runsRefused: false },
    actingAs: 'kim-hale',
    manageUrl: null,
  },
  jiraWorking: connectionShowcase.jiraWorking,
  trelloWorking: {
    ...base,
    id: setupId(2),
    provider: 'trello',
    capabilities: { code: false, board: true },
    accountName: 'Harbor Labs',
    health: 'working',
    method: { id: 'api-key', label: 'API key and token', runsRefused: false },
    actingAs: null,
    manageUrl: null,
  },
  /** A GitHub connection that offers code only (a token that cannot read issues): no board can come from it. */
  githubCodeOnly: {
    ...base,
    id: setupId(3),
    provider: 'github',
    capabilities: { code: true, board: false },
    accountName: 'harbor-labs',
    health: 'working',
    method: { id: 'pat', label: 'Personal access token', runsRefused: false },
    actingAs: 'kim-hale',
    manageUrl: 'https://github.com/organizations/harbor-labs/settings/installations/1001',
  },
  githubNeedsReconnect: {
    ...connectionShowcase.githubWorking,
    id: setupId(4),
    health: 'needs_reconnect',
  },
  jiraNeedsReconnect: connectionShowcase.jiraNeedsReconnect,
} satisfies Record<string, ConnectionDto>;

const repo = (repoPath: string, isPrivate = true): RepoDto => ({
  repoPath,
  private: isPrivate,
  defaultBranch: 'main',
  triggerModes: ['polling'],
  webhookReason: null,
});

/** The repositories each setup connection lists. */
export const setupRepos = {
  harbor: [repo('harbor-labs/invoicer-api'), repo('harbor-labs/invoicer-web'), repo('harbor-labs/infra-k8s')],
} satisfies Record<string, RepoDto[]>;

const board = (path: string, name: string, openTickets: number | null): BoardDto => ({
  path,
  name,
  openTickets,
  triggerModes: ['polling'],
  webhookReason: null,
});

/** The boards each connection lists. A provider that does not say how many tickets are open gives null. */
export const setupBoards = {
  jira: [board('ACME', 'Acme product board', 214), board('BILL', 'Billing', 61), board('OPS', 'Operations', 18)],
  github: [
    board('harbor-labs/invoicer-api', 'invoicer-api issues', 12),
    board('harbor-labs/invoicer-web', 'invoicer-web issues', 4),
  ],
  gitlab: [board('harbor-labs/invoicer-api', 'invoicer-api issues', null)],
  trello: [board('sprint', 'Sprint board', 23), board('backlog', 'Backlog', null)],
  /** What a managed-webhook provider lists for a connection made in the mock. */
  managed: [board('roadmap', 'Roadmap', null), board('backlog', 'Backlog', null)],
} satisfies Record<string, BoardDto[]>;

/** What `GET /api/connections/:id/boards` answers, by connection id (the seeded GitHub installation included). */
export const boardFixtures: Record<string, BoardDto[]> = {
  [setupConnections.githubWorking.id]: setupBoards.github,
  [ids.connection.harbor]: setupBoards.github,
  [setupConnections.gitlabWorking.id]: setupBoards.gitlab,
  [setupConnections.jiraWorking.id]: setupBoards.jira,
  [setupConnections.trelloWorking.id]: setupBoards.trello,
};

/** What `GET /api/connections/:id/repos` answers for the setup connections that offer code. */
export const setupRepoFixtures: Record<string, RepoDto[]> = {
  [setupConnections.githubWorking.id]: setupRepos.harbor,
  [setupConnections.githubCodeOnly.id]: setupRepos.harbor,
  [setupConnections.gitlabWorking.id]: [repo('harbor-labs/invoicer-api')],
};

/**
 * What the pickers of a project's connections list, by connection id: a list, an empty list ("No repositories
 * found") or `null` for a request that fails.
 */
export const projectRepoLists: Record<string, RepoDto[] | null> = {
  [projectConnectionItems.githubBoth.id]: setupRepos.harbor,
  [projectConnectionItems.githubRepositoryOnly.id]: setupRepos.harbor,
  [projectConnectionItems.githubNotUsed.id]: [],
  [projectConnectionItems.githubNeedsReconnect.id]: null,
};

export const projectBoardLists: Record<string, BoardDto[] | null> = {
  [projectConnectionItems.githubBoth.id]: setupBoards.github,
  [projectConnectionItems.jiraBoardOnly.id]: setupBoards.jira,
  [projectConnectionItems.githubRepositoryOnly.id]: setupBoards.github,
  [projectConnectionItems.githubNotUsed.id]: [],
  [projectConnectionItems.githubNeedsReconnect.id]: null,
};

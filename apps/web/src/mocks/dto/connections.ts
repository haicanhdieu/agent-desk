import type { ConnectionDto, ProjectConnectionItemDto, RepoDto } from '@agentdesk/contracts';
import { ids } from './ids';

// Org alice is installed on the harbor-labs and kim-hale GitHub accounts (the view fixtures' repos) and has the
// `fake` provider for local runs; org acme has its own installation.
export const connectionFixtures: ConnectionDto[] = [
  {
    id: ids.connection.harbor,
    provider: 'github',
    capabilities: { code: true, board: true },
    accountName: 'harbor-labs',
    status: 'active',
    health: 'working',
    method: null,
    actingAs: null,
    connectedBy: null,
    manageUrl: 'https://github.com/organizations/harbor-labs/settings/installations/1001',
    createdAt: '2026-09-02T09:15:00.000Z',
    webhook: { available: false, configured: false, configuredAt: null },
    displayValues: [],
  },
  {
    id: ids.connection.kim,
    provider: 'github',
    capabilities: { code: true, board: true },
    accountName: 'kim-hale',
    status: 'active',
    health: 'working',
    method: null,
    actingAs: null,
    connectedBy: null,
    manageUrl: 'https://github.com/settings/installations/1002',
    createdAt: '2026-10-01T08:00:00.000Z',
    webhook: { available: false, configured: false, configuredAt: null },
    displayValues: [],
  },
  {
    id: ids.connection.dev,
    provider: 'fake',
    capabilities: { code: true, board: true },
    accountName: 'dev',
    status: 'active',
    health: 'working',
    method: null,
    actingAs: null,
    connectedBy: null,
    manageUrl: null,
    createdAt: '2026-11-01T08:00:00.000Z',
    webhook: { available: false, configured: false, configuredAt: null },
    displayValues: [],
  },
  {
    id: ids.connection.acme,
    provider: 'github',
    capabilities: { code: true, board: true },
    accountName: 'acme-co',
    status: 'active',
    health: 'working',
    method: null,
    actingAs: null,
    connectedBy: null,
    manageUrl: 'https://github.com/organizations/acme-co/settings/installations/2001',
    createdAt: '2026-10-20T10:00:00.000Z',
    webhook: { available: false, configured: false, configuredAt: null },
    displayValues: [],
  },
];

/** Org that owns each connection. */
export const connectionOrg: Record<string, string> = {
  [ids.connection.harbor]: ids.org.alice,
  [ids.connection.kim]: ids.org.alice,
  [ids.connection.dev]: ids.org.alice,
  [ids.connection.acme]: ids.org.acme,
};

const repo = (repoPath: string, isPrivate = true): RepoDto => ({
  repoPath,
  private: isPrivate,
  defaultBranch: 'main',
  triggerModes: ['polling'],
  webhookReason: null,
});

export const repoFixtures: Record<string, RepoDto[]> = {
  [ids.connection.harbor]: [
    repo('harbor-labs/invoicer-api'),
    repo('harbor-labs/invoicer-web'),
    repo('harbor-labs/billing-jobs'),
    repo('harbor-labs/payments-ledger'),
  ],
  [ids.connection.kim]: [repo('kim-hale/docs-site', false)],
  [ids.connection.dev]: [repo('dev/demo', false), repo('dev/sandbox', false)],
  [ids.connection.acme]: [repo('acme-co/storefront')],
};

const showcaseId = (n: number) => `c0000000-0000-4000-8000-${String(100 + n).padStart(12, '0')}`;

/**
 * The connections of the Connections boards, one per health and per way of connecting: a GitHub App install that
 * works, a person's Jira API token that works or needs reconnecting, and a Trello connection whose plugin is gone.
 * Kept apart from `connectionFixtures` so the seeded store (and the projects that pick from it) stays as it was.
 */
export const connectionShowcase = {
  githubWorking: {
    id: showcaseId(1),
    provider: 'github',
    capabilities: { code: true, board: true },
    accountName: 'harbor-labs',
    status: 'active',
    health: 'working',
    method: { id: 'app', label: 'GitHub App install', runsRefused: false },
    actingAs: null,
    connectedBy: 'Kim Hale',
    manageUrl: 'https://github.com/organizations/harbor-labs/settings/installations/1001',
    createdAt: '2026-09-02T09:15:00.000Z',
    webhook: { available: false, configured: false, configuredAt: null },
    displayValues: [],
  },
  jiraWorking: {
    id: showcaseId(2),
    provider: 'jira',
    capabilities: { code: false, board: true },
    accountName: 'harbor-labs.atlassian.net',
    status: 'active',
    health: 'working',
    method: { id: 'api-token', label: 'API token', runsRefused: false },
    actingAs: 'kim.hale@harborlabs.dev',
    connectedBy: 'Kim Hale',
    manageUrl: null,
    createdAt: '2026-10-05T10:00:00.000Z',
    webhook: { available: false, configured: false, configuredAt: null },
    displayValues: [],
  },
  jiraNeedsReconnect: {
    id: showcaseId(3),
    provider: 'jira',
    capabilities: { code: false, board: true },
    accountName: 'harbor-labs.atlassian.net',
    status: 'active',
    health: 'needs_reconnect',
    method: { id: 'api-token', label: 'API token', runsRefused: false },
    actingAs: 'kim.hale@harborlabs.dev',
    connectedBy: 'Kim Hale',
    manageUrl: null,
    createdAt: '2026-10-05T10:00:00.000Z',
    webhook: { available: false, configured: false, configuredAt: null },
    displayValues: [],
  },
  trelloUnavailable: {
    id: showcaseId(4),
    provider: 'trello',
    capabilities: { code: false, board: true },
    accountName: 'Harbor Labs',
    status: 'active',
    health: 'unavailable',
    method: { id: 'api-key', label: 'API key and token', runsRefused: false },
    actingAs: null,
    connectedBy: 'Kim Hale',
    manageUrl: null,
    createdAt: '2026-10-12T10:00:00.000Z',
    webhook: { available: false, configured: false, configuredAt: null },
    displayValues: [],
  },
} satisfies Record<string, ConnectionDto>;

const projectItemId = (n: number) => `c0000000-0000-4000-8000-${String(300 + n).padStart(12, '0')}`;

const githubAppValues = [
  { label: 'App ID', value: '1234567' },
  { label: 'App slug', value: 'harbor-labs-desk' },
  { label: 'Private key', value: 'set' },
];

/**
 * A project's connections (`GET /api/projects/:id/connections`), one per shape the project Connections page and the
 * Repository and board sections draw: what it serves (`usedBy`), its health and its display values.
 */
export const projectConnectionItems = {
  githubBoth: {
    ...connectionShowcase.githubWorking,
    id: projectItemId(1),
    usedBy: { code: true, board: true },
    webhook: { available: true, configured: false, configuredAt: null },
    displayValues: githubAppValues,
  },
  githubRepositoryOnly: {
    ...connectionShowcase.githubWorking,
    id: projectItemId(2),
    usedBy: { code: true, board: false },
    displayValues: githubAppValues,
  },
  jiraBoardOnly: {
    ...connectionShowcase.jiraWorking,
    id: projectItemId(3),
    usedBy: { code: false, board: true },
  },
  githubNotUsed: {
    ...connectionShowcase.githubWorking,
    id: projectItemId(4),
    usedBy: { code: false, board: false },
    displayValues: githubAppValues,
  },
  githubNeedsReconnect: {
    ...connectionShowcase.githubWorking,
    id: projectItemId(5),
    health: 'needs_reconnect',
    usedBy: { code: true, board: false },
    displayValues: githubAppValues,
  },
  trelloUnavailable: {
    ...connectionShowcase.trelloUnavailable,
    id: projectItemId(6),
    usedBy: { code: false, board: true },
  },
  githubPlatformAppNeedsReconnect: {
    ...connectionShowcase.githubWorking,
    id: projectItemId(7),
    method: null,
    health: 'needs_reconnect',
    usedBy: { code: true, board: true },
    displayValues: githubAppValues,
  },
  githubTokenWorking: {
    ...connectionShowcase.githubWorking,
    id: projectItemId(8),
    method: { id: 'api-token', label: 'Personal access token', runsRefused: false },
    manageUrl: null,
    usedBy: { code: false, board: false },
  },
  gitlabBotWorking: {
    id: projectItemId(9),
    provider: 'gitlab',
    capabilities: { code: true, board: true },
    accountName: 'harbor-labs/invoicer-api',
    status: 'active',
    health: 'working',
    method: { id: 'bot', label: 'Bot account', runsRefused: false },
    actingAs: null,
    connectedBy: 'Kim Hale',
    manageUrl: 'https://gitlab.com/harbor-labs/invoicer-api/-/settings/access_tokens',
    createdAt: '2026-11-20T09:00:00.000Z',
    webhook: { available: true, configured: false, configuredAt: null },
    displayValues: [
      { label: 'Token', value: 'Project access token' },
      { label: 'Scopes', value: 'api, write_repository' },
      { label: 'Expires', value: '12 Dec 2027' },
    ],
    usedBy: { code: true, board: true },
  },
  gitlabPersonalWorking: {
    id: projectItemId(10),
    provider: 'gitlab',
    capabilities: { code: true, board: true },
    accountName: 'kim.hale',
    status: 'active',
    health: 'working',
    method: { id: 'pat', label: 'Personal access token', runsRefused: false },
    actingAs: null,
    connectedBy: 'Kim Hale',
    manageUrl: 'https://gitlab.com/-/user_settings/personal_access_tokens',
    createdAt: '2026-11-21T09:00:00.000Z',
    webhook: { available: true, configured: false, configuredAt: null },
    displayValues: [
      { label: 'Token', value: 'Personal access token' },
      { label: 'Scopes', value: 'api, read_user, write_repository' },
      { label: 'Expires', value: 'Never' },
    ],
    usedBy: { code: false, board: false },
  },
  // A GitHub connection made with a personal access token (the refusing deployment marks it, see msw/connections.ts).
  githubPersonalWorking: {
    ...connectionShowcase.githubWorking,
    id: projectItemId(12),
    accountName: 'kim-hale',
    method: { id: 'pat', label: 'Personal access token', runsRefused: false },
    manageUrl: null,
    usedBy: { code: false, board: false },
  },
  gitlabNeedsReconnect: {
    id: projectItemId(11),
    provider: 'gitlab',
    capabilities: { code: true, board: true },
    accountName: 'harbor-labs',
    status: 'active',
    health: 'needs_reconnect',
    method: { id: 'bot', label: 'Bot account', runsRefused: false },
    actingAs: null,
    connectedBy: 'Kim Hale',
    manageUrl: 'https://gitlab.com/groups/harbor-labs/-/settings/access_tokens',
    createdAt: '2026-09-02T09:15:00.000Z',
    webhook: { available: true, configured: true, configuredAt: '2026-09-02T09:30:00.000Z' },
    displayValues: [
      { label: 'Token', value: 'Group access token' },
      { label: 'Scopes', value: 'api, write_repository' },
      { label: 'Expires', value: '1 Dec 2026' },
    ],
    usedBy: { code: true, board: true },
  },
} satisfies Record<string, ProjectConnectionItemDto>;

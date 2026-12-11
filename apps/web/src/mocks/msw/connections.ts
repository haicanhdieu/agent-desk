import {
  NO_REPOSITORY_PROBLEM_TYPE,
  RUNS_IN_PROGRESS_PROBLEM_TYPE,
  type ConnectFieldDto,
  type ConnectFormRequest,
  type ConnectionDto,
  type ConnectionRequestBody,
  type CredentialUpdateRequest,
  type ProjectConnectFormRequest,
  type ProjectConnectionItemDto,
  type BoardDto,
  type ProviderDto,
  type RepoDto,
  type SideTarget,
  type UpdateWebhookConfigurationRequest,
  type WebhookConfigurationDto,
} from '@agentdesk/contracts';
import type { RequestHandler } from 'msw';
import { z } from 'zod';
import { boardFixtures, projectBoardLists, projectRepoLists, setupConnections, setupRepoFixtures } from '../dto/boards';
import { connectionShowcase, projectConnectionItems } from '../dto/connections';
import { ids } from '../dto/ids';
import { providerFixtures } from '../dto/providers';
import { mockDb, type ConnectionRow, type ProjectRow } from './db';
import { Problem, invalid, jsonResponse, notFound, routeHandler } from './http';

// The providers and connections the mock API serves behind `GET /api/providers`, `POST /api/connections/:provider` and
// `POST /api/connections/:connectionId/reconnect`: the catalog is the fixtures, a form connect checks the declared
// fields like the plugin does (and never keeps the secret), and a reconnect makes the connection work again.

/**
 * Switches of the mock webhook behaviour (trigger mode per side): a Webhook save refused once with a side pointer, a
 * Webhook side that reads pending for the next N refetches, and a saved Webhook with no hook, and a provider that refuses to register it again (`refuseRegister`). Set by the shell scenarios.
 */
export const webhookMock = { notConfigured: false };

export function resetWebhookMock(): void {
  webhookMock.notConfigured = false;
}

/** Whether the connection can take Webhook now (as the API: its webhook was configured by hand). */
export function webhookReadyOf(connectionId: string | null): { ready: boolean; reason: 'not_configured' | null } {
  const row = connectionId === null ? undefined : mockDb.state.connections.find((c) => c.id === connectionId);
  const ready = !webhookMock.notConfigured || row?.webhook.configured === true;
  return ready ? { ready: true, reason: null } : { ready: false, reason: 'not_configured' };
}

/** The provider's webhook values for a connection, as its plugin declares them (the URL is the mock's own). */
function webhookSetupOf(row: ConnectionRow): WebhookConfigurationDto {
  const setup = providerOf(row.provider)?.webhookSetup ?? null;
  return {
    url: `https://agentdesk.example.test/webhooks/${row.provider}/${row.orgId}/${row.id}`,
    values: setup?.values ?? [],
    steps: setup?.steps ?? [],
    usesSecret: setup?.usesSecret ?? true,
    configured: row.webhook.configured,
    configuredAt: row.webhook.configuredAt,
    lastEventAt: null,
  };
}

/** `GET /api/projects/:projectId/connections/:connectionId/webhook-configuration`: never carries the secret. */
export function webhookConfigurationOf(
  orgId: string,
  project: ProjectRow,
  connectionId: string,
): WebhookConfigurationDto {
  return webhookSetupOf(projectConnectionOf(orgId, project.id, connectionId));
}

/** `PUT .../webhook-configuration`: the secret is dropped, the connection reads configured. */
export function saveWebhookConfiguration(
  orgId: string,
  project: ProjectRow,
  connectionId: string,
  body: UpdateWebhookConfigurationRequest,
): WebhookConfigurationDto {
  const row = projectConnectionOf(orgId, project.id, connectionId);
  if (body.secret.length < 16 || body.secret.length > 256) {
    throw invalid('/secret', 'The secret must be 16 to 256 characters.');
  }
  row.webhook = { ...row.webhook, configured: true, configuredAt: new Date().toISOString() };
  return webhookSetupOf(row);
}

const TRELLO = 'trello';

/** The providers installed on the mock deployment. */
export const listProviders = (): ProviderDto[] => providerFixtures;

const providerOf = (id: string): ProviderDto | undefined => providerFixtures.find((p) => p.id === id);

/** What the plugin says about one field's value, or undefined when it is fine. */
function fieldProblem(field: ConnectFieldDto, raw: string | undefined): string | undefined {
  const value = (raw ?? '').trim();
  if (field.type === 'url') {
    const ok = /^https?:\/\/[^\s/]+\S*$/.test(value);
    return ok ? undefined : `Enter a full URL${field.example ? `, like ${field.example}` : ''}.`;
  }
  if (field.key === 'email') return value.includes('@') ? undefined : 'Enter an email address.';
  return value === '' ? `Enter the ${field.label}.` : undefined;
}

/** The form method of a provider that the request names, with its fields checked; a 422 names each refused field. */
function checkedForm(provider: ProviderDto, request: { method: string; fields: Record<string, string> }) {
  const method = provider.connect.find((m) => m.id === request.method);
  if (!method || method.kind !== 'form')
    throw invalid('/method', `${provider.displayName} has no such way to connect.`);
  const errors = method.fields.flatMap((f) => {
    const detail = fieldProblem(f, request.fields[f.key]);
    return detail === undefined ? [] : [{ pointer: `/fields/${f.key}`, detail }];
  });
  if (errors.length > 0) throw new Problem({ status: 422, title: 'Validation failed', type: 'validation', errors });
  return method;
}

/** The account a form connection is named for: the host of its URL field, else the provider's name. */
function accountOf(provider: ProviderDto, fields: Record<string, string>, urlKey: string | undefined): string {
  const url = urlKey === undefined ? undefined : fields[urlKey]?.trim();
  return url ? new URL(url).host : `${provider.displayName} account`;
}

/** `POST /api/connections/:provider`: a new working connection of the org; the secret fields are dropped. */
export function connectWithForm(
  orgId: string,
  providerId: string,
  body: ConnectFormRequest,
  projectId?: string,
): ConnectionDto {
  const provider = providerOf(providerId);
  if (!provider) throw invalid('/provider', `Unknown provider ${providerId}.`);
  const method = checkedForm(provider, body);
  const row: ConnectionRow = {
    id: mockDb.nextId(),
    orgId,
    ...(projectId !== undefined && { projectId }),
    provider: provider.id,
    capabilities: { code: provider.capabilities.code, board: provider.capabilities.board },
    accountName: accountOf(provider, body.fields, method.fields.find((f) => f.type === 'url')?.key),
    status: 'active',
    health: 'working',
    method: { id: method.id, label: method.label },
    actingAs: body.fields['email']?.trim() || null,
    connectedBy: mockDb.currentUser()?.name ?? null,
    manageUrl: null,
    createdAt: new Date().toISOString(),
    webhook: { available: provider.webhookSetup !== null, configured: false, configuredAt: null },
    displayValues: [],
  };
  mockDb.state.connections.push(row);
  return row;
}

/**
 * Scenario `connections-uninstalled-provider` (TC-6.4): the org has a Trello connection, and Trello is gone from the
 * providers the deployment serves. Its projects keep their history; the connection reads Unavailable.
 */
export function seedUninstalledProvider(): void {
  const orgId = mockDb.auth.activeOrganizationId ?? ids.org.alice;
  const have = mockDb.state.connections.some((c) => c.id === connectionShowcase.trelloUnavailable.id);
  if (!have) mockDb.state.connections.push({ ...connectionShowcase.trelloUnavailable, orgId });
  // The invoicer-api project keeps its runs and has its board on that connection.
  const project = mockDb.state.projects.find((p) => p.id === ids.project.invoicerApi);
  if (project) Object.assign(project, { boardProvider: TRELLO, boardHealth: 'unavailable' });
}

/** sessionStorage key the mocked e2e specs seed before the first load (e2e/mock/mock.ts `setUninstalledProvider`). */
export const UNINSTALLED_PROVIDER_SCENARIO_KEY = 'agentdesk.mock.uninstalledProvider';

export function uninstalledProviderOverrides(): RequestHandler[] {
  return [routeHandler('providers.list', async () => jsonResponse(providerFixtures.filter((p) => p.id !== TRELLO)))];
}

/** sessionStorage key the mocked e2e specs seed before the first load (e2e/mock/mock.ts `setLegacyReconnect`). */
export const LEGACY_RECONNECT_SCENARIO_KEY = 'agentdesk.mock.legacyReconnect';

/**
 * Scenario `connections-legacy-reconnect`: the org's GitHub connections were saved before the provider-plugin change,
 * so they have no method and say "Webhooks off". Reconnect repairs them in place.
 */
export function seedLegacyReconnect(): void {
  const orgId = mockDb.auth.activeOrganizationId ?? ids.org.alice;
  for (const row of mockDb.state.connections) {
    if (row.orgId === orgId && row.provider === 'github')
      Object.assign(row, {
        method: null,
        health: 'working',
        webhook: { available: false, configured: false, configuredAt: null },
      });
  }
}

/** The scenarios of the project setup step's repository and board pickers. */
export type BoardSetupScenario =
  'setup-split-connections' | 'board-polling-only' | 'board-webhook-only' | 'board-both-modes' | 'no-board-connection';

/** sessionStorage key the mocked e2e specs seed before the first load (e2e/mock/mock.ts `setSetupScenario`). */
export const BOARD_SETUP_SCENARIO_KEY = 'agentdesk.mock.boardSetup';

/** Reads a stored scenario name; anything else is not a scenario. */
export const StoredBoardSetupScenario = z.enum([
  'setup-split-connections',
  'board-polling-only',
  'board-webhook-only',
  'board-both-modes',
  'no-board-connection',
]) satisfies z.ZodType<BoardSetupScenario>;

/** sessionStorage key the mocked e2e specs seed before the first load (e2e/mock/mock.ts `setProjectConnectionsScenario`). */
export const PROJECT_CONNECTIONS_SCENARIO_KEY = 'agentdesk.mock.projectConnections';

/** Reads a stored project connections scenario name; anything else is not a scenario. */
export const StoredProjectConnectionsScenario = z.enum([
  'no-plugin',
  'plugin-without-repositories',
  'repository-only',
  'board-only',
  'same-connection',
  'github-and-jira',
  'repository-needs-reconnect',
  'board-needs-reconnect',
  'platform-app-needs-reconnect',
  'webhook-ready',
  'webhook-not-ready',
  'webhook-trello',
]) satisfies z.ZodType<ProjectConnectionsScenario>;

/** The org's connections in each scenario; each replaces what the org had so the pickers list exactly these. */
const scenarioConnections: Record<BoardSetupScenario, ConnectionDto[]> = {
  // A connection that offers code only, and one that offers a board only.
  'setup-split-connections': [setupConnections.githubCodeOnly, setupConnections.jiraWorking],
  // The board's plugin (Jira) declares polling only.
  'board-polling-only': [setupConnections.githubCodeOnly, setupConnections.jiraWorking],
  // The board's plugin (Jira, served here as webhook only) declares webhook only.
  'board-webhook-only': [setupConnections.githubCodeOnly, setupConnections.jiraWorking],
  // The board's plugin (Trello) declares both.
  'board-both-modes': [setupConnections.githubCodeOnly, setupConnections.trelloWorking],
  // Nothing offers a board.
  'no-board-connection': [setupConnections.githubCodeOnly],
};

/** Seeds the org's connections and repositories for a setup scenario. */
export function applyBoardSetupScenario(name: BoardSetupScenario): void {
  const orgId = mockDb.auth.activeOrganizationId ?? ids.org.alice;
  const rows = scenarioConnections[name].map((c) => ({ ...c, orgId }));
  mockDb.state.connections = [...mockDb.state.connections.filter((c) => c.orgId !== orgId), ...rows];
  for (const row of rows) {
    const repos = setupRepoFixtures[row.id];
    if (repos) mockDb.state.repos[row.id] = repos;
  }
}

/** What the boards of each setup connection list, and for `board-webhook-only` a Jira that offers webhook only. */
export function boardSetupOverrides(name: BoardSetupScenario): RequestHandler[] {
  const handlers: RequestHandler[] = [];
  if (name === 'board-webhook-only') {
    const served = providerFixtures.map((p) => (p.id === 'jira' ? { ...p, intake: ['webhook' as const] } : p));
    handlers.push(routeHandler('providers.list', async () => jsonResponse(served)));
  }
  return handlers;
}

// A project's own connections (`/api/projects/:projectId/connections*`) and its sides (`PATCH repository` and `board`).
// A connection made through these routes belongs to its project alone; the older org seeds are visible to every
// project of the org, so the existing fixtures keep working until Task 23 retires the org routes.

/** The five statuses of a run that is still going: a change that would touch it is refused with a 409. */
const IN_PROGRESS = new Set(['queued', 'starting', 'running', 'idle', 'paused']);

/** How many of the project's runs are in progress. */
export const runsInProgressOf = (projectId: string): number =>
  mockDb.state.runs.filter((r) => r.projectId === projectId && IN_PROGRESS.has(r.status)).length;

/** A 409 that names how many runs are in progress; `handlers.ts` adds `runsInProgress` to the problem body. */
export class RunsInProgress extends Problem {
  readonly runsInProgress: number;
  constructor(count: number) {
    super({
      status: 409,
      title: 'Runs in progress',
      type: RUNS_IN_PROGRESS_PROBLEM_TYPE,
      detail: `${count} runs are still in progress. Wait for them to finish or stop them, then try again.`,
    });
    this.runsInProgress = count;
  }
}

/** 409: the project has no repository, so runs, tickets and skills cannot start. */
export const noRepository = () =>
  new Problem({
    status: 409,
    title: 'No repository connected',
    type: NO_REPOSITORY_PROBLEM_TYPE,
    detail: 'This project has no repository connected.',
  });

/** The connection when the project may use it (its own, or an org seed); else a 404, as for another project's. */
export function projectConnectionOf(orgId: string, projectId: string, connectionId: string): ConnectionRow {
  const row = mockDb.state.connections.find(
    (c) => c.id === connectionId && c.orgId === orgId && (c.projectId === undefined || c.projectId === projectId),
  );
  if (!row) throw notFound('Connection');
  return row;
}

/** `GET /api/projects/:projectId/connections`: the project's connections, each with the sections it serves. */
export function listProjectConnections(orgId: string, project: ProjectRow): ProjectConnectionItemDto[] {
  return mockDb.state.connections
    .filter((c) => c.orgId === orgId && (c.projectId === undefined || c.projectId === project.id))
    .map((c) => ({
      ...c,
      usedBy: { code: project.codeConnectionId === c.id, board: project.boardConnectionId === c.id },
    }));
}

/** `POST /api/projects/:projectId/connections`: a form connect of the project; the secret fields are dropped. */
export function connectProjectForm(orgId: string, project: ProjectRow, body: ProjectConnectFormRequest): ConnectionDto {
  return connectWithForm(orgId, body.provider, { method: body.method, fields: body.fields }, project.id);
}

const GITHUB_APP = { appId: '1234567', slug: 'harbor-labs-desk' };

/** What the plugin says about one setup field of a redirect method, or undefined when it is fine. */
function setupProblem(field: ConnectFieldDto, setup: Record<string, string>): string | undefined {
  const value = (setup[field.key] ?? '').trim();
  if (value === '') return field.optional ? undefined : (field.messages?.required ?? `Enter the ${field.label}.`);
  if (field.pattern !== undefined && !new RegExp(field.pattern).test(value)) {
    return field.messages?.invalid ?? `Enter a valid ${field.label}.`;
  }
  // The App's slug must be the one the App ID belongs to (the plugin asks the provider; the mock knows one pair).
  if (field.key === 'slug' && setup['appId']?.trim() === GITHUB_APP.appId && value !== GITHUB_APP.slug) {
    return field.messages?.mismatch ?? 'This slug does not match the App ID.';
  }
  return undefined;
}

/** What a connection shows of its setup: text fields as typed, secret fields as "set". */
const displayValuesOf = (fields: readonly ConnectFieldDto[], setup: Record<string, string>) =>
  fields
    .filter((f) => !f.optional && (setup[f.key] ?? '').trim() !== '')
    .map((f) => ({
      label: f.label,
      value: f.type === 'secret' || f.type === 'secret-file' ? 'set' : (setup[f.key] ?? '').trim(),
    }));

/**
 * `POST /api/projects/:projectId/connection-requests`: starts a redirect connect, or a reconnect with `connectionId`.
 * The provider's own return is stubbed: the connection exists (working) as soon as the request is accepted, so a return
 * lands on a list that has it.
 */
export function startProjectConnection(
  orgId: string,
  project: ProjectRow,
  body: ConnectionRequestBody,
): { url: string } {
  const provider = providerOf(body.provider);
  if (!provider) throw invalid('/provider', `Unknown provider ${body.provider}.`);
  const existing =
    body.connectionId === undefined ? undefined : projectConnectionOf(orgId, project.id, body.connectionId);
  const method = provider.connect.find((m) => m.id === (body.method ?? existing?.method?.id) && m.kind === 'redirect');
  if (!method || method.kind !== 'redirect')
    throw invalid('/method', `${provider.displayName} has no such way to connect.`);
  const setup = body.setup ?? {};
  const fields = method.setup ?? [];
  const errors = fields.flatMap((f) => {
    const detail = setupProblem(f, setup);
    return detail === undefined ? [] : [{ pointer: `/setup/${f.key}`, detail }];
  });
  if (errors.length > 0) throw new Problem({ status: 422, title: 'Validation failed', type: 'validation', errors });
  const displayValues = displayValuesOf(fields, setup);
  if (existing) {
    existing.health = 'working';
    existing.displayValues = displayValues;
  } else {
    mockDb.state.connections.push({
      id: mockDb.nextId(),
      orgId,
      projectId: project.id,
      provider: provider.id,
      capabilities: { code: provider.capabilities.code, board: provider.capabilities.board },
      accountName: `${provider.displayName} account`,
      status: 'active',
      health: 'working',
      method: { id: method.id, label: method.label },
      actingAs: null,
      connectedBy: mockDb.currentUser()?.name ?? null,
      manageUrl: null,
      createdAt: new Date().toISOString(),
      webhook: { available: true, configured: false, configuredAt: null },
      displayValues,
    });
  }
  // A setup that names an App slug installs that App: the URL carries it, as the provider's own would.
  const slug = (setup['slug'] ?? '').trim();
  return { url: `https://${provider.id}.invalid/install${slug === '' ? '' : `/${encodeURIComponent(slug)}`}` };
}

/** `PUT /api/projects/:projectId/connections/:connectionId/credential`: a form connection works again. */
export function replaceProjectCredential(
  orgId: string,
  project: ProjectRow,
  connectionId: string,
  body: CredentialUpdateRequest,
): ConnectionDto {
  const row = projectConnectionOf(orgId, project.id, connectionId);
  const provider = providerOf(row.provider);
  if (!provider) throw invalid('/connectionId', `${row.provider} is not installed on this deployment.`);
  const method = provider.connect.find((m) => m.id === (body.method ?? row.method?.id));
  if (!method) throw invalid('/method', `${provider.displayName} has no such way to connect.`);
  checkedForm(provider, { method: method.id, fields: body.fields });
  row.health = 'working';
  return row;
}

/** Empties one side of the project: its connection, path, account and what hangs on them. */
export function clearProjectSide(project: ProjectRow, side: 'code' | 'board'): void {
  if (side === 'code') {
    Object.assign(project, {
      codeProvider: null,
      codeConnectionId: null,
      codeAccountName: null,
      codeHealth: 'working',
      repoPath: null,
      repoUrl: null,
      skillFileBaseUrl: null,
      defaultBranch: null,
    });
  } else {
    Object.assign(project, {
      boardProvider: null,
      boardConnectionId: null,
      boardAccountName: null,
      boardHealth: 'working',
      boardPath: null,
    });
  }
}

/** The repositories a connection lists; a list the fixtures mark as failing answers a 500. */
export function repoListOf(connectionId: string): RepoDto[] {
  const list = mockDb.state.repos[connectionId] ?? projectRepoLists[connectionId];
  if (list === null) throw new Problem({ status: 500, title: 'Internal server error', type: 'internal' });
  return list ?? [];
}

/** The boards a connection lists; a list the fixtures mark as failing answers a 500. */
export function boardListOf(connectionId: string): BoardDto[] {
  const list = projectBoardLists[connectionId] ?? boardFixtures[connectionId];
  if (list === null) throw new Problem({ status: 500, title: 'Internal server error', type: 'internal' });
  return list ?? [];
}

/** Points one side of the project at a path of a connection (no checks: the callers made them). */
function assignProjectSide(project: ProjectRow, side: 'code' | 'board', connection: ConnectionRow, path: string): void {
  if (side === 'code') {
    const url = `https://${connection.provider}.com/${path}`;
    Object.assign(project, {
      codeProvider: connection.provider,
      codeConnectionId: connection.id,
      codeAccountName: connection.accountName,
      codeHealth: connection.health,
      repoPath: path,
      repoUrl: url,
      skillFileBaseUrl: `${url}/blob/main/`,
      defaultBranch: 'main',
    });
  } else {
    Object.assign(project, {
      boardProvider: connection.provider,
      boardConnectionId: connection.id,
      boardAccountName: connection.accountName,
      boardHealth: connection.health,
      boardPath: path,
    });
  }
}

/**
 * Sets, switches or clears one side (`PATCH` with `repository` or `board`). A side that is set and would change, or be
 * cleared, while runs are in progress is refused with a 409.
 */
export function applyProjectSide(
  orgId: string,
  project: ProjectRow,
  side: 'code' | 'board',
  target: SideTarget | null,
): void {
  const noun = side === 'code' ? 'repository' : 'board';
  const pointer = `/${noun}`;
  const current = side === 'code' ? project.codeConnectionId : project.boardConnectionId;
  const currentPath = side === 'code' ? project.repoPath : project.boardPath;
  if (target === null) {
    if (current === null) return;
    const n = runsInProgressOf(project.id);
    if (n > 0) throw new RunsInProgress(n);
    clearProjectSide(project, side);
    return;
  }
  const connection = projectConnectionOf(orgId, project.id, target.connectionId);
  const provider = providerOf(connection.provider);
  if (!provider?.capabilities[side])
    throw invalid(pointer, `${provider?.displayName ?? connection.provider} cannot serve the ${noun}.`);
  const listed =
    side === 'code'
      ? repoListOf(connection.id).some((r) => r.repoPath === target.path)
      : boardListOf(connection.id).some((b) => b.path === target.path);
  if (!listed) throw invalid(pointer, `${noun} is not accessible through this connection`);
  if (current !== null && (current !== connection.id || currentPath !== target.path)) {
    const n = runsInProgressOf(project.id);
    if (n > 0) throw new RunsInProgress(n);
  }
  assignProjectSide(project, side, connection, target.path);
}

/** `DELETE /api/projects/:projectId/connections/:connectionId`: clears the sections it serves, then removes it. */
export function removeProjectConnection(orgId: string, project: ProjectRow, connectionId: string): null {
  const row = projectConnectionOf(orgId, project.id, connectionId);
  const serves = { code: project.codeConnectionId === row.id, board: project.boardConnectionId === row.id };
  if (serves.code || serves.board) {
    const n = runsInProgressOf(project.id);
    if (n > 0) throw new RunsInProgress(n);
    if (serves.code) clearProjectSide(project, 'code');
    if (serves.board) clearProjectSide(project, 'board');
  }
  mockDb.state.connections = mockDb.state.connections.filter((c) => c.id !== row.id);
  return null;
}

/** The shapes the project's Connections page and its Repository and board sections draw (spec "Fakes and fixtures"). */
export type ProjectConnectionsScenario =
  | 'no-plugin'
  | 'plugin-without-repositories'
  | 'repository-only'
  | 'board-only'
  | 'same-connection'
  | 'github-and-jira'
  | 'repository-needs-reconnect'
  | 'board-needs-reconnect'
  | 'platform-app-needs-reconnect'
  | 'webhook-ready'
  | 'webhook-not-ready'
  | 'webhook-trello';

const projectBoardNeedsReconnect = {
  ...connectionShowcase.jiraNeedsReconnect,
  usedBy: { code: false, board: true },
} satisfies ProjectConnectionItemDto;

const {
  githubBoth,
  githubRepositoryOnly,
  githubNotUsed,
  githubNeedsReconnect,
  jiraBoardOnly,
  githubPlatformAppNeedsReconnect,
  githubTokenWorking,
} = projectConnectionItems;

/** A Trello connection that no side uses: its webhook dialog shows the API steps and no secret field. */
const trelloNotUsed = {
  ...jiraBoardOnly,
  id: 'c0000000-0000-4000-8000-000000000999',
  provider: 'trello',
  accountName: 'Harbor Labs',
  method: { id: 'api-key', label: 'API key and token' },
  actingAs: null,
  displayValues: [],
  usedBy: { code: false, board: false },
} satisfies ProjectConnectionItemDto;

/** Each scenario's connections, then what the repository and the board point at (a path in the connection's list). */
const projectScenarios: Record<
  ProjectConnectionsScenario,
  {
    connections: ProjectConnectionItemDto[];
    code?: [ProjectConnectionItemDto, string];
    board?: [ProjectConnectionItemDto, string];
  }
> = {
  'no-plugin': { connections: [] },
  'plugin-without-repositories': { connections: [githubNotUsed] },
  'repository-only': { connections: [githubRepositoryOnly], code: [githubRepositoryOnly, 'harbor-labs/invoicer-api'] },
  'board-only': { connections: [jiraBoardOnly], board: [jiraBoardOnly, 'ACME'] },
  'same-connection': {
    connections: [githubBoth],
    code: [githubBoth, 'harbor-labs/invoicer-api'],
    board: [githubBoth, 'harbor-labs/invoicer-api'],
  },
  'github-and-jira': {
    connections: [githubRepositoryOnly, jiraBoardOnly],
    code: [githubRepositoryOnly, 'harbor-labs/invoicer-api'],
    board: [jiraBoardOnly, 'ACME'],
  },
  'repository-needs-reconnect': {
    connections: [githubNeedsReconnect, jiraBoardOnly],
    code: [githubNeedsReconnect, 'harbor-labs/invoicer-api'],
    board: [jiraBoardOnly, 'ACME'],
  },
  'board-needs-reconnect': {
    connections: [githubRepositoryOnly, projectBoardNeedsReconnect],
    code: [githubRepositoryOnly, 'harbor-labs/invoicer-api'],
    board: [projectBoardNeedsReconnect, 'ACME'],
  },
  'platform-app-needs-reconnect': {
    connections: [githubPlatformAppNeedsReconnect, githubTokenWorking],
    code: [githubPlatformAppNeedsReconnect, 'harbor-labs/invoicer-api'],
    board: [githubPlatformAppNeedsReconnect, 'harbor-labs/invoicer-api'],
  },
  'webhook-ready': {
    connections: [githubBoth],
    code: [githubBoth, 'harbor-labs/invoicer-api'],
    board: [githubBoth, 'harbor-labs/invoicer-api'],
  },
  'webhook-not-ready': {
    connections: [githubBoth],
    code: [githubBoth, 'harbor-labs/invoicer-api'],
    board: [githubBoth, 'harbor-labs/invoicer-api'],
  },
  'webhook-trello': { connections: [trelloNotUsed] },
};

/**
 * Replaces the org's connections with the project's own for a scenario and points the project's sides at them. The
 * webhook scenarios put the board on Webhook: it reads pending for a few refetches, or has no working hook.
 */
export function applyProjectConnectionsScenario(
  name: ProjectConnectionsScenario,
  projectId: string = ids.project.invoicerApi,
): void {
  const orgId = mockDb.auth.activeOrganizationId ?? ids.org.alice;
  const project = mockDb.state.projects.find((p) => p.id === projectId);
  if (!project) throw new Error(`no project ${projectId}`);
  const scenario = projectScenarios[name];
  const rows: ConnectionRow[] = scenario.connections.map(({ usedBy, ...c }) => {
    void usedBy; // the usage list is derived from the project sides, not stored on the row
    return { ...c, orgId, projectId };
  });
  mockDb.state.connections = [...mockDb.state.connections.filter((c) => c.orgId !== orgId), ...rows];
  clearProjectSide(project, 'code');
  clearProjectSide(project, 'board');
  for (const [side, pick] of [
    ['code', scenario.code],
    ['board', scenario.board],
  ] as const) {
    const row = pick && rows.find((r) => r.id === pick[0].id);
    if (pick && row) assignProjectSide(project, side, row, pick[1]);
  }
  if (name === 'webhook-ready' || name === 'webhook-not-ready') {
    Object.assign(project, { triggerMode: 'webhook', codeTriggerMode: 'webhook' });
    webhookMock.notConfigured = name === 'webhook-not-ready';
  }
}

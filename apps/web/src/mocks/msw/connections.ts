import {
  NO_REPOSITORY_PROBLEM_TYPE,
  PROVIDER_REAUTH_REQUIRED_PROBLEM_TYPE,
  PROVIDER_UNAVAILABLE_PROBLEM_TYPE,
  RUNS_IN_PROGRESS_PROBLEM_TYPE,
  type ConnectFieldDto,
  type ManagedWebhookReason,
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
import {
  boardFixtures,
  projectBoardLists,
  projectRepoLists,
  setupBoards,
  setupConnections,
  setupRepoFixtures,
} from '../dto/boards';
import { connectionShowcase, projectConnectionItems } from '../dto/connections';
import { ids } from '../dto/ids';
import { managedProviderFixtures, providerFixtures, runsRefusedMethods } from '../dto/providers';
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
  resetManagedWebhookMock();
  storedCredentials.clear();
}

/** Name the board of a managed webhook the way the mock names a picked board: its path. */
const MANAGED_BOARD = 'Roadmap';
const OLD_BOARD = 'Backlog';

/** What a managed provider reports for the project's boards (the status read of Configure webhook). */
export type ManagedWebhookStatus =
  | 'none'
  | 'active'
  | 'old-board'
  | 'active-and-old-board'
  /** Active when read, then deleted at the provider: the next remove finds nothing. */
  | 'gone'
  /** The status read fails, then (after `failedReads`) the provider recovers with no webhook. */
  | 'read-fails';
export type ManagedWebhookCreate =
  'ok' | 'key-refused' | 'secret-missing' | 'unreachable' | 'no-answer' | 'already-there';
/** `fails` and `not-found` answer once; the next remove succeeds. */
export type ManagedWebhookRemove = 'ok' | 'fails' | 'not-found';
/** A refusal answers once; the next connect is accepted. */
export type ManagedConnect =
  | 'accepts'
  | 'refuses-key'
  | 'refuses-token'
  | 'refuses-no-field'
  | 'unavailable'
  /** Every connect is answered, and only the one scoped token (`SCOPED_TOKEN`) is accepted: a gateway-only state. */
  | 'accepts-scoped-token-only';

/** The one token the `accepts-scoped-token-only` scenario accepts. */
const SCOPED_TOKEN = 'test-token-not-real';

const ManagedWebhookScenario = z.object({
  status: z.enum(['none', 'active', 'old-board', 'active-and-old-board', 'gone', 'read-fails']).default('none'),
  create: z.enum(['ok', 'key-refused', 'secret-missing', 'unreachable', 'no-answer', 'already-there']).default('ok'),
  remove: z.enum(['ok', 'fails', 'not-found']).default('ok'),
  connect: z
    .enum(['accepts', 'refuses-key', 'refuses-token', 'refuses-no-field', 'unavailable', 'accepts-scoped-token-only'])
    .default('accepts'),
  /** How many status reads fail with `read-fails` (default 1). */
  failedReads: z.number().int().min(0).default(1),
});
export type ManagedWebhookScenario = z.input<typeof ManagedWebhookScenario>;

/** Session storage key a spec writes (JSON of `ManagedWebhookScenario`) to choose the scenario before the page loads. */
export const MANAGED_WEBHOOK_SCENARIO_KEY = 'agentdesk.mock.managedWebhook';

interface ManagedHook {
  id: string;
  board: { path: string; name: string };
}

/**
 * State of the managed-webhook mock. `enabled` adds the managed provider fixtures to the catalog; with it off the mock
 * serves exactly what it served before (manual webhooks only).
 */
export const managedWebhookMock: {
  enabled: boolean;
  scenario: z.output<typeof ManagedWebhookScenario>;
  hooks: ManagedHook[];
  reads: number;
} = { enabled: false, scenario: ManagedWebhookScenario.parse({}), hooks: [], reads: 0 };

const hookOn = (name: string): ManagedHook => ({ id: `hook-${name.toLowerCase()}`, board: { path: name, name } });

function hooksFor(status: ManagedWebhookStatus): ManagedHook[] {
  switch (status) {
    case 'active':
    case 'gone':
      return [hookOn(MANAGED_BOARD)];
    case 'old-board':
      return [hookOn(OLD_BOARD)];
    case 'active-and-old-board':
      return [hookOn(MANAGED_BOARD), hookOn(OLD_BOARD)];
    default:
      return [];
  }
}

/** Parse a stored scenario; anything unreadable leaves the defaults (a managed provider with no webhook). */
export function parseManagedWebhookScenario(raw: string | null): z.output<typeof ManagedWebhookScenario> {
  try {
    const parsed = ManagedWebhookScenario.safeParse(raw === null ? {} : JSON.parse(raw));
    return parsed.success ? parsed.data : ManagedWebhookScenario.parse({});
  } catch {
    return ManagedWebhookScenario.parse({});
  }
}

export function applyManagedWebhookScenario(
  scenario: ManagedWebhookScenario | z.output<typeof ManagedWebhookScenario>,
): void {
  const parsed = ManagedWebhookScenario.parse(scenario);
  managedWebhookMock.enabled = true;
  managedWebhookMock.scenario = parsed;
  managedWebhookMock.hooks = hooksFor(parsed.status);
  managedWebhookMock.reads = 0;
}

export function resetManagedWebhookMock(): void {
  managedWebhookMock.enabled = false;
  managedWebhookMock.scenario = ManagedWebhookScenario.parse({});
  managedWebhookMock.hooks = [];
  managedWebhookMock.reads = 0;
}

function managedProblem(status: number, type: string, title: string, reason?: ManagedWebhookReason): Problem {
  // `reason` rides on the error entry as the contract's ProblemSchema allows; ProblemInit's type does not name it.
  const errors = reason === undefined ? undefined : [{ pointer: '/connectionId', detail: title, reason }];
  return new Problem({ status, title, type, ...(errors !== undefined && { errors }) });
}

function isManaged(row: ConnectionRow): boolean {
  return providerOf(row.provider)?.webhookSetup?.managed !== undefined;
}

/** The managed part of the webhook configuration; reads like the provider: one status read, hooks per board. */
function managedPartOf(row: ConnectionRow, project: ProjectRow): NonNullable<WebhookConfigurationDto['managed']> {
  const { scenario } = managedWebhookMock;
  if (scenario.status === 'read-fails' && managedWebhookMock.reads < scenario.failedReads) {
    managedWebhookMock.reads += 1;
    throw managedProblem(503, PROVIDER_UNAVAILABLE_PROBLEM_TYPE, 'The provider did not answer.');
  }
  managedWebhookMock.reads += 1;
  const boardPath = project.boardPath ?? null;
  const hooks = managedWebhookMock.hooks.map((h) => ({ ...h, current: h.board.path === boardPath }));
  if (scenario.status === 'gone') managedWebhookMock.hooks = []; // deleted at the provider after this read
  return {
    board: boardPath === null || boardPath === '' ? null : { path: boardPath, name: boardPath },
    listensFor: providerOf(row.provider)?.webhookSetup?.managed?.listensFor ?? '',
    webhooks: hooks.map((h) => ({ id: h.id, board: h.board, current: h.current })),
    secretSet: true,
  };
}

/** `POST .../webhooks`: creates the webhook for the project's board, or answers like the scenario says. */
export function createManagedWebhook(
  orgId: string,
  project: ProjectRow,
  connectionId: string,
): WebhookConfigurationDto {
  const row = projectConnectionOf(orgId, project.id, connectionId);
  const { create } = managedWebhookMock.scenario;
  if (create === 'key-refused') {
    throw managedProblem(409, PROVIDER_REAUTH_REQUIRED_PROBLEM_TYPE, 'The provider refused the credentials.', 'reauth');
  }
  if (create === 'secret-missing') {
    throw managedProblem(422, 'validation', 'The secret is not set.', 'webhook_secret_missing');
  }
  if (create === 'unreachable') {
    throw managedProblem(422, 'validation', 'The provider cannot reach Agent Desk.', 'webhook_unreachable');
  }
  if (create === 'no-answer')
    throw managedProblem(503, PROVIDER_UNAVAILABLE_PROBLEM_TYPE, 'The provider did not answer.');
  const boardPath = project.boardPath ?? '';
  if (boardPath === '') {
    throw managedProblem(422, 'validation', 'Pick a board first.', 'webhook_board_missing');
  }
  // `already-there`: another admin created it first; `ok` and `already-there` both end with exactly one for the board.
  if (!managedWebhookMock.hooks.some((h) => h.board.path === boardPath)) {
    managedWebhookMock.hooks.push(hookOn(boardPath));
  }
  row.webhook = { ...row.webhook, configured: true, configuredAt: new Date().toISOString() };
  return webhookConfigurationOf(orgId, project, connectionId);
}

/** `DELETE .../webhooks/:webhookId`: removes one managed webhook; removing the current board's one sets Polling. */
export function removeManagedWebhook(
  orgId: string,
  project: ProjectRow,
  connectionId: string,
  webhookId: string,
): void {
  const row = projectConnectionOf(orgId, project.id, connectionId);
  const hook = managedWebhookMock.hooks.find((h) => h.id === webhookId);
  const { remove } = managedWebhookMock.scenario;
  if (remove === 'fails') {
    managedWebhookMock.scenario = { ...managedWebhookMock.scenario, remove: 'ok' };
    throw managedProblem(503, PROVIDER_UNAVAILABLE_PROBLEM_TYPE, 'The provider did not answer.');
  }
  managedWebhookMock.hooks = managedWebhookMock.hooks.filter((h) => h.id !== webhookId);
  if (remove === 'not-found' || hook === undefined) {
    managedWebhookMock.scenario = { ...managedWebhookMock.scenario, remove: 'ok' };
    // Gone at the provider: Webhook is no longer ready, but the saved mode stays (the warning offers Switch to polling).
    if (hook === undefined || hook.board.path === project.boardPath) {
      row.webhook = { ...row.webhook, configured: false, configuredAt: null };
    }
    throw notFound('Webhook');
  }
  if (hook.board.path === project.boardPath) {
    row.webhook = { ...row.webhook, configured: false, configuredAt: null };
    Object.assign(project, { triggerMode: 'polling' });
  }
}

/** A refused or unavailable connect answers once (the scenario then accepts), after the values passed the field checks. */
function refuseConnect(provider: ProviderDto, values: Record<string, string>): void {
  if (!managedWebhookMock.enabled) return;
  const { connect } = managedWebhookMock.scenario;
  if (connect === 'accepts') return;
  const declared = provider.connect.flatMap((m) => (m.kind === 'form' ? m.fields : []));
  // The token field: the one keyed `token`, else the provider's first secret (Jira calls it `apiToken`).
  const tokenKey =
    (declared.find((f) => f.key === 'token') ?? declared.find((f) => f.type === 'secret'))?.key ?? 'token';
  const refuse = (key: string): Problem =>
    new Problem({
      status: 400,
      title: 'Validation failed',
      type: 'validation',
      errors: [
        {
          pointer: `/fields/${key}`,
          detail:
            declared.find((f) => f.key === key)?.messages?.invalid ?? `${provider.displayName} refused this ${key}.`,
        },
      ],
    });
  // A gateway-only scenario is not spent by an answer: every connect is checked.
  if (connect === 'accepts-scoped-token-only') {
    if (values[tokenKey] === SCOPED_TOKEN) return;
    throw refuse(tokenKey);
  }
  managedWebhookMock.scenario = { ...managedWebhookMock.scenario, connect: 'accepts' };
  if (connect === 'unavailable')
    throw managedProblem(503, PROVIDER_UNAVAILABLE_PROBLEM_TYPE, 'The provider did not answer.');
  if (connect === 'refuses-no-field') {
    throw managedProblem(409, PROVIDER_REAUTH_REQUIRED_PROBLEM_TYPE, `${provider.displayName} refused the details.`);
  }
  throw refuse(connect === 'refuses-key' ? 'key' : tokenKey);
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
  const url = `https://agentdesk.example.test/webhooks/${row.provider}/${row.orgId}/${row.id}`;
  return {
    url,
    // As the API: the Webhook URL is the first of `values`, then the plugin's own values.
    values: [{ label: 'Webhook URL', value: url }, ...(setup?.values ?? [])],
    steps: setup?.steps ?? [],
    usesSecret: setup?.usesSecret ?? true,
    ...(setup?.issuedSecret && { issuedSecret: setup.issuedSecret }),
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
  const row = projectConnectionOf(orgId, project.id, connectionId);
  const setup = webhookSetupOf(row);
  if (!isManaged(row)) return setup;
  const managed = managedPartOf(row, project);
  const configured = managed.webhooks.some((h) => h.current);
  // What the provider reports is the truth: Webhook is selectable only while the current board's webhook exists.
  row.webhook = {
    ...row.webhook,
    configured,
    configuredAt: configured ? (row.webhook.configuredAt ?? new Date().toISOString()) : null,
  };
  return { ...setup, configured, managed };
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

/** The uninstalled-provider scenario is on: the deployment no longer has the Trello plugin. */
let trelloUninstalled = false;
mockDb.onReset(() => {
  trelloUninstalled = false;
});

/**
 * What the deployment does with a method that stores a personal credential: `refusing` is production without the
 * operator's opt-in (runs can't use GitHub's and GitLab's personal access token methods); `opt-in` is production with
 * the opt-in, and `non-production` is dev mode: both accept every method.
 */
export type RunsRefusalScenario = 'refusing' | 'opt-in' | 'non-production';
let runsRefusal: RunsRefusalScenario = 'non-production';
mockDb.onReset(() => {
  runsRefusal = 'non-production';
});
export function applyRunsRefusalScenario(name: RunsRefusalScenario): void {
  runsRefusal = name;
}

const refusesPersonalToken = (provider: string, methodId: string | undefined): boolean =>
  (provider === 'github' || provider === 'gitlab') && methodId !== undefined && runsRefusedMethods.includes(methodId);

/** The providers as a deployment of this scenario serves them: only `refusing` marks the personal token methods. */
export function runsRefusalProviders(name: RunsRefusalScenario, providers: ProviderDto[]): ProviderDto[] {
  if (name !== 'refusing') return providers;
  return providers.map((p) => ({
    ...p,
    connect: p.connect.map((m) => (refusesPersonalToken(p.id, m.id) ? { ...m, runsRefused: true } : m)),
  }));
}

/** Connections as a deployment of this scenario serves them: only `refusing` marks a saved personal token. */
export function runsRefusalConnections<T extends Pick<ConnectionRow, 'provider' | 'method'>>(
  name: RunsRefusalScenario,
  rows: T[],
): T[] {
  if (name !== 'refusing') return rows;
  return rows.map((c) =>
    c.method !== null && refusesPersonalToken(c.provider, c.method.id)
      ? { ...c, method: { ...c.method, runsRefused: true } }
      : c,
  );
}

/** The providers installed on the mock deployment. */
export const listProviders = (): ProviderDto[] => {
  const all = managedWebhookMock.enabled ? [...providerFixtures, ...managedProviderFixtures] : providerFixtures;
  return runsRefusalProviders(runsRefusal, trelloUninstalled ? all.filter((p) => p.id !== TRELLO) : all);
};

const providerOf = (id: string): ProviderDto | undefined => listProviders().find((p) => p.id === id);

/** What the plugin says about one field's value, or undefined when it is fine. */
function fieldProblem(field: ConnectFieldDto, raw: string | undefined): string | undefined {
  const value = (raw ?? '').trim();
  if (field.type === 'url') {
    const ok = /^https?:\/\/[^\s/]+\S*$/.test(value);
    if (!ok) return `Enter a full URL${field.example ? `, like ${field.example}` : ''}.`;
    // A URL field with its own `invalid` message and an example takes only the example's domain: no path, no port.
    const domain =
      field.example === undefined ? undefined : new URL(field.example).hostname.split('.').slice(1).join('.');
    if (field.messages?.invalid !== undefined && domain) {
      const url = new URL(value);
      const cloud =
        url.hostname.endsWith(`.${domain}`) && url.port === '' && (url.pathname === '/' || url.pathname === '');
      return cloud ? undefined : field.messages.invalid;
    }
    return undefined;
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
  refuseConnect(provider, request.fields);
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
    method: { id: method.id, label: method.label, runsRefused: false },
    actingAs: body.fields['email']?.trim() || null,
    connectedBy: mockDb.currentUser()?.name ?? null,
    manageUrl: null,
    createdAt: new Date().toISOString(),
    webhook: { available: provider.webhookSetup !== null, configured: false, configuredAt: null },
    displayValues: [],
  };
  mockDb.state.connections.push(row);
  storedCredentials.set(row.id, JSON.stringify([method.id, body.fields]));
  return row;
}

/**
 * Scenario `connections-uninstalled-provider` (TC-6.4): the org has a Trello connection, and Trello is gone from the
 * providers the deployment serves. Its projects keep their history; the connection reads Unavailable.
 */
export function seedUninstalledProvider(): void {
  trelloUninstalled = true;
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
  'managed-board',
  'managed-board-webhook-mode',
  'managed-board-no-board',
  'managed-board-needs-reconnect',
  'gitlab-bot',
  'gitlab-webhook-saved',
  'jira-webhook',
  'jira-webhook-saved',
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
// project of the org, so the existing fixtures keep working until the org routes are retired.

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
  const mine = mockDb.state.connections.filter(
    (c) => c.orgId === orgId && (c.projectId === undefined || c.projectId === project.id),
  );
  return runsRefusalConnections(runsRefusal, mine).map((c) => ({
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
      method: { id: method.id, label: method.label, runsRefused: false },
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

/**
 * The credential each connection last saved (method and fields), so a reconnect can tell a changed one.
 * Seeded connections have none stored, so their first reconnect always counts as changed; a repeat with the same
 * values is the unchanged case.
 */
const storedCredentials = new Map<string, string>();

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
  // As the API: a changed credential removes the managed webhook and returns the board to Polling; the secret is kept.
  const saved = JSON.stringify([method.id, body.fields]);
  const changed = storedCredentials.get(connectionId) !== saved;
  storedCredentials.set(connectionId, saved);
  if (changed && isManaged(row)) {
    managedWebhookMock.hooks = [];
    row.webhook = { ...row.webhook, configured: false, configuredAt: null };
    if (project.boardConnectionId === row.id) Object.assign(project, { triggerMode: 'polling' });
  }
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
  if (list !== undefined) return list;
  const row = mockDb.state.connections.find((c) => c.id === connectionId);
  if (row === undefined) return [];
  // A connection made in the mock lists its provider's boards: the managed-webhook fixtures' and Jira's.
  if (managedProviderFixtures.some((p) => p.id === row.provider)) return setupBoards.managed;
  return row.provider === 'jira' ? setupBoards.jira : [];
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

/** The shapes the project's Connections page and its Repository and board sections draw. */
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
  | 'webhook-trello'
  | 'managed-board'
  | 'managed-board-webhook-mode'
  | 'managed-board-no-board'
  | 'managed-board-needs-reconnect'
  | 'gitlab-bot'
  | 'gitlab-webhook-saved'
  | 'jira-webhook'
  | 'jira-webhook-saved';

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
  gitlabBotWorking,
} = projectConnectionItems;

/** A working Jira connection on the board whose webhook is set up by hand: it has no secret yet, then a saved one. */
const jiraWebhookNew = {
  ...jiraBoardOnly,
  webhook: { available: true, configured: false, configuredAt: null },
} satisfies ProjectConnectionItemDto;
const jiraWebhookSaved = {
  ...jiraWebhookNew,
  webhook: { available: true, configured: true, configuredAt: '2026-12-10T09:00:00.000Z' },
} satisfies ProjectConnectionItemDto;

/** The same GitLab bot connection once its signing token is saved. */
const gitlabBotWebhookSaved = {
  ...gitlabBotWorking,
  webhook: { available: true, configured: true, configuredAt: '2026-12-10T09:00:00.000Z' },
} satisfies ProjectConnectionItemDto;

/**
 * A working connection of the Trello-like managed provider, used by the board. `managedTrelloNoOwnKey` is the same
 * connection saved before it had a key of its own: it reads Needs reconnect.
 */
const managedTrello = {
  ...jiraBoardOnly,
  id: 'c0000000-0000-4000-8000-000000000998',
  provider: 'trello-managed',
  accountName: 'Harbor Labs',
  method: { id: 'api-key', label: 'API key, secret and token', runsRefused: false },
  actingAs: null,
  webhook: { available: true, configured: false, configuredAt: null },
  displayValues: [],
  usedBy: { code: false, board: true },
} satisfies ProjectConnectionItemDto;
const managedTrelloNoOwnKey = { ...managedTrello, health: 'needs_reconnect' } satisfies ProjectConnectionItemDto;

/** A Trello connection that no side uses: its webhook dialog shows the API steps and no secret field. */
const trelloNotUsed = {
  ...jiraBoardOnly,
  id: 'c0000000-0000-4000-8000-000000000999',
  provider: 'trello',
  accountName: 'Harbor Labs',
  method: { id: 'api-key', label: 'API key and token', runsRefused: false },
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
  'managed-board': { connections: [managedTrello], board: [managedTrello, MANAGED_BOARD] },
  'managed-board-webhook-mode': { connections: [managedTrello], board: [managedTrello, MANAGED_BOARD] },
  'managed-board-no-board': { connections: [managedTrello] },
  'managed-board-needs-reconnect': {
    connections: [managedTrelloNoOwnKey],
    board: [managedTrelloNoOwnKey, MANAGED_BOARD],
  },
  'gitlab-bot': {
    connections: [gitlabBotWorking],
    code: [gitlabBotWorking, 'harbor-labs/invoicer-api'],
    board: [gitlabBotWorking, 'harbor-labs/invoicer-api'],
  },
  'gitlab-webhook-saved': {
    connections: [gitlabBotWebhookSaved],
    code: [gitlabBotWebhookSaved, 'harbor-labs/invoicer-api'],
    board: [gitlabBotWebhookSaved, 'harbor-labs/invoicer-api'],
  },
  'jira-webhook': { connections: [jiraWebhookNew], board: [jiraWebhookNew, 'ACME'] },
  'jira-webhook-saved': { connections: [jiraWebhookSaved], board: [jiraWebhookSaved, 'ACME'] },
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
  if (name === 'gitlab-bot' || name === 'gitlab-webhook-saved') {
    // Both sides start on Polling; the webhook is set up by hand, so it is not ready until a signing token is saved.
    Object.assign(project, { triggerMode: 'polling', codeTriggerMode: 'polling' });
    webhookMock.notConfigured = true;
  }
  if (name === 'jira-webhook' || name === 'jira-webhook-saved') {
    // The board is on Polling until a secret is saved; with one saved it is on Webhook (set up by hand).
    Object.assign(project, { triggerMode: name === 'jira-webhook-saved' ? 'webhook' : 'polling' });
    webhookMock.notConfigured = true;
  }
  if (name.startsWith('managed-board')) {
    // The managed provider fixtures join the catalog; the status, create, remove and connect answers come from the
    // scenario a spec stored under MANAGED_WEBHOOK_SCENARIO_KEY (defaults: no webhook, everything accepted).
    const stored = managedWebhookMock.enabled ? managedWebhookMock.scenario : parseManagedWebhookScenario(null);
    applyManagedWebhookScenario(stored);
    // Webhook is ready only while the provider has the board's webhook; the board starts on Polling unless named.
    webhookMock.notConfigured = true;
    Object.assign(project, { triggerMode: name === 'managed-board-webhook-mode' ? 'webhook' : 'polling' });
    if (stored.status === 'active' || stored.status === 'active-and-old-board' || stored.status === 'gone') {
      const row = rows[0];
      if (row) row.webhook = { ...row.webhook, configured: true, configuredAt: new Date().toISOString() };
    }
  }
}

import type {
  ConnectFieldDto,
  ConnectFormRequest,
  ConnectionDto,
  ProviderDto,
  ReconnectRequest,
  ReconnectResponse,
} from '@agentdesk/contracts';
import type { RequestHandler } from 'msw';
import { z } from 'zod';
import { boardFixtures, setupConnections, setupRepoFixtures } from '../dto/boards';
import { connectionShowcase } from '../dto/connections';
import { ids } from '../dto/ids';
import { providerFixtures } from '../dto/providers';
import { mockDb, type ConnectionRow } from './db';
import { Problem, invalid, jsonResponse, notFound, routeHandler } from './http';

// The providers and connections the mock API serves behind `GET /api/providers`, `POST /api/connections/:provider` and
// `POST /api/connections/:connectionId/reconnect`: the catalog is the fixtures, a form connect checks the declared
// fields like the plugin does (and never keeps the secret), and a reconnect makes the connection work again.

/**
 * Switches of the mock webhook behaviour (trigger mode per side): a Webhook save refused once with a side pointer, a
 * Webhook side that reads pending for the next N refetches, and a saved Webhook with no hook. Set by the shell scenarios.
 */
export const webhookMock = { saveFailsOnce: false, pendingReads: 0, missingHook: false };

export function resetWebhookMock(): void {
  webhookMock.saveFailsOnce = false;
  webhookMock.pendingReads = 0;
  webhookMock.missingHook = false;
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
export function connectWithForm(orgId: string, providerId: string, body: ConnectFormRequest): ConnectionDto {
  const provider = providerOf(providerId);
  if (!provider) throw invalid('/provider', `Unknown provider ${providerId}.`);
  const method = checkedForm(provider, body);
  const row: ConnectionRow = {
    id: mockDb.nextId(),
    orgId,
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
    webhook: { delivery: 'none', available: false, reason: null },
    displayValues: [],
  };
  mockDb.state.connections.push(row);
  return row;
}

/** `POST /api/connections/:connectionId/reconnect`: a redirect to the provider, or the connection working again. */
export function reconnectConnection(orgId: string, connectionId: string, body: ReconnectRequest): ReconnectResponse {
  const row = mockDb.state.connections.find((c) => c.id === connectionId && c.orgId === orgId);
  if (!row) throw notFound('Connection');
  const provider = providerOf(row.provider);
  if (!provider) throw invalid('/connectionId', `${row.provider} is not installed on this deployment.`);
  const method = provider.connect.find((m) => m.id === (body.method ?? row.method?.id));
  if (!method) throw invalid('/method', `${provider.displayName} has no such way to connect.`);
  if (method.kind === 'redirect' && row.method === null && body.method !== undefined) {
    // Mirrors the API's legacy repair rule (it skips the plugin confirmation): a connection saved before the
    // provider-plugin change gets its method and its webhooks; its health stays as it is.
    row.method = { id: method.id, label: method.label };
    row.webhook = { delivery: 'app_level', available: true, reason: null };
    return { kind: 'connected', connection: row };
  }
  if (method.kind === 'redirect') return { kind: 'redirect', url: `https://${provider.id}.invalid/reconnect` };
  checkedForm(provider, { method: method.id, fields: body.fields ?? {} });
  row.health = 'working';
  return { kind: 'connected', connection: row };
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
        webhook: { delivery: 'none', available: false, reason: null },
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

const boardParams = z.object({ connectionId: z.string() });

/** What the boards of each setup connection list, and for `board-webhook-only` a Jira that offers webhook only. */
export function boardSetupOverrides(name: BoardSetupScenario): RequestHandler[] {
  const handlers = [
    routeHandler('connections.boards', async (_request, params) => {
      const { connectionId } = boardParams.parse(params);
      return jsonResponse(boardFixtures[connectionId] ?? []);
    }),
  ];
  if (name === 'board-webhook-only') {
    const served = providerFixtures.map((p) => (p.id === 'jira' ? { ...p, intake: ['webhook' as const] } : p));
    handlers.push(routeHandler('providers.list', async () => jsonResponse(served)));
  }
  return handlers;
}

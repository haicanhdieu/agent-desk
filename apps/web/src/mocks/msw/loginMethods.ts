import type { HttpHandler } from 'msw';
import { z } from 'zod';
import {
  slicePage,
  type CreateLoginMethodRequest,
  LoginMethodDto,
  type LoginPluginDto,
  type Page,
  type PageQuery,
  type SignInMethodsDto,
  type UpdateLoginMethodRequest,
} from '@agentdesk/contracts';
import { loginMethodDtos, loginPluginDtos } from '../dto/loginMethods';
import { mockDb } from './db';
import { Problem, conflict, notFound, problemResponse, routeHandler } from './http';

// The login methods mock: the platform admin's Login methods routes, the public first-run setup routes and the sign-in
// methods answer, over one in-memory list. A spec picks a scenario through sessionStorage (`LOGIN_SCENARIO_KEY`);
// without one the list holds the fixtures and `auth.methods` keeps answering from the profile scenarios.

export const LOGIN_SCENARIO_KEY = 'agentdesk.mock.loginMethods';

/** The one-time setup code the first-run routes accept in the `x-setup-code` header (not a real secret). */
export const MOCK_SETUP_CODE = 'test-setup-code-not-real';

export const LOGIN_SCENARIOS = ['none', 'one', 'several', 'error', 'forbidden', 'first-run'] as const;
export type LoginScenario = (typeof LOGIN_SCENARIOS)[number];

export function parseLoginScenario(raw: string | null): LoginScenario | undefined {
  return LOGIN_SCENARIOS.find((s) => s === raw);
}

let methods: LoginMethodDto[] = structuredClone(loginMethodDtos);
/** True once a scenario ran: `auth.methods` then answers from the login methods list. */
let driven = false;
mockDb.onReset(() => {
  methods = structuredClone(loginMethodDtos);
  driven = false;
});

/** The third enabled method of the `several` scenario: the GitHub row's shape with its own id, slug and name. */
const companyGitLab = (): LoginMethodDto => ({
  ...structuredClone(loginMethodDtos[0]),
  id: 'd1000000-0000-4000-8000-000000000004',
  pluginId: 'gitlab',
  slug: 'gitlab',
  name: 'Company GitLab',
  callbackUrl: loginMethodDtos[0].callbackUrl.replace(/\/github$/, '/gitlab'),
  updatedAt: '2026-12-12T09:00:00.000Z',
});

const seeds: Record<LoginScenario, () => LoginMethodDto[]> = {
  /** Rows exist but none is enabled: no sign-in button and no setup entry. */
  none: () => structuredClone(loginMethodDtos).map((m) => ({ ...m, enabled: false })),
  one: () => structuredClone(loginMethodDtos.slice(0, 1)),
  /** Three enabled methods and one disabled (GitHub, Acme SSO and Company GitLab on, Google Workspace off). */
  several: () => [...structuredClone(loginMethodDtos), companyGitLab()],
  error: () => structuredClone(loginMethodDtos),
  forbidden: () => structuredClone(loginMethodDtos),
  /** No row exists: the sign-in page offers first-run setup. */
  'first-run': () => [],
};

export function applyLoginScenario(name: LoginScenario): void {
  methods = (name === 'first-run' ? savedSetupRows() : undefined) ?? seeds[name]();
  driven = true;
}

/** Where first-run setup keeps the method it created, so a reload of the page (the app mounted afresh) still finds it. */
const SETUP_ROWS_KEY = 'agentdesk.mock.loginMethods.setupRows';

function savedSetupRows(): LoginMethodDto[] | undefined {
  try {
    const raw = sessionStorage.getItem(SETUP_ROWS_KEY);
    if (raw === null) return undefined;
    const parsed = z.array(LoginMethodDto).safeParse(JSON.parse(raw));
    return parsed.success && parsed.data.length > 0 ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function saveSetupRows(): void {
  try {
    sessionStorage.setItem(SETUP_ROWS_KEY, JSON.stringify(methods));
  } catch {
    // No storage: the created method lives until the next reload only.
  }
}

/** `GET /api/auth-methods` while a scenario drives the list; undefined otherwise. */
export function loginSignInMethods(): SignInMethodsDto | undefined {
  if (!driven) return undefined;
  return {
    setupRequired: methods.length === 0,
    methods: methods
      .filter((m) => m.enabled)
      .map((m) => ({ id: m.slug, name: m.name, pluginId: m.pluginId, logo: m.pluginId })),
  };
}

const problem = (status: number, title: string, type: string): Problem => new Problem({ status, title, type });

const noOtherEnabled = (id: string): boolean => !methods.some((m) => m.id !== id && m.enabled);

const lastEnabled = (verb: 'disable' | 'remove', name: string): Problem =>
  new Problem({
    status: 409,
    title: `Could not ${verb} ${name}`,
    type: 'conflict',
    detail: 'It is the last enabled method. Enable another one first.',
  });

const nameTaken = (name: string, exceptId?: string): boolean =>
  methods.some((m) => m.id !== exceptId && m.name.toLowerCase() === name.toLowerCase());

function pluginOf(id: string): LoginPluginDto {
  const plugin = loginPluginDtos.find((p) => p.id === id);
  if (!plugin) {
    throw new Problem({
      status: 422,
      title: 'Validation failed',
      type: 'validation',
      errors: [{ pointer: '/pluginId', detail: 'Choose one of the available login plugins.' }],
    });
  }
  return plugin;
}

const isUrl = (value: string): boolean => {
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
};

/** The field errors of a create: every required field of the plugin has a value, a URL field holds a URL. */
function checkFields(plugin: LoginPluginDto, body: CreateLoginMethodRequest): void {
  const errors: { pointer: string; detail: string }[] = [];
  for (const field of plugin.fields) {
    const secret = field.type === 'secret';
    const value = (secret ? body.secrets : body.config)[field.key]?.trim() ?? '';
    const pointer = `/${secret ? 'secrets' : 'config'}/${field.key}`;
    if (value === '') {
      if (!field.optional) errors.push({ pointer, detail: `${field.label} is required.` });
    } else if (field.type === 'url' && !isUrl(value)) {
      errors.push({ pointer, detail: `${field.label} must be a web address.` });
    } else if (field.key === 'issuer' && !value.startsWith('https://')) {
      errors.push({ pointer, detail: `${field.label} must start with https://.` });
    }
  }
  if (body.slug !== plugin.id && !body.slug.startsWith(`${plugin.id}-`)) {
    errors.push({ pointer: '/slug', detail: `The slug must be "${plugin.id}" or start with "${plugin.id}-".` });
  }
  if (errors.length > 0) throw new Problem({ status: 422, title: 'Validation failed', type: 'validation', errors });
}

const secretKeys = (secrets: Record<string, string>): string[] =>
  Object.entries(secrets)
    .filter(([, v]) => v.trim() !== '')
    .map(([k]) => k);

function createMethod(body: CreateLoginMethodRequest, updatedBy: string | null): LoginMethodDto {
  const plugin = pluginOf(body.pluginId);
  checkFields(plugin, body);
  if (methods.some((m) => m.slug === body.slug)) {
    throw conflict('Slug already in use', [{ pointer: '/slug', detail: 'Another login method uses this slug.' }]);
  }
  if (nameTaken(body.name)) {
    throw conflict('Name already in use', [{ pointer: '/name', detail: 'Another login method has this name.' }]);
  }
  const row: LoginMethodDto = {
    id: mockDb.nextId(),
    pluginId: plugin.id,
    slug: body.slug,
    name: body.name,
    enabled: true,
    config: Object.fromEntries(Object.entries(body.config).filter(([, v]) => v.trim() !== '')),
    secretsSet: secretKeys(body.secrets),
    callbackUrl: plugin.callbackUrl.replace('{slug}', body.slug),
    updatedAt: new Date().toISOString(),
    updatedBy,
  };
  methods = [...methods, row];
  return row;
}

export function listLoginPlugins(): LoginPluginDto[] {
  return structuredClone(loginPluginDtos);
}

export function listLoginMethods(q: PageQuery): Page<LoginMethodDto> {
  return slicePage(methods, q);
}

export function createLoginMethod(body: CreateLoginMethodRequest): LoginMethodDto {
  return createMethod(body, mockDb.currentUser()?.email ?? null);
}

export function updateLoginMethod(id: string, body: UpdateLoginMethodRequest): LoginMethodDto {
  const target = methods.find((m) => m.id === id);
  if (!target) throw notFound('Login method');
  if (body.name !== undefined && nameTaken(body.name, id)) {
    throw conflict('Name already in use', [{ pointer: '/name', detail: 'Another login method has this name.' }]);
  }
  if (body.enabled === false && target.enabled && noOtherEnabled(id)) throw lastEnabled('disable', target.name);
  const next: LoginMethodDto = {
    ...target,
    name: body.name ?? target.name,
    enabled: body.enabled ?? target.enabled,
    config: { ...target.config, ...body.config },
    secretsSet: [...new Set([...target.secretsSet, ...secretKeys(body.secrets ?? {})])],
    updatedAt: new Date().toISOString(),
    updatedBy: mockDb.currentUser()?.email ?? target.updatedBy,
  };
  methods = methods.map((m) => (m.id === id ? next : m));
  return next;
}

export function removeLoginMethod(id: string): null {
  const target = methods.find((m) => m.id === id);
  if (!target) throw notFound('Login method');
  if (target.enabled && noOtherEnabled(id)) throw lastEnabled('remove', target.name);
  methods = methods.filter((m) => m.id !== id);
  return null;
}

/** First-run setup is closed once any row exists (404); otherwise the header must carry the code (403). */
function openSetup(request: Request): void {
  if (methods.length > 0) throw problem(404, 'Setup is closed.', 'not-found');
  if (request.headers.get('x-setup-code') !== MOCK_SETUP_CODE) throw problem(403, 'Forbidden', 'forbidden');
}

export function setupLoginPlugins(request: Request): LoginPluginDto[] {
  openSetup(request);
  return listLoginPlugins();
}

export function setupCreateLoginMethod(request: Request, body: CreateLoginMethodRequest): LoginMethodDto {
  openSetup(request);
  const row = createMethod(body, null);
  saveSetupRows();
  return row;
}

/** The handler overrides a scenario adds: `error` answers 500 and `forbidden` answers 403 on the admin and sign-in reads. */
export function loginOverrides(name: LoginScenario): HttpHandler[] {
  if (name === 'error') {
    return (['platformLoginMethods.list', 'platformLoginPlugins.list', 'auth.methods'] as const).map((key) =>
      routeHandler(key, async () => problemResponse({ status: 500, title: 'Internal server error', type: 'internal' })),
    );
  }
  if (name === 'forbidden') {
    return (
      [
        'platformLoginMethods.list',
        'platformLoginPlugins.list',
        'platformLoginMethods.create',
        'platformLoginMethods.update',
        'platformLoginMethods.remove',
      ] as const
    ).map((key) =>
      routeHandler(key, async () => problemResponse({ status: 403, title: 'Forbidden', type: 'forbidden' })),
    );
  }
  return [];
}

import type { HttpHandler } from 'msw';
import type { AvailablePluginsDto, PluginSettingDto } from '@agentdesk/contracts';
import { ids } from '../dto/ids';
import { agentPluginDtos, orgPluginDtos, platformPluginDtos } from '../dto/plugins';
import { listProviders } from './connections';
import { mockDb } from './db';
import { notFound, problemResponse, routeHandler } from './http';

// The plugin management mock: the platform and organization switches and the plugins a project or the wizard can pick
// from, over one in-memory store. A reset puts the seeded state back (the fixtures of the Plugins stories).

export const PLUGINS_SCENARIOS = ['mixed', 'empty', 'error', 'patch-fails', 'patch-slow'] as const;
export type PluginsScenario = (typeof PLUGINS_SCENARIOS)[number];

/** sessionStorage key a mocked e2e spec seeds before the first load to pick a scenario. */
export const PLUGINS_SCENARIO_KEY = 'agentdesk.mock.plugins';

export function parsePluginsScenario(raw: string | null): PluginsScenario | undefined {
  return PLUGINS_SCENARIOS.find((s) => s === raw);
}

/** The request id of the failure `patch-fails` answers with, so a spec can read it on the page. */
export const PLUGINS_PATCH_FAILS_REQUEST_ID = 'req-plugins-patch';
/** How long `patch-slow` holds a write back. */
export const PLUGINS_PATCH_SLOW_MS = 1_200;

/** Organization switches by org id: the plugin id and whether the org turned it on (false) or back on (true). */
type OrgSwitches = Map<string, boolean>;

// The default: with no setting anywhere every plugin is on (the product default), so the pickers list them all.
const seedPlatform = (): PluginSettingDto[] =>
  platformPluginDtos.map((p) => ({ ...structuredClone(p), enabled: true, explicit: false }));
const seedOrgs = (): Map<string, OrgSwitches> => new Map();

// The `mixed` scenario: the story fixture, with Codex off at the platform and OpenCode and Jira off by the org.
const mixedPlatform = (): PluginSettingDto[] => structuredClone(platformPluginDtos);
const mixedOrgs = (): Map<string, OrgSwitches> =>
  new Map([[ids.org.alice, new Map(orgPluginDtos.filter((r) => r.explicit).map((r) => [r.id, r.enabled]))]]);

let platform = seedPlatform();
let orgs = seedOrgs();
let patchDelayMs = 0;
mockDb.onReset(() => {
  platform = seedPlatform();
  orgs = seedOrgs();
  patchDelayMs = 0;
});

const wait = (ms: number): Promise<void> => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

/** The platform's answer: every installed plugin with its state. */
export function listPlatformPlugins(): PluginSettingDto[] {
  return structuredClone(platform);
}

export async function updatePlatformPlugin(pluginId: string, enabled: boolean): Promise<PluginSettingDto> {
  await wait(patchDelayMs);
  const row = platform.find((p) => p.id === pluginId);
  if (!row) throw notFound('Plugin');
  row.enabled = enabled;
  row.explicit = true;
  return structuredClone(row);
}

/** What the org sees: only the plugins the platform allows, each on unless this org turned it off. */
function orgRows(orgId: string): PluginSettingDto[] {
  const switches = orgs.get(orgId);
  return platform
    .filter((p) => p.enabled)
    .map((p) => ({ ...p, enabled: switches?.get(p.id) ?? true, explicit: switches?.has(p.id) ?? false }));
}

export function listOrgPlugins(orgId: string): PluginSettingDto[] {
  return orgRows(orgId);
}

export async function updateOrgPlugin(orgId: string, pluginId: string, enabled: boolean): Promise<PluginSettingDto> {
  await wait(patchDelayMs);
  if (!orgRows(orgId).some((p) => p.id === pluginId)) throw notFound('Plugin');
  const switches = orgs.get(orgId) ?? new Map<string, boolean>();
  switches.set(pluginId, enabled);
  orgs.set(orgId, switches);
  const row = orgRows(orgId).find((p) => p.id === pluginId);
  if (!row) throw notFound('Plugin');
  return row;
}

/**
 * A connector the plugin settings fixture lists follows its switches; one it does not list (Trello, the managed and the
 * managed providers) is installed with no setting anywhere, so it is on, unless the platform has no plugins at all. The
 * fake test providers are never offered.
 */
function installedConnectorOn(id: string, has: (kind: PluginSettingDto['kind'], id: string) => boolean): boolean {
  if (platform.length === 0 || id.startsWith('fake')) return false;
  const listed = platform.some((p) => p.kind === 'connector' && p.id === id);
  return listed ? has('connector', id) : true;
}

/** The effective set an organization's projects and the project wizard pick from: on at both levels. */
export function availablePlugins(orgId: string): AvailablePluginsDto {
  const on = orgRows(orgId).filter((p) => p.enabled);
  const has = (kind: 'agent' | 'connector', id: string): boolean =>
    on.some((p) => p.id === id && (kind === 'agent' ? p.kinds.includes('agent') : !p.kinds.includes('agent')));
  return structuredClone({
    agents: agentPluginDtos.filter((a) => has('agent', a.id)),
    connectors: listProviders().filter((c) => installedConnectorOn(c.id, has)),
  });
}

export function applyPluginsScenario(name: PluginsScenario): void {
  // The Plugins page scenarios (the write ones too) read the mixed fixture; the default seed has every plugin on.
  if (name === 'mixed' || name === 'patch-fails' || name === 'patch-slow') {
    platform = mixedPlatform();
    orgs = mixedOrgs();
  }
  if (name === 'empty') platform = [];
  if (name === 'patch-slow') patchDelayMs = PLUGINS_PATCH_SLOW_MS;
}

const LIST_ROUTES = ['platformPlugins.list', 'orgPlugins.list', 'orgPlugins.available', 'projectPlugins.list'] as const;
const WRITE_ROUTES = ['platformPlugins.update', 'orgPlugins.update'] as const;

/** The handler overrides a scenario adds: `error` fails every read with 500, `patch-fails` fails every write with 500. */
export function pluginsOverrides(name: PluginsScenario): HttpHandler[] {
  if (name === 'error') {
    return LIST_ROUTES.map((key) =>
      routeHandler(key, async () => problemResponse({ status: 500, title: 'Internal server error', type: 'internal' })),
    );
  }
  if (name === 'patch-fails') {
    return WRITE_ROUTES.map((key) =>
      routeHandler(key, async () =>
        problemResponse({
          status: 500,
          title: 'Internal server error',
          type: 'internal',
          requestId: PLUGINS_PATCH_FAILS_REQUEST_ID,
        }),
      ),
    );
  }
  return [];
}

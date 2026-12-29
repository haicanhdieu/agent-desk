import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { orgPluginSettings, platformPluginSettings, withOrg, type Db } from '@agentdesk/db';
import type { AgentPluginDto, AvailablePluginsDto, OrgPluginSettingDto, PluginSettingDto } from '@agentdesk/contracts';
import {
  effectiveAvailability,
  fillGuide,
  refusesUnverifiedSignIn,
  toProviderDto,
  type AgentRegistry,
  type PluginAvailability,
  type ProviderRegistry,
} from '@agentdesk/core';
import { writeAuditEntry } from '../audit/audit-entry';
import { writePlatformAuditEntry } from '../audit/platform-audit-entry';
import { CONFIG, type Config } from '../config/config.module';
import { DB } from '../db/db.module';
import { PROVIDER_REGISTRY } from '../providers/plugin-host.module';

export const AGENT_REGISTRY = Symbol('AGENT_REGISTRY');
import { PLUGIN_AVAILABILITY } from './plugin-availability.token';

export { PLUGIN_AVAILABILITY };

/**
 * One installed plugin as the settings pages list it: an agent, or a connector. `id` is the short plugin id the routes
 * use (`claude`, `github`); `capabilityIds` are the ids core availability stores settings under (`claude-agent`, or
 * `github-code` and `github-board`).
 */
interface Installed {
  id: string;
  kinds: PluginSettingDto['kinds'];
  displayName: string;
  logo: string;
  capabilityIds: string[];
}

const NOT_FOUND = 'Plugin not found';

/** The capability plugin id of an agent: the SDK's `agentPluginId` rule (the api does not depend on the SDK). */
const agentPluginId = (manifest: { id: string }): string => `${manifest.id}-agent`;

/** The DTO fields of an installed plugin (the capability ids stay inside the service). */
const toRow = ({ id, kinds, displayName, logo }: Installed) => ({ id, kinds, displayName, logo });

/**
 * The plugin switches: what is installed (`PROVIDER_PLUGINS`), the platform and org settings on top of it, and the
 * effective list a project may pick from. A plugin id is an agent's `<id>-agent` or a connector's `<id>-code` or
 * `<id>-board`; login plugins are not listed. Availability itself is `PluginAvailability` (core).
 */
@Injectable()
export class PluginsService {
  constructor(
    @Inject(PROVIDER_REGISTRY) private readonly providers: ProviderRegistry,
    @Inject(AGENT_REGISTRY) private readonly agents: AgentRegistry,
    @Inject(PLUGIN_AVAILABILITY) private readonly availability: PluginAvailability,
    @Inject(CONFIG)
    private readonly config: Pick<
      Config,
      'PLUGINS_DEFAULT_ENABLED' | 'PUBLIC_ORIGIN' | 'NODE_ENV' | 'RUN_CREDENTIAL_BROKER' | 'RUN_ALLOW_UNVERIFIED_SIGNIN'
    >,
    @Inject(DB) private readonly db: Db,
  ) {}

  private installed(): Installed[] {
    const agents = this.agents.list().map(({ manifest }): Installed => ({
      id: manifest.id,
      kinds: ['agent'],
      displayName: manifest.displayName,
      logo: manifest.logo,
      capabilityIds: [agentPluginId(manifest)],
    }));
    const connectors = this.providers.list().flatMap(({ manifest, capabilities }): Installed[] => {
      const capabilityIds = [
        ...(capabilities.code ? [`${manifest.id}-code`] : []),
        ...(capabilities.board ? [`${manifest.id}-board`] : []),
      ];
      const kinds: Installed['kinds'] = [
        ...(capabilities.code ? (['repo'] as const) : []),
        ...(capabilities.board ? (['board'] as const) : []),
      ];
      return capabilityIds.length === 0
        ? []
        : [{ id: manifest.id, kinds, displayName: manifest.displayName, logo: manifest.id, capabilityIds }];
    });
    return [...agents, ...connectors];
  }

  private find(pluginId: string): Installed {
    const found = this.installed().find((p) => p.id === pluginId);
    if (!found) throw new NotFoundException(NOT_FOUND);
    return found;
  }

  /** The capability ids a plugin's setting is stored under. 404 for a capability id, an uninstalled or an unknown id. */
  capabilityIds(pluginId: string): string[] {
    return this.find(pluginId).capabilityIds;
  }

  private async platformState(): Promise<Map<string, boolean>> {
    return new Map((await this.availability.platformList()).map((r) => [r.pluginId, r.enabled]));
  }

  private async orgState(orgId: string): Promise<Map<string, boolean>> {
    return new Map((await this.availability.orgList(orgId)).map((r) => [r.pluginId, r.enabled]));
  }

  private platformEnabled(state: Map<string, boolean>, p: Installed): boolean {
    return p.capabilityIds.some((id) =>
      effectiveAvailability(state.get(id), undefined, this.config.PLUGINS_DEFAULT_ENABLED),
    );
  }

  /** Whether the platform allows the plugin, so an org may switch it. 404 when the id is not installed. */
  async orgSettable(pluginId: string): Promise<boolean> {
    return this.platformEnabled(await this.platformState(), this.find(pluginId));
  }

  /** Every installed agent and connector plugin with its effective platform state. */
  async platformList(): Promise<PluginSettingDto[]> {
    const state = await this.platformState();
    return this.installed().map((p) => ({
      ...toRow(p),
      enabled: this.platformEnabled(state, p),
      explicit: p.capabilityIds.some((id) => state.has(id)),
    }));
  }

  /**
   * Writes the setting of every capability of the plugin and the typed audit row in one transaction. 404 when the id
   * is not installed. Saving the same value again changes nothing but the audit trail.
   */
  async platformSet(pluginId: string, enabled: boolean, by: string): Promise<PluginSettingDto> {
    const plugin = this.find(pluginId);
    await this.db.orm.transaction(async (tx) => {
      for (const capability of plugin.capabilityIds) {
        await tx
          .insert(platformPluginSettings)
          .values({ pluginId: capability, enabled, updatedBy: by })
          .onConflictDoUpdate({
            target: platformPluginSettings.pluginId,
            set: { enabled, updatedBy: by, updatedAt: new Date() },
          });
      }
      await writePlatformAuditEntry(tx, {
        actorUserId: by,
        action: enabled ? 'plugin.enabled' : 'plugin.disabled',
        targetType: 'plugin',
        targetId: plugin.id,
        payload: { pluginId: plugin.id, kinds: plugin.kinds },
      });
    });
    return { ...toRow(plugin), enabled, explicit: true };
  }

  /** The plugins the platform allows, each with the org's effective state. */
  async orgList(orgId: string): Promise<OrgPluginSettingDto[]> {
    const [platform, org] = await Promise.all([this.platformState(), this.orgState(orgId)]);
    return this.installed()
      .filter((p) => this.platformEnabled(platform, p))
      .map((p) => ({
        ...toRow(p),
        enabled: p.capabilityIds.some((id) => org.get(id) ?? true),
        explicit: p.capabilityIds.some((id) => org.has(id)),
      }));
  }

  /** 404 when the id is not installed or the platform disabled it: nothing is saved. */
  async orgSet(orgId: string, pluginId: string, enabled: boolean, by: string): Promise<OrgPluginSettingDto> {
    const plugin = this.find(pluginId);
    if (!(await this.orgSettable(pluginId))) throw new NotFoundException(NOT_FOUND);
    await withOrg(this.db, orgId, async (tx) => {
      for (const capability of plugin.capabilityIds) {
        await tx
          .insert(orgPluginSettings)
          .values({ orgId, pluginId: capability, enabled, updatedBy: by })
          .onConflictDoUpdate({
            target: [orgPluginSettings.orgId, orgPluginSettings.pluginId],
            set: { enabled, updatedBy: by, updatedAt: new Date() },
          });
      }
      await writeAuditEntry(tx, {
        orgId,
        actorUserId: by,
        action: enabled ? 'plugin.enabled' : 'plugin.disabled',
        targetType: 'plugin',
        targetId: plugin.id,
        payload: { pluginId: plugin.id, kinds: plugin.kinds },
      });
    });
    return { ...toRow(plugin), enabled, explicit: true };
  }

  /** What a project of this org can pick from: enabled at the platform and for the org. */
  async effectiveFor(orgId: string): Promise<AvailablePluginsDto> {
    const [platform, org] = await Promise.all([this.platformState(), this.orgState(orgId)]);
    const on = (id: string): boolean =>
      effectiveAvailability(platform.get(id), org.get(id), this.config.PLUGINS_DEFAULT_ENABLED);
    const connectors = this.providers
      .list()
      .map((p) => ({
        ...p,
        capabilities: {
          ...p.capabilities,
          code: p.capabilities.code && on(`${p.manifest.id}-code`),
          board: p.capabilities.board && on(`${p.manifest.id}-board`),
        },
      }))
      .filter((p) => p.capabilities.code || p.capabilities.board)
      .map((p) => toProviderDto(p, { publicOrigin: this.config.PUBLIC_ORIGIN }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
    const fill = (guide: string): string => fillGuide(guide, this.config.PUBLIC_ORIGIN);
    const agents = this.agents
      .list()
      .filter(({ manifest }) => on(agentPluginId(manifest)))
      .map(({ manifest }): AgentPluginDto => ({
        id: manifest.id,
        displayName: manifest.displayName,
        logo: manifest.logo,
        capabilities: {
          ...manifest.capabilities,
          credentialTypes: manifest.capabilities.credentialTypes.map((t) => ({
            ...t,
            ...(t.guide ? { guide: fill(t.guide) } : {}),
            // The worker refuses the same runs (ADR 0107): this only says so before one starts.
            runsRefused: refusesUnverifiedSignIn(this.config) && t.signInFile === true && t.brokerVerified !== true,
          })),
          ...(manifest.capabilities.noCredentialGuide
            ? { noCredentialGuide: fill(manifest.capabilities.noCredentialGuide) }
            : {}),
        },
        skillFolder: manifest.skillFolder,
        reservedEnvPrefixes: manifest.reservedEnvPrefixes,
        ...(manifest.terminal ? { terminal: manifest.terminal } : {}),
        ...(manifest.transcript ? { transcript: manifest.transcript } : {}),
        ...(manifest.agentPlugins ? { agentPlugins: manifest.agentPlugins } : {}),
      }));
    return { connectors, agents };
  }
}

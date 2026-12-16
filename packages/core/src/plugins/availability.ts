import { eq } from 'drizzle-orm';
import { orgPluginSettings, platformPluginSettings, withOrg, type Db } from '@agentdesk/db';

export interface PlatformSetting {
  pluginId: string;
  enabled: boolean;
  updatedAt: Date;
  updatedBy: string | null;
}

export interface OrgSetting extends PlatformSetting {
  orgId: string;
}

/**
 * effective = (platform row ?? env default) AND (org row ?? true). The env default never applies at the org level. An
 * org row is kept while the platform disables the plugin and is honoured again when the platform re-enables it.
 */
export function effectiveAvailability(
  platform: boolean | undefined,
  org: boolean | undefined,
  envDefault: boolean,
): boolean {
  return (platform ?? envDefault) && (org ?? true);
}

export interface PluginAvailability {
  isEnabled(orgId: string, pluginId: string): Promise<boolean>;
  platformList(): Promise<PlatformSetting[]>;
  orgList(orgId: string): Promise<OrgSetting[]>;
  setPlatform(pluginId: string, enabled: boolean, by: string): Promise<void>;
  setOrg(orgId: string, pluginId: string, enabled: boolean, by: string): Promise<void>;
}

/** Reads both tables on every call (no cache). The platform table has no org; the org table is read under `withOrg`. */
export function createPluginAvailability(db: Db, config: { PLUGINS_DEFAULT_ENABLED: boolean }): PluginAvailability {
  const platformList = async (): Promise<PlatformSetting[]> =>
    db.orm
      .select({
        pluginId: platformPluginSettings.pluginId,
        enabled: platformPluginSettings.enabled,
        updatedAt: platformPluginSettings.updatedAt,
        updatedBy: platformPluginSettings.updatedBy,
      })
      .from(platformPluginSettings)
      .orderBy(platformPluginSettings.pluginId);

  const orgList = async (orgId: string): Promise<OrgSetting[]> =>
    withOrg(db, orgId, (tx) =>
      tx
        .select({
          orgId: orgPluginSettings.orgId,
          pluginId: orgPluginSettings.pluginId,
          enabled: orgPluginSettings.enabled,
          updatedAt: orgPluginSettings.updatedAt,
          updatedBy: orgPluginSettings.updatedBy,
        })
        .from(orgPluginSettings)
        .where(eq(orgPluginSettings.orgId, orgId))
        .orderBy(orgPluginSettings.pluginId),
    );

  return {
    platformList,
    orgList,
    async isEnabled(orgId, pluginId) {
      const [platform] = await db.orm
        .select({ enabled: platformPluginSettings.enabled })
        .from(platformPluginSettings)
        .where(eq(platformPluginSettings.pluginId, pluginId))
        .limit(1);
      const org = (await orgList(orgId)).find((r) => r.pluginId === pluginId);
      return effectiveAvailability(platform?.enabled, org?.enabled, config.PLUGINS_DEFAULT_ENABLED);
    },
    async setPlatform(pluginId, enabled, by) {
      await db.orm
        .insert(platformPluginSettings)
        .values({ pluginId, enabled, updatedBy: by })
        .onConflictDoUpdate({
          target: platformPluginSettings.pluginId,
          set: { enabled, updatedBy: by, updatedAt: new Date() },
        });
    },
    async setOrg(orgId, pluginId, enabled, by) {
      await withOrg(db, orgId, async (tx) => {
        await tx
          .insert(orgPluginSettings)
          .values({ orgId, pluginId, enabled, updatedBy: by })
          .onConflictDoUpdate({
            target: [orgPluginSettings.orgId, orgPluginSettings.pluginId],
            set: { enabled, updatedBy: by, updatedAt: new Date() },
          });
      });
    },
  };
}

/** In-memory `PluginAvailability` with the same rule, for tests of other packages. */
export class FakePluginAvailability implements PluginAvailability {
  private readonly envDefault: boolean;
  private readonly platform = new Map<string, PlatformSetting>();
  private readonly org = new Map<string, OrgSetting>();

  constructor(opts: { envDefault?: boolean } = {}) {
    this.envDefault = opts.envDefault ?? true;
  }

  async isEnabled(orgId: string, pluginId: string): Promise<boolean> {
    return effectiveAvailability(
      this.platform.get(pluginId)?.enabled,
      this.org.get(`${orgId}/${pluginId}`)?.enabled,
      this.envDefault,
    );
  }

  async platformList(): Promise<PlatformSetting[]> {
    return [...this.platform.values()].sort((a, b) => a.pluginId.localeCompare(b.pluginId));
  }

  async orgList(orgId: string): Promise<OrgSetting[]> {
    return [...this.org.values()].filter((r) => r.orgId === orgId).sort((a, b) => a.pluginId.localeCompare(b.pluginId));
  }

  async setPlatform(pluginId: string, enabled: boolean, by: string): Promise<void> {
    this.platform.set(pluginId, { pluginId, enabled, updatedAt: new Date(), updatedBy: by });
  }

  async setOrg(orgId: string, pluginId: string, enabled: boolean, by: string): Promise<void> {
    this.org.set(`${orgId}/${pluginId}`, { orgId, pluginId, enabled, updatedAt: new Date(), updatedBy: by });
  }
}

import { Inject, Injectable, Logger } from '@nestjs/common';
import type { AgentPluginsEntry, AgentPluginsStatus, PlannedPlugin, PluginsDto } from '@agentdesk/contracts';
import { agentConfigFiles, agentPluginStores, selectPlugins, type AgentRegistry } from '@agentdesk/core';
import type { OrgContext } from '../auth/org-context';
import { AGENT_REGISTRY } from '../plugins/plugins.module';
import { SkillsService } from '../skills/skills.service';

const errorName = (err: unknown): string => (err instanceof Error ? err.name : 'unknown');

/** A repo file at the default branch; `text` is null when the file is missing or the read failed. */
interface RepoFile {
  failed: boolean;
  text: string | null;
}

/** The plugins a settings file enables, as the response lists them. */
const planned = (text: string | null): PlannedPlugin[] =>
  selectPlugins(text).install.map(({ plugin, store }) => ({
    id: `${plugin}@${store}`,
    name: plugin,
    store,
    state: 'will_install',
  }));

@Injectable()
export class PluginsService {
  private readonly log = new Logger(PluginsService.name);

  constructor(
    @Inject(SkillsService) private readonly skills: SkillsService,
    @Inject(AGENT_REGISTRY) private readonly registry: AgentRegistry,
  ) {}

  /**
   * What the runner will do with the plugins the repo enables. The route needs `setup:read` on the project (the lookup
   * is RLS-scoped, so another org's project is a 404). Repo file text is untrusted: it is parsed as JSON by
   * `selectPlugins` and never logged, interpolated or returned.
   *
   * `agents` has one entry per agent kind configured in the project, from the config files its manifest declares. An
   * agent whose manifest names no settings file has no preview: the API does not read its config format, and another
   * agent's file says nothing about its runs. The top-level fields describe the default agent only.
   *
   * A missing file and unparseable JSON both give an empty list with no error (the runner ignores both the same way).
   * A provider failure marks what it touches unreadable and still gives a 200, so the tab renders; it is logged by
   * error name only because messages can quote repo text.
   */
  async get(org: OrgContext, projectId: string): Promise<PluginsDto> {
    const { host, project, defaultProvider, agents } = await this.skills.codeHostFor(org, projectId);
    const manifests = this.registry.list().map((p) => p.manifest);
    const stores = agentPluginStores(manifests);
    const declared = agentConfigFiles(manifests);

    // Each file is read once, however many answers need it.
    const reads = new Map<string, Promise<RepoFile>>();
    const read = (path: string): Promise<RepoFile> => {
      let file = reads.get(path);
      if (!file) {
        file = host.readRepoFile(project, path).then(
          (text) => ({ failed: false, text }),
          (err: unknown) => {
            this.log.warn(`could not read plugin settings: ${errorName(err)}`);
            return { failed: true, text: null };
          },
        );
        reads.set(path, file);
      }
      return file;
    };

    const entry = async (kind: string): Promise<AgentPluginsEntry> => {
      const configPaths = declared.find((d) => d.agentId === kind)?.configPaths ?? [];
      const files = await Promise.all(configPaths.map(async (path) => ({ path, ...(await read(path)) })));
      const foundPaths = files.filter((f) => f.text !== null).map((f) => f.path);
      const store = stores.find((s) => s.agentId === kind);
      const settings = store ? await read(store.settingsPath) : undefined;
      let status: AgentPluginsStatus = 'listed';
      if (files.some((f) => f.failed) || settings?.failed) status = 'unreadable';
      else if (configPaths.length > 0 && foundPaths.length === 0) status = 'no_config';
      else if (!store) status = 'no_preview';
      const plugins = planned(settings?.text ?? null);
      return { kind, isDefault: kind === defaultProvider, status, configPaths, foundPaths, plugins };
    };

    // The default agent's kind first, then by kind.
    const kinds = [...new Set(agents.map((a) => a.provider))].sort(
      (a, b) => Number(b === defaultProvider) - Number(a === defaultProvider) || (a < b ? -1 : 1),
    );
    const entries = await Promise.all(kinds.map(entry));

    const settingsPath = stores.find((s) => s.agentId === defaultProvider)?.settingsPath ?? null;
    const settings = settingsPath === null ? undefined : await read(settingsPath);
    return {
      plugins: planned(settings?.text ?? null),
      settingsPath,
      settingsError: settings?.failed ? 'unreadable' : null,
      agents: entries,
    };
  }
}

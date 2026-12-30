import { Inject, Injectable, Logger } from '@nestjs/common';
import type { PluginsDto } from '@agentdesk/contracts';
import { agentPluginStores, selectPlugins, type AgentRegistry } from '@agentdesk/core';
import type { OrgContext } from '../auth/org-context';
import { AGENT_REGISTRY } from '../plugins/plugins.module';
import { SkillsService } from '../skills/skills.service';

const errorName = (err: unknown): string => (err instanceof Error ? err.name : 'unknown');

@Injectable()
export class PluginsService {
  private readonly log = new Logger(PluginsService.name);

  constructor(
    @Inject(SkillsService) private readonly skills: SkillsService,
    @Inject(AGENT_REGISTRY) private readonly registry: AgentRegistry,
  ) {}

  /**
   * What the runner will do with the plugins the repo enables. Needs only org membership (the project lookup is
   * RLS-scoped, so another org's project is a 404). The settings text is repo content: it is parsed as JSON by
   * `selectPlugins` and never logged, interpolated or returned.
   *
   * A default agent whose manifest names no settings file has no preview (`settingsPath: null`): the API does not
   * read its config format, and another agent's file says nothing about this run.
   *
   * A missing file and unparseable JSON both give an empty list with no error (the runner ignores both the same way).
   * A provider failure gives `settingsError: 'unreadable'` and still a 200, so the tab renders; it is logged by error
   * name only because messages can quote repo text.
   */
  async get(org: OrgContext, projectId: string): Promise<PluginsDto> {
    const { host, project, defaultProvider } = await this.skills.codeHostFor(org, projectId);
    // The settings file is the one the default agent's manifest names.
    const stores = agentPluginStores(this.registry.list().map((p) => p.manifest));
    const store = stores.find((s) => s.agentId === defaultProvider);
    if (!store) return { plugins: [], settingsPath: null, settingsError: null, agents: [] };
    const { settingsPath } = store;
    let text: string | null;
    try {
      text = await host.readRepoFile(project, settingsPath);
    } catch (err) {
      this.log.warn(`could not read plugin settings: ${errorName(err)}`);
      return { plugins: [], settingsPath, settingsError: 'unreadable', agents: [] };
    }
    const plugins = selectPlugins(text).install.map(({ plugin, store }) => ({
      id: `${plugin}@${store}`,
      name: plugin,
      store,
      state: 'will_install' as const,
    }));
    return { plugins, settingsPath, settingsError: null, agents: [] };
  }
}

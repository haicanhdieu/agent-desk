import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  PLUGIN_PREVIEW_MAX,
  type AgentPluginsEntry,
  type AgentPluginsStatus,
  type PluginsDto,
} from '@agentdesk/contracts';
import { agentConfigFiles, type AgentRegistry, type PluginConfigFile, type PluginPreview } from '@agentdesk/core';
import type { OrgContext } from '../auth/org-context';
import { AGENT_REGISTRY } from '../plugins/plugins.module';
import { SkillsService } from '../skills/skills.service';

const errorName = (err: unknown): string => (err instanceof Error ? err.name : 'unknown');

/** A repo file at the default branch; `text` is null when the file is missing or the read failed. */
interface RepoFile {
  failed: boolean;
  text: string | null;
}

@Injectable()
export class PluginsService {
  private readonly log = new Logger(PluginsService.name);

  constructor(
    @Inject(SkillsService) private readonly skills: SkillsService,
    @Inject(AGENT_REGISTRY) private readonly registry: AgentRegistry,
  ) {}

  /**
   * What the runner will do with the plugins the repo enables. The route needs `setup:read` on the project (the lookup
   * is RLS-scoped, so another org's project is a 404). Repo file text is untrusted: only the agent package's
   * `previewPlugins` parses it, and it is never logged, interpolated or returned.
   *
   * `agents` has one entry per agent kind configured in the project, from the config files its manifest declares. An
   * agent whose package has no `previewPlugins` has no preview, and another agent's file says nothing about its runs.
   * The top-level fields describe the default agent only.
   *
   * A missing file gives an empty list with no error. A provider failure, or text the preview cannot read, marks what it
   * touches unreadable and still gives a 200, so the tab renders; it is logged by error name only because messages can
   * quote repo text.
   */
  async get(org: OrgContext, projectId: string): Promise<PluginsDto> {
    const { host, project, defaultProvider, agents } = await this.skills.codeHostFor(org, projectId);
    const declared = agentConfigFiles(this.registry.list().map((p) => p.manifest));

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
      const found = files.flatMap(({ path, text }) => (text === null ? [] : [{ path, text }]));
      const preview = this.preview(kind, found);
      let status: AgentPluginsStatus = 'listed';
      if (files.some((f) => f.failed) || preview?.unreadable) status = 'unreadable';
      else if (configPaths.length > 0 && found.length === 0) status = 'no_config';
      else if (!preview) status = 'no_preview';
      const planned = preview?.plugins ?? [];
      const more = planned.length - PLUGIN_PREVIEW_MAX;
      return {
        kind,
        isDefault: kind === defaultProvider,
        status,
        configPaths,
        foundPaths: found.map((f) => f.path),
        plugins: planned
          .slice(0, PLUGIN_PREVIEW_MAX)
          .map(({ id, name, store }) => ({ id, name, store, state: 'will_install' })),
        ...(more > 0 && { more }),
      };
    };

    // The default agent's kind first, then by kind.
    const kinds = [...new Set(agents.map((a) => a.provider))].sort(
      (a, b) => Number(b === defaultProvider) - Number(a === defaultProvider) || (a < b ? -1 : 1),
    );
    const entries = await Promise.all(kinds.map(entry));

    // The default agent is described even when the project has no agent of that kind yet.
    const pkg = defaultProvider === null ? undefined : this.registry.get(defaultProvider);
    const settingsPath = pkg?.previewPlugins ? (pkg.manifest.agentPlugins?.settingsPath ?? null) : null;
    const lead = settingsPath === null || defaultProvider === null ? undefined : await entry(defaultProvider);
    const unreadable = lead?.status === 'unreadable';
    return {
      plugins: unreadable ? [] : (lead?.plugins ?? []),
      settingsPath,
      settingsError: unreadable ? 'unreadable' : null,
      agents: entries,
    };
  }

  /** What the kind's package reads from the files the repo has; undefined when it has no preview. */
  private preview(kind: string, files: PluginConfigFile[]): PluginPreview | undefined {
    const pkg = this.registry.get(kind);
    if (!pkg?.previewPlugins) return undefined;
    try {
      return pkg.previewPlugins(files);
    } catch (err) {
      this.log.warn(`could not preview plugins: ${errorName(err)}`);
      return { plugins: [], unreadable: true };
    }
  }
}

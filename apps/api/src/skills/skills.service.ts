import { BadGatewayException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { agents, projects, withOrg, type Db } from '@agentdesk/db';
import {
  AgentDto,
  skillFolders,
  skillLinkFolder,
  skillLinkFolders,
  slicePage,
  type AgentSkillLinksDto,
  type CreateSkillLinksResponse,
  type Page,
  type PageQuery,
  type PutSkillRequest,
  type DeleteSkillResponse,
  type PutSkillResponse,
  type SkillChangeResponse,
  type SkillDto,
  type SkillLinksResponse,
  type SkillLinkState,
  type SkillSummaryDto,
} from '@agentdesk/contracts';
import {
  SkillBranchExistsError,
  SkillChangeRequestError,
  SkillConflictError,
  SkillNotFoundError,
  skillDescription,
  type BoundCode,
  type AgentRegistry,
  type PluginHost,
} from '@agentdesk/core';
import type { OrgContext } from '../auth/org-context';
import { DB } from '../db/db.module';
import { NoRepositoryException } from '../common/no-repository';
import { AGENT_REGISTRY } from '../plugins/plugins.module';
import { PLUGIN_HOST } from '../providers/plugin-host.module';

/** An agent of the project, as far as skill links care: which folder its CLI loads skills from. */
export interface LinkAgent {
  id: string;
  name: string;
  provider: string;
  folder: string;
}

export interface ProjectCodeHost {
  host: SkillCodeHost;
  project: RepoTarget;
  /** The project's agents whose provider is a known agent kind. */
  agents: LinkAgent[];
  /** The project's default agent plugin id; the first installed agent when the project has none. */
  defaultProvider: string | null;
}

/** The slice of the project the code part needs: where the repository is and which folders hold skills. */
export type RepoTarget = Parameters<BoundCode['listSkills']>[0];

/** The project's code connection, seen as the skill and repo file operations the API serves (contract shapes). */
export interface SkillCodeHost {
  listSkills(project: RepoTarget): Promise<SkillSummaryDto[]>;
  readSkill(project: RepoTarget, name: string): Promise<SkillDto>;
  writeSkill(project: RepoTarget, name: string, body: string, message: string, sha?: string): Promise<PutSkillResponse>;
  deleteSkill(project: RepoTarget, name: string, message: string): Promise<DeleteSkillResponse>;
  listSkillLinks(project: RepoTarget): Promise<(SkillLink & { state: SkillLinkState })[]>;
  createSkillLinks(
    project: RepoTarget,
    links: SkillLink[],
    message: string,
  ): Promise<{ change: SkillChangeResponse | null; created: SkillLink[]; conflicts: SkillLink[] }>;
  readRepoFile(project: RepoTarget, path: string): Promise<string | null>;
}

/** One agent folder and one shared skill: the symlink `<folder>/<name>`. */
export interface SkillLink {
  folder: string;
  name: string;
}

const skillPath = (folder: string, name: string): string => `${folder}/${name}/SKILL.md`;

/** The code part of a bound connection, answering in the API's skill shapes. Provider errors already carry their types. */
function skillHostOf(code: BoundCode): SkillCodeHost {
  return {
    async listSkills(project) {
      return (await code.listSkills(project)).map((s) => ({
        name: s.name,
        description: s.description,
        path: skillPath(s.folder, s.name),
        lastCommit: null,
      }));
    },
    async readSkill(project, name) {
      const s = await code.readSkill(project, name);
      return {
        name: s.name,
        description: skillDescription(s.body),
        path: skillPath(s.folder, s.name),
        lastCommit: null,
        body: s.body,
        sha: s.sha,
      };
    },
    writeSkill: (project, name, body, message, sha) =>
      code.writeSkill(project, { name, body, message, ...(sha === undefined ? {} : { sha }) }),
    deleteSkill: (project, name, message) => code.deleteSkill(project, { name, message }),
    listSkillLinks: (project) => code.listSkillLinks(project),
    createSkillLinks: (project, links, message) => code.createSkillLinks(project, { links, message }),
    readRepoFile: (project, path) => code.readRepoFile(project, path),
  };
}

@Injectable()
export class SkillsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(PLUGIN_HOST) private readonly pluginHost: PluginHost,
    @Inject(AGENT_REGISTRY) private readonly registry: AgentRegistry,
  ) {}

  /**
   * The project's code connection and the slice of the project it needs. 404 when the project is not in the org.
   * The skill folders come from the manifest of the project's default agent (the first installed agent's when it has none).
   */
  async codeHostFor(org: OrgContext, projectId: string): Promise<ProjectCodeHost> {
    const row = await withOrg(this.db, org.orgId, async (tx) => {
      const rows = await tx
        .select({
          repoPath: projects.repoPath,
          defaultBranch: projects.defaultBranch,
          codeConnectionId: projects.codeConnectionId,
        })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1);
      const row = rows[0];
      if (!row) return undefined;
      const configured = await tx
        .select({ id: agents.id, name: agents.name, provider: agents.provider, isDefault: agents.isDefault })
        .from(agents)
        .where(eq(agents.projectId, projectId))
        .orderBy(agents.name, agents.id);
      return { ...row, configured };
    });
    if (!row) throw new NotFoundException('Project not found');
    if (row.codeConnectionId === null) throw new NoRepositoryException();
    const bound = await this.pluginHost.load(org.orgId, row.codeConnectionId);
    if (!bound) throw new NotFoundException('Project not found');
    // Every configured agent gets links, in the folder its own CLI loads; reads follow the default agent's folders.
    const known = row.configured.flatMap((a) => {
      const kind = AgentDto.shape.provider.safeParse(a.provider);
      return kind.success ? [{ id: a.id, name: a.name, provider: a.provider, kind: kind.data }] : [];
    });
    // Each agent's skill folder is the one its manifest names; an agent the registry does not know uses the generic one.
    const folderByKind = Object.fromEntries(this.registry.list().map((p) => [p.manifest.id, p.manifest.skillFolder]));
    const defaultKind =
      AgentDto.shape.provider.safeParse(row.configured.find((a) => a.isDefault)?.provider).data ??
      this.registry.list()[0]?.manifest.id ??
      null;
    return {
      defaultProvider: defaultKind,
      host: skillHostOf(bound.code()),
      project: {
        repoPath: row.repoPath,
        ...(row.defaultBranch === null ? {} : { defaultBranch: row.defaultBranch }),
        skillFolders: skillFolders(defaultKind ?? '', folderByKind),
        linkFolders: skillLinkFolders(
          known.map((a) => a.kind),
          folderByKind,
        ),
      },
      agents: known.map((a) => ({
        id: a.id,
        name: a.name,
        provider: a.provider,
        folder: skillLinkFolder(a.kind, folderByKind),
      })),
    };
  }

  async list(org: OrgContext, projectId: string, q: PageQuery): Promise<Page<SkillSummaryDto>> {
    const { host, project } = await this.codeHostFor(org, projectId);
    // Skill names are lowercase slugs, so code-unit order is A to Z.
    const sorted = [...(await host.listSkills(project))].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    return slicePage(sorted, q);
  }

  async get(org: OrgContext, projectId: string, name: string): Promise<SkillDto> {
    const { host, project } = await this.codeHostFor(org, projectId);
    try {
      return await host.readSkill(project, name);
    } catch (err) {
      throw mapSkillError(err);
    }
  }

  async put(org: OrgContext, projectId: string, name: string, body: PutSkillRequest): Promise<PutSkillResponse> {
    const { host, project } = await this.codeHostFor(org, projectId);
    try {
      return await host.writeSkill(project, name, body.body, body.message, body.sha);
    } catch (err) {
      throw mapSkillError(err);
    }
  }

  async remove(
    org: OrgContext,
    projectId: string,
    name: string,
    message: string | undefined,
  ): Promise<DeleteSkillResponse> {
    const { host, project } = await this.codeHostFor(org, projectId);
    try {
      // A delete clears the links in every agent folder the registry knows, not only the configured agents': an agent
      // removed since the skill was linked would otherwise leave a dangling link behind.
      const linkFolders = [
        ...new Set([...(project.linkFolders ?? []), ...this.registry.list().map((p) => p.manifest.skillFolder)]),
      ];
      return await host.deleteSkill({ ...project, linkFolders }, name, message ?? `Delete skill ${name}`);
    } catch (err) {
      throw mapSkillError(err);
    }
  }

  /**
   * Each configured agent's links to the skills in the shared store. Agents that share a provider folder report the
   * same state. With no shared skills there is nothing to link, so every agent reads as linked and `skillCount` is 0.
   */
  async links(org: OrgContext, projectId: string): Promise<SkillLinksResponse> {
    const { host, project, agents: configured } = await this.codeHostFor(org, projectId);
    try {
      // One scan: the links list holds every shared skill once per agent folder, so it also gives the count.
      const states = await host.listSkillLinks(project);
      const skillCount = new Set(states.map((l) => l.name)).size;
      return {
        skillCount,
        agents: configured.map((a): AgentSkillLinksDto => {
          const mine = states.filter((l) => l.folder === a.folder);
          const names = (s: SkillLinkState): string[] => mine.filter((l) => l.state === s).map((l) => l.name);
          const conflicts = mine.filter((l) => l.state === 'conflict').map((l) => `${l.folder}/${l.name}`);
          const missing = names('missing');
          return {
            agentId: a.id,
            name: a.name,
            provider: a.provider,
            folder: a.folder,
            state: conflicts.length > 0 ? 'conflict' : missing.length > 0 ? 'missing' : 'linked',
            linked: names('linked'),
            missing,
            conflicts,
          };
        }),
      };
    } catch (err) {
      throw mapSkillError(err);
    }
  }

  /**
   * Creates the missing links of one agent's folder: only absent ones, never over a path that is taken. Follows the
   * branch policy of a skill write (a commit, or a change request on a protected branch).
   */
  async createLinks(org: OrgContext, projectId: string, agentId: string): Promise<CreateSkillLinksResponse> {
    const { host, project, agents: configured } = await this.codeHostFor(org, projectId);
    const agent = configured.find((a) => a.id === agentId);
    if (!agent) throw new NotFoundException('Agent not found');
    try {
      const mine = (await host.listSkillLinks(project)).filter((l) => l.folder === agent.folder);
      const todo = mine.filter((l) => l.state === 'missing').map(({ folder, name }) => ({ folder, name }));
      const taken = mine.filter((l) => l.state === 'conflict').map((l) => `${l.folder}/${l.name}`);
      if (todo.length === 0) return { change: null, created: [], conflicts: taken };
      const result = await host.createSkillLinks(project, todo, `Link shared skills into ${agent.folder}`);
      return {
        change: result.change,
        created: result.created.map((l) => `${l.folder}/${l.name}`),
        // Paths taken before the call, plus any that were taken between the listing and the write.
        conflicts: [...new Set([...taken, ...result.conflicts.map((l) => `${l.folder}/${l.name}`)])],
      };
    } catch (err) {
      throw mapSkillError(err);
    }
  }
}

function mapSkillError(err: unknown): unknown {
  if (err instanceof SkillNotFoundError) return new NotFoundException('Skill not found');
  if (err instanceof SkillConflictError) return new ConflictException('Skill changed since it was read');
  if (err instanceof SkillBranchExistsError) {
    return new ConflictException('A change request branch with that name already exists. Submit again.');
  }
  // Fixed texts only: provider errors never reach the client.
  if (err instanceof SkillChangeRequestError) {
    if (err.stage === 'permission') {
      return new BadGatewayException(
        'The code host refused the change request. Check that the connection can write to this repository.',
      );
    }
    const texts = {
      branch: 'Could not create a branch for the change request. Try again, or check the repository.',
      commit: 'Could not save the skill to the new branch. Try again, or check the repository.',
      change_request: 'Could not open the change request. Try again, or check the repository.',
    } as const;
    return new BadGatewayException(texts[err.stage]);
  }
  return err;
}

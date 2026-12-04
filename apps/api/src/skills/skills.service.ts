import { BadGatewayException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { agents, projects, withOrg, type Db } from '@agentdesk/db';
import {
  AgentKind,
  skillFolders,
  slicePage,
  type Page,
  type PageQuery,
  type PutSkillRequest,
  type DeleteSkillResponse,
  type PutSkillResponse,
  type SkillDto,
  type SkillSummaryDto,
} from '@agentdesk/contracts';
import {
  SkillBranchExistsError,
  SkillChangeRequestError,
  SkillConflictError,
  SkillNotFoundError,
  skillDescription,
  type BoundCode,
  type PluginHost,
} from '@agentdesk/core';
import type { OrgContext } from '../auth/org-context';
import { DB } from '../db/db.module';
import { PLUGIN_HOST } from '../providers/plugin-host.module';

export interface ProjectCodeHost {
  host: SkillCodeHost;
  project: RepoTarget;
}

/** The slice of the project the code part needs: where the repository is and which folders hold skills. */
export type RepoTarget = Parameters<BoundCode['listSkills']>[0];

/** The project's code connection, seen as the skill and repo file operations the API serves (contract shapes). */
export interface SkillCodeHost {
  listSkills(project: RepoTarget): Promise<SkillSummaryDto[]>;
  readSkill(project: RepoTarget, name: string): Promise<SkillDto>;
  writeSkill(project: RepoTarget, name: string, body: string, message: string, sha?: string): Promise<PutSkillResponse>;
  deleteSkill(project: RepoTarget, name: string, message: string): Promise<DeleteSkillResponse>;
  readRepoFile(project: RepoTarget, path: string): Promise<string | null>;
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
    readRepoFile: (project, path) => code.readRepoFile(project, path),
  };
}

@Injectable()
export class SkillsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(PLUGIN_HOST) private readonly pluginHost: PluginHost,
  ) {}

  /**
   * The project's code connection and the slice of the project it needs. 404 when the project is not in the org.
   * The skill folders come from the project's default agent (Claude Code's when it has none).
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
      const [def] = await tx
        .select({ provider: agents.provider })
        .from(agents)
        .where(and(eq(agents.projectId, projectId), eq(agents.isDefault, true)))
        .limit(1);
      return { ...row, agentKind: AgentKind.safeParse(def?.provider).data ?? 'claude' };
    });
    if (!row) throw new NotFoundException('Project not found');
    const bound = await this.pluginHost.load(org.orgId, row.codeConnectionId);
    if (!bound) throw new NotFoundException('Project not found');
    return {
      host: skillHostOf(bound.code()),
      project: {
        repoPath: row.repoPath,
        ...(row.defaultBranch === null ? {} : { defaultBranch: row.defaultBranch }),
        skillFolders: skillFolders(row.agentKind),
      },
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
      return await host.deleteSkill(project, name, message ?? `Delete skill ${name}`);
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

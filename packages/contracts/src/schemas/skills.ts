import { z } from 'zod';
import { SlugName, Timestamp } from './common';

/** The longest commit message a skill write or delete accepts. */
export const SKILL_MESSAGE_MAX = 2000;

export const SkillName = SlugName;
export type SkillName = z.infer<typeof SkillName>;

export const SkillSummaryDto = z.object({
  name: z.string(),
  description: z.string(),
  path: z.string(),
  lastCommit: z.object({ sha: z.string(), message: z.string(), at: Timestamp }).nullable(),
});
export type SkillSummaryDto = z.infer<typeof SkillSummaryDto>;

export const SkillDto = SkillSummaryDto.extend({ body: z.string(), sha: z.string() });
export type SkillDto = z.infer<typeof SkillDto>;

export const PutSkillRequest = z.object({
  body: z.string(),
  // The message becomes a commit message passed to git as one argument: a bounded length keeps it far from the OS limit.
  // Trimmed first: a blank message would make git abort with "empty commit message".
  message: z.string().trim().min(1).max(SKILL_MESSAGE_MAX),
  sha: z.string().optional(),
});
export type PutSkillRequest = z.infer<typeof PutSkillRequest>;

/**
 * Outcome of a skill create, edit or delete. Provider-neutral: a direct commit to the target branch, or a pending
 * change request for review (the skill on the target branch is unchanged until it is merged).
 */
export const SkillChangeResponse = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('commit'), commitSha: z.string(), targetBranch: z.string() }),
  z.object({
    kind: z.literal('change_request'),
    sourceBranch: z.string(),
    targetBranch: z.string(),
    url: z.string().url(),
    id: z.string(),
  }),
]);
export type SkillChangeResponse = z.infer<typeof SkillChangeResponse>;

export const PutSkillResponse = SkillChangeResponse;
export type PutSkillResponse = SkillChangeResponse;

export const DeleteSkillResponse = SkillChangeResponse;
export type DeleteSkillResponse = SkillChangeResponse;

export const DeleteSkillQuery = z.object({ message: z.string().trim().min(1).max(SKILL_MESSAGE_MAX).optional() });
export type DeleteSkillQuery = z.infer<typeof DeleteSkillQuery>;

/** `linked`: the agent's folder links every shared skill. `missing`: some links are absent. `conflict`: a path is taken. */
export const SkillLinkState = z.enum(['linked', 'missing', 'conflict']);
export type SkillLinkState = z.infer<typeof SkillLinkState>;

/** One agent's links to the shared skills. Agents that share a provider folder report the same state. */
export const AgentSkillLinksDto = z.object({
  agentId: z.string(),
  name: z.string(),
  provider: z.string(),
  folder: z.string(),
  state: SkillLinkState,
  linked: z.array(z.string()),
  missing: z.array(z.string()),
  /** Paths that exist but are not the expected link; they are never overwritten. */
  conflicts: z.array(z.string()),
});
export type AgentSkillLinksDto = z.infer<typeof AgentSkillLinksDto>;

export const SkillLinksResponse = z.object({
  /** How many skills the shared store holds; with none there is nothing to link. */
  skillCount: z.number().int(),
  agents: z.array(AgentSkillLinksDto),
});
export type SkillLinksResponse = z.infer<typeof SkillLinksResponse>;

export const CreateSkillLinksRequest = z.object({ agentId: z.string().min(1) });
export type CreateSkillLinksRequest = z.infer<typeof CreateSkillLinksRequest>;

/** The links one repair asked for: the change (a commit, or a pending change request) and the paths it covers. */
export const CreateSkillLinksResponse = z.object({
  change: SkillChangeResponse.nullable(),
  created: z.array(z.string()),
  conflicts: z.array(z.string()),
});
export type CreateSkillLinksResponse = z.infer<typeof CreateSkillLinksResponse>;

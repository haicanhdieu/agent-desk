import { z } from 'zod';
import { RuleKind, RuleTarget, RuleTriggerType } from '../enums';
import { scheduleError } from '../schedule';
import { AgentEffort, AgentModelId } from './agents';
import { Id, SlugName, Timestamp } from './common';
import { PageQuery } from './page';

export const RULE_PROMPT_MAX = 4000;
export const RulePrompt = z.string().trim().min(1).max(RULE_PROMPT_MAX);

/** Commands the intake handles itself; a rule can never use one, so it cannot swallow them. */
export const RESERVED_RULE_COMMANDS = ['reply'] as const;

const RuleCommand = SlugName.refine((v) => !(RESERVED_RULE_COMMANDS as readonly string[]).includes(v), {
  message: 'this command is reserved',
});

export const RuleName = z.string().trim().max(256);
export type RuleName = z.infer<typeof RuleName>;

/** Why a spawner is paused: it keeps its settings but cannot start runs. */
export const RulePausedReason = z.enum(['org_suspended', 'connection', 'owner_cannot_run']);
export type RulePausedReason = z.infer<typeof RulePausedReason>;

/** The jsonb shape of `rules.trigger_config` for a command spawner (no `type` key; strict like the DB check). */
export const CommandTriggerConfig = z.strictObject({
  command: RuleCommand,
  target: RuleTarget,
  labelFilter: z.array(z.string()),
});
export type CommandTriggerConfig = z.infer<typeof CommandTriggerConfig>;

/** The jsonb shape of `rules.trigger_config` for a schedule spawner. */
export const ScheduleTriggerConfig = z.strictObject({ cron: z.string().max(100), timeZone: z.string().max(100) });
export type ScheduleTriggerConfig = z.infer<typeof ScheduleTriggerConfig>;

/** A spawner's trigger as stored (no schedule refine: it parses stored rows). */
export const TriggerConfig = z.discriminatedUnion('type', [
  CommandTriggerConfig.extend({ type: z.literal('command') }),
  ScheduleTriggerConfig.extend({ type: z.literal('schedule') }),
]);
export type TriggerConfig = z.infer<typeof TriggerConfig>;

/** Reads a stored row's `trigger_type` and `trigger_config`; throws a ZodError on a bad row. */
export function parseTriggerConfig(type: string, config: unknown): TriggerConfig {
  const body = typeof config === 'object' && config !== null && !Array.isArray(config) ? config : {};
  return TriggerConfig.parse({ ...body, type });
}

/** The two columns to write for a trigger. */
export function triggerConfigColumns(t: TriggerConfig): {
  triggerType: RuleTriggerType;
  triggerConfig: CommandTriggerConfig | ScheduleTriggerConfig;
} {
  if (t.type === 'command') {
    return {
      triggerType: 'command',
      triggerConfig: { command: t.command, target: t.target, labelFilter: t.labelFilter },
    };
  }
  return { triggerType: 'schedule', triggerConfig: { cron: t.cron, timeZone: t.timeZone } };
}

/** The trigger of a request: a schedule is checked for a valid cron, the minimum gap and a time zone. */
export const RuleTrigger = z.discriminatedUnion('type', [
  CommandTriggerConfig.extend({ type: z.literal('command') }),
  ScheduleTriggerConfig.extend({ type: z.literal('schedule') }).superRefine((v, ctx) => {
    const e = scheduleError(v.cron, v.timeZone);
    if (e) ctx.addIssue({ code: 'custom', path: [e.path], message: e.message });
  }),
]);
export type RuleTrigger = z.infer<typeof RuleTrigger>;

export const RuleDto = z.object({
  id: Id,
  projectId: Id,
  name: z.string(),
  trigger: TriggerConfig,
  agentId: Id.nullable(),
  model: z.string().nullable(),
  effort: AgentEffort.nullable(),
  kind: RuleKind,
  skillName: z.string().nullable(),
  prompt: z.string().nullable(),
  enabled: z.boolean(),
  /** Why the spawner cannot start runs now; null when it can. */
  paused: z.object({ reason: RulePausedReason }).nullable(),
  /** The runner the spawner runs on; null follows the project default. */
  runnerId: Id.nullable(),
  runnerName: z.string().nullable(),
  stats: z.object({
    runs30d: z.number().int(),
    lastRunAt: Timestamp.nullable(),
    nextRunAt: Timestamp.nullable(),
  }),
});
export type RuleDto = z.infer<typeof RuleDto>;

const ruleCommon = {
  name: RuleName.optional(),
  enabled: z.boolean(),
  agentId: Id.optional(),
  model: AgentModelId.nullable().optional(),
  effort: AgentEffort.nullable().optional(),
  runnerId: Id.nullable().optional(),
};

/** A schedule spawner needs a name; a command spawner is named by its command. */
function requireScheduleName(v: { trigger: RuleTrigger; name?: string | undefined }, ctx: z.RefinementCtx): void {
  if (v.trigger.type === 'schedule' && !v.name) {
    ctx.addIssue({ code: 'custom', path: ['name'], message: 'A schedule needs a name.' });
  }
}

export const CreateSkillRuleRequest = z
  .object({
    ...ruleCommon,
    trigger: RuleTrigger,
    kind: z.literal('skill'),
    skillName: SlugName,
  })
  .superRefine(requireScheduleName);
export type CreateSkillRuleRequest = z.infer<typeof CreateSkillRuleRequest>;

export const CreatePromptRuleRequest = z
  .object({
    ...ruleCommon,
    trigger: RuleTrigger,
    kind: z.literal('prompt'),
    prompt: RulePrompt,
  })
  .superRefine(requireScheduleName);
export type CreatePromptRuleRequest = z.infer<typeof CreatePromptRuleRequest>;

export const CreateRuleRequest = z.discriminatedUnion('kind', [CreateSkillRuleRequest, CreatePromptRuleRequest]);
export type CreateRuleRequest = z.infer<typeof CreateRuleRequest>;

export const UpdateRuleRequest = z
  .object({
    name: ruleCommon.name,
    trigger: RuleTrigger.optional(),
    enabled: ruleCommon.enabled.optional(),
    agentId: ruleCommon.agentId.nullable(),
    model: ruleCommon.model,
    effort: ruleCommon.effort,
    runnerId: ruleCommon.runnerId,
    kind: RuleKind.optional(),
    skillName: SlugName.optional(),
    prompt: RulePrompt.optional(),
  })
  .superRefine((v, ctx) => {
    const hasSkill = v.skillName !== undefined;
    const hasPrompt = v.prompt !== undefined;
    if (v.kind === 'skill') {
      if (!hasSkill)
        ctx.addIssue({ code: 'custom', path: ['skillName'], message: 'skillName is required for kind skill' });
      if (hasPrompt)
        ctx.addIssue({ code: 'custom', path: ['prompt'], message: 'prompt is not allowed for kind skill' });
    } else if (v.kind === 'prompt') {
      if (!hasPrompt) ctx.addIssue({ code: 'custom', path: ['prompt'], message: 'prompt is required for kind prompt' });
      if (hasSkill)
        ctx.addIssue({ code: 'custom', path: ['skillName'], message: 'skillName is not allowed for kind prompt' });
    } else if (hasSkill && hasPrompt) {
      ctx.addIssue({ code: 'custom', path: ['prompt'], message: 'send skillName or prompt, not both' });
    }
  });
export type UpdateRuleRequest = z.infer<typeof UpdateRuleRequest>;

export const ListRulesQuery = PageQuery.extend({ triggerType: RuleTriggerType.optional() });
export type ListRulesQuery = z.infer<typeof ListRulesQuery>;

export const RunNowResponse = z.object({ runId: Id });
export type RunNowResponse = z.infer<typeof RunNowResponse>;

export const PromptPreviewQuery = z.object({ triggerType: RuleTriggerType.default('command') });
export type PromptPreviewQuery = z.infer<typeof PromptPreviewQuery>;

export const PromptPreviewDto = z.object({ systemLines: z.array(z.string()) });
export type PromptPreviewDto = z.infer<typeof PromptPreviewDto>;

import type { AgentConnectionDto, AgentDto, AgentPluginDto, RuleDto, SkillSummaryDto } from '@agentdesk/contracts';
import { ruleAgentWarning, type RuleAgentOption } from '@/components/RuleSentence';
import { agentCapabilitiesOf } from '@/mocks/agent';
import type { Rule, Skill } from '@/mocks/types';
import { relativeTime } from '../relativeTime';

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** "No rules", "1 rule", "2 rules", "1 rule, off" (all off) or "2 rules, 1 off". */
export function ruleSummary(skillName: string, rules: RuleDto[]): string {
  const using = rules.filter((r) => r.skillName === skillName);
  if (using.length === 0) return 'No rules';
  const off = using.filter((r) => !r.enabled).length;
  const count = plural(using.length, 'rule');
  if (off === 0) return count;
  return off === using.length ? `${count}, off` : `${count}, ${off} off`;
}

/** The command of a command spawner; a schedule spawner has none, so its name stands in (replaced by Task 12). */
function commandOf(dto: RuleDto): string {
  return dto.trigger.type === 'command' ? dto.trigger.command : dto.name;
}

/** Commands ("/code-e2e") of the rules that use the skill, for the delete warning. */
export function rulesUsing(skillName: string, rules: RuleDto[]): string[] {
  return rules.filter((r) => r.skillName === skillName).map((r) => `/${commandOf(r)}`);
}

/**
 * A skill for the Desk screen. List entries carry no body (only `skills.get` does). `lastCommit` is
 * "<short sha>, <relative>" because the screen shows the sha in mono before the comma; empty when never committed.
 */
export function toSkill(dto: SkillSummaryDto & { body?: string }, rules: RuleDto[], now: Date): Skill {
  return {
    name: dto.name,
    description: dto.description,
    body: dto.body ?? '',
    path: dto.path,
    ruleSummary: ruleSummary(dto.name, rules),
    lastCommit: dto.lastCommit ? `${dto.lastCommit.sha.slice(0, 7)}, ${relativeTime(dto.lastCommit.at, now)}` : '',
  };
}

/**
 * The browser URL of one skill file. The API supplies the provider-specific prefix, already ending at the project's
 * default branch; the web app only appends the selected skill's path. No host or path scheme is invented here, and an
 * unsafe or credential-carrying prefix never becomes a link.
 */
export function skillFileHref(baseUrl: string | null | undefined, skillPath: string): string | undefined {
  if (baseUrl === null || baseUrl === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return undefined;
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== '')
    return undefined;
  const segments = skillPath.split('/').filter((s) => s !== '' && s !== '.' && s !== '..');
  if (segments.length === 0) return undefined;
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/${segments.map(encodeURIComponent).join('/')}`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

/** "14 runs in 30 days · last 2 min ago", or "Never ran" when the rule has no run at all. Pass `useNow()`. */
export function ruleStats(stats: Pick<RuleDto['stats'], 'runs30d' | 'lastRunAt'>, now: Date): string {
  if (stats.lastRunAt === null) return stats.runs30d === 0 ? 'Never ran' : `${plural(stats.runs30d, 'run')} in 30 days`;
  return `${plural(stats.runs30d, 'run')} in 30 days · last ${relativeTime(stats.lastRunAt, now)}`;
}

/** The last known credential check of an agent: none saved, else the last test (none yet reads as unknown). */
const connectionOf = (a: AgentDto): AgentConnectionDto['status'] | undefined =>
  a.credential.set ? a.lastTest?.status : 'no_credential';

/** One choice of the rule form's agent select. */
export function toRuleAgentOption(a: AgentDto, plugins?: readonly AgentPluginDto[]): RuleAgentOption {
  const cap = agentCapabilitiesOf(a.provider, plugins);
  return {
    id: a.id,
    label: a.name,
    provider: a.provider,
    needsCredential: !(cap?.credentialOptional ?? false),
    model: a.model,
    effortLevels: cap?.effortLevels ?? [],
    connection: connectionOf(a),
  };
}

/** What a rule shows for an agent the reader cannot see or that no longer exists: never its raw id. */
export const UNAVAILABLE_AGENT = 'Unavailable agent';
/** What a rule shows for its agent while the agent list is loading: never its raw id, and not yet Unavailable. */
export const LOADING_AGENT = 'Loading agent…';

/**
 * A rule for the Desk screen. With the repo's skill names, a rule whose skill is missing gets the board's warning
 * (comments with its command are ignored until the skill exists). A rule that names an agent shows its name, and a
 * warning when that agent has no working credential (`agents` undefined: the list is still loading, so a neutral label); a rule with no agent follows the project default and shows none.
 */
export function toRule(
  dto: RuleDto,
  agents: AgentDto[] | undefined,
  now: Date,
  skillNames?: string[],
  folders?: string[],
): Rule {
  const missing = dto.skillName !== null && skillNames !== undefined && !skillNames.includes(dto.skillName);
  const agent = dto.agentId === null ? undefined : agents?.find((a) => a.id === dto.agentId);
  const warning = [
    missing &&
      `Skill ${dto.skillName} is not in ${folders ? folders.map((f) => `${f}/`).join(' or ') : "the project's skill folders"} on main. Comments with /${commandOf(dto)} are ignored until you add it or pick another skill.`,
    agent && ruleAgentWarning(toRuleAgentOption(agent)),
  ]
    .filter((w): w is string => typeof w === 'string')
    .join(' ');
  return {
    id: dto.id,
    command: commandOf(dto),
    target: dto.trigger.type === 'command' ? dto.trigger.target : 'any',
    labels: dto.trigger.type === 'command' ? dto.trigger.labelFilter : [],
    skill: dto.skillName ?? '',
    kind: dto.kind,
    ...(dto.prompt !== null && { prompt: dto.prompt }),
    agentId: dto.agentId,
    ...(dto.agentId !== null && {
      agentLabel: agents === undefined ? LOADING_AGENT : agent ? agent.name : UNAVAILABLE_AGENT,
    }),
    model: dto.model,
    effort: dto.effort,
    enabled: dto.enabled,
    stats: ruleStats(dto.stats, now),
    ...(warning !== '' && { warning }),
  };
}

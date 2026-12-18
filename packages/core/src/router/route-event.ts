import type { RuleDto, TicketKind, TriggerConfig } from '@agentdesk/contracts';
import type { Ticket, TicketEvent } from '@agentdesk/plugin-sdk';
import { isDeskAuthor } from './desk-author';
import { parseCommand } from './parse-command';

/** The slice of a rule the router reads. Structural, so a parsed DB row or a RuleDto both fit. */
// Placeholder: Task 4 (core) replaces this flat shape with the trigger_config shape.
export type RuleRow = Pick<
  RuleDto,
  'id' | 'name' | 'agentId' | 'model' | 'effort' | 'skillName' | 'prompt' | 'enabled'
> & {
  /** The parsed `trigger_config` of the row; only a command trigger can match a comment. */
  trigger: TriggerConfig;
};

export type IgnoredOutcome =
  | 'ignored_no_command'
  | 'ignored_unauthorized'
  | 'ignored_no_rule'
  | 'ignored_rule_disabled'
  | 'ignored_target'
  | 'ignored_labels'
  | 'ignored_max_runs'
  | 'ignored_active_run'
  | 'ignored_owner_unlinked'
  | 'ignored_owner_not_permitted';

/** Who a run started by this comment would belong to, or why nobody may start it (see resolveRunOwner). */
export type OwnerCheck =
  | { kind: 'ok'; userId: string; originRunId: string | null }
  | { kind: 'ignored'; outcome: 'ignored_owner_unlinked' | 'ignored_owner_not_permitted'; detail: string };

export interface RouteInput {
  event: TicketEvent;
  project: { id: string; maxRunsPerTicket: number };
  rules: RuleRow[];
  /** Fetches the ticket; called at most once, and only when the kind is unknown or the rule filters on labels. */
  ticket: () => Promise<Ticket>;
  counts: { runsForTicket: number; activeSkillsOnTicket: string[]; activeRuleIdsOnTicket: string[] };
  botLogin: string;
  /** Resolves the run owner and checks run:create; called once, after the association check and before rule matching. */
  owner: () => Promise<OwnerCheck>;
}

export type RouteDecision =
  | {
      kind: 'run';
      rule: RuleRow;
      ticket: Ticket | null;
      command: string;
      args: string;
      owner: { userId: string; originRunId: string | null };
    }
  | { kind: 'ignored'; outcome: IgnoredOutcome; detail: string };

/** The comment author may trigger runs: the desk's own bot, or an author the plugin marked trusted. */
export function isAuthorizedAuthor(
  event: Pick<TicketEvent, 'author' | 'authorIsDesk' | 'authorTrusted'>,
  botLogin: string,
): boolean {
  return isDeskAuthor(event, botLogin) || event.authorTrusted;
}

const ignored = (outcome: IgnoredOutcome, detail: string): RouteDecision => ({ kind: 'ignored', outcome, detail });

/** Pure routing over (event, project, rules, run counts). Steps follow control-plane design 6.1 / Architecture 4. */
export async function routeEvent(input: RouteInput): Promise<RouteDecision> {
  const { event, project, rules, counts, botLogin } = input;

  const parsed = parseCommand(event.body);
  if (!parsed) return ignored('ignored_no_command', 'first line is not a command');

  if (!isAuthorizedAuthor(event, botLogin)) {
    return ignored('ignored_unauthorized', 'the comment author is not trusted on this ticket');
  }

  const owner = await input.owner();
  if (owner.kind === 'ignored') return ignored(owner.outcome, owner.detail);

  const matched = rules.flatMap((r) =>
    r.trigger.type === 'command' && r.trigger.command === parsed.command ? [{ rule: r, trigger: r.trigger }] : [],
  )[0];
  if (!matched) return ignored('ignored_no_rule', `no rule for /${parsed.command}`);
  const { rule, trigger } = matched;
  if (!rule.enabled) return ignored('ignored_rule_disabled', `rule for /${parsed.command} is disabled`);

  let fetched: Promise<Ticket> | undefined;
  const getTicket = (): Promise<Ticket> => (fetched ??= input.ticket());

  let ticket: Ticket | null = null;
  let kind: TicketKind | undefined = event.ticketKind;
  if (kind === undefined || trigger.labelFilter.length > 0) {
    ticket = await getTicket();
    kind ??= ticket.kind;
  }

  if (trigger.target !== 'any' && trigger.target !== kind) {
    return ignored('ignored_target', `rule targets ${trigger.target}, ticket is ${kind}`);
  }

  if (trigger.labelFilter.length > 0) {
    const have = new Set((ticket?.labels ?? []).map((l) => l.name.toLowerCase()));
    const missing = trigger.labelFilter.filter((l) => !have.has(l.toLowerCase()));
    if (missing.length > 0) return ignored('ignored_labels', `missing labels: ${missing.join(', ')}`);
  }

  // 0 means unlimited: the cap applies only to a positive limit.
  if (project.maxRunsPerTicket > 0 && counts.runsForTicket >= project.maxRunsPerTicket) {
    return ignored('ignored_max_runs', `ticket has ${counts.runsForTicket} of ${project.maxRunsPerTicket} runs`);
  }
  if (rule.prompt !== null) {
    if (counts.activeRuleIdsOnTicket.includes(rule.id)) {
      return ignored('ignored_active_run', `rule /${trigger.command} already has an active run on this ticket`);
    }
  } else if (rule.skillName !== null && counts.activeSkillsOnTicket.includes(rule.skillName)) {
    return ignored('ignored_active_run', `skill ${rule.skillName} already has an active run on this ticket`);
  }

  return {
    kind: 'run',
    rule,
    ticket,
    command: parsed.command,
    args: parsed.args,
    owner: { userId: owner.userId, originRunId: owner.originRunId },
  };
}

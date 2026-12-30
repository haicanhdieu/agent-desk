import type {
  AgentDto,
  AgentPluginDto,
  ConnectionDto,
  PollInterval as PollSeconds,
  ProjectConnectionDto,
  ProviderDto,
  RepoDto,
  RuleDto,
  TriggerMode,
} from '@agentdesk/contracts';
import { agentCapabilitiesOf } from '@/mocks/agent';
import { connectionCopy, triggerSideCopy } from '@/mocks/connection';
import type { PollInterval } from '@/mocks/types';
import { formatLimit } from '../duration';
import { pollIntervalLabel, webhookSideNeedsWarning } from '../projects/map';
import { relativeTime } from '../relativeTime';

const POLL_SECONDS = {
  '5 min': 300,
  '10 min': 600,
  '15 min': 900,
  '30 min': 1800,
} as const satisfies Record<PollInterval, PollSeconds>;

/** "10 min" → 600, the inverse of `pollIntervalLabel`. */
export const pollSeconds = (label: PollInterval): PollSeconds => POLL_SECONDS[label];

/** Last path segment of a repo, the default project name. */
export const repoName = (repoPath: string): string => repoPath.split('/').at(-1) ?? repoPath;

export const repoMeta = (repo: RepoDto): string =>
  `${repo.private ? 'Private' : 'Public'}, default branch ${repo.defaultBranch}`;

/** The intake modes the board connection's provider declares; none when there is no board or its provider is gone. */
export const triggerModesFor = (providers: readonly ProviderDto[], board: ConnectionDto | undefined): TriggerMode[] =>
  providers.find((p) => p.id === board?.provider)?.intake ?? [];

/** Clock time (UTC, as the fixtures and boards show it), e.g. "14:01:37". */
export const clockTime = (iso: string): string => new Date(iso).toISOString().slice(11, 19);

/**
 * Stepper detail of the credential step, e.g. "Claude Code, opus". The label comes from the capability table; a
 * kind that works without a credential (OpenCode) shows it too, and with no model it is the label alone.
 */
export const credentialDetail = (
  agent: AgentDto,
  model: string = agent.model,
  plugins?: readonly AgentPluginDto[],
): string | undefined => {
  const cap = agentCapabilitiesOf(agent.provider, plugins);
  if (!cap || (!agent.credential.set && !cap.credentialOptional)) return undefined;
  return model === '' ? cap.label : `${cap.label}, ${model}`;
};

/** SetupReady: what was heard last. */
export function lastEvent(dto: ProjectConnectionDto, now: Date): { mode: TriggerMode; at: string } {
  if (dto.mode === 'none') return { mode: 'none', at: '' };
  if (dto.mode === 'webhook') {
    const at = dto.webhook?.lastEventAt;
    const action = dto.webhook?.lastEventAction ?? 'event';
    return { mode: 'webhook', at: at ? `${action}, ${clockTime(at)}` : 'none yet' };
  }
  const at = dto.polling?.lastCheckedAt;
  return { mode: 'polling', at: at ? relativeTime(at, now) : 'not yet' };
}

const READY_SIDES = [
  { key: 'code', trigger: triggerSideCopy.repositoryTriggerTerm, label: 'Repository' },
  { key: 'board', trigger: triggerSideCopy.boardTriggerTerm, label: 'Board' },
] as const;

/**
 * SetupReady for a project with a repository: a trigger row and a listening part per side, each with its own trigger
 * mode. Null without a code side (the single Trigger row and line stay).
 */
export function readySidesOf(
  intervals: { pollIntervalSeconds: PollSeconds; codePollIntervalSeconds: PollSeconds },
  dto: ProjectConnectionDto,
  now: Date,
): {
  triggers: { label: 'Repository trigger' | 'Board trigger'; value: string }[];
  lastEvent: { sides: { label: string; text: string }[] };
} | null {
  const { code } = dto;
  if (!code) return null;
  const parts = READY_SIDES.map(({ key, trigger, label }) => {
    const side = key === 'code' ? code : dto;
    const seconds = key === 'code' ? intervals.codePollIntervalSeconds : intervals.pollIntervalSeconds;
    const value = connectionCopy.triggerSummary(side.mode, pollIntervalLabel(seconds));
    const lastEventAt = side.webhook?.lastEventAt;
    const lastCheckedAt = side.polling?.lastCheckedAt;
    const text =
      side.mode === 'none'
        ? triggerSideCopy.sideNoTrigger
        : side.mode === 'webhook'
          ? webhookSideNeedsWarning(side.webhookReady)
            ? triggerSideCopy.sideNoWebhook
            : lastEventAt
              ? `Webhook, ${side.webhook?.lastEventAction ?? 'event'} at ${clockTime(lastEventAt)}`
              : triggerSideCopy.sideWebhookNoComment
          : lastCheckedAt
            ? triggerSideCopy.sideLastChecked(relativeTime(lastCheckedAt, now))
            : 'not checked yet (polling)';
    return { trigger: { label: trigger, value }, heard: { label, text } };
  });
  // The board's row and part come first on the line, worded ("Board: ... Repository: ...").
  const [repository, board] = parts;
  if (!repository || !board) return null;
  return {
    triggers: [repository.trigger, board.trigger],
    lastEvent: { sides: [board.heard, repository.heard] },
  };
}

/** SetupReady agent row, e.g. "Claude, opus, 30 min limit, 2 at a time". */
export const agentSummary = (agent: AgentDto, maxConcurrentRuns: number | null): string =>
  `${agent.name}, ${agent.model}, ${formatLimit(agent.timeoutSeconds)} limit, ${maxConcurrentRuns ?? 'any number'} at a time`;

const WHERE = { issue: 'on issues', pr: 'on pull requests', any: 'on issues and pull requests' } as const;

/** SetupReady rules row text after the command, e.g. "on issues labelled user-story". */
export const ruleWhere = (rule: RuleDto): string => {
  const t = rule.trigger;
  if (t.type !== 'command') return '';
  return `${WHERE[t.target]}${t.labelFilter.length > 0 ? ` labelled ${t.labelFilter.join(', ')}` : ''}`;
};

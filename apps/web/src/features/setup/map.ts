import {
  AGENT_KIND_CAPABILITIES,
  type AgentDto,
  type ConnectionDto,
  type PollInterval as PollSeconds,
  type ProjectConnectionDto,
  type BoardDto,
  type ProviderDto,
  type RegistrationDto,
  type RepoDto,
  type RuleDto,
  type TriggerMode,
  type WebhookReason,
} from '@agentdesk/contracts';
import { DEFAULT_POLL_INTERVAL, triggerSideCopy, webhookReasonCopy, type SideNoun } from '@/mocks/connection';
import type { PollInterval } from '@/mocks/types';
import type { ModeProblem, ModeSide, SetupModeGroup, SetupWebhookStatus } from '@/screens/Setup1';
import { formatLimit } from '../duration';
import { pollIntervalLabel, providerDisplayName, webhookSideNeedsWarning } from '../projects/map';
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

/** Connections that offer code, in the order the API lists them. */
export const codeConnectionsOf = (connections: readonly ConnectionDto[]): ConnectionDto[] =>
  connections.filter((c) => c.capabilities.code);

/** Connections that offer a board, in the order the API lists them. */
export const boardConnectionsOf = (connections: readonly ConnectionDto[]): ConnectionDto[] =>
  connections.filter((c) => c.capabilities.board);

/** The board connection offered first: the code connection when it offers a board, else the first that does. */
export function defaultBoardConnectionId(codeConnectionId: string, connections: readonly ConnectionDto[]): string {
  const boards = boardConnectionsOf(connections);
  return (boards.find((c) => c.id === codeConnectionId) ?? boards[0])?.id ?? '';
}

/** The intake modes the board connection's provider declares; none when there is no board or its provider is gone. */
export const triggerModesFor = (providers: readonly ProviderDto[], board: ConnectionDto | undefined): TriggerMode[] =>
  providers.find((p) => p.id === board?.provider)?.intake ?? [];

/** The mode and interval picked for one group. */
export type ModePick = SetupModeGroup['value'];

/** What the mode groups are drawn from: the two connections, the picked repository and board, and what was picked. */
export interface ModeGroupsInput {
  /** The code and board connections; a group shows once its side has a working connection. */
  code: ConnectionDto | null;
  board: ConnectionDto | null;
  repo: RepoDto | null;
  boardPick: BoardDto | null;
  providers: readonly ProviderDto[];
  /** The picks so far, by group; a group with none reads Polling. */
  picks: Partial<Record<ModeSide, ModePick>>;
  /** A failed Webhook save, per group. */
  errors?: Partial<Record<ModeSide, ModeProblem>>;
}

interface SidePart {
  side: 'code' | 'board';
  connection: ConnectionDto;
  item: Pick<RepoDto, 'triggerModes' | 'webhookReason'> | null;
}

const SIDE_WORD: Record<'code' | 'board', SideNoun> = { code: 'repository', board: 'board' };
const MODE_ORDER: readonly TriggerMode[] = ['webhook', 'polling'];

/** The reason, fix, provider tip and guide link of a Webhook problem on one side. */
export function modeProblemOf(
  reason: WebhookReason,
  side: 'code' | 'board',
  connection: ConnectionDto,
  providers: readonly ProviderDto[],
): ModeProblem {
  const provider = providers.find((p) => p.id === connection.provider);
  return {
    ...webhookReasonCopy(reason, SIDE_WORD[side], providerDisplayName(connection.provider, providers)),
    ...(provider?.webhookTip && { tip: provider.webhookTip }),
    ...(provider?.docsUrl && { href: provider.docsUrl }),
  };
}

/** The modes a side can use: the picked repository's or board's own, else what its connection and provider allow. */
function modesOfPart(part: SidePart, providers: readonly ProviderDto[]): TriggerMode[] {
  if (part.item) return part.item.triggerModes;
  const provider = providers.find((p) => p.id === part.connection.provider);
  const hook = part.connection.webhook.available && (provider ? provider.intake.includes('webhook') : true);
  return hook ? ['webhook', 'polling'] : ['polling'];
}

function groupOf(side: ModeSide, parts: SidePart[], i: ModeGroupsInput): SetupModeGroup {
  const perPart = parts.map((p) => ({ part: p, modes: modesOfPart(p, i.providers) }));
  const modes = MODE_ORDER.filter((m) => perPart.every((p) => p.modes.includes(m)));
  const wanted = i.picks[side] ?? { mode: 'polling', interval: DEFAULT_POLL_INTERVAL };
  const value = modes.includes(wanted.mode) ? wanted : { ...wanted, mode: 'polling' as const };
  const offered = modes.includes('webhook');
  // The side that cannot use Webhook says why; a side that can, but failed before, shows the last failure.
  const blocked = perPart.find((p) => !p.modes.includes('webhook'));
  const unavailableReason = blocked && (blocked.part.item?.webhookReason ?? blocked.part.connection.webhook.reason);
  const failed = perPart.find((p) => p.part.item?.webhookReason);
  const failedReason = failed?.part.item?.webhookReason;
  const error = i.errors?.[side];
  const guideProvider = i.providers.find((p) => p.id === parts[0]?.connection.provider);
  const guide = {
    ...(guideProvider?.webhookTip && { tip: guideProvider.webhookTip }),
    ...(guideProvider?.docsUrl && { href: guideProvider.docsUrl }),
  };
  return {
    side,
    label: triggerSideCopy.setupModeLabel[side],
    modes,
    value,
    ...(!offered &&
      blocked &&
      unavailableReason && {
        unavailable: modeProblemOf(unavailableReason, blocked.part.side, blocked.part.connection, i.providers),
      }),
    ...(offered &&
      failed &&
      failedReason && {
        lastFailure: modeProblemOf(failedReason, failed.part.side, failed.part.connection, i.providers),
      }),
    ...(error && { error }),
    ...((guide.tip || guide.href) && { guide }),
  };
}

/**
 * The "How Agent Desk hears about new comments" groups of step 1: one `both` group when the repository and the board
 * come from the same connection, else one per side with a working connection. Every group starts on Polling.
 */
export function modeGroupsOf(i: ModeGroupsInput): SetupModeGroup[] {
  const code: SidePart | null =
    i.code?.health === 'working' ? { side: 'code', connection: i.code, item: i.repo } : null;
  const board: SidePart | null =
    i.board?.health === 'working' ? { side: 'board', connection: i.board, item: i.boardPick } : null;
  if (code && board && code.connection.id === board.connection.id) return [groupOf('both', [code, board], i)];
  return [code && groupOf('code', [code], i), board && groupOf('board', [board], i)].flatMap((g) => (g ? [g] : []));
}

/** After the project is created with one Webhook side: what the hook did, from its registration and first comment. */
export function afterCreateStateOf(
  registration: RegistrationDto,
  mode: TriggerMode,
  firstCommentAt: string | null,
): { status: SetupWebhookStatus; reason: WebhookReason | null } | null {
  if (mode !== 'webhook') return null;
  if (firstCommentAt) return { status: { state: 'received', at: clockTime(firstCommentAt) }, reason: null };
  switch (registration.status) {
    case 'pending':
      return { status: { state: 'checking' }, reason: null };
    case 'failed':
    case 'skipped':
      return { status: { state: 'failed' }, reason: registration.reason };
    case 'registered':
    case 'not_applicable':
      return { status: { state: 'waiting' }, reason: null };
  }
}

/** The one status line for every Webhook side of a project, and the reason each failed side shows. */
export function webhookStatusOf(
  dto: ProjectConnectionDto,
): { status: SetupWebhookStatus; reasons: Partial<Record<'code' | 'board', WebhookReason>> } | null {
  const sides = [
    { side: 'board' as const, ...dto },
    ...(dto.code ? [{ side: 'code' as const, ...dto.code }] : []),
  ].flatMap((s) => {
    const out = afterCreateStateOf(s.registration, s.mode, s.webhook?.lastEventAt ?? null);
    return out ? [{ side: s.side, ...out }] : [];
  });
  if (sides.length === 0) return null;
  const reasons: Partial<Record<'code' | 'board', WebhookReason>> = {};
  for (const s of sides) if (s.reason) reasons[s.side] = s.reason;
  const states = sides.map((s) => s.status);
  const pick = (state: SetupWebhookStatus['state']) => states.find((s) => s.state === state);
  const status: SetupWebhookStatus = pick('failed') ??
    pick('checking') ??
    pick('waiting') ??
    states[0] ?? { state: 'waiting' };
  return { status, reasons };
}

/** Clock time (UTC, as the fixtures and boards show it), e.g. "14:01:37". */
export const clockTime = (iso: string): string => new Date(iso).toISOString().slice(11, 19);

/**
 * Stepper detail of the credential step, e.g. "Claude Code, opus". The label comes from the capability table; a
 * kind that works without a credential (OpenCode) shows it too, and with no model it is the label alone.
 */
export const credentialDetail = (agent: AgentDto, model: string = agent.model): string | undefined => {
  const cap = AGENT_KIND_CAPABILITIES[agent.provider];
  if (!agent.credential.set && !cap.credentialOptional) return undefined;
  return model === '' ? cap.label : `${cap.label}, ${model}`;
};

export type SetupPolling =
  { state: 'checking' } | { state: 'ok'; lastChecked: string } | { state: 'failed'; reason: string };

/** Step `repo` revisited: what the server heard since the project was created. */
export function triggerProgress(dto: ProjectConnectionDto, now: Date): { pingAt?: string; polling?: SetupPolling } {
  if (dto.mode === 'webhook') {
    const at = dto.webhook?.lastEventAt;
    return at ? { pingAt: clockTime(at) } : {};
  }
  const p = dto.polling;
  const reason = p?.pausedReason ?? p?.lastError;
  if (reason) return { polling: { state: 'failed', reason: reason === 'token_revoked' ? 'token revoked' : reason } };
  if (p?.lastCheckedAt) return { polling: { state: 'ok', lastChecked: relativeTime(p.lastCheckedAt, now) } };
  return { polling: { state: 'checking' } };
}

/** SetupReady: what was heard last. */
export function lastEvent(dto: ProjectConnectionDto, now: Date): { mode: 'webhook' | 'polling'; at: string } {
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
 * SetupReady for a project whose repository and board use different connections: a trigger row and a listening part
 * per side. Null when one connection serves both (the single Trigger row and line stay).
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
    const value = side.mode === 'webhook' ? 'Webhook' : `Polling every ${pollIntervalLabel(seconds)}`;
    const lastEventAt = side.webhook?.lastEventAt;
    const lastCheckedAt = side.polling?.lastCheckedAt;
    const text =
      side.mode === 'webhook'
        ? side.registration.status === 'pending'
          ? 'Checking the webhook'
          : webhookSideNeedsWarning(side.registration)
            ? triggerSideCopy.sideNoWebhook
            : lastEventAt
              ? `Webhook, ${side.webhook?.lastEventAction ?? 'event'} at ${clockTime(lastEventAt)}`
              : triggerSideCopy.sideWebhookNoComment
        : lastCheckedAt
          ? triggerSideCopy.sideLastChecked(relativeTime(lastCheckedAt, now))
          : 'not checked yet (polling)';
    return { trigger: { label: trigger, value }, heard: { label, text } };
  });
  // The board's row and part come first on the line, as the spec words it ("Board: ... Repository: ...").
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
export const ruleWhere = (rule: RuleDto): string =>
  `${WHERE[rule.target]}${rule.labelFilter.length > 0 ? ` labelled ${rule.labelFilter.join(', ')}` : ''}`;

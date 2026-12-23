import {
  FINAL_RUN_STATUSES,
  type IgnoredEventDto,
  type LinkedTicketDto,
  type PrState,
  type ProjectConnectionDto,
  type ProjectDto,
  type ProviderDto,
  type RunListItem,
  type RunStatsDto,
} from '@agentdesk/contracts';
import { providerDisplayName } from '../projects/map';
import type { TicketKind, TicketRefProviderInfo } from '@/ds/TicketRef';
import type { RunRowRefs } from '@/components/RunRow';
import type { ProjectNoticeKind } from '@/components/ProjectNotices';
import { waitNote } from '@/screens/RunDetail';
import { connectionCopy } from '@/mocks/connection';
import type {
  ConnectionStatus,
  ConnectionWarning,
  IgnoredCommand,
  Label,
  RunSummary,
  Ticket,
  TicketGroup,
} from '@/mocks/types';
import { relativeTime, timeLeft } from '../relativeTime';
import type { RunCore } from './queries';
import { toUsageCell } from './usage.map';

const MIN = 60_000;

const pad = (n: number) => String(n).padStart(2, '0');

/** Local "HH:mm". */
export const clockTime = (iso: string): string => {
  const d = new Date(iso);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Local "13 Nov, 09:05". */
export const dateTime = (iso: string): string => {
  const d = new Date(iso);
  return `${d.getDate()} ${MONTHS[d.getMonth()]}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** Local "HH:mm" for a time on `now`'s calendar day, otherwise "13 Nov, 09:05". */
export const clockOrDateTime = (iso: string, now: Date): string =>
  new Date(iso).toDateString() === now.toDateString() ? clockTime(iso) : dateTime(iso);

/**
 * Compact largest units: "48s", "37m 48s", "30m", "3h 57m", "2d 3h 5m". Zero units are omitted, and seconds
 * are dropped from one hour on.
 */
export const formatDuration = (ms: number): string => {
  const total = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (total < 60) return `${seconds}s`;
  if (total < 3600) return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
  return [
    [days, 'd'],
    [hours, 'h'],
    [minutes, 'm'],
  ]
    .filter(([n]) => n !== 0)
    .map(([n, unit]) => `${n}${unit}`)
    .join(' ');
};

/** Ticket, comment and repo text is untrusted: only http(s) URLs become links; anything else is no link (''). */
export function safeHref(url: string): string {
  if (!/^https?:\/\//i.test(url)) return '';
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : '';
  } catch {
    return '';
  }
}

/** Label colours arrive as 6-digit hex without '#'; anything else gets no swatch. */
const labelColor = (color: string) => (/^[0-9a-f]{6}$/i.test(color) ? `#${color.toLowerCase()}` : '');

export const isFinal = (status: RunCore['status']) => FINAL_RUN_STATUSES.some((s) => s === status);

/** An agent's idle end in whole minutes (the form edits it in minutes). */
export const idleEndMinutes = (idleEndSeconds: number): number => Math.round(idleEndSeconds / 60);

function statusNote(dto: RunCore, now: Date): string | undefined {
  switch (dto.status) {
    case 'queued':
      return dto.waitReason === null ? 'Waiting for a slot' : waitNote(dto.waitReason, dto.queuePosition);
    case 'idle': {
      if (!dto.idleSince) return undefined;
      const waited = Math.max(0, Math.floor((now.getTime() - Date.parse(dto.idleSince)) / MIN));
      return `Waiting ${waited}m. Pauses after ${idleEndMinutes(dto.idleEndSeconds)}m unattended`;
    }
    case 'done': {
      if (!dto.idleSince) return undefined;
      const ago = Math.max(0, Math.floor((now.getTime() - Date.parse(dto.idleSince)) / MIN));
      return `Done ${ago}m ago. Auto-finish after ${idleEndMinutes(dto.idleEndSeconds)}m unattended`;
    }
    case 'failed':
      if (dto.failureCode === 'run_exceeds_allocation') return "Failed: run size is larger than this project's maximum";
      return dto.failureReason ?? undefined;
    case 'timed_out':
      return dto.failureReason ?? undefined;
    case 'paused':
      return dto.sessionExpiresAt ? `Can be resumed for ${timeLeft(dto.sessionExpiresAt, now)}` : 'Can be resumed';
    case 'expired':
      return 'The saved session was deleted';
    default:
      return undefined;
  }
}

/** Seconds the run's live pod has been up at `now`; 0 while no pod is up. */
const liveSeconds = (dto: RunCore, now: Date): number =>
  dto.podStartedAt === null ? 0 : Math.max(0, Math.floor((now.getTime() - Date.parse(dto.podStartedAt)) / 1000));

/**
 * Last run: how long the latest runner pod was up (still counting while it is). It stops when the pod stops or is
 * dismissed and starts again from zero with the next pod; time with no pod is never in it. None before the first pod.
 */
export function duration(dto: RunCore, now: Date): string | undefined {
  if (!dto.startedAt) return undefined;
  return formatDuration((dto.podStartedAt === null ? dto.lastPodSeconds : liveSeconds(dto, now)) * 1000);
}

/**
 * Run: the time every runner pod of the run was up, added up. Only when it differs from the last run (a second pod
 * exists), so a one-pod run shows one number.
 */
export function totalDuration(dto: RunCore, now: Date): string | undefined {
  if (!dto.startedAt) return undefined;
  const live = dto.podStartedAt === null ? 0 : liveSeconds(dto, now);
  const total = dto.podSeconds + live;
  const last = dto.podStartedAt === null ? dto.lastPodSeconds : live;
  return total === last ? undefined : formatDuration(total * 1000);
}

/** The longest task or question the run list draws; the worker already redacted and cut the text. */
const TASK_NOTE_MAX = 120;

const cut = (text: string): string => (text.length > TASK_NOTE_MAX ? `${text.slice(0, TASK_NOTE_MAX - 1)}…` : text);

/**
 * The run list's task line above `statusNote` (BR-25, BR-27, BR-30): on a running run the task text alone; on an idle
 * run "Needs you: {question}", with " (still on {task})" while a helper works, or "Still on {task}" with no question.
 * Nothing otherwise, so the existing note stands alone. The text is the DTO's (web derives no task) and stays plain.
 */
export function taskNote(dto: Pick<RunCore, 'status' | 'agentNote' | 'activity'>): string | undefined {
  const task = dto.activity?.currentTask?.text;
  const helping = (dto.activity?.activeHelpers ?? 0) > 0;
  if (dto.status === 'running') return task === undefined ? undefined : cut(task);
  if (dto.status !== 'idle') return undefined;
  const still = helping && task !== undefined ? cut(task) : undefined;
  if (dto.agentNote !== null)
    return `Needs you: ${cut(dto.agentNote)}${still === undefined ? '' : ` (still on ${still})`}`;
  return still === undefined ? undefined : `Still on ${still}`;
}

/** A pending cancel or finish ("Cancelling…") shows instead of the derived note. */
export function toRunSummary(dto: RunCore & { statusNote?: string }, now: Date): RunSummary {
  const login = dto.triggeredBy ?? '—';
  const note = dto.statusNote ?? statusNote(dto, now);
  const task = taskNote(dto);
  const time = duration(dto, now);
  const total = totalDuration(dto, now);
  const ticket = dto.ticket;
  return {
    id: dto.number,
    status: dto.status,
    ...(note !== undefined && { statusNote: note }),
    ...(task !== undefined && { taskNote: task }),
    command: dto.command === null || dto.command === '' ? '' : `/${dto.command}`,
    skill: dto.skillName ?? 'Custom prompt',
    agent: dto.agent.name,
    model: dto.agent.model,
    ...(dto.effort !== null && { effort: dto.effort }),
    // null: a run a schedule or Run now started, with no ticket.
    ticket:
      ticket === null
        ? null
        : {
            kind: ticket.kind,
            number: numberOfRef(ticket.ref),
            title: ticket.title,
            labels: ticket.labels.map((l): Label => ({ name: l.name, color: labelColor(l.color) })),
            href: safeHref(ticket.url),
          },
    // The name the spawner had when the run started: a rename never reaches past runs (BR-39).
    ...(dto.ruleName !== null && { ruleName: dto.ruleName }),
    // A schedule firing shows "Schedule · <owner>" (BR-24); the owner's name is the run's `triggeredBy`.
    ...(dto.triggerSource === 'schedule' && { triggerSource: 'schedule' as const }),
    triggeredBy: { login, bot: login.endsWith('[bot]') },
    startedAt: clockOrDateTime(dto.startedAt ?? dto.queuedAt, now),
    ...(time !== undefined && { duration: time }),
    ...(total !== undefined && { totalDuration: total }),
    usage: toUsageCell(dto.usage),
  };
}

/**
 * The trailing digits of a ref as its provider gives it (`#142`, `!5`, `FB-12`, `owner/repo#7`); 0 when it has none.
 * The ticket models the screens still draw from carry a number, so it is read from the ref and never stored or sent.
 */
export const numberOfRef = (ref: string): number => {
  const m = /(\d+)$/.exec(ref);
  return m?.[1] === undefined ? 0 : Number(m[1]);
};

/** Identity of a ticket within a project (an issue and a PR can share a number on some hosts). */
export const ticketKey = (t: { kind: string; number: number }): string => `${t.kind}:${t.number}`;

/** `ticketKey` of a ticket the API sent: its kind and the ref's number. */
const refKey = (t: { kind: TicketKind; ref: string }): string =>
  ticketKey({ kind: t.kind, number: numberOfRef(t.ref) });

/** Runs each ticket has had, by ticket key, as the server counted them (`ticketRunCount`, all statuses). */
export function ticketRunCounts(items: RunListItem[]): Map<string, number> {
  const used = new Map<string, number>();
  for (const r of items) if (r.ticket !== null) used.set(refKey(r.ticket), r.ticketRunCount);
  return used;
}

/** A linked ticket as the screens show a ticket; labels and link are cleaned like a run's own ticket. */
export function linkedTicketOf(entry: LinkedTicketDto): Ticket {
  return {
    kind: entry.kind,
    number: numberOfRef(entry.ref),
    title: entry.title,
    labels: entry.labels.map((l) => ({ name: l.name, color: labelColor(l.color) })),
    href: safeHref(entry.url),
  };
}

/** A run's ticket and change request as their providers give them, for the list rows and the run header. */
export interface RunProviderRefs {
  ticketRef: string;
  ticketProvider: TicketRefProviderInfo;
  /** The change request the run opened; null while none is open, or when the ticket is itself that pull request. */
  changeRequest: { ref: string; url: string; provider: TicketRefProviderInfo } | null;
}

/**
 * The refs a run is drawn with, each with its own provider's words (a board ticket on one tool, its change request on
 * another). Undefined until the catalog has the run's ticket provider, so the screen keeps its provider-free text.
 */
export function runRefsOf(
  run: Pick<RunCore, 'ticket' | 'ticketProvider' | 'changeRequest'>,
  providers: readonly Pick<ProviderDto, 'id' | 'displayName' | 'changeRequestLabel'>[],
): RunProviderRefs | undefined {
  const infoOf = (id: string): TicketRefProviderInfo | undefined => {
    const p = providers.find((x) => x.id === id);
    return p && { displayName: p.displayName, changeRequestLabel: p.changeRequestLabel };
  };
  const ticketProvider = infoOf(run.ticketProvider);
  // A ticketless run (a spawner's) has no ticket ref to draw.
  const ticket = run.ticket;
  if (!ticketProvider || ticket === null) return undefined;
  const cr = run.changeRequest;
  const crProvider = cr && infoOf(cr.provider);
  // A run started on a pull request has that pull request as its ticket: one ref, not two.
  const repeated = cr !== null && ticket.kind === 'pr' && ticket.ref === cr.ref;
  return {
    ticketRef: ticket.ref,
    ticketProvider,
    changeRequest: cr && crProvider && !repeated ? { ref: cr.ref, url: cr.url, provider: crProvider } : null,
  };
}

/**
 * The refs the runs list draws: a run row shows its ticket head and change request, a group header the lead ticket's
 * ref. Each is empty until the provider catalog has loaded, so the row keeps its number-built text meanwhile.
 */
export function listRefsOf(
  items: readonly RunListItem[],
  providers: readonly Pick<ProviderDto, 'id' | 'displayName' | 'changeRequestLabel'>[],
): {
  refsOf(run: RunSummary): RunRowRefs;
  groupRefsOf(group: TicketGroup): Pick<RunRowRefs, 'ticketRef' | 'ticketProvider'>;
} {
  const byNumber = new Map(items.map((r) => [r.number, r]));
  const refsOfNumber = (n: number): RunProviderRefs | undefined => {
    const item = byNumber.get(n);
    return item && runRefsOf(item, providers);
  };
  return {
    refsOf: (run) => {
      const refs = refsOfNumber(run.id);
      return refs
        ? { ticketRef: refs.ticketRef, ticketProvider: refs.ticketProvider, changeRequest: refs.changeRequest }
        : {};
    },
    groupRefsOf: (group) => {
      const head = group.ticket;
      if (head === null) return {};
      const lead = group.runs.find((r) => r.ticket?.kind === head.kind && r.ticket.number === head.number);
      const refs = lead && refsOfNumber(lead.id);
      return refs ? { ticketRef: refs.ticketRef, ticketProvider: refs.ticketProvider } : {};
    },
  };
}

/** Each listed run's linked tickets, by run number. */
export function linkedTicketsByRun(items: RunListItem[]): Map<number, LinkedTicketDto[]> {
  return new Map(items.map((r) => [r.number, r.linkedTickets]));
}

/** A run with a ticket: the ones a ticket group is made of. */
type TicketedRun = RunSummary & { ticket: Ticket };

const hasTicket = (run: RunSummary): run is TicketedRun => run.ticket !== null;

/**
 * Group identity: for a PR run, `issue:<n>` of the lowest-numbered issue in its own linked tickets; otherwise the
 * run's own ticket key. Entries of kind pr never decide a group. A ticketless run is keyed by its spawner name.
 */
export function groupKeyOf(run: Pick<RunSummary, 'ticket' | 'ruleName'>, linked: readonly LinkedTicketDto[]): string {
  // A ticketless run groups by the spawner name it was started with (BR-39).
  if (run.ticket === null) return `spawner:${run.ruleName ?? ''}`;
  if (run.ticket.kind !== 'pr') return ticketKey(run.ticket);
  const issues = linked.filter((t) => t.kind === 'issue').map((t) => numberOfRef(t.ref));
  return issues.length > 0 ? ticketKey({ kind: 'issue', number: Math.min(...issues) }) : ticketKey(run.ticket);
}

const kindLabel = (kind: TicketKind) => (kind === 'pr' ? 'PR' : 'Issue');

/**
 * "Issue #142 (1 of 10 runs) → PR #148 (1 of 10 runs), PR #150 (2 of 10 runs)" (linked already in number order).
 * `runsMax` 0 is unlimited: "Issue #142 → PR #148, PR #150", no counts.
 */
export function chainNoteOf(
  lead: { kind: TicketKind; number: number },
  leadUsed: number,
  linked: NonNullable<TicketGroup['linked']>,
  runsMax: number,
): string {
  const part = (t: { kind: TicketKind; number: number }, used: number) =>
    runsMax === 0
      ? `${kindLabel(t.kind)} #${t.number}`
      : `${kindLabel(t.kind)} #${t.number} (${used} of ${runsMax} runs)`;
  return `${part(lead, leadUsed)} → ${linked.map((l) => part(l.ticket, l.runsUsed)).join(', ')}`;
}

/**
 * One group per ticket, or per issue with its linked PRs; newest run's group first, runs inside a group oldest first.
 * `runsUsed` comes from `used` (`ticketRunCounts`: the server's count of every run the ticket has had) when given,
 * else from the lead's linked entry, else the group's own run count. Counts are per ticket and never summed.
 */
export function groupByTicket(
  runs: RunSummary[],
  maxRunsPerTicket: number,
  used?: ReadonlyMap<string, number>,
  linked?: ReadonlyMap<number, readonly LinkedTicketDto[]>,
): TicketGroup[] {
  const buckets = new Map<string, TicketedRun[]>();
  const spawned = new Map<string, RunSummary[]>();
  for (const run of runs) {
    const key = groupKeyOf(run, linked?.get(run.id) ?? []);
    if (!hasTicket(run)) {
      spawned.set(key, [...(spawned.get(key) ?? []), run]);
      continue;
    }
    const bucket = buckets.get(key);
    if (bucket) bucket.push(run);
    else buckets.set(key, [run]);
  }
  const groups = [...buckets].map(([key, bucket]): TicketGroup => {
    const sorted = [...bucket].sort((a, b) => a.id - b.id);
    const entries = sorted.flatMap((r) => linked?.get(r.id) ?? []);
    const leadRun = sorted.find((r) => ticketKey(r.ticket) === key);
    const leadEntry = entries.find((e) => refKey(e) === key);
    const ticket: Ticket | undefined = leadRun?.ticket ?? (leadEntry && linkedTicketOf(leadEntry));
    // A group is keyed by its lead: a run's own ticket or the lead entry its snapshot carries.
    if (!ticket) throw new Error(`group ${key} has no lead ticket`);
    const leadRows = sorted.filter((r) => ticketKey(r.ticket) === key).length;
    const runsUsed = Math.max(used?.get(key) ?? leadEntry?.ticketRunCount ?? 0, leadRows);
    const prs = new Map<string, { kind: TicketKind; number: number; count: number | undefined }>();
    for (const r of sorted) {
      const k = ticketKey(r.ticket);
      if (k !== key) prs.set(k, { kind: r.ticket.kind, number: r.ticket.number, count: undefined });
    }
    for (const e of entries) {
      const k = refKey(e);
      if (e.kind === 'pr' && k !== key) prs.set(k, { kind: 'pr', number: numberOfRef(e.ref), count: e.ticketRunCount });
    }
    const linkedPrs = [...prs]
      .map(([k, p]) => ({
        ticket: { kind: p.kind, number: p.number },
        runsUsed: Math.max(used?.get(k) ?? p.count ?? 0, sorted.filter((r) => ticketKey(r.ticket) === k).length),
      }))
      .sort((a, b) => a.ticket.number - b.ticket.number);
    return {
      ticket,
      runsUsed,
      runsMax: maxRunsPerTicket,
      runs: sorted,
      ...(linkedPrs.length > 0 && {
        linked: linkedPrs,
        chainNote: chainNoteOf(ticket, runsUsed, linkedPrs, maxRunsPerTicket),
      }),
    };
  });
  // The ticketless runs of one spawner: no ticket, so no per-ticket count and no limit.
  const spawnerGroups = [...spawned.values()].map((bucket): TicketGroup => ({
    ticket: null,
    ...(bucket[0]?.ruleName !== undefined && { ruleName: bucket[0].ruleName }),
    runsUsed: 0,
    runsMax: 0,
    runs: [...bucket].sort((a, b) => a.id - b.id),
  }));
  const newest = (g: TicketGroup) => Math.max(...g.runs.map((r) => r.id));
  return [...groups, ...spawnerGroups].sort((a, b) => newest(b) - newest(a));
}

const sameLocalDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** Local midnight of `now`'s day as an ISO timestamp: the `since` of `runs.stats`. */
export const startOfLocalDay = (now: Date): string =>
  new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();

/** "Today: 9 runs, 1 failed" from the server's counts of the runs queued today. */
export function todaySummary(today: RunStatsDto['today']): string {
  const { total, failed } = today;
  return `Today: ${total} ${total === 1 ? 'run' : 'runs'}${failed > 0 ? `, ${failed} failed` : ''}`;
}

const trimmed = (n: number) => String(Math.round(n * 10) / 10);

/** The Runs header line: CPU in cores and RAM in GiB, used of the project's total, and what each active spawner could still start. */
export function capacityOf(c: RunStatsDto['capacity']): { usage: string; free: string } {
  const cores = (m: number) => trimmed(m / 1000);
  const gib = (m: number) => trimmed(m / 1024);
  return {
    usage: `CPU ${cores(c.cpuMillicores.used)} / ${cores(c.cpuMillicores.total)} cores · RAM ${gib(c.memoryMiB.used)} / ${gib(c.memoryMiB.total)} GiB`,
    free:
      c.free.length === 0 ? 'no active spawner' : `free for ${c.free.map((f) => `${f.count} ${f.name}`).join(', ')}`,
  };
}

/** The pinned banner's slot sentence for an idle run. */
export function idleSlotNote(
  maxConcurrentRuns: number | null,
  waiting: number | undefined,
  idleEndSeconds: number,
): string {
  // `null` is unlimited (no effective maximum): there is no count to name.
  const holds =
    maxConcurrentRuns === null
      ? 'It holds one of your slots'
      : maxConcurrentRuns === 1
        ? 'It holds your only slot'
        : `It holds one of your ${maxConcurrentRuns} slots`;
  const queue = waiting === undefined ? '' : `, so Run ${waiting} is waiting`;
  return `${holds}${queue}. It ends on its own after ${idleEndMinutes(idleEndSeconds)} minutes with nobody attached.`;
}

/** Local "HH:mm" when the idle run ends on its own. */
export const idleEndsAt = (idleSince: string, idleEndSeconds: number): string =>
  clockTime(new Date(Date.parse(idleSince) + idleEndSeconds * 1000).toISOString());

const REASONS: Record<string, string> = {
  ignored_unauthorized: 'Not a collaborator',
  ignored_no_rule: 'No rule for this command',
  ignored_labels: "Ticket labels don't match",
  ignored_target: "Rule doesn't apply to this ticket kind",
  ignored_max_runs: 'Ticket reached its run limit',
  ignored_active_run: 'Same skill already running',
  ignored_rule_disabled: 'Rule is off',
  ignored_no_command: 'Not a command',
};

/**
 * The API stores a parsed command name without the `/` (`code-build`); for a first line that is no command
 * (ignored_no_command) it keeps that line as typed, which is shown as is.
 */
const ignoredCommand = (command: string | null): string => {
  if (command === null) return '—';
  return /^[a-z0-9-]+$/.test(command) ? `/${command}` : command;
};

/**
 * One "Ignored commands" row. The DTO has no comment URL, so the link opens the ticket (`repoUrl` + issues/pull path),
 * or the repository when the ticket is unknown.
 */
export function toIgnored(dto: IgnoredEventDto, repoUrl: string | null): IgnoredCommand {
  const kind = dto.ticketKind ?? 'issue';
  // The ref is the provider-local ticket number (`160`); an `owner/repo#160` form is read too.
  const match = dto.ticketRef === null ? null : /(?:^|#)(\d+)$/.exec(dto.ticketRef);
  const number = match?.[1] === undefined ? 0 : Number(match[1]);
  return {
    at: clockTime(dto.receivedAt),
    ticket: { kind, number },
    command: ignoredCommand(dto.command),
    author: dto.author ?? '—',
    reason: REASONS[dto.outcome] ?? 'Ignored',
    detail: dto.detail ?? '',
    // A project with no repository has no page to link an ignored command to.
    href: repoUrl === null ? null : number > 0 ? `${repoUrl}/${kind === 'pr' ? 'pull' : 'issues'}/${number}` : repoUrl,
  };
}

/**
 * The banners for a project's sides that are not set (BR-42, BR-43), and, while a run is still going, for a repository
 * connection that needs reconnecting: its git access fails at the next token refresh (BR-27).
 */
export function sideNoticesOf(
  dto: Pick<ProjectDto, 'codeConnectionId' | 'boardConnectionId' | 'codeHealth'>,
  opts: { runInProgress?: boolean } = {},
): ProjectNoticeKind[] {
  return [
    ...(dto.codeConnectionId === null ? (['no_repository'] as const) : []),
    ...(dto.boardConnectionId === null ? (['no_board'] as const) : []),
    ...(opts.runInProgress === true && dto.codeConnectionId !== null && dto.codeHealth === 'needs_reconnect'
      ? (['git_access'] as const)
      : []),
  ];
}

/** The repository's web URL from `owner/name`. */
export const repoUrlOf = (repoPath: string | null): string | null =>
  repoPath === null || repoPath === ''
    ? null
    : `https://github.com/${repoPath.split('/').map(encodeURIComponent).join('/')}`;

/** "since 11:42" today, else "since yesterday" / "since 10 Nov". */
const since = (iso: string, now: Date) => (sameLocalDay(new Date(iso), now) ? clockTime(iso) : relativeTime(iso, now));

/**
 * The banner above the runs list when commands may be missed: a silent webhook (status tone `warn`) or failing
 * polling (`err`). Healthy connections give none. Actions without an `href` are wired by the route (re-check).
 * `agentHref` is the Desk agent page; without it (the caller may not open the Desk, issue 216) the actions that link
 * there are left out.
 */
export function toConnectionWarning(
  status: ConnectionStatus & { side?: 'board' | 'code' | null },
  dto: ProjectConnectionDto,
  agentHref: string | undefined,
  now: Date,
  providers: readonly ProviderDto[] = [],
  project?: Pick<ProjectDto, 'codeProvider' | 'boardProvider'>,
): ConnectionWarning | undefined {
  if (status.tone === 'ok') return undefined;
  const details = agentHref
    ? [{ label: connectionCopy.connectionDetails, href: `${agentHref}?tab=github`, variant: 'ghost' as const }]
    : [];
  // The side that is failing: the code side only when the status names it and the project has one.
  const codeSide = status.side === 'code' && dto.code !== null;
  const sideDto = codeSide && dto.code ? dto.code : dto;
  const providerId = codeSide ? project?.codeProvider : project?.boardProvider;
  const provider = providerId ? providers.find((p) => p.id === providerId) : undefined;
  const providerName = providerId ? providerDisplayName(providerId, providers) : 'the provider';
  if (status.mode === 'webhook') {
    const last = sideDto.webhook?.lastEventAt;
    const tip = provider?.webhookTip ? `${provider.webhookTip} ` : '';
    return {
      tone: 'err',
      icon: 'warning',
      title: last
        ? `No webhooks from ${providerName} since ${since(last, now)}`
        : `No webhooks from ${providerName} yet`,
      body: `Comments posted since then have not started runs. ${tip}Or switch this ${codeSide ? 'repository' : 'board'} to polling, which needs no public URL.`,
      actions: [
        ...(agentHref
          ? [{ label: connectionCopy.switchToPolling, href: `${agentHref}?tab=github`, variant: 'primary' as const }]
          : []),
        { label: connectionCopy.checkAgain, icon: 'refresh' as const },
        ...details,
      ],
    };
  }
  const lastChecked = sideDto.polling?.lastCheckedAt;
  const revoked = sideDto.polling?.pausedReason === 'token_revoked';
  return {
    tone: 'err',
    icon: 'warning',
    title: status.text,
    body: [
      lastChecked ? `The last good check was at ${since(lastChecked, now)}.` : '',
      connectionCopy.pollingFailedBody,
      revoked ? `Reconnect ${providerName} or give it access to this ${codeSide ? 'repository' : 'board'} again.` : '',
    ]
      .filter(Boolean)
      .join(' '),
    actions: [{ label: connectionCopy.retryNow, icon: 'refresh' as const }, ...details],
  };
}

/** Ticket numbers of the PR tickets among `tickets`, as refs; issues are never asked. */
export function prRefsOf(tickets: Iterable<{ kind: TicketKind; number: number } | null>): string[] {
  const refs: string[] = [];
  // A ticketless run (a spawner's) has no ticket, so no PR to ask about.
  for (const t of tickets) if (t !== null && t.kind === 'pr') refs.push(String(t.number));
  return refs;
}

/** `prState` set when the ticket is a PR with a known state; issues and unknown refs come back unchanged. */
export function withPrState<T extends { kind: TicketKind; number: number }>(
  ticket: T,
  states: ReadonlyMap<string, PrState>,
): T & { prState?: PrState };
/** A ticketless run has no ticket: null stays null. */
export function withPrState<T extends { kind: TicketKind; number: number }>(
  ticket: T | null,
  states: ReadonlyMap<string, PrState>,
): (T & { prState?: PrState }) | null;
export function withPrState<T extends { kind: TicketKind; number: number }>(
  ticket: T | null,
  states: ReadonlyMap<string, PrState>,
): (T & { prState?: PrState }) | null {
  if (ticket === null || ticket.kind !== 'pr') return ticket;
  const prState = states.get(String(ticket.number));
  return prState === undefined ? ticket : { ...ticket, prState };
}

/** Each group's header ticket and every row's ticket through withPrState; chainNote and everything else unchanged. */
export function withPrStates(groups: TicketGroup[], states: ReadonlyMap<string, PrState>): TicketGroup[] {
  return groups.map((g) => ({
    ...g,
    ticket: withPrState(g.ticket, states),
    runs: g.runs.map((r) => ({ ...r, ticket: withPrState(r.ticket, states) })),
  }));
}

import { and, desc, eq, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { runs, type Tx } from '@agentdesk/db';
import { can } from '@agentdesk/contracts';
import type { TicketEvent } from '@agentdesk/plugin-sdk';
import { normalizeLinkedRefs } from '../providers/linked-refs';
import { isDeskAuthor } from '../router/desk-author';
import { loadAccess } from './load-access';
import { findProviderUserMapping } from './provider-user-mapping';

/** `mappedUserId` is set only for a human commenter: the Agent Desk user an admin mapped the provider user to. */
export type RunOwner =
  | { kind: 'owner'; userId: string; originRunId: string | null; mappedUserId?: string }
  | {
      kind: 'ignored';
      outcome: 'ignored_owner_unlinked' | 'ignored_owner_not_permitted';
      detail: string;
      mappedUserId?: string;
    };

export interface RunOwnerInput {
  projectId: string;
  /** The connection of the event's side (board or code): the mapping is looked up on it. */
  connectionId: string;
  event: Pick<TicketEvent, 'author' | 'authorId' | 'authorIsDesk' | 'ticketRef' | 'createdAt'>;
  botLogin: string;
  /** Issue refs the commented PR links to (`Ticket.linkedRefs`). Untrusted: normalised here. Only a bot comment reads it. */
  linkedIssueRefs?: readonly string[];
}

const unlinked = (detail: string): RunOwner => ({ kind: 'ignored', outcome: 'ignored_owner_unlinked', detail });

/** ISO-8601 instant with an explicit zone. Date.parse alone accepts forms Postgres rejects (22007), which would abort the caller's tx. */
const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

/**
 * True when the date part names a real calendar day. Date.parse rolls 2026-02-30 over to 2 March while Postgres rejects it
 * (22007). Date.UTC only does calendar arithmetic on the comment's own fields here; it is not a clock.
 */
function isRealInstant(createdAt: string): boolean {
  const m = ISO_INSTANT.exec(createdAt);
  if (!m || Number.isNaN(Date.parse(createdAt))) return false;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth;
}

interface Candidate {
  id: string;
  ownerUserId: string | null;
}

/**
 * Runs of the project whose pod could have written a comment made at `createdAt`: started_at <= createdAt and
 * (finished_at is null or createdAt <= finished_at). Both bounds are inclusive. The comment time is compared in SQL as a
 * bound parameter, so the string keeps its full precision. At most two rows: one is a match, two is ambiguous.
 */
async function activeRuns(tx: Tx, projectId: string, createdAt: string, ticketRef?: string): Promise<Candidate[]> {
  const at = sql`${createdAt}::timestamptz`;
  const conditions: (SQL | undefined)[] = [
    eq(runs.projectId, projectId),
    isNotNull(runs.startedAt),
    sql`${runs.startedAt} <= ${at}`,
    or(isNull(runs.finishedAt), sql`${at} <= ${runs.finishedAt}`),
    ticketRef === undefined ? undefined : eq(runs.ticketRef, ticketRef),
  ];
  return tx
    .select({ id: runs.id, ownerUserId: runs.ownerUserId })
    .from(runs)
    .where(and(...conditions))
    .limit(2);
}

/**
 * The nearest run on the issues a PR links to: of this project's issue runs on those refs that started at or before
 * `createdAt` and have an owner, the one that started last. Refs are untrusted and normalised; none left, no query.
 */
async function linkedIssueOrigin(
  tx: Tx,
  projectId: string,
  createdAt: string,
  linkedIssueRefs: readonly string[],
): Promise<Candidate | null> {
  const refs = normalizeLinkedRefs(linkedIssueRefs);
  if (refs.length === 0) return null;
  const at = sql`${createdAt}::timestamptz`;
  const [row] = await tx
    .select({ id: runs.id, ownerUserId: runs.ownerUserId })
    .from(runs)
    .where(
      and(
        eq(runs.projectId, projectId),
        eq(runs.ticketKind, 'issue'),
        inArray(runs.ticketRef, refs),
        isNotNull(runs.ownerUserId),
        isNotNull(runs.startedAt),
        sql`${runs.startedAt} <= ${at}`,
      ),
    )
    .orderBy(desc(runs.startedAt))
    .limit(1);
  return row ?? null;
}

/**
 * Origin of a bot comment: the nearest run on the issues the PR links to, else the single active run on the ticket,
 * else the single active run in the project; null when none or several.
 */
async function findOrigin(
  tx: Tx,
  projectId: string,
  event: RunOwnerInput['event'],
  linkedIssueRefs: readonly string[],
): Promise<Candidate | null> {
  if (!isRealInstant(event.createdAt)) return null;
  const linked = await linkedIssueOrigin(tx, projectId, event.createdAt, linkedIssueRefs);
  if (linked) return linked;
  const onTicket = await activeRuns(tx, projectId, event.createdAt, event.ticketRef);
  if (onTicket.length > 1) return null;
  if (onTicket.length === 1) return onTicket[0] ?? null;
  const inProject = await activeRuns(tx, projectId, event.createdAt);
  return inProject.length === 1 ? (inProject[0] ?? null) : null;
}

/**
 * Who a run started by this trigger comment belongs to, and whether they may start it.
 * Human: the admin-made mapping of (connectionId of the event's side, authorId). Bot (author === botLogin): the owner of the originating run of
 * this project (see findOrigin: the linked issue's run first, then the time match); zero or several, or an origin
 * without an owner, is unlinked. Then the owner must hold run:create at projectId, else not permitted. Every failure
 * is an ignored outcome (fail closed). Runs inside the caller's withOrg tx; all values are bound parameters.
 */
export async function resolveRunOwner(tx: Tx, input: RunOwnerInput): Promise<RunOwner> {
  const { projectId, connectionId, event, botLogin } = input;
  let userId: string;
  let originRunId: string | null = null;
  let mappedUserId: string | undefined;

  if (isDeskAuthor(event, botLogin)) {
    const origin = await findOrigin(tx, projectId, event, input.linkedIssueRefs ?? []);
    if (!origin) return unlinked('bot comment has no single originating run');
    if (!origin.ownerUserId) return unlinked('originating run has no owner');
    userId = origin.ownerUserId;
    originRunId = origin.id;
  } else {
    if (!event.authorId) return unlinked('commenter has no provider user id');
    const mapping = await findProviderUserMapping(tx, connectionId, event.authorId);
    if (!mapping) return unlinked('commenter is not mapped to an Agent Desk user');
    userId = mapping.userId;
    mappedUserId = mapping.userId;
  }

  const access = await loadAccess(tx, userId);
  if (!can(access, 'run:create', { projectId })) {
    return {
      kind: 'ignored',
      outcome: 'ignored_owner_not_permitted',
      detail: 'owner does not hold run:create on the project',
      ...(mappedUserId === undefined ? {} : { mappedUserId }),
    };
  }
  return { kind: 'owner', userId, originRunId, ...(mappedUserId === undefined ? {} : { mappedUserId }) };
}

/**
 * Fields for the intake log line that records the owner decision: the origin (a human commenter or the desk's own bot),
 * the outcome and, when decided, the owner and origin run ids. Ids and fixed labels only: no ticket or comment text, no
 * commenter login, no provider payload.
 */
export function runOwnerLogFields(
  owner: RunOwner,
  event: Pick<TicketEvent, 'author' | 'authorId' | 'authorIsDesk'>,
  botLogin: string,
): { origin: 'human' | 'bot'; outcome: string; ownerUserId?: string; originRunId?: string; providerUserId?: string } {
  const origin = isDeskAuthor(event, botLogin) ? 'bot' : 'human';
  // The provider user id is logged for a human only; the commenter's login is never logged.
  const who = origin === 'human' && event.authorId ? { providerUserId: event.authorId } : {};
  if (owner.kind === 'ignored') return { origin, outcome: owner.outcome, ...who };
  return {
    origin,
    outcome: 'owner',
    ownerUserId: owner.userId,
    ...(owner.originRunId === null ? {} : { originRunId: owner.originRunId }),
    ...who,
  };
}

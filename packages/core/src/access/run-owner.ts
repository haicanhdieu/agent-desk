import { createHash } from 'node:crypto';
import { and, desc, eq, isNull, or, sql } from 'drizzle-orm';
import { runCommentClaims, runs, type Tx } from '@agentdesk/db';
import { can } from '@agentdesk/contracts';
import type { TicketEvent } from '@agentdesk/plugin-sdk';
import { isDeskAuthor } from '../router/desk-author';
import { parseCommand } from '../router/parse-command';
import { loadAccess } from './load-access';
import { findProviderUserMapping } from './provider-user-mapping';

/** `mappedUserId` is set only for a human commenter: the Agent Desk user an admin mapped the provider user to. */
export type RunOwner =
  | { kind: 'owner'; userId: string; originRunId: string | null; mappedUserId?: string; claims?: number }
  | {
      kind: 'ignored';
      outcome: 'ignored_owner_unlinked' | 'ignored_owner_not_permitted';
      detail: string;
      mappedUserId?: string;
      /** Bot comments only: how many runs claimed the comment for its command. */
      claims?: number;
    }
  /** A bot comment no run claimed. */
  | { kind: 'unclaimed'; claims: 0 };

export interface RunOwnerInput {
  projectId: string;
  /** The connection of the event's side (board or code): the mapping is looked up on it. */
  connectionId: string;
  /** `body` is the comment text: a bot comment's command word picks the claims that count (see claimingRuns). */
  event: Pick<TicketEvent, 'author' | 'authorId' | 'authorIsDesk' | 'ticketRef' | 'commentId'> & { body?: string };
  botLogin: string;
  /** The wait for the broker is over, so a hook claim that waits for it counts (see claimingRuns). Default false. */
  holdOver?: boolean;
}

const unlinked = (detail: string, claims?: number): RunOwner => ({
  kind: 'ignored',
  outcome: 'ignored_owner_unlinked',
  detail,
  ...(claims === undefined ? {} : { claims }),
});

interface Claimer {
  id: string;
  ownerUserId: string | null;
}

interface Claimers {
  /** The winner by the rule of claimingRuns, or none when no claim counts yet. */
  winner: Claimer | undefined;
  /** How many runs of the project claimed the comment for this command. */
  count: number;
}

/** The SHA-256 hex digest of the comment's command word (without the slash), or null when it has none. */
function commandDigestOf(body: string | undefined): string | null {
  const command = body === undefined ? null : parseCommand(body)?.command;
  return command ? createHash('sha256').update(command, 'utf8').digest('hex') : null;
}

/**
 * The runs of the project that claimed the comment for its command (a `run_comment_claims` row says the run posted it).
 * A claim counts when it has no command digests (a single post) or its digests hold the command's digest, so a claim
 * made for another command never counts. The winner, in this order: the latest broker claim; with no broker claim,
 * nothing while a counting hook claim waits for the broker and `holdOver` is false; else the latest hook claim. Ties go
 * to the higher run id. Filtered by project as well as by org (RLS), so another project's run never counts. Every value
 * is a bound parameter.
 */
export async function claimingRuns(
  tx: Tx,
  projectId: string,
  commentId: string,
  commandDigest: string | null,
  opts: { holdOver?: boolean } = {},
): Promise<Claimers> {
  const forCommand =
    commandDigest === null
      ? isNull(runCommentClaims.commandDigests)
      : or(isNull(runCommentClaims.commandDigests), sql`${commandDigest} = any(${runCommentClaims.commandDigests})`);
  const [winner] = await tx
    .select({
      id: runs.id,
      ownerUserId: runs.ownerUserId,
      count: sql<number>`(count(*) over ())::int`,
      source: runCommentClaims.source,
      anyAwaitsBroker: sql<boolean>`bool_or(${runCommentClaims.awaitsBroker}) over ()`,
    })
    .from(runCommentClaims)
    .innerJoin(runs, eq(runs.id, runCommentClaims.runId))
    .where(
      and(
        eq(runCommentClaims.projectId, projectId),
        eq(runCommentClaims.commentId, commentId),
        eq(runs.projectId, projectId),
        forCommand,
      ),
    )
    .orderBy(
      desc(sql`${runCommentClaims.source} = 'broker'`),
      desc(runCommentClaims.createdAt),
      desc(runCommentClaims.runId),
    )
    .limit(1);
  // A broker claim sorts first, so a hook winner means there is none.
  const held = winner?.source === 'hook' && winner.anyAwaitsBroker && opts.holdOver !== true;
  return winner && !held
    ? { winner: { id: winner.id, ownerUserId: winner.ownerUserId }, count: winner.count }
    : { winner: undefined, count: 0 };
}

/**
 * Who a run started by this trigger comment belongs to, and whether they may start it.
 * Human: the admin-made mapping of (connectionId of the event's side, authorId). Bot (author === botLogin): the owner of the
 * run of this project that claimed the comment for its command, a broker claim before a hook claim and then the latest
 * (see claimingRuns); no claim that counts yet is `unclaimed`, a winner without an owner is unlinked. Then the owner must hold run:create at projectId, else not permitted. Every failure
 * is an ignored outcome (fail closed). Runs inside the caller's withOrg tx; all values are bound parameters.
 */
export async function resolveRunOwner(tx: Tx, input: RunOwnerInput): Promise<RunOwner> {
  const { projectId, connectionId, event, botLogin } = input;
  let userId: string;
  let originRunId: string | null = null;
  let mappedUserId: string | undefined;

  let claims: number | undefined;

  if (isDeskAuthor(event, botLogin)) {
    const claimers = await claimingRuns(tx, projectId, event.commentId, commandDigestOf(event.body), {
      holdOver: input.holdOver,
    });
    claims = claimers.count;
    const origin = claimers.winner;
    if (!origin) return { kind: 'unclaimed', claims: 0 };
    if (!origin.ownerUserId) return unlinked('claiming run has no owner', claims);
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
      ...(claims === undefined ? {} : { claims }),
      ...(mappedUserId === undefined ? {} : { mappedUserId }),
    };
  }
  return {
    kind: 'owner',
    userId,
    originRunId,
    ...(mappedUserId === undefined ? {} : { mappedUserId }),
    ...(claims === undefined ? {} : { claims }),
  };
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
): {
  origin: 'human' | 'bot';
  outcome: string;
  ownerUserId?: string;
  originRunId?: string;
  providerUserId?: string;
  claims?: number;
} {
  const origin = isDeskAuthor(event, botLogin) ? 'bot' : 'human';
  // The provider user id is logged for a human only; the commenter's login is never logged.
  const who = origin === 'human' && event.authorId ? { providerUserId: event.authorId } : {};
  if (owner.kind === 'unclaimed') return { origin: 'bot', outcome: 'unclaimed', claims: 0 };
  const claims = owner.claims === undefined ? {} : { claims: owner.claims };
  if (owner.kind === 'ignored') return { origin, outcome: owner.outcome, ...claims, ...who };
  return {
    origin,
    outcome: 'owner',
    ownerUserId: owner.userId,
    ...(owner.originRunId === null ? {} : { originRunId: owner.originRunId }),
    ...claims,
    ...who,
  };
}

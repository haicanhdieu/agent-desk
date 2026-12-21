import { and, eq } from 'drizzle-orm';
import { runCommentClaims, runs, type Tx } from '@agentdesk/db';
import { can } from '@agentdesk/contracts';
import type { TicketEvent } from '@agentdesk/plugin-sdk';
import { isDeskAuthor } from '../router/desk-author';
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
      /** Bot comments only: how many runs claimed the comment. */
      claims?: number;
    }
  /** A bot comment no run claimed. */
  | { kind: 'unclaimed'; claims: 0 };

export interface RunOwnerInput {
  projectId: string;
  /** The connection of the event's side (board or code): the mapping is looked up on it. */
  connectionId: string;
  event: Pick<TicketEvent, 'author' | 'authorId' | 'authorIsDesk' | 'ticketRef' | 'commentId'>;
  botLogin: string;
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

/**
 * The distinct runs of the project that claimed the comment (a `run_comment_claims` row says the run posted it). At most
 * two rows: one is the origin, two is ambiguous. Filtered by project as well as by org (RLS), so another project's run
 * never counts. The comment id is a bound parameter.
 */
export async function claimingRuns(tx: Tx, projectId: string, commentId: string): Promise<Claimer[]> {
  return tx
    .selectDistinct({ id: runs.id, ownerUserId: runs.ownerUserId })
    .from(runCommentClaims)
    .innerJoin(runs, eq(runs.id, runCommentClaims.runId))
    .where(
      and(
        eq(runCommentClaims.projectId, projectId),
        eq(runCommentClaims.commentId, commentId),
        eq(runs.projectId, projectId),
      ),
    )
    .limit(2);
}

/**
 * Who a run started by this trigger comment belongs to, and whether they may start it.
 * Human: the admin-made mapping of (connectionId of the event's side, authorId). Bot (author === botLogin): the owner of the
 * one run of this project that claimed the comment (see claimingRuns); no claim is `unclaimed`, several claims or a
 * claimer without an owner is unlinked. Then the owner must hold run:create at projectId, else not permitted. Every failure
 * is an ignored outcome (fail closed). Runs inside the caller's withOrg tx; all values are bound parameters.
 */
export async function resolveRunOwner(tx: Tx, input: RunOwnerInput): Promise<RunOwner> {
  const { projectId, connectionId, event, botLogin } = input;
  let userId: string;
  let originRunId: string | null = null;
  let mappedUserId: string | undefined;

  let claims: number | undefined;

  if (isDeskAuthor(event, botLogin)) {
    const claimers = await claimingRuns(tx, projectId, event.commentId);
    claims = claimers.length;
    const [origin] = claimers;
    if (!origin) return { kind: 'unclaimed', claims: 0 };
    if (claimers.length > 1) return unlinked('comment claimed by more than one run', claims);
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

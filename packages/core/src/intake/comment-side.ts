import { and, eq, or, type SQL } from 'drizzle-orm';
import { runs } from '@agentdesk/db';
import type { TicketSide } from '@agentdesk/contracts';
import type { TicketKind } from '@agentdesk/plugin-sdk';

/** What the side rule reads of a project: where its repository and its board are. */
export interface SideProject {
  board: { id?: string; provider: string } | null;
  code: { id?: string; provider: string };
  repoPath: string;
  boardPath: string;
}

/** Whether the board is the repository itself, on the same or on another connection. */
export function boardIsRepository(p: SideProject): boolean {
  return p.board !== null && p.board.provider === p.code.provider && p.boardPath === p.repoPath;
}

/**
 * The side of the project a comment belongs to: a pull or merge request of the repository is the repository's, an issue
 * of the repository is the board's when the board is that repository and the repository's otherwise. `event.side` is
 * where the comment was seen: a board that is elsewhere keeps its tickets.
 */
export function commentSide(event: { side: TicketSide; ticketKind?: TicketKind }, project: SideProject): TicketSide {
  if (!boardIsRepository(project)) return event.side;
  if (event.ticketKind === 'pr') return 'code';
  return event.ticketKind === 'issue' ? 'board' : event.side;
}

/**
 * The runs of one side's ticket (a ref is only unique within a side). On a shared connection, pull request runs made
 * before the side rule are on the board side and still belong to the repository.
 */
export function runsOfSide(project: SideProject, side: TicketSide): SQL | undefined {
  const own = eq(runs.ticketSide, side);
  const shared = side === 'code' && boardIsRepository(project) && project.board?.id === project.code.id;
  return shared ? or(own, and(eq(runs.ticketSide, 'board'), eq(runs.ticketKind, 'pr'))) : own;
}

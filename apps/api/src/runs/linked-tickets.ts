import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { runs, type Tx } from '@agentdesk/db';
import { TicketKind, TicketSide, type LinkedTicketDto, type TicketDto } from '@agentdesk/contracts';

type RunRow = typeof runs.$inferSelect;

/**
 * The side a run's ticket is on: a ref is only unique within a side. On a shared connection, pull request runs made
 * before the side rule are on the board side and belong to the repository (as `runsOfSide` counts them).
 */
export function sideOfRun(run: { ticketSide: string; ticketKind: string | null }, shared: boolean): TicketSide {
  return shared && run.ticketKind === 'pr' ? 'code' : TicketSide.parse(run.ticketSide);
}

/** Identity of a ticket within a project. */
export const sideKey = (side: TicketSide, ref: string): string => `${side}:${ref}`;

/** The issue links of each PR: for the page's PR refs, and for PRs whose links overlap the page's issue refs or
 *  the refs of the page PRs' links (one statement, CTE + distinct on). */
export interface NewestLink {
  ref: string;
  /** The provider's links from the PR's newest run that has any, plus the issues whose runs opened the PR. */
  refs: string[];
  /** An issue run of the project opened this PR: true for every run of the PR, whatever its own snapshot. */
  opened: boolean;
}

/**
 * The change requests issue runs of the project created (`run_change_requests`, ADR 0106), as `(pr_ref, issue_ref)`
 * over the PRs that have runs. Matched on the URL, not the ref: a ticket side may be another repository, where the same number is another change request.
 * The results are bare refs, so two repositories of one project with the same `#n` still merge, as they do for the
 * provider's links. The provider's closing links alone miss a PR that only mentions its issue (`Refs #n`).
 * A filter narrows the join by ref (the `(project_id, ticket_ref)` index); without one it covers the whole project.
 */
export const openedEdges = (projectId: string, filter: { prRefs?: SQL; issueRefs?: SQL } = {}): SQL => sql`
  select distinct pr.ticket_ref as pr_ref, issue.ticket_ref as issue_ref
  from run_change_requests created
  join runs issue on issue.id = created.run_id
  join runs pr on pr.ticket_url = created.url
  where created.project_id = ${projectId}
    and issue.project_id = ${projectId} and issue.ticket_kind = 'issue'
    and pr.project_id = ${projectId} and pr.ticket_kind = 'pr'
    ${filter.prRefs ? sql`and pr.ticket_ref = any(${filter.prRefs})` : sql``}
    ${filter.issueRefs ? sql`and issue.ticket_ref = any(${filter.issueRefs})` : sql``}`;

/** Refs in natural order, as the provider writes them: `#2` before `#10`, `FB-9` before `FB-10`. */
export const compareRefs = (a: string, b: string): number => a.localeCompare(b, 'en', { numeric: true });

/** Newest run snapshot per ref (distinct on (ticket_ref) … order by ticket_ref, queued_at desc, id desc). */
export interface TicketSnapshot {
  ref: string;
  side: TicketSide;
  kind: TicketKind;
  title: string;
  url: string;
  labels: TicketDto['labels'];
}

const LinkRows = z.array(
  z.object({
    ticket_ref: z.string(),
    linked_issue_refs: z.array(z.string()),
    opened: z.boolean(),
  }),
);

/** A bound-parameter text[] (an empty list is a literal empty array, which `array[]` could not type). */
const textArray = (values: string[]): SQL =>
  values.length === 0
    ? sql`'{}'::text[]`
    : sql`array[${sql.join(
        values.map((v) => sql`${v}`),
        sql`, `,
      )}]::text[]`;

export async function newestLinks(
  tx: Tx,
  projectId: string,
  pagePrRefs: string[],
  pageIssueRefs: string[],
): Promise<NewestLink[]> {
  if (pagePrRefs.length === 0 && pageIssueRefs.length === 0) return [];
  const prs = textArray(pagePrRefs);
  const result = await tx.execute(sql`
    with opened_page as (${openedEdges(projectId, { prRefs: prs })}),
    page_prs as (
      select distinct on (ticket_ref) ticket_ref, linked_issue_refs
      from runs
      where project_id = ${projectId} and ticket_kind = 'pr' and cardinality(linked_issue_refs) > 0
        and ticket_ref = any(${prs})
      order by ticket_ref, queued_at desc, id desc
    ),
    wanted as (
      select coalesce(array_agg(distinct r), '{}'::text[]) as refs
      from (
        select unnest(linked_issue_refs) as r from page_prs
        union
        select unnest(${textArray(pageIssueRefs)}) as r
        union
        select issue_ref as r from opened_page
      ) u
    ),
    opened_wanted as (${openedEdges(projectId, { issueRefs: sql`(select refs from wanted)::text[]` })}),
    candidates as (
      select distinct ticket_ref
      from runs
      where project_id = ${projectId} and ticket_kind = 'pr' and linked_issue_refs && (select refs from wanted)
      union
      select pr_ref from opened_wanted
    ),
    newest as (
      select distinct on (ticket_ref) ticket_ref, linked_issue_refs
      from runs
      where project_id = ${projectId} and ticket_kind = 'pr' and cardinality(linked_issue_refs) > 0
        and ticket_ref in (select ticket_ref from candidates)
      order by ticket_ref, queued_at desc, id desc
    ),
    opened_candidates as (
      ${openedEdges(projectId, { prRefs: sql`array(select ticket_ref from candidates union select unnest(${prs}))` })}
    ),
    edges as (
      select ticket_ref, unnest(linked_issue_refs) as issue_ref, false as opened from newest
      union all
      select pr_ref, issue_ref, true from opened_candidates
    )
    select ticket_ref, array_agg(distinct issue_ref) as linked_issue_refs, bool_or(opened) as opened
    from edges
    group by ticket_ref
    having ticket_ref = any(${prs}) or array_agg(issue_ref) && (select refs from wanted)
  `);
  return LinkRows.parse(result.rows).map((r) => ({
    ref: r.ticket_ref,
    refs: r.linked_issue_refs,
    opened: r.opened,
  }));
}

/** The newest snapshot of each ticket with one of these refs, by `sideKey`. */
export async function newestSnapshots(
  tx: Tx,
  projectId: string,
  refs: string[],
  shared: boolean,
): Promise<Map<string, TicketSnapshot>> {
  const out = new Map<string, TicketSnapshot>();
  const unique = [...new Set(refs)];
  if (unique.length === 0) return out;
  const found = await tx
    .selectDistinctOn([runs.ticketRef, runs.ticketSide, runs.ticketKind], {
      id: runs.id,
      queuedAt: runs.queuedAt,
      ref: runs.ticketRef,
      ticketSide: runs.ticketSide,
      ticketKind: runs.ticketKind,
      title: runs.ticketTitle,
      url: runs.ticketUrl,
      labels: runs.ticketLabels,
    })
    .from(runs)
    .where(and(eq(runs.projectId, projectId), inArray(runs.ticketRef, unique)))
    .orderBy(runs.ticketRef, runs.ticketSide, runs.ticketKind, desc(runs.queuedAt), desc(runs.id));
  // Newest last, so that it wins where two stored rows are one ticket.
  found.sort((a, b) => a.queuedAt.getTime() - b.queuedAt.getTime() || a.id.localeCompare(b.id));
  for (const f of found) {
    // The IN filter leaves only runs with a ticket; the columns are nullable for ticketless runs.
    if (f.ref === null || f.ticketKind === null) continue;
    const side = sideOfRun(f, shared);
    out.set(sideKey(side, f.ref), {
      ref: f.ref,
      side,
      kind: TicketKind.parse(f.ticketKind),
      title: f.title ?? '',
      url: f.url ?? '',
      labels: f.labels,
    });
  }
  return out;
}

/** Pure: each page row's linkedTickets by the contract rules (Global Constraints). Refs with count 0 or no
 *  snapshot are dropped; a ref whose snapshot kind is 'pr' is never a lead. `counts` and `snapshots` are by
 *  `sideKey`. A link names a ref only: its issue is looked for where the PR's repository keeps issues first. */
export function assembleLinkedTickets(
  rows: Pick<RunRow, 'id' | 'ticketRef' | 'ticketKind' | 'ticketSide' | 'linkedIssueRefs'>[],
  links: NewestLink[],
  counts: ReadonlyMap<string, number>,
  snapshots: ReadonlyMap<string, TicketSnapshot>,
  project: { shared: boolean; boardIsRepository: boolean },
): Map<string, LinkedTicketDto[]> {
  const entry = (key: string): LinkedTicketDto | null => {
    const s = snapshots.get(key);
    const n = counts.get(key) ?? 0;
    if (!s || n < 1) return null;
    return {
      ref: s.ref,
      kind: s.kind,
      title: s.title,
      url: s.url,
      labels: s.labels,
      ticketSide: s.side,
      ticketRunCount: n,
    };
  };
  const present = (keys: string[]): LinkedTicketDto[] => keys.flatMap((k) => entry(k) ?? []);
  const refOf = (key: string): string => snapshots.get(key)?.ref ?? '';
  const byRef = (a: string, b: string): number => compareRefs(refOf(a), refOf(b));

  /** The key of the issue a PR on `prSide` means by `ref`; undefined when no side has it with runs. */
  const issueKey = (ref: string, prSide: TicketSide): string | undefined => {
    const own: TicketSide = prSide === 'board' || project.boardIsRepository ? 'board' : 'code';
    return [own, own === 'board' ? ('code' as const) : ('board' as const)]
      .map((side) => sideKey(side, ref))
      .find((k) => snapshots.get(k)?.kind === 'issue' && (counts.get(k) ?? 0) > 0);
  };

  // The lead issue of each PR: the first issue (natural ref order) with runs among its newest link's refs.
  const leadByPr = new Map<string, string>();
  const prsByLead = new Map<string, string[]>();
  const openedPrs = new Set<string>();
  for (const link of links) {
    for (const prSide of TicketSide.options) {
      const pr = sideKey(prSide, link.ref);
      if (snapshots.get(pr)?.kind !== 'pr' || !entry(pr)) continue;
      if (link.opened) openedPrs.add(pr);
      const lead = link.refs.flatMap((r) => issueKey(r, prSide) ?? []).sort(byRef)[0];
      if (lead === undefined) continue;
      leadByPr.set(pr, lead);
      prsByLead.set(lead, [...(prsByLead.get(lead) ?? []), pr]);
    }
  }
  for (const [lead, prs] of prsByLead) {
    prsByLead.set(lead, prs.sort(byRef));
  }

  const out = new Map<string, LinkedTicketDto[]>();
  for (const row of rows) {
    // A ticketless run (a schedule or Run now run) links to nothing.
    if (row.ticketRef === null) {
      out.set(row.id, []);
      continue;
    }
    const own = sideKey(sideOfRun(row, project.shared), row.ticketRef);
    if (row.ticketKind === 'pr') {
      // A provider link counts only for a run that froze one; an opened link counts for every run of the PR.
      const linked = row.linkedIssueRefs.length > 0 || openedPrs.has(own);
      const lead = linked ? leadByPr.get(own) : undefined;
      out.set(
        row.id,
        lead === undefined ? [] : present([lead, ...(prsByLead.get(lead) ?? []).filter((k) => k !== own)]),
      );
    } else {
      out.set(row.id, present(prsByLead.get(own) ?? []));
    }
  }
  return out;
}

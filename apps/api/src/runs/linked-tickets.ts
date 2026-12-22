import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { runs, type Tx } from '@agentdesk/db';
import { TicketKind, type LinkedTicketDto, type TicketDto } from '@agentdesk/contracts';

type RunRow = typeof runs.$inferSelect;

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
 * The change requests issue runs of the project opened, as `(pr_ref, issue_ref)` over the PRs that have runs. Matched
 * on the URL, not the ref: a ticket side may be another repository, where the same number is another change request.
 * The results are bare refs, so two repositories of one project with the same `#n` still merge, as they do for the
 * provider's links. The provider's closing links alone miss a PR that only mentions its issue (`Refs #n`).
 * A filter narrows the join by ref (the `(project_id, ticket_ref)` index); without one it covers the whole project.
 */
export const openedEdges = (projectId: string, filter: { prRefs?: SQL; issueRefs?: SQL } = {}): SQL => sql`
  select distinct pr.ticket_ref as pr_ref, issue.ticket_ref as issue_ref
  from runs issue
  join runs pr on pr.ticket_url = issue.change_request_url
  where issue.project_id = ${projectId} and issue.ticket_kind = 'issue'
    and pr.project_id = ${projectId} and pr.ticket_kind = 'pr'
    ${filter.prRefs ? sql`and pr.ticket_ref = any(${filter.prRefs})` : sql``}
    ${filter.issueRefs ? sql`and issue.ticket_ref = any(${filter.issueRefs})` : sql``}`;

/** Refs in natural order, as the provider writes them: `#2` before `#10`, `FB-9` before `FB-10`. */
export const compareRefs = (a: string, b: string): number => a.localeCompare(b, 'en', { numeric: true });

/** Newest run snapshot per ref (distinct on (ticket_ref) … order by ticket_ref, queued_at desc, id desc). */
export interface TicketSnapshot {
  ref: string;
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

export async function newestSnapshots(tx: Tx, projectId: string, refs: string[]): Promise<Map<string, TicketSnapshot>> {
  const out = new Map<string, TicketSnapshot>();
  const unique = [...new Set(refs)];
  if (unique.length === 0) return out;
  const found = await tx
    .selectDistinctOn([runs.ticketRef], {
      ref: runs.ticketRef,
      kind: runs.ticketKind,
      title: runs.ticketTitle,
      url: runs.ticketUrl,
      labels: runs.ticketLabels,
    })
    .from(runs)
    .where(and(eq(runs.projectId, projectId), inArray(runs.ticketRef, unique)))
    .orderBy(runs.ticketRef, desc(runs.queuedAt), desc(runs.id));
  for (const f of found) {
    // The IN filter leaves only runs with a ticket; the columns are nullable for ticketless runs.
    if (f.ref === null || f.kind === null) continue;
    out.set(f.ref, {
      ref: f.ref,
      kind: TicketKind.parse(f.kind),
      title: f.title ?? '',
      url: f.url ?? '',
      labels: f.labels,
    });
  }
  return out;
}

/** Pure: each page row's linkedTickets by the contract rules (Global Constraints). Refs with count 0 or no
 *  snapshot are dropped; a ref whose snapshot kind is 'pr' is never a lead. */
export function assembleLinkedTickets(
  rows: Pick<RunRow, 'id' | 'ticketRef' | 'ticketKind' | 'linkedIssueRefs'>[],
  links: NewestLink[],
  counts: ReadonlyMap<string, number>,
  snapshots: ReadonlyMap<string, TicketSnapshot>,
): Map<string, LinkedTicketDto[]> {
  const entry = (ref: string): LinkedTicketDto | null => {
    const s = snapshots.get(ref);
    const n = counts.get(ref) ?? 0;
    if (!s || n < 1) return null;
    return {
      ref: s.ref,
      kind: s.kind,
      title: s.title,
      url: s.url,
      labels: s.labels,
      ticketRunCount: n,
    };
  };
  const present = (refs: string[]): LinkedTicketDto[] => refs.flatMap((r) => entry(r) ?? []);

  // The lead issue of each PR: the first issue (natural ref order) with runs among its newest link's refs.
  const leadByPr = new Map<string, string>();
  const prsByLead = new Map<string, string[]>();
  for (const link of links) {
    const lead = link.refs
      .flatMap((r) => {
        const s = snapshots.get(r);
        return s && s.kind === 'issue' && (counts.get(r) ?? 0) > 0 ? [s] : [];
      })
      .sort((a, b) => compareRefs(a.ref, b.ref))[0];
    if (!lead || !entry(link.ref)) continue;
    leadByPr.set(link.ref, lead.ref);
    prsByLead.set(lead.ref, [...(prsByLead.get(lead.ref) ?? []), link.ref]);
  }
  for (const [lead, prRefs] of prsByLead) {
    prsByLead.set(lead, prRefs.sort(compareRefs));
  }

  const openedPrs = new Set(links.filter((l) => l.opened).map((l) => l.ref));
  const out = new Map<string, LinkedTicketDto[]>();
  for (const row of rows) {
    // A ticketless run (a schedule or Run now run) links to nothing.
    if (row.ticketRef === null) {
      out.set(row.id, []);
      continue;
    }
    if (row.ticketKind === 'pr') {
      // A provider link counts only for a run that froze one; an opened link counts for every run of the PR.
      const linked = row.linkedIssueRefs.length > 0 || openedPrs.has(row.ticketRef);
      const lead = linked ? leadByPr.get(row.ticketRef) : undefined;
      out.set(
        row.id,
        lead === undefined ? [] : present([lead, ...(prsByLead.get(lead) ?? []).filter((r) => r !== row.ticketRef)]),
      );
    } else {
      out.set(row.id, present(prsByLead.get(row.ticketRef) ?? []));
    }
  }
  return out;
}

import { FINAL_RUN_STATUSES } from '@agentdesk/contracts';
import type { ReactNode } from 'react';
import { AppLink, Avatar, Icon, LabelChip, StatusBadge, TicketRef } from '@/ds';
import type { TicketRefProviderInfo } from '@/ds/TicketRef';
import type { RunSummary, TicketGroup } from '@/mocks/types';
import styles from './RunList.module.css';
import { UsageCell } from './UsageCell';

const initialsOf = (login: string) =>
  login
    .split(/[-_.\s]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]!.toUpperCase())
    .join('');

export function TicketGroupRow({
  group,
  colSpan,
  ticketRef,
  ticketProvider,
}: {
  group: TicketGroup;
  colSpan: number;
  /** The ref as its provider gives it; with `ticketProvider` it replaces the number-built text and link name. */
  ticketRef?: string;
  ticketProvider?: TicketRefProviderInfo;
}) {
  const { ticket } = group;
  const merged = (group.linked?.length ?? 0) > 0;
  if (!ticket) {
    // The ticketless runs of one spawner (a schedule or Run now): no ticket, no per-ticket count, nothing to open.
    return (
      <tr className={styles.grp}>
        <td colSpan={colSpan}>
          <div className={styles.grpRow}>
            <SpawnedBy name={group.ruleName} />
          </div>
        </td>
      </tr>
    );
  }
  return (
    <tr className={styles.grp}>
      <td colSpan={colSpan}>
        <div className={styles.grpRow}>
          {ticketProvider ? (
            <TicketRef
              refText={ticketRef ?? `#${ticket.number}`}
              kind={ticket.kind}
              provider={ticketProvider}
              href={ticket.href}
              prState={ticket.prState}
            />
          ) : (
            <TicketRef kind={ticket.kind} number={ticket.number} href={ticket.href} prState={ticket.prState} />
          )}
          <b className={styles.grpTitle} title={ticket.title}>
            {ticket.title}
          </b>
          {ticket.labels.map((l) => (
            <LabelChip key={l.name} name={l.name} color={l.color} />
          ))}
          {group.chainNote && (
            <span className={styles.chain} title={merged ? group.chainNote : undefined}>
              {group.chainNote}
            </span>
          )}
          <span className={styles.grow} />
          {!merged && group.runsMax > 0 && (
            <span className={`${styles.faint} ${styles.num}`}>
              {group.runsUsed} of {group.runsMax} runs
            </span>
          )}
          {ticket.href && (
            <a
              href={ticket.href}
              target="_blank"
              rel="noopener noreferrer"
              className={styles.faint}
              aria-label={ticketProvider ? `Open in ${ticketProvider.displayName}` : `Open #${ticket.number} in GitHub`}
            >
              <Icon name="external" size={13} />
            </a>
          )}
        </div>
      </td>
    </tr>
  );
}

/** In place of a ticket: the clock and "Spawned by <name>", the name frozen when the run started. */
function SpawnedBy({ name }: { name?: string }) {
  return (
    <span className={styles.actorRow}>
      <Icon name="clock" size={13} />
      <span>
        Spawned by <b>{name ?? 'a spawner'}</b>
      </span>
    </span>
  );
}

export interface RunRowChangeRequest {
  /** The change request as its provider gives it: "#148", "!5". */
  ref: string;
  url: string;
  provider: TicketRefProviderInfo;
}

export interface RunRowProps {
  run: RunSummary;
  /** Connector to the ticket group row above; `none` when the list is not grouped. */
  tree: 'mid' | 'last' | 'none';
  href: string;
  actions?: ReactNode;
  /** The ticket ref as the board gives it ("FB-12"). With `ticketProvider` it replaces the number-built text. */
  ticketRef?: string;
  ticketProvider?: TicketRefProviderInfo;
  /** The change request the run opened; null or absent draws no second ref. */
  changeRequest?: RunRowChangeRequest | null;
}

/** The provider refs of a run's row, as the list gives them per run. */
export type RunRowRefs = Pick<RunRowProps, 'ticketRef' | 'ticketProvider' | 'changeRequest'>;

function OpenIn({ provider, url }: { provider: string; url: string }) {
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" className={styles.faint} aria-label={`Open in ${provider}`}>
      <Icon name="external" size={13} />
    </a>
  );
}

export function RunRow({ run, tree, href, actions, ticketRef, ticketProvider, changeRequest }: RunRowProps) {
  const idle = run.status === 'idle';
  const { ticket, triggeredBy } = run;
  return (
    <tr className={[styles.child, idle && styles.needs].filter(Boolean).join(' ')}>
      <td className={styles.runCell}>
        {tree !== 'none' && (
          <span className={[styles.tree, tree === 'mid' && styles.mid].filter(Boolean).join(' ')} aria-hidden="true" />
        )}
        <AppLink href={href} className={`${styles.num} ${styles.runLink}`}>
          Run {run.id}
        </AppLink>
      </td>
      <td data-label="Status">
        <StatusBadge status={run.status} variant={idle ? 'pill' : 'text'} />
        {run.taskNote && (
          <div className={styles.taskNote} title={run.taskNote}>
            {run.taskNote}
          </div>
        )}
        {run.statusNote && <div className={styles.note}>{run.statusNote}</div>}
      </td>
      <td data-label="Ticket">
        {!ticket ? (
          <SpawnedBy name={run.ruleName} />
        ) : ticketProvider ? (
          <span className={styles.actorRow}>
            <TicketRef
              refText={ticketRef ?? `#${ticket.number}`}
              kind={ticket.kind}
              provider={ticketProvider}
              prState={ticket.prState}
            />
            {ticket.href && <OpenIn provider={ticketProvider.displayName} url={ticket.href} />}
            {changeRequest && (
              <>
                <TicketRef refText={changeRequest.ref} kind="pr" provider={changeRequest.provider} />
                <OpenIn provider={changeRequest.provider.displayName} url={changeRequest.url} />
              </>
            )}
          </span>
        ) : (
          <TicketRef
            kind={ticket.kind}
            number={ticket.number}
            short={ticket.kind === 'issue'}
            href={ticket.href}
            prState={ticket.prState}
          />
        )}
        {/* Grouped runs already sit under a header that shows the title. */}
        {ticket && tree === 'none' && (
          <div className={styles.ticketTitle} title={ticket.title}>
            {ticket.title}
          </div>
        )}
      </td>
      <td className={styles.rule} data-label="Spawner">
        {run.command ? (
          <span title={run.command}>{run.command}</span>
        ) : run.ruleName ? (
          <span title={run.ruleName}>{run.ruleName}</span>
        ) : (
          <span className={styles.faint}>—</span>
        )}
        <div className={styles.agentLine} title={`${run.agent} · ${run.model}`}>
          {run.agent} · {run.model}
        </div>
      </td>
      <td className={styles.actor} data-label="Triggered by">
        {run.triggerSource === 'schedule' ? (
          // BR-24: a schedule firing; the visible word names the decorative clock.
          <span className={styles.actorRow}>
            <Icon name="clock" size={14} />
            Schedule · {triggeredBy.login}
          </span>
        ) : (
          <span className={styles.actorRow}>
            <Avatar
              size="sm"
              kind={triggeredBy.bot ? 'bot' : 'user'}
              initials={triggeredBy.initials ?? initialsOf(triggeredBy.login)}
            />
            {triggeredBy.login}
          </span>
        )}
      </td>
      <td className={`${styles.num} ${styles.muted}`} data-label="Started">
        {run.startedAt}
      </td>
      <td className={styles.num} data-label="Duration">
        {run.duration === undefined ? (
          <span className={styles.faint}>—</span>
        ) : FINAL_RUN_STATUSES.some((s) => s === run.status) ? (
          // #655: a finished run shows one number, the whole run (with one pod that is its last run).
          <span title="Run: every runner pod added up">{run.totalDuration ?? run.duration}</span>
        ) : (
          <span className={styles.durations}>
            <span title="Last run: how long the latest runner pod was up">
              <span className="sr-only">Last run </span>
              {run.duration}
            </span>
            {run.totalDuration !== undefined && (
              <span className={styles.durationTotal} title="Run: every runner pod added up">
                {run.totalDuration} total
              </span>
            )}
          </span>
        )}
      </td>
      <UsageCell usage={run.usage} />
      <td className={styles.actions}>{actions}</td>
    </tr>
  );
}

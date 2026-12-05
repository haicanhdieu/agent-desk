import { Icon, LabelChip, TicketRef } from '@/ds';
import type { TicketRefProviderInfo } from '@/ds/TicketRef';
import type { Ticket } from '../mocks/types';
import styles from './SidePanel.module.css';

export interface TicketSummaryProps {
  ticket: Ticket;
  diffstat?: string;
  /** The ticket ref as its board gives it. With `ticketProvider` it replaces the number-built text. */
  ticketRef?: string;
  ticketProvider?: TicketRefProviderInfo;
  /** The change request the run opened; null or absent draws no second ref. */
  changeRequest?: { ref: string; url: string; provider: TicketRefProviderInfo } | null;
}

function OpenInLink({ provider, url }: { provider: string; url: string }) {
  return (
    <a className={styles.tsLink} href={url} target="_blank" rel="noopener noreferrer">
      Open in {provider}
      <Icon name="external" size={12} />
    </a>
  );
}

export function TicketSummary({ ticket, diffstat, ticketRef, ticketProvider, changeRequest }: TicketSummaryProps) {
  return (
    <div className={styles.tsBody}>
      <div className={styles.tsTop}>
        {ticketProvider ? (
          <TicketRef
            refText={ticketRef ?? `#${ticket.number}`}
            kind={ticket.kind}
            provider={ticketProvider}
            prState={ticket.prState}
          />
        ) : (
          <TicketRef kind={ticket.kind} number={ticket.number} prState={ticket.prState} />
        )}
        <OpenInLink provider={ticketProvider?.displayName ?? 'GitHub'} url={ticket.href} />
      </div>
      {changeRequest && (
        <div className={styles.tsTop}>
          <TicketRef refText={changeRequest.ref} kind="pr" provider={changeRequest.provider} />
          <OpenInLink provider={changeRequest.provider.displayName} url={changeRequest.url} />
        </div>
      )}
      {diffstat ? (
        // Pull request: plain title with the diffstat inline.
        <div className={styles.tsPlain}>
          {ticket.title} <span className="num faint">{diffstat}</span>
        </div>
      ) : (
        <div className={styles.tsTitle}>{ticket.title}</div>
      )}
      {(ticket.labels.length > 0 || ticket.state) && (
        <div className={styles.tsMeta}>
          {ticket.labels.map((l) => (
            <LabelChip key={l.name} name={l.name} color={l.color} />
          ))}
          {ticket.state && <span className={styles.tsState}>{ticket.state}</span>}
        </div>
      )}
    </div>
  );
}

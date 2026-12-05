import { Icon } from './Icon';
import { prStateTokens, type PrState } from './tokens';
import styles from './Chips.module.css';

export type TicketKind = 'issue' | 'pr';

const prStateClass: Record<PrState, string> = {
  open: styles.prOpen,
  draft: styles.prDraft,
  merged: styles.prMerged,
  closed: styles.prClosed,
};

export interface TicketIconProps {
  kind: TicketKind;
  /** Live PR state. Used only for a PR; missing or unknown stays neutral. */
  prState?: PrState;
  size?: number;
}

export function TicketIcon({ kind, prState, size = 14 }: TicketIconProps) {
  if (kind !== 'pr') return <Icon name="issue" size={size} />;
  if (!prState) return <Icon name="pull-request" size={size} />;
  const { label } = prStateTokens[prState];
  return (
    <span className={`${styles.prIcon} ${prStateClass[prState]}`} title={label}>
      <Icon name="pull-request" size={size} aria-label={label} />
    </span>
  );
}

export interface TicketRefProviderInfo {
  displayName: string;
  /** The provider's word for a change request: "Pull request", "Merge request". */
  changeRequestLabel: string;
}

interface TicketRefBaseProps {
  kind: TicketKind;
  /** Absolute http(s) URL of the ticket. Empty or missing renders plain text, never a broken link. */
  href?: string;
  /** Live PR state; colours the glyph only. Ignored for an issue. */
  prState?: PrState;
}

/** A ref as the provider gives it ("#148", "!5", "FB-12", "ABC-12"): shown verbatim, never rebuilt from a number. */
export interface ProviderTicketRefProps extends TicketRefBaseProps {
  refText: string;
  provider: TicketRefProviderInfo;
}

/** The pre-provider shape, kept until Task 29 moves the other callers onto `refText`. */
export interface LegacyTicketRefProps extends TicketRefBaseProps {
  number: number;
  short?: boolean;
}

export type TicketRefProps = ProviderTicketRefProps | LegacyTicketRefProps;

export function TicketRef(props: TicketRefProps) {
  const { kind, href, prState } = props;
  let text: string;
  let word: string | null = null;
  if ('refText' in props) {
    text = props.refText;
    word = kind === 'pr' ? props.provider.changeRequestLabel : 'Ticket';
  } else {
    text = props.short ? `#${props.number}` : `${kind === 'pr' ? 'PR' : 'Issue'} #${props.number}`;
  }
  const content = (
    <>
      <TicketIcon kind={kind} prState={prState} />
      {/* A flex container drops this space visually; it keeps the accessible name "Merged PR #148". */}{' '}
      {word && (
        <>
          <span className="sr-only">{word}</span>{' '}
        </>
      )}
      <span className={styles.tref}>{text}</span>
    </>
  );
  if (!href) return <span className={styles.kind}>{content}</span>;
  // External, so a plain anchor (not AppLink) that opens a new window without handing it window.opener.
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={`${styles.kind} ${styles.trefLink}`}>
      {content}
    </a>
  );
}

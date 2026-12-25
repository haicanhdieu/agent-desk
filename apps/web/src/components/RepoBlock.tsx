import type { ConnectionHealth } from '@agentdesk/contracts';
import { useId, type ReactNode } from 'react';
import { AppLink, Icon, InlineStatus, type IconName } from '@/ds';
import styles from './Chrome.module.css';

export interface RepoBlockProps {
  owner: string;
  name: string;
  branch: string | null;
  /**
   * The repository side's status; `off` is a side whose provider plugin is no longer installed (Unavailable).
   * `connection`: the connection itself is the problem (needs reconnect, unavailable), so the text links to Connections.
   */
  status?: { tone: 'ok' | 'warn' | 'err' | 'off'; text: string; connection?: true };
  repoUrl: string;
  /**
   * The board side with its own health: `owner/name` (the owner named once), or "Same repository" when the board is
   * the repository itself. The provider shows in the tooltip. `url`: the board's own page (the code host's issues),
   * when known, which the name links to. Without it only the repository shows.
   */
  board?: {
    provider: string;
    owner?: string;
    name: string;
    health: ConnectionHealth;
    sameRepository?: boolean;
    url?: string;
  };
  /** Where a side whose connection is not working links (Connections); absent for people who may not open it. */
  connectionsHref?: string;
}

const STATUS_TONE = { warn: 'idle', err: 'err', off: 'off' } as const;
const BOARD_PROBLEM = {
  needs_reconnect: { tone: 'idle', text: 'Needs reconnect', icon: 'warning' },
  unavailable: { tone: 'off', text: 'Unavailable', icon: 'info' },
} as const;

function Problem({
  tone,
  icon,
  text,
  href,
}: {
  tone: 'idle' | 'err' | 'off';
  icon: IconName;
  text: string;
  href: string | undefined;
}) {
  const status = (
    <InlineStatus tone={tone} icon={<Icon name={icon} size={12} />}>
      {text}
    </InlineStatus>
  );
  return href === undefined ? (
    status
  ) : (
    <AppLink href={href} className={styles.repoProblem}>
      {status}
    </AppLink>
  );
}

function Side({
  label,
  icon,
  children,
  problem,
}: {
  label: string;
  icon: IconName;
  children: ReactNode;
  problem?: ReactNode;
}) {
  const id = useId();
  return (
    <section className={styles.repoSide} aria-labelledby={id}>
      <span className={styles.repoRow}>
        <span id={id} className={styles.repoSideIcon} role="img" aria-label={label}>
          <Icon name={icon} size={13} />
        </span>
        {children}
      </span>
      {problem}
    </section>
  );
}

/** The working side's dot, named Connected; its tooltip keeps the status text (e.g. "Polling every 30 min"). */
const OkDot = ({ title = 'Connected' }: { title?: string }) => (
  <span className={styles.okDot} role="img" aria-label="Connected" title={title} />
);

function Path({ owner, name, title }: { owner?: string; name: string; title: string }) {
  return (
    <span className={styles.repoPath} title={title}>
      {owner !== undefined && owner !== '' && <span className={styles.repoOwner}>{owner}/</span>}
      <span className={styles.repoLeaf}>{name}</span>
    </span>
  );
}

/** The name is the link to the provider's page (new tab) with a small external icon; plain text without a page. */
function NameLink({ href, label, children }: { href: string | undefined; label?: string; children: ReactNode }) {
  if (href === undefined || href === '') return children;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={styles.repoLink}
      {...(label !== undefined && { 'aria-label': label })}
    >
      {children}
      <span className={styles.repoExt}>
        <Icon name="external" size={12} />
      </span>
    </a>
  );
}

export function RepoBlock({ owner, name, branch, status, repoUrl, board, connectionsHref }: RepoBlockProps) {
  const repoPath = `${owner}/${name}`;
  const boardPath = board === undefined ? '' : board.owner ? `${board.owner}/${board.name}` : board.name;
  return (
    <div className={styles.repoBlock}>
      <Side
        label="Repository"
        icon="branch"
        problem={
          status && status.tone !== 'ok' ? (
            <Problem
              tone={STATUS_TONE[status.tone]}
              icon="warning"
              text={status.text}
              href={status.connection ? connectionsHref : undefined}
            />
          ) : undefined
        }
      >
        <NameLink href={repoUrl} label={`${owner} / ${name}`}>
          <Path owner={owner} name={name} title={branch ? `${repoPath} · ${branch}` : repoPath} />
        </NameLink>
        {branch && <span className={styles.srOnly}>, branch {branch}</span>}
        {status?.tone === 'ok' && <OkDot title={status.text} />}
      </Side>
      {board && (
        <Side
          label="Board"
          icon="issue"
          problem={
            board.health === 'working' ? undefined : <Problem {...BOARD_PROBLEM[board.health]} href={connectionsHref} />
          }
        >
          <NameLink href={board.url}>
            {board.sameRepository ? (
              <span className={styles.repoSame} title={`${board.provider} · ${boardPath}`}>
                Same repository
              </span>
            ) : (
              <Path
                {...(board.owner !== undefined && { owner: board.owner })}
                name={board.name}
                title={`${board.provider} · ${boardPath}`}
              />
            )}
          </NameLink>
          {board.health === 'working' && <OkDot />}
        </Side>
      )}
    </div>
  );
}

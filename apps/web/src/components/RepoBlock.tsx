import type { ConnectionHealth } from '@agentdesk/contracts';
import { Icon, InlineStatus, StatusIcon } from '@/ds';
import styles from './Chrome.module.css';

export interface RepoBlockProps {
  owner: string;
  name: string;
  branch: string | null;
  /** The repository side's health; `off` is a side whose provider plugin is no longer installed (Unavailable). */
  status?: { tone: 'ok' | 'warn' | 'err' | 'off'; text: string };
  repoUrl: string;
  /** The board side, "{provider} · {account} / {name}" with its own health. Without it only the repository shows. */
  board?: { provider: string; account: string; name: string; health: ConnectionHealth; url?: string };
}

const STATUS_TONE = { warn: 'idle', err: 'err', off: 'off' } as const;

export function RepoBlock({ owner, name, branch, status, repoUrl, board }: RepoBlockProps) {
  return (
    <>
      <section className={styles.repoBlock} aria-labelledby="repo-block-heading">
        <div className={styles.grpH} id="repo-block-heading">
          Repository
        </div>
        <div className={styles.grpBody}>
          <span className={styles.repoName}>
            {repoUrl === '' ? (
              <>
                <span className={styles.repoOrg}>{owner} /</span> {name}
              </>
            ) : (
              <a href={repoUrl} target="_blank" rel="noopener noreferrer" className={styles.nameLink}>
                <span className={styles.repoOrg}>{owner} /</span> {name}
                <span className={styles.nameIcon}>
                  <Icon name="external" size={12} />
                </span>
              </a>
            )}
          </span>
          {branch && (
            <span className={styles.repoLine}>
              <Icon name="branch" size={13} />
              <span className="mono">{branch}</span>
            </span>
          )}
          {status?.tone === 'ok' && (
            <span className={styles.connected}>
              <StatusIcon status="succeeded" size={12} />
              <span className="muted">{status.text}</span>
            </span>
          )}
          {status && status.tone !== 'ok' && (
            <InlineStatus tone={STATUS_TONE[status.tone]} icon={<Icon name="warning" size={12} />}>
              {status.text}
            </InlineStatus>
          )}
        </div>
      </section>
      {board && (
        <section className={styles.repoBlock} aria-labelledby="board-block-heading">
          <div className={styles.grpH} id="board-block-heading">
            Board
          </div>
          <div className={styles.grpBody}>
            <span className={styles.repoName}>
              <span className={styles.repoOrg}>
                {board.provider} · {board.account} /
              </span>
              {board.url === undefined ? (
                board.name
              ) : (
                <a href={board.url} target="_blank" rel="noopener noreferrer" className={styles.nameLink}>
                  {board.name}
                  <span className={styles.nameIcon}>
                    <Icon name="external" size={12} />
                  </span>
                </a>
              )}
            </span>
            {board.health === 'working' && (
              <span className={styles.connected}>
                <StatusIcon status="succeeded" size={12} />
                <span className="muted">Connected</span>
              </span>
            )}
            {board.health === 'needs_reconnect' && (
              <InlineStatus tone="idle" icon={<Icon name="warning" size={12} />}>
                Needs reconnect
              </InlineStatus>
            )}
            {board.health === 'unavailable' && (
              <InlineStatus tone="off" icon={<Icon name="info" size={12} />}>
                Unavailable
              </InlineStatus>
            )}
          </div>
        </section>
      )}
    </>
  );
}

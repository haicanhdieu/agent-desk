import { AppLink, Button, IconButton, Icon, InlineStatus, Popover, StatusBadge, StatusIcon } from '@/ds';
import { connectionCopy } from '@/mocks/connection';
import type { Project } from '@/mocks/types';
import composites from './Composites.module.css';
import styles from './Entry.module.css';
import { useRowMenu } from './useRowMenu';

export interface ProjectRowProps {
  project: Project;
  /** The project's runs; also the More menu's Runs. */
  href: string;
  /** The More menu's "Agent & settings" link (the agent page, which opens on its Agents tab); left out without it (the caller may not open the Desk). */
  settingsHref?: string;
  /** Where "Resume setup" goes (the project's unfinished wizard step); the button is left out without it. */
  resumeHref?: string;
  /** Where "Switch to polling" goes on a silent-webhook warning (project settings); the button is left out without it. */
  switchToPollingHref?: string;
  /** Switches the failing side to Polling in place; wins over `switchToPollingHref`. Left out for a role that may not edit the project. */
  onSwitchToPolling?: () => void;
  /** The More menu's Delete project item; the item is left out without it (the caller may not delete projects). */
  onDelete?: () => void;
  /** The project's board, "{Provider} · {board}", drawn under the repository when its tool differs from the code host. */
  board?: { provider: string; name: string };
  /**
   * The project's Connections page, for the "Connect" link on a row with no repository. Given only to a project admin
   * (`connection:create` on this project); without it the row says "No repository connected" and nothing more.
   */
  connectHref?: string;
}

export function ProjectRow({
  project: p,
  href,
  settingsHref,
  resumeHref,
  switchToPollingHref,
  onSwitchToPolling,
  onDelete,
  board,
  connectHref,
}: ProjectRowProps) {
  const { tone, mode, text } = p.connection;
  const noRepository = p.repo === '';
  const { menuAt, open, moreRef, toggleMenu, closeMenu } = useRowMenu();

  return (
    <tr>
      <td className={styles.projectCell}>
        <AppLink href={href} className={styles.name}>
          {p.name}
        </AppLink>
        {noRepository ? (
          <span className={styles.repo}>
            No repository connected
            {connectHref !== undefined && (
              <>
                {' '}
                <AppLink href={connectHref} aria-label={`Connect a repository for ${p.name}`}>
                  Connect
                </AppLink>
              </>
            )}
          </span>
        ) : (
          <span className={styles.repo} title={p.repo}>
            {p.repo}
          </span>
        )}
        {board && (
          <span className={styles.repo} title={`${board.provider} · ${board.name}`}>
            {board.provider} · {board.name}
          </span>
        )}
      </td>
      <td className={styles.connection} data-label="Connection">
        {tone === 'ok' && (
          <span className={styles.okRow}>
            <span title="status: succeeded" className={styles.glyph}>
              <StatusIcon status="succeeded" size={12} title="status: succeeded" />
            </span>
            {text}
          </span>
        )}
        {tone === 'warn' && (
          <>
            <InlineStatus tone="idle" icon={<Icon name="warning" size={14} />}>
              {text}
            </InlineStatus>
            {mode === 'webhook' && onSwitchToPolling !== undefined && (
              <span className={styles.connAction}>
                <Button
                  size="sm"
                  onClick={onSwitchToPolling}
                  aria-label={`${connectionCopy.switchToPolling} for ${p.name}`}
                >
                  {connectionCopy.switchToPolling}
                </Button>
              </span>
            )}
            {mode === 'webhook' && onSwitchToPolling === undefined && switchToPollingHref !== undefined && (
              <span className={styles.connAction}>
                <Button
                  size="sm"
                  href={switchToPollingHref}
                  aria-label={`${connectionCopy.switchToPolling} for ${p.name}`}
                >
                  {connectionCopy.switchToPolling}
                </Button>
              </span>
            )}
          </>
        )}
        {tone === 'err' && (
          <InlineStatus
            tone="err"
            icon={
              <span title="status: failed" className={styles.glyph}>
                <StatusIcon status="failed" size={12} title="status: failed" />
              </span>
            }
          >
            {text}
          </InlineStatus>
        )}
      </td>
      <td data-label="Needs you">
        {p.needsYou > 0 ? (
          <StatusBadge status="idle" variant="pill">
            {p.needsYou} {p.needsYou === 1 ? 'run' : 'runs'}
          </StatusBadge>
        ) : (
          <span className={styles.noneText}>None</span>
        )}
      </td>
      <td className="num" data-label="Running">
        {p.running}
      </td>
      <td className="num" data-label="Queued">
        {p.queued}
      </td>
      <td className={styles.lastRun} data-label="Last run">
        {p.lastRun}
      </td>
      <td className={styles.end}>
        {resumeHref !== undefined && (
          <Button size="sm" href={resumeHref} aria-label={`Resume setup for ${p.name}`}>
            Resume setup
          </Button>
        )}
        <span ref={moreRef}>
          <IconButton
            icon="more"
            aria-label={`More for ${p.name}`}
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={toggleMenu}
          />
          <Popover
            open={open}
            label={`Actions for ${p.name}`}
            onClose={closeMenu}
            style={{ position: 'fixed', top: menuAt?.top, right: menuAt?.right, padding: 6, gap: 2 }}
          >
            <Button variant="ghost" size="sm" className={composites.menuAction} href={href} onClick={closeMenu}>
              Runs
            </Button>
            {settingsHref !== undefined && (
              <Button
                variant="ghost"
                size="sm"
                className={composites.menuAction}
                href={settingsHref}
                onClick={closeMenu}
              >
                Agent &amp; settings
              </Button>
            )}
            {onDelete !== undefined && (
              <Button
                variant="danger"
                size="sm"
                icon="trash"
                className={composites.menuAction}
                onClick={() => {
                  closeMenu();
                  onDelete();
                }}
              >
                Delete project
              </Button>
            )}
          </Popover>
        </span>
      </td>
    </tr>
  );
}

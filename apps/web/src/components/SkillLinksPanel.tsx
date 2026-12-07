import type { AgentSkillLinksDto, CreateSkillLinksResponse, SkillLinksResponse } from '@agentdesk/contracts';
import { Banner, Button, LabelChip, Skeleton } from '@/ds';
import styles from './SkillLinksPanel.module.css';

export interface SkillLinksPanelProps {
  /** The links of every configured agent; absent while loading or when the load failed. */
  links?: SkillLinksResponse;
  loading?: boolean;
  /** The load failed: a retry is offered. */
  failed?: boolean;
  /** The agent whose links are being created now. */
  creatingAgentId?: string;
  /** What the last repair did: shown until dismissed, so a partial failure names the paths that need attention. */
  result?: { agentId: string; response: CreateSkillLinksResponse };
  onCreate?(agentId: string): void;
  onRetry?(): void;
  onDismissResult?(): void;
}

const isWebUrl = (url: string) => /^https?:\/\//i.test(url);

function StateChip({ agent }: { agent: AgentSkillLinksDto }) {
  if (agent.state === 'linked') return <LabelChip name="Linked" tone="idle" />;
  if (agent.state === 'conflict') return <LabelChip name="Needs attention" />;
  return <LabelChip name={`${agent.missing.length} missing`} />;
}

function ResultNotice({
  result,
  agent,
  onDismiss,
}: {
  result: NonNullable<SkillLinksPanelProps['result']>;
  agent: AgentSkillLinksDto | undefined;
  onDismiss?(): void;
}) {
  const { change, created, conflicts } = result.response;
  const pending = change?.kind === 'change_request';
  const who = agent ? agent.name : 'The agent';
  const title =
    created.length === 0
      ? `Nothing to create for ${who}`
      : pending
        ? `Symlinks for ${who} submitted for review`
        : `Symlinks created for ${who}`;
  return (
    <Banner
      tone={conflicts.length > 0 ? 'warn' : 'ok'}
      live="polite"
      title={title}
      actions={
        <>
          {change?.kind === 'change_request' && isWebUrl(change.url) && (
            <Button
              variant="primary"
              size="sm"
              icon="external"
              href={change.url}
              target="_blank"
              rel="noopener noreferrer"
            >
              View change request
            </Button>
          )}
          {onDismiss && (
            <Button variant="ghost" size="sm" onClick={onDismiss}>
              Dismiss
            </Button>
          )}
        </>
      }
    >
      {created.length > 0 && (
        <p>
          {change?.kind === 'change_request'
            ? `Not merged yet: ${change.targetBranch} has no new link until it is. `
            : 'Created: '}
          <span className="mono">{created.join(', ')}</span>
        </p>
      )}
      {conflicts.length > 0 && (
        <p>
          Left alone, because the path is already taken by something else:{' '}
          <span className="mono">{conflicts.join(', ')}</span>
        </p>
      )}
    </Banner>
  );
}

/**
 * Whether each configured agent can load the project's shared skills (`.agent/skills`) through a symlink in its own
 * folder, and the action that creates the missing ones. Drawn only when there is something to say.
 */
export function SkillLinksPanel({
  links,
  loading = false,
  failed = false,
  creatingAgentId,
  result,
  onCreate,
  onRetry,
  onDismissResult,
}: SkillLinksPanelProps) {
  if (loading) {
    return (
      <div className={styles.panel} role="status" aria-busy="true" aria-label="Agent skill links">
        <Skeleton variant="text" lines={2} />
      </div>
    );
  }
  if (failed) {
    return (
      <Banner
        tone="err"
        title="Could not check the agent symlinks"
        actions={
          onRetry && (
            <Button variant="ghost" size="sm" onClick={onRetry}>
              Retry
            </Button>
          )
        }
      >
        The skills still work. Try again in a moment.
      </Banner>
    );
  }
  // No shared skills: there is nothing to link, so no action would make sense.
  if (!links || links.skillCount === 0 || links.agents.length === 0) return null;
  const resultAgent = result ? links.agents.find((a) => a.agentId === result.agentId) : undefined;
  // Agents that share a provider folder are one row each (the page lists agents), all with the same state.
  return (
    <section className={styles.panel} aria-label="Agent skill links">
      {result && <ResultNotice result={result} agent={resultAgent} onDismiss={onDismissResult} />}
      <ul className={styles.rows}>
        {links.agents.map((a) => (
          <li key={a.agentId} className={styles.row}>
            <span className={styles.who}>
              <b>{a.name}</b> <span className="faint">({a.provider})</span>
            </span>
            <span className={`mono faint ${styles.folder}`}>{a.folder}/</span>
            <StateChip agent={a} />
            {a.missing.length > 0 && (
              <Button
                size="sm"
                variant="primary"
                disabled={creatingAgentId !== undefined}
                onClick={() => onCreate?.(a.agentId)}
              >
                {creatingAgentId === a.agentId ? 'Creating…' : 'Create missing symlinks'}
              </Button>
            )}
            {a.conflicts.length > 0 && (
              <span className={`faint ${styles.conflicts}`} role="note">
                Already exists, not a link to the shared skill: <span className="mono">{a.conflicts.join(', ')}</span>
              </span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

import type { ReactNode } from 'react';
import { Banner, Button, Icon, InlineStatus, LabelChip, StatusIcon } from '@/ds';
import { CodeBlock, KeyValue, SetupLayout } from '@/components';
import { connectionCopy as c, DEFAULT_PROVIDER_NAME, triggerSideCopy as t } from '@/mocks/connection';
import type { TriggerMode } from '@/mocks/types';
import { DEFAULT_CREDENTIAL_DETAIL, setupSteps } from './setupSteps';
import styles from './Screens.module.css';

export interface SetupReadyProps {
  projectName: string;
  /** Where "Exit setup" goes; the org's Projects page by default. */
  exitHref?: string;
  /** The project's repository; empty or null for a project with none. */
  repo: string | null;
  /** The label the first rule needs, if any. */
  label?: { name: string; color?: string };
  /** The comment that triggers the first rule. Absent when setup finished without a rule. */
  command?: string;
  summary: { term: string; value: ReactNode }[];
  /**
   * One row per side, in place of the "Trigger" row of `summary` (appended when `summary` has none): "Trigger" when
   * there is one side only, else "Repository trigger" and "Board trigger".
   */
  triggers?: { label: 'Trigger' | 'Repository trigger' | 'Board trigger'; value: string }[];
  /**
   * What was heard last: a webhook delivery, or the last polling check. With `sides`, one line part per side
   * ("Board: Webhook set up, no comment yet.").
   */
  lastEvent: { mode: TriggerMode; at: string } | { sides: { label: string; text: string }[] };
  skills?: string;
  credentialDetail?: string;
  issuesHref?: string;
  runsHref?: string;
  /** Where to add a rule later; shown when there is no rule yet. */
  rulesHref?: string;
  /** False hides the Add a rule action (the viewer cannot create rules). Display only: the API decides. */
  canAddRule?: boolean;
  /** Workspace setup warning (warn, don't block): the project still goes live. */
  warning?: { title: string; detail: string; href?: string };
  /** Display name of the code host (`ProviderDto.displayName`). */
  providerName?: string;
}

export function SetupReady({
  projectName,
  exitHref,
  repo,
  label,
  command,
  summary,
  lastEvent,
  skills = 'code-build, code-review',
  credentialDetail = DEFAULT_CREDENTIAL_DETAIL,
  issuesHref = repo ? `https://github.com/${repo}/issues` : undefined,
  runsHref = '#',
  rulesHref = '#',
  canAddRule = true,
  warning,
  providerName = DEFAULT_PROVIDER_NAME,
  triggers,
}: SetupReadyProps) {
  const triggerRows = triggers?.map((r) => ({ term: r.label, value: r.value }));
  const rows = triggerRows
    ? summary.some((r) => r.term === c.triggerTerm)
      ? summary.flatMap((r) => (r.term === c.triggerTerm ? triggerRows : [r]))
      : [...summary, ...triggerRows]
    : summary;
  return (
    <SetupLayout
      projectName={projectName}
      exitHref={exitHref}
      steps={setupSteps({ repo, credential: credentialDetail, skills, withWorkspace: true })}
      current={4}
      ready="Ready to trigger"
      header={
        <div className={styles.readyHead}>
          <InlineStatus tone="ok" icon={<StatusIcon status="succeeded" size={16} />}>
            Project ready
          </InlineStatus>
          {command ? (
            <>
              <h1 className={styles.readyTitle}>Trigger your first run from {providerName}</h1>
              {repo && (
                <p className={`muted ${styles.readyIntro}`}>
                  Open or create an issue in <span className="mono">{repo}</span>, add the label, and post this comment:
                </p>
              )}
            </>
          ) : (
            <>
              <h1 className={styles.readyTitle}>Add a spawner to trigger runs</h1>
              <p className={`muted ${styles.readyIntro}`}>
                Nothing in <span className="mono">{repo}</span> can start a run until a spawner maps a comment command
                to a skill or prompt.
              </p>
            </>
          )}
        </div>
      }
    >
      {warning && (
        <Banner
          tone="warn"
          icon={<Icon name="warning" size={16} />}
          title={warning.title}
          centered
          actions={
            warning.href ? (
              <Button size="sm" href={warning.href}>
                Open workspace setup
              </Button>
            ) : undefined
          }
        >
          {warning.detail}
        </Banner>
      )}
      {command ? (
        <CodeBlock
          caption={
            label ? (
              <>
                Comment on an issue labelled <LabelChip name={label.name} color={label.color} />
              </>
            ) : (
              'Comment on an issue'
            )
          }
          code={command}
          onCopy={() => {
            void navigator.clipboard?.writeText(command);
          }}
        />
      ) : (
        <Banner tone="off" icon={<Icon name="warning" size={16} />} title="No spawner yet">
          You skipped this step. Add a spawner to let a comment command start a run.
        </Banner>
      )}
      <div className={styles.actions}>
        {command
          ? issuesHref && (
              <Button variant="primary" icon="external" href={issuesHref}>
                Open issues in {providerName}
              </Button>
            )
          : canAddRule && (
              <Button variant="primary" href={rulesHref}>
                Add a spawner
              </Button>
            )}
        <Button href={runsHref}>Go to runs</Button>
      </div>
      <Banner tone="off" icon={<StatusIcon status="starting" size={16} />} iconColor="var(--run)">
        <b className={styles.semi}>{c.listeningTitle}</b> {c.listeningBody}{' '}
        {'sides' in lastEvent
          ? lastEvent.sides.map((s) => t.sideListening(s.label, s.text)).join(' ')
          : `${
              lastEvent.mode === 'none'
                ? c.noTrigger
                : lastEvent.mode === 'webhook'
                  ? c.lastEvent(lastEvent.at)
                  : c.lastChecked(lastEvent.at)
            }.`}
      </Banner>
      <div className={styles.summaryBlock}>
        <h2 className="h3">What you set up</h2>
        <KeyValue items={rows} termWidth={120} />
      </div>
    </SetupLayout>
  );
}

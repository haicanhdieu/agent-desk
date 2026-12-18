import { useState } from 'react';
import { SkillName } from '@agentdesk/contracts';
import { Banner, Button, CommandChip, Field, IconButton, LabelChip, SegmentedControl, TextInput } from '@/ds';
import {
  CodeEditor,
  CommitBar,
  ConfirmDeleteDialog,
  EmptyState,
  Pagination,
  SkillDiff,
  SkillLinksPanel,
  SkillList,
  SkillPreviewPane,
  type SkillLinksPanelProps,
  type SkillPreviewPaneProps,
  type PaginationProps,
} from '../components';
import type { Skill } from '../mocks/types';
import styles from '@/screens/Screens.module.css';
import { DeskFrame, type DeskFrameData } from '@/screens/DeskFrame';

type View = 'edit' | 'preview' | 'diff';

/** A skill change that was submitted for review (a pending change request), not merged. */
export interface SkillSubmission {
  /** 'save' for a create or edit, 'delete' for a removal. */
  action: 'save' | 'delete';
  sourceBranch: string;
  targetBranch: string;
  /** Where the change request is; untrusted, drawn as a link only when it is http(s). */
  url: string;
}

const isWebUrl = (url: string) => /^https?:\/\//i.test(url);

export interface DeskSkillsProps {
  /** The project, its connection and the setup warning. */
  frame: DeskFrameData;
  skills: Skill[];
  activeName?: string;
  /** The editor's skill. Defaults to the one named `activeName` in `skills`, else the first; pass it when the list is a page that may not hold it. */
  active?: Skill;
  /** The paging control under the skill list; not drawn without skills. */
  pagination?: PaginationProps;
  dirty?: boolean;
  /** 1-based lines marked as changed in the editor. */
  changedLines?: number[];
  view?: View;
  /** Story-only: the draft starts from this text instead of the skill's body. */
  initialDraft?: string;
  /** Story-only: loaders for the Preview view. The defaults load the real modules. */
  preview?: Pick<SkillPreviewPaneProps, 'load' | 'loadMermaid'>;
  /** Name of the skill whose delete confirmation is open. */
  deleting?: string;
  /** Rule commands (e.g. "/code-e2e") that use the skill being deleted. */
  rulesUsing?: string[];
  commitMessage?: string;
  /** The repo folders searched for skills, in order; absent while they are not known: no folder is named. */
  folders?: string[];
  /** The project's default branch, where changes land. Null when it is not known; defaults to `main` (stories). */
  defaultBranch?: string | null;
  /** Where History opens the selected skill's file; absent when the connected repo has no browser URL; History is then not drawn. */
  historyHref?: string;
  /** A submission is in flight (Submit changes disabled). */
  committing?: boolean;
  /** The delete request is in flight (the dialog's confirm disabled). */
  deletePending?: boolean;
  /** The last change submitted for review, shown above the editor until dismissed. */
  submission?: SkillSubmission;
  onDismissSubmission?(): void;
  /**
   * Identity of the editor's draft. When it changes the draft starts over from the skill's current body (e.g. after
   * a rejected commit). Defaults to the skill name.
   */
  editorKey?: string;
  /** In-app href of a skill in the list; defaults to `#<name>`. */
  skillHref?(name: string): string;
  /** A skill was picked in the list (the link's own navigation is skipped). */
  onSelect?(name: string): void;
  onDelete?(name: string): void;
  onCloseDelete?(): void;
  onConfirmDelete?(message: string): void;
  /** Submit the editor's text with the message. */
  onCommit?(body: string, message: string): void;
  /** The draft was discarded: the host may start a new draft from the skill's latest body. */
  onDiscard?(): void;
  /** A new skill is being drafted: the editor shows the new-skill form instead of a skill. */
  creating?: boolean;
  /** The header's New skill (and the list's) was pressed. */
  onNew?(): void;
  /** The new draft was discarded. */
  onCancelNew?(): void;
  /** Submit the new skill: its name, SKILL.md text and the commit message. */
  onCreate?(name: string, body: string, message: string): void;
  /** Whether each configured agent links the shared skills, and the action that creates the missing links. */
  agentLinks?: SkillLinksPanelProps;
}

const views: { value: View; label: string }[] = [
  { value: 'edit', label: 'Edit' },
  { value: 'preview', label: 'Preview' },
  { value: 'diff', label: 'Diff' },
];

const NAME_HELP = 'Use lowercase letters, digits and hyphens only.';

const starterBody = (name: string) =>
  `---\nname: ${name || 'my-skill'}\ndescription: Describe when to use this skill.\n---\n\n# ${name || 'my-skill'}\n\n`;

/** A new skill: a local draft until Submit; nothing is written before that. */
function NewSkillEditor({
  folder,
  existing,
  commitMessage,
  committing,
  branch,
  onCreate,
  onCancel,
}: {
  folder?: string;
  existing: string[];
  commitMessage: string;
  committing: boolean;
  branch: string | null;
  onCreate?(name: string, body: string, message: string): void;
  onCancel?(): void;
}) {
  const [name, setName] = useState('');
  // The starter text follows the typed name until the person edits the text themselves.
  const [edited, setEdited] = useState<string>();
  const value = edited ?? starterBody(name);
  const [message, setMessage] = useState(commitMessage);
  const [tried, setTried] = useState(false);
  const problem = !SkillName.safeParse(name).success
    ? NAME_HELP
    : existing.includes(name)
      ? 'A skill with this name already exists.'
      : undefined;
  return (
    <>
      <div className={styles.skillHead}>
        <div className={styles.skillHeadText}>
          <Field label="Skill name" error={tried ? problem : undefined}>
            {({ id }) => <TextInput mono id={id} value={name} onChange={(e) => setName(e.target.value)} />}
          </Field>
          <span className={`faint ${styles.skillMeta}`}>
            {folder ? (
              <span className="mono">{`${folder}/${name || '<name>'}/SKILL.md`}</span>
            ) : (
              'The skill folder is loading'
            )}
          </span>
        </div>
      </div>
      <CodeEditor aria-label="SKILL.md source" value={value} onChange={setEdited} changedLines={[]} />
      <CommitBar
        message={message}
        onMessageChange={setMessage}
        branch={branch}
        dirty
        pending={committing}
        onDiscard={() => onCancel?.()}
        onCommit={() => {
          setTried(true);
          if (problem !== undefined) return;
          onCreate?.(name, value, message.trim() || `Add ${name} skill`);
        }}
        note="Submitted as agent-desk[bot]. If the target branch requires review, the changes are submitted for review instead of saved."
      />
    </>
  );
}

/** The editor column for one skill. Keyed by `editorKey` (default: the skill name), so the draft and view reset when it changes. */
function SkillEditor({
  skill,
  dirty: markedDirty,
  changedLines,
  view: initialView,
  initialDraft,
  preview,
  commitMessage,
  committing,
  branch,
  historyHref,
  onDelete,
  onCommit,
  onDiscard,
  onKeepView,
}: {
  skill: Skill;
  dirty: boolean;
  changedLines: number[];
  view: View;
  initialDraft?: string;
  preview?: DeskSkillsProps['preview'];
  commitMessage: string;
  committing: boolean;
  branch: string | null;
  historyHref?: string;
  onDelete?(name: string): void;
  onCommit?(body: string, message: string): void;
  onDiscard?(): void;
  /** Discard remounts the editor for a new draft: the parent keeps the view it was on. */
  onKeepView?(view: View): void;
}) {
  const [view, setView] = useState<View>(initialView);
  const [value, setValue] = useState(initialDraft ?? skill.body);
  const [message, setMessage] = useState(commitMessage);
  // Dirty when marked so (stories) or when the text differs from the skill as last loaded.
  const dirty = markedDirty || value !== skill.body;
  const [hash, ago] = skill.lastCommit.split(/,\s*(.*)/);
  return (
    <>
      <div className={styles.skillHead}>
        <div className={styles.skillHeadText}>
          <span className={styles.skillTitleRow}>
            <h2 className={`mono ${styles.skillTitle}`} title={skill.name}>
              {skill.name}
            </h2>
            {dirty && <LabelChip name="Unsaved changes" tone="idle" />}
          </span>
          <span className={`faint ${styles.skillMeta}`}>
            <span className="mono">{skill.path}</span>
            {hash && (
              <>
                , last commit <span className="mono">{hash}</span>
                {ago && <>, {ago}</>}
              </>
            )}
          </span>
        </div>
        <SegmentedControl aria-label="Editor view" value={view} options={views} onChange={(v) => setView(v as View)} />
        {historyHref ? (
          <Button
            variant="ghost"
            size="sm"
            icon="external"
            href={historyHref}
            target="_blank"
            rel="noopener noreferrer"
          >
            History
          </Button>
        ) : null}
        <IconButton icon="trash" aria-label="Delete skill" onClick={() => onDelete?.(skill.name)} />
      </div>
      {view === 'edit' && (
        <CodeEditor aria-label="SKILL.md source" value={value} onChange={setValue} changedLines={changedLines} />
      )}
      {view === 'preview' && <SkillPreviewPane value={value} {...preview} />}
      {view === 'diff' && <SkillDiff base={skill.body} draft={value} />}
      <CommitBar
        message={message}
        onMessageChange={setMessage}
        branch={branch}
        dirty={dirty}
        pending={committing}
        onDiscard={() => {
          setValue(skill.body);
          onKeepView?.(view);
          onDiscard?.();
        }}
        onCommit={() => onCommit?.(value, message)}
        note="Submitted as agent-desk[bot]. If the target branch requires review, the changes are submitted for review instead of saved."
      />
    </>
  );
}

function SubmissionNotice({ submission, onDismiss }: { submission: SkillSubmission; onDismiss?(): void }) {
  const deletion = submission.action === 'delete';
  return (
    <Banner
      tone="ok"
      live="polite"
      title={deletion ? 'Deletion submitted for review' : 'Changes submitted for review'}
      actions={
        <>
          {isWebUrl(submission.url) && (
            <Button
              variant="primary"
              size="sm"
              icon="external"
              href={submission.url}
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
      <span className="mono">
        {submission.sourceBranch} → {submission.targetBranch}
      </span>
      . It is not merged yet:{' '}
      {deletion
        ? `the skill stays on ${submission.targetBranch} until it is.`
        : `${submission.targetBranch} keeps the current version until it is.`}
    </Banner>
  );
}

export function DeskSkills({
  frame,
  skills,
  activeName,
  active: activeSkill,
  pagination,
  dirty = false,
  changedLines = [],
  view = 'edit',
  initialDraft,
  preview,
  deleting,
  rulesUsing = [],
  commitMessage = '',
  folders,
  defaultBranch = 'main',
  historyHref,
  committing = false,
  deletePending = false,
  submission,
  onDismissSubmission,
  editorKey,
  skillHref,
  onSelect,
  onDelete,
  onCloseDelete,
  onConfirmDelete,
  onCommit,
  onDiscard,
  creating = false,
  onNew,
  onCancelNew,
  onCreate,
  agentLinks,
}: DeskSkillsProps) {
  const active = activeSkill ?? skills.find((s) => s.name === activeName) ?? skills[0];
  const branchLabel = defaultBranch ?? 'the default branch';
  // A Discard starts a new draft (a new editor): it opens on the view the person was on.
  const [kept, setKept] = useState<{ name: string; view: View }>();
  // Another skill ends it: coming back to this one starts on the default view again.
  if (kept !== undefined && active !== undefined && kept.name !== active.name) setKept(undefined);
  const doomed = deleting ? skills.find((s) => s.name === deleting) : undefined;
  const page = (
    <>
      <DeskFrame
        active="skills"
        {...frame}
        title="Skills"
        meta={`${folders ? folders.map((f) => `${f}/`).join(' or ') : 'Skill folders'} on ${branchLabel}`}
        actions={
          <Button variant="primary" icon="plus" onClick={onNew}>
            New skill
          </Button>
        }
        fill
      >
        <div className={`${styles.deskRow} ${styles.skillsRow}`}>
          <SkillList
            branch={branchLabel}
            hideHeader
            folders={folders}
            activeName={active?.name}
            skills={skills.map((s) => ({
              name: s.name,
              description: s.description,
              ruleSummary: s.ruleSummary,
              ...(skillHref && { href: skillHref(s.name) }),
            }))}
            onSelect={onSelect}
            onNew={onNew}
            footer={skills.length > 0 && pagination ? <Pagination {...pagination} /> : undefined}
          />
          <div className={styles.skillsMain}>
            {agentLinks && <SkillLinksPanel {...agentLinks} />}
            {submission && <SubmissionNotice submission={submission} onDismiss={onDismissSubmission} />}
            {creating ? (
              <NewSkillEditor
                folder={folders?.[0]}
                existing={skills.map((s) => s.name)}
                commitMessage={commitMessage}
                committing={committing}
                branch={defaultBranch}
                onCreate={onCreate}
                onCancel={onCancelNew}
              />
            ) : active ? (
              <SkillEditor
                key={editorKey ?? active.name}
                skill={active}
                dirty={dirty}
                changedLines={changedLines}
                view={kept?.name === active.name ? kept.view : view}
                onKeepView={(v) => setKept({ name: active.name, view: v })}
                initialDraft={initialDraft}
                preview={preview}
                commitMessage={commitMessage}
                committing={committing}
                branch={defaultBranch}
                historyHref={historyHref}
                onDelete={onDelete}
                onCommit={onCommit}
                onDiscard={onDiscard}
              />
            ) : (
              <EmptyState
                title="No skills yet"
                headingLevel={2}
                body={
                  <>
                    A skill is a <span className="mono">SKILL.md</span> file under{' '}
                    {folders ? (
                      <span className="mono">{folders.map((f) => `${f}/`).join(' or ')}</span>
                    ) : (
                      "the project's skill folders"
                    )}
                    . Start from one of the starter templates, or create a skill from scratch.
                  </>
                }
              />
            )}
          </div>
        </div>
      </DeskFrame>
      {doomed && (
        <ConfirmDeleteDialog
          open
          name={doomed.name}
          path={doomed.path.replace(/SKILL\.md$/, '')}
          branch={branchLabel}
          pending={deletePending}
          defaultMessage={`Remove ${doomed.name} skill`}
          warning={
            rulesUsing.length > 0 ? (
              <>
                {rulesUsing.length === 1 ? 'Spawner' : 'Spawners'}{' '}
                {rulesUsing.map((c, i) => (
                  <span key={c}>
                    {i > 0 && ', '}
                    <CommandChip>{c}</CommandChip>
                  </span>
                ))}{' '}
                {rulesUsing.length === 1 ? 'uses' : 'use'} this skill. {rulesUsing.length === 1 ? 'It' : 'They'} will be
                disabled, and comments with {rulesUsing.length === 1 ? 'that command' : 'those commands'} will show as
                ignored.
              </>
            ) : undefined
          }
          onClose={() => onCloseDelete?.()}
          onConfirm={(m) => onConfirmDelete?.(m)}
        />
      )}
    </>
  );
  return page;
}

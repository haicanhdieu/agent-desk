import { useLayoutEffect, useRef, type ReactNode } from 'react';
import {
  PROMPT_PLACEHOLDERS,
  PROMPT_TEMPLATE_MAX_CHARS,
  PromptTemplateBody,
  validateTemplate,
  type PromptPlaceholderToken,
} from '@agentdesk/contracts';
import { Banner, Button, Field, Icon, Skeleton, TextArea, Toast, ToastRegion } from '../ds';
import { PageHeader } from '@/components/PageHeader';
import { PlaceholderList } from '../components/PlaceholderList';
import { RestoreDefaultDialog } from '@/components/RestoreDefaultDialog';
import { RouteLoadError } from '@/components/RouteStates';
import shell from '@/screens/Screens.module.css';
import styles from './PlatformSystemPrompt.module.css';

export type PlatformSystemPromptPreviewState = {
  kind: 'none' | 'loading' | 'ready' | 'error';
  text?: string;
};

export interface PlatformSystemPromptProps {
  view: 'loading' | 'error' | 'forbidden' | 'ready';
  tag: 'Default' | 'Customized';
  text: string;
  onTextChange: (text: string) => void;
  saveState: 'idle' | 'saving' | 'failed';
  previewState: PlatformSystemPromptPreviewState;
  restoreDialog: { open: boolean; state: 'idle' | 'restoring' | 'error' };
  /** The request id of a failed load, shown with Retry. */
  requestId?: string;
  /** Title of a failed load; the API's problem title. */
  errorTitle?: string;
  /** The API's field message for the template after a rejected save; the route clears it on the next edit. */
  templateError?: string;
  /** A confirmation toast, e.g. "System prompt saved". */
  notice?: { title: string; onDismiss: () => void };
  onSave: () => void;
  onPreview: () => void;
  onRetry: () => void;
  onRestoreOpen: () => void;
  onRestoreConfirm: () => void;
  onRestoreCancel: () => void;
}

const TITLE = 'System prompt';

/** The first reason the text cannot be saved, in the contract's own words, or undefined when it can. */
function problemOf(text: string): string | undefined {
  if (validateTemplate(text).ok) return undefined;
  return PromptTemplateBody.safeParse({ template: text }).error?.issues[0]?.message;
}

function PreviewCard({ state }: { state: PlatformSystemPromptPreviewState }) {
  return (
    <section className={styles.card} aria-label="Preview">
      <h2 className={styles.cardTitle}>Preview</h2>
      {state.kind === 'none' && (
        <span className={styles.note}>Click Preview to see the prompt with sample values. Nothing is saved.</span>
      )}
      {state.kind === 'loading' && (
        <div className={styles.previewBusy} aria-busy="true" role="status" aria-label="Rendering preview">
          <span aria-hidden="true">
            <Skeleton variant="block" height={14} width="100%" />
          </span>
          <span aria-hidden="true">
            <Skeleton variant="block" height={14} width="90%" />
          </span>
          <span aria-hidden="true">
            <Skeleton variant="block" height={14} width="95%" />
          </span>
        </div>
      )}
      {state.kind === 'error' && (
        <span className={styles.error} role="alert">
          Could not render the preview. Your text is untouched.
        </span>
      )}
      {state.kind === 'ready' && (
        <>
          <pre className={styles.pre} aria-label="Rendered prompt">
            {state.text ?? ''}
          </pre>
          <span className={styles.note}>Rendered with sample values. Nothing was saved and no run was created.</span>
        </>
      )}
    </section>
  );
}

export function PlatformSystemPrompt({
  view,
  tag,
  text,
  onTextChange,
  saveState,
  previewState,
  restoreDialog,
  requestId,
  errorTitle = 'Internal server error',
  notice,
  templateError,
  onSave,
  onPreview,
  onRetry,
  onRestoreOpen,
  onRestoreConfirm,
  onRestoreCancel,
}: PlatformSystemPromptProps) {
  const editorBox = useRef<HTMLDivElement>(null);
  const editorOf = () => editorBox.current?.querySelector('textarea') ?? null;
  const pendingCaret = useRef<number | null>(null);

  // After an Insert the new text is rendered first; then the caret goes behind the token and the editor gets focus.
  useLayoutEffect(() => {
    const caret = pendingCaret.current;
    const editor = editorOf();
    if (caret === null || !editor) return;
    pendingCaret.current = null;
    editor.focus();
    editor.setSelectionRange(caret, caret);
  }, [text]);

  if (view === 'forbidden') {
    return (
      <main className={shell.emptyNotice}>
        <div className={shell.emptyNoticeCol}>
          <h1>You don&apos;t have access</h1>
          <p className="muted">This area is for platform admins.</p>
          <Button href="/projects">Go to projects</Button>
        </div>
      </main>
    );
  }

  if (view === 'loading') {
    return (
      <main className={shell.shellMain} aria-busy="true">
        <PageHeader title={TITLE} />
        <div className={styles.gridLoading} aria-busy="true" role="status" aria-label="System prompt, loading">
          <section className={styles.card} aria-hidden="true">
            <Skeleton variant="block" height={18} width={220} />
            <Skeleton variant="block" height={380} width="100%" />
            <Skeleton variant="block" height={30} width={240} />
          </section>
          <div className={styles.col} aria-hidden="true">
            <section className={styles.card}>
              <Skeleton variant="block" height={18} width={120} />
              <Skeleton variant="block" height={40} width="100%" />
              <Skeleton variant="block" height={40} width="100%" />
              <Skeleton variant="block" height={40} width="100%" />
            </section>
            <section className={styles.card}>
              <Skeleton variant="block" height={18} width={80} />
              <Skeleton variant="block" height={120} width="100%" />
            </section>
          </div>
        </div>
      </main>
    );
  }

  if (view === 'error') {
    return (
      <main className={shell.shellMain}>
        <PageHeader title={TITLE} />
        <RouteLoadError title={errorTitle} requestId={requestId} onRetry={onRetry} />
      </main>
    );
  }

  const problem = problemOf(text) ?? templateError;
  const missing: PromptPlaceholderToken[] = PROMPT_PLACEHOLDERS.filter((p) => !text.includes(p.token)).map(
    (p) => p.token,
  );
  const saving = saveState === 'saving';
  const previewing = previewState.kind === 'loading';
  const restoring = restoreDialog.state === 'restoring';
  const busy = saving || previewing || restoring;

  const insert = (token: PromptPlaceholderToken) => {
    const editor = editorOf();
    const start = editor?.selectionStart ?? text.length;
    const end = editor?.selectionEnd ?? text.length;
    pendingCaret.current = start + token.length;
    onTextChange(`${text.slice(0, start)}${token}${text.slice(end)}`);
  };

  const preview = () => {
    if (problem) {
      editorOf()?.focus();
      return;
    }
    onPreview();
  };

  const banner: ReactNode =
    saveState === 'failed' ? (
      <Banner
        tone="err"
        icon={<Icon name="warning" size={16} />}
        live="assertive"
        title="Could not save. Nothing was applied."
      >
        Your entries are kept. Try again.
      </Banner>
    ) : undefined;

  return (
    <>
      <main className={shell.shellMain}>
        <PageHeader title={TITLE} />
        <div className={styles.panel}>
          {banner}
          <div className={styles.grid}>
            <section className={styles.card} aria-label="Ticket-execution prompt">
              <div className={styles.cardHead}>
                <h2 className={styles.cardTitle}>Ticket-execution prompt</h2>
                <span className={[styles.tag, tag === 'Customized' && styles.custom].filter(Boolean).join(' ')}>
                  {tag}
                </span>
              </div>
              <p className={styles.lead}>
                The instructions every new ticket run starts with. Runs already started keep the prompt they were
                created with.
              </p>
              <div ref={editorBox}>
                <Field
                  label="System prompt template"
                  help={`${text.length} of ${PROMPT_TEMPLATE_MAX_CHARS} characters. Do not put secrets in the template: it is stored in the database.`}
                >
                  {({ id, describedBy }) => (
                    <>
                      <TextArea
                        id={id}
                        mono
                        rows={18}
                        className={styles.editor}
                        value={text}
                        readOnly={busy}
                        aria-describedby={
                          [problem && `${id}-problem`, describedBy].filter(Boolean).join(' ') || undefined
                        }
                        aria-invalid={problem ? true : undefined}
                        onChange={(e) => onTextChange(e.target.value)}
                      />
                      {problem && (
                        <span id={`${id}-problem`} className={styles.error} role="alert">
                          {problem}
                        </span>
                      )}
                    </>
                  )}
                </Field>
              </div>
              <div className={styles.actions}>
                <Button disabled={busy} aria-busy={previewing || undefined} onClick={preview}>
                  {previewing ? 'Previewing…' : 'Preview'}
                </Button>
                <Button variant="ghost" disabled={busy} onClick={onRestoreOpen}>
                  Restore default
                </Button>
                <span className={styles.grow} />
                <Button
                  variant="primary"
                  disabled={busy || problem !== undefined}
                  aria-busy={saving || undefined}
                  onClick={onSave}
                >
                  {saving ? 'Saving…' : 'Save'}
                </Button>
              </div>
            </section>
            <div className={styles.col}>
              <section className={styles.card} aria-label="Placeholders">
                <h2 className={styles.cardTitle}>Placeholders</h2>
                <p className={styles.lead}>Agent Desk fills these in for each run. All three are required.</p>
                <PlaceholderList missing={missing} onInsert={insert} />
              </section>
              <PreviewCard state={previewState} />
            </div>
          </div>
        </div>
      </main>
      <RestoreDefaultDialog
        open={restoreDialog.open}
        state={restoreDialog.state}
        onConfirm={onRestoreConfirm}
        onCancel={onRestoreCancel}
      />
      {notice && (
        <ToastRegion>
          <Toast tone="ok" role="status" title={notice.title} onDismiss={notice.onDismiss} />
        </ToastRegion>
      )}
    </>
  );
}

import { useState } from 'react';
import { DEFAULT_TICKET_PROMPT_TEMPLATE, type PromptPurpose } from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { createFileRoute } from '@tanstack/react-router';
import { fieldErrorsFromProblem } from '@/features/desk/problem';
import { useRestorePromptTemplate, usePreviewPrompt, useSavePromptTemplate } from '@/features/platform/mutations';
import { usePromptTemplates } from '@/features/platform/queries';
import {
  PlatformSystemPrompt,
  type PlatformSystemPromptProps,
  type PlatformSystemPromptPreviewState,
} from '@/screens/PlatformSystemPrompt';

// The platform admin's System prompt page: the one ticket-execution prompt every new run starts with. No saved template
// means the built-in default is in force. A 403 from the read shows the no-access state. UI only: nothing here grants
// access, the API checks every call.
export const Route = createFileRoute('/platform/system-prompt')({
  staticData: { chrome: { mode: 'standard', scope: 'platform', item: 'platformSystemPrompt' } },
  component: PlatformSystemPromptPage,
});

const PURPOSE: PromptPurpose = 'ticket-execution';

function PlatformSystemPromptPage() {
  const list = usePromptTemplates(PURPOSE);
  const save = useSavePromptTemplate(PURPOSE);
  const preview = usePreviewPrompt();
  const restore = useRestorePromptTemplate(PURPOSE);
  // The edited text; undefined means the editor shows the saved text (or the default).
  const [draft, setDraft] = useState<string>();
  const [notice, setNotice] = useState<string>();
  // The API's message for the template field after a rejected save; cleared by the next edit.
  const [templateError, setTemplateError] = useState<string>();
  const [restoreOpen, setRestoreOpen] = useState(false);

  const saved = list.data?.items[0];
  const text = draft ?? saved?.template ?? DEFAULT_TICKET_PROMPT_TEMPLATE;

  let view: PlatformSystemPromptProps['view'] = 'ready';
  if (list.isError) view = list.error instanceof ApiError && list.error.status === 403 ? 'forbidden' : 'error';
  else if (list.data === undefined) view = 'loading';

  const failure = list.error instanceof ApiError ? list.error : undefined;

  let previewState: PlatformSystemPromptPreviewState = { kind: 'none' };
  if (preview.isPending) previewState = { kind: 'loading' };
  else if (preview.isError) previewState = { kind: 'error' };
  else if (preview.data) previewState = { kind: 'ready', text: preview.data.text };

  const closeRestore = () => {
    setRestoreOpen(false);
    restore.reset();
  };

  return (
    <PlatformSystemPrompt
      view={view}
      tag={saved ? 'Customized' : 'Default'}
      text={text}
      onTextChange={(next) => {
        setDraft(next);
        setTemplateError(undefined);
        preview.reset();
      }}
      saveState={save.isPending ? 'saving' : save.isError && templateError === undefined ? 'failed' : 'idle'}
      {...(templateError !== undefined && { templateError })}
      previewState={previewState}
      restoreDialog={{
        open: restoreOpen,
        state: restore.isPending ? 'restoring' : restore.isError ? 'error' : 'idle',
      }}
      {...(failure?.requestId !== undefined && { requestId: failure.requestId })}
      {...(failure && { errorTitle: failure.title })}
      {...(notice && { notice: { title: notice, onDismiss: () => setNotice(undefined) } })}
      onSave={() =>
        save.mutate(text, {
          onSuccess: () => {
            setDraft(undefined);
            setTemplateError(undefined);
            preview.reset();
            setNotice('System prompt saved');
          },
          onError: (e) => setTemplateError(fieldErrorsFromProblem(e, { '/template': 'template' }).fields.template),
        })
      }
      onPreview={() => preview.mutate(text)}
      onRetry={() => void list.refetch()}
      onRestoreOpen={() => {
        restore.reset();
        setRestoreOpen(true);
      }}
      onRestoreConfirm={() =>
        restore.mutate(undefined, {
          onSuccess: (outcome) => {
            closeRestore();
            setDraft(undefined);
            preview.reset();
            if (outcome === 'restored') setNotice('Default prompt restored');
          },
        })
      }
      onRestoreCancel={closeRestore}
    />
  );
}

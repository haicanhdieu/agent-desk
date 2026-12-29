import { useState } from 'react';
import {
  DEFAULT_PROMPT_TEMPLATES,
  PROMPT_PURPOSE_BY_TRIGGER,
  RuleTriggerType,
  type PromptTemplateDto,
} from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { fieldErrorsFromProblem } from '@/features/desk/problem';
import { useRestorePromptTemplate, usePreviewPrompt, useSavePromptTemplate } from '@/features/platform/mutations';
import { promptTemplatesQuery } from '@/features/platform/queries';
import {
  PlatformSystemPrompt,
  type PlatformSystemPromptProps,
  type PlatformSystemPromptPreviewState,
} from '@/screens/PlatformSystemPrompt';

const SystemPromptSearch = z.object({ type: RuleTriggerType.optional().catch(undefined) });

// The platform admin's System prompt page: one tab per trigger type, each with the prompt its new runs start with
// (`?type=schedule`; absent means command). No saved template means the built-in default is in force. A 403 from the
// read shows the no-access state. UI only: nothing here grants access, the API checks every call.
export const Route = createFileRoute('/platform/system-prompt')({
  validateSearch: (search) => SystemPromptSearch.parse(search),
  staticData: { chrome: { mode: 'standard', scope: 'platform', item: 'platformSystemPrompt' } },
  component: PlatformSystemPromptPage,
});

/**
 * One tab's prompt: its list, draft and requests. The page calls it once per type, always for both, so a request that
 * ends after a tab switch still writes to its own prompt. The list is read when the tab is first opened.
 */
function usePromptTab(type: RuleTriggerType, active: boolean) {
  const purpose = PROMPT_PURPOSE_BY_TRIGGER[type];
  const list = useQuery({
    ...promptTemplatesQuery(purpose),
    enabled: (query) => active || query.state.data !== undefined,
  });
  const save = useSavePromptTemplate(purpose);
  const preview = usePreviewPrompt(purpose);
  const restore = useRestorePromptTemplate(purpose);
  // The edited text; undefined means the editor shows the saved text (or the default).
  const [draft, setDraft] = useState<string>();
  // The API's message for the template field after a rejected save; cleared by the next edit.
  const [templateError, setTemplateError] = useState<string>();
  const [restoreOpen, setRestoreOpen] = useState(false);

  const saved: PromptTemplateDto | undefined = list.data?.items[0];
  const inForce = saved?.template ?? DEFAULT_PROMPT_TEMPLATES[purpose];
  const text = draft ?? inForce;

  let previewState: PlatformSystemPromptPreviewState = { kind: 'none' };
  if (preview.isPending) previewState = { kind: 'loading' };
  else if (preview.isError) previewState = { kind: 'error' };
  else if (preview.data) previewState = { kind: 'ready', text: preview.data.text };

  const saveState: PlatformSystemPromptProps['saveState'] = save.isPending
    ? 'saving'
    : save.isError && templateError === undefined
      ? 'failed'
      : 'idle';
  const restoreDialog: PlatformSystemPromptProps['restoreDialog'] = {
    open: restoreOpen,
    state: restore.isPending ? 'restoring' : restore.isError ? 'error' : 'idle',
  };

  const closeRestore = () => {
    setRestoreOpen(false);
    restore.reset();
  };

  return {
    list,
    text,
    tag: saved ? ('Customized' as const) : ('Default' as const),
    unsaved: draft !== undefined && draft !== inForce,
    templateError,
    saveState,
    previewState,
    restoreDialog,
    edit: (next: string) => {
      setDraft(next);
      setTemplateError(undefined);
      preview.reset();
    },
    save: (onSaved: () => void) =>
      save.mutate(text, {
        onSuccess: () => {
          setDraft(undefined);
          setTemplateError(undefined);
          preview.reset();
          onSaved();
        },
        onError: (e) => setTemplateError(fieldErrorsFromProblem(e, { '/template': 'template' }).fields.template),
      }),
    preview: () => preview.mutate(text),
    openRestore: () => {
      restore.reset();
      setRestoreOpen(true);
    },
    closeRestore,
    confirmRestore: (onRestored: () => void) =>
      restore.mutate(undefined, {
        onSuccess: (outcome) => {
          closeRestore();
          setDraft(undefined);
          preview.reset();
          if (outcome === 'restored') onRestored();
        },
      }),
  };
}

function PlatformSystemPromptPage() {
  const { type = 'command' } = Route.useSearch();
  const navigate = Route.useNavigate();
  const tabs: Record<RuleTriggerType, ReturnType<typeof usePromptTab>> = {
    command: usePromptTab('command', type === 'command'),
    schedule: usePromptTab('schedule', type === 'schedule'),
  };
  const [notice, setNotice] = useState<string>();
  const tab = tabs[type];
  const { list, templateError } = tab;

  let view: PlatformSystemPromptProps['view'] = 'ready';
  if (list.isError) view = list.error instanceof ApiError && list.error.status === 403 ? 'forbidden' : 'error';
  else if (list.data === undefined) view = 'loading';

  const failure = list.error instanceof ApiError ? list.error : undefined;

  return (
    <PlatformSystemPrompt
      type={type}
      onTypeChange={(next) => void navigate({ search: { type: next === 'command' ? undefined : next } })}
      unsaved={{ command: tabs.command.unsaved, schedule: tabs.schedule.unsaved }}
      view={view}
      tag={tab.tag}
      text={tab.text}
      onTextChange={tab.edit}
      saveState={tab.saveState}
      {...(templateError !== undefined && { templateError })}
      previewState={tab.previewState}
      restoreDialog={tab.restoreDialog}
      {...(failure?.requestId !== undefined && { requestId: failure.requestId })}
      {...(failure && { errorTitle: failure.title })}
      {...(notice && { notice: { title: notice, onDismiss: () => setNotice(undefined) } })}
      onSave={() => tab.save(() => setNotice('System prompt saved'))}
      onPreview={tab.preview}
      onRetry={() => void list.refetch()}
      onRestoreOpen={tab.openRestore}
      onRestoreConfirm={() => tab.confirmRestore(() => setNotice('Default prompt restored'))}
      onRestoreCancel={tab.closeRestore}
    />
  );
}

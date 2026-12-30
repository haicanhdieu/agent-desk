import type { ProjectDto } from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useNow } from '@/app/useNow';
import { projectPaths } from '../desk/frame';
import { projectPluginsQuery } from '../projects/plugins';
import { isStaleSetupScript, STALE_SETUP_SCRIPT, useCreateSetupTest } from '../setup-script/mutations';
import { setupScriptSaveProblem, toRunnerSetupScriptProps, toSetupStepTest } from '../setup-script/map';
import { setupQueries as scriptQueries } from '../setup-script/queries';
import { useSetupTest } from '../setup-script/useSetupTest';
import { SetupWorkspace } from '@/screens';
import { browserLocation } from './location';
import { useSaveWorkspaceStep } from './mutations';

const GENERIC = 'Something went wrong. Try again.';
const messageOf = (e: unknown): string => (e instanceof ApiError ? (e.detail ?? e.title) : GENERIC);

interface Props {
  org: string;
  project: ProjectDto;
  credentialDetail: string | undefined;
  backHref: string;
  /** Moves on to the next step with the project as the server has it. */
  onDone(project: ProjectDto): void;
}

/**
 * Onboarding step "Prepare workspace": the Desk Setup tab's script, plugins and test, in the step's layout. Save and
 * continue stores the script; Skip does not. The test's log lives on the Desk Setup tab, opened in a
 * new tab so this step stays where it is.
 */
export function WorkspaceStep({ org, project, credentialDetail, backHref, onDone }: Props) {
  const projectId = project.id;
  const qc = useQueryClient();
  const now = useNow();
  const { data: saved } = useSuspenseQuery(scriptQueries.script(org, projectId));
  const plugins = useQuery(scriptQueries.plugins(org, projectId));
  const latest = useQuery(scriptQueries.latest(org, projectId));
  // Only to name the agent kind a test ran.
  const agentPlugins = useQuery(projectPluginsQuery(projectId));
  const current = latest.data ?? null;
  const stream = useSetupTest(current?.id);
  const create = useCreateSetupTest(org, projectId);
  const save = useSaveWorkspaceStep(org);
  const [error, setError] = useState<string>();

  // Status frames keep the latest test's cache current, as on the Desk.
  const streamed = stream.test;
  useEffect(() => {
    if (streamed)
      qc.setQueryData(scriptQueries.latest(org, projectId).queryKey, (t) => (t?.id === streamed.id ? streamed : t));
  }, [qc, org, projectId, streamed]);

  const data = {
    script: saved,
    runnerName: 'Default',
    versions: [],
    plugins: plugins.data ?? null,
    latest: current,
    events: stream.events,
    agentPlugins: agentPlugins.data?.agents,
  };
  const view = toRunnerSetupScriptProps(data, now);

  // The card shows what the last test installed and what failed, also after its workspace is gone. A test that ended
  // without a result may have stopped part way, so then the card shows the preview.
  const hasResult = view.lastTest !== undefined && view.lastTest.result !== 'ended';
  const shown = view.test ?? (hasResult ? toRunnerSetupScriptProps(data, now, { showEnded: true }).test : undefined);
  const tested = shown?.plugins ?? [];

  const fail = (e: unknown) => setError(isStaleSetupScript(e) ? STALE_SETUP_SCRIPT : messageOf(e));
  const logHref = projectPaths(org, projectId).runner(undefined, 'script');

  const finish = (body: string | null) => {
    if (body !== null) {
      const problem = setupScriptSaveProblem(body, '');
      if (problem !== undefined) {
        setError(problem);
        return;
      }
    }
    setError(undefined);
    save.mutate({ project, saved, body }, { onSuccess: onDone, onError: fail });
  };

  const onTest = (body: string) => {
    if (create.isPending) return;
    const problem = setupScriptSaveProblem(body, '');
    if (problem !== undefined) {
      setError(problem);
      return;
    }
    setError(undefined);
    create.mutate({ script: body }, { onError: fail });
  };

  return (
    <SetupWorkspace
      exitHref={`/o/${encodeURIComponent(org)}/projects`}
      projectName={project.name}
      repo={project.repoPath ?? ''}
      {...(credentialDetail !== undefined && { credentialDetail })}
      {...(saved && { script: saved.body })}
      plugins={
        tested.length > 0
          ? { plugins: tested }
          : plugins.isPending
            ? { plugins: [], loading: true }
            : plugins.isError
              ? { plugins: [], error: 'Could not load the plugins. Reload to try again.' }
              : view.plugins
      }
      test={toSetupStepTest(view)}
      saving={save.isPending}
      saveError={error}
      backHref={backHref}
      onTest={onTest}
      onViewLog={() => browserLocation.openInNewTab(logHref)}
      onContinue={finish}
      onSkip={() => finish(null)}
    />
  );
}

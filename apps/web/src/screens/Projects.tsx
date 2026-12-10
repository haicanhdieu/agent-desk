import { useState } from 'react';
import { Button, Dialog } from '@/ds';
import {
  DataTable,
  OnboardingChecklist,
  PageHeader,
  Pagination,
  ProjectRow,
  type OnboardingChecklistState,
  type PaginationProps,
} from '@/components';
import type { Project } from '@/mocks/types';
import { DEFAULT_PROVIDER_NAME } from '@/mocks/connection';
import { deleteProjectBodyFor } from './deleteProjectCopy';
import { InvitationsBanner, type InvitationsBannerProps } from './InvitationsBanner';
import { ProjectsEmpty } from './ProjectsEmpty';
import styles from './Screens.module.css';

export interface ProjectsProps {
  projects: Project[];
  newHref: string;
  /** Where a project row links (its runs). Defaults to the prototype's `/runs`. */
  projectHref?: (project: Project) => string;
  /** Where a row's "Agent & settings" action goes (the agent page); a row without an href has no such item. */
  settingsHref?: (project: Project) => string | undefined;
  /** Where a row's "Resume setup" button goes; a row without an href has no such button. */
  resumeHref?: (project: Project) => string | undefined;
  /** Where a row's "Connect" link goes (the project's Connections page); a row without an href has no such link. */
  connectHref?: (project: Project) => string | undefined;
  /** Where a row's "Switch to polling" goes (the project's settings); a row without an href has no such button. */
  switchToPollingHref?: (project: Project) => string | undefined;
  /** Switches a row's failing side to Polling in place; wins over `switchToPollingHref`. A row without it has no such action. */
  onSwitchToPolling?: (project: Project) => (() => void) | undefined;
  /** The paging control under the table; its `busy` marks the table aria-busy. */
  pagination?: PaginationProps;
  /** The first-run checklist card between the page head and the table. */
  checklist?: OnboardingChecklistState;
  /** The pending-invitations strip above the page head. */
  invitationsBanner?: InvitationsBannerProps;
  /** Whether the viewer may create projects (default false: fail closed); hides "New project" without it. */
  canCreate?: boolean;
  /** Deletes a project once the viewer confirmed; a row has no Delete project item without it (fail closed). */
  onDeleteProject?: (project: Project) => void;
  /** Display name of the code host (`ProviderDto.displayName`); names the connection column and the delete note. */
  providerName?: string;
}

const intro = 'After sign-in you land on this list. It is one click away on the logo.';

const columnsFor = (providerName: string) => [
  { key: 'project', header: 'Project' },
  { key: 'provider', header: providerName },
  { key: 'needs', header: 'Needs you' },
  { key: 'running', header: 'Running' },
  { key: 'queued', header: 'Queued' },
  { key: 'last', header: 'Last run' },
  { key: 'more', header: <span className="sr-only">Actions</span> },
];

export function Projects({
  projects,
  newHref,
  projectHref = () => '/runs',
  settingsHref,
  resumeHref,
  connectHref,
  switchToPollingHref,
  onSwitchToPolling,
  pagination,
  checklist,
  invitationsBanner,
  canCreate = false,
  onDeleteProject,
  providerName = DEFAULT_PROVIDER_NAME,
}: ProjectsProps) {
  const [confirming, setConfirming] = useState<Project>();
  if (projects.length === 0)
    return (
      <ProjectsEmpty
        createHref={newHref}
        checklist={checklist}
        invitationsBanner={invitationsBanner}
        canCreate={canCreate}
        providerName={providerName}
      />
    );
  const newProject = canCreate ? (
    <Button variant="primary" icon="plus" href={newHref}>
      New project
    </Button>
  ) : undefined;
  return (
    <>
      <main id="main" className={styles.shellMain}>
        <PageHeader
          title="Projects"
          meta={<span className="muted">{intro}</span>}
          actions={newProject}
          banner={invitationsBanner && <InvitationsBanner {...invitationsBanner} />}
        />
        {checklist && <OnboardingChecklist state={checklist} />}
        <DataTable columns={columnsFor(providerName)} busy={pagination?.busy}>
          {projects.map((p) => (
            <ProjectRow
              key={p.id}
              project={p}
              href={projectHref(p)}
              settingsHref={settingsHref?.(p)}
              resumeHref={resumeHref?.(p)}
              connectHref={connectHref?.(p)}
              switchToPollingHref={switchToPollingHref?.(p)}
              onSwitchToPolling={onSwitchToPolling?.(p)}
              {...(onDeleteProject && { onDelete: () => setConfirming(p) })}
            />
          ))}
        </DataTable>
        {pagination && <Pagination {...pagination} />}
        <Dialog
          open={confirming !== undefined}
          title="Delete project"
          onClose={() => setConfirming(undefined)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setConfirming(undefined)}>
                Cancel
              </Button>
              <Button
                variant="solid-danger"
                icon="trash"
                onClick={() => {
                  if (confirming) onDeleteProject?.(confirming);
                  setConfirming(undefined);
                }}
              >
                Delete project
              </Button>
            </>
          }
        >
          <p>
            Delete <b>{confirming?.name}</b>? {deleteProjectBodyFor(providerName)}
          </p>
        </Dialog>
      </main>
    </>
  );
}

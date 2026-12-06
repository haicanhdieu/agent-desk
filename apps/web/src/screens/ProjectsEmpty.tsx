import { Button } from '@/ds';
import { OnboardingChecklist, PageHeader, StepCardGrid, type OnboardingChecklistState } from '@/components';
import { DEFAULT_PROVIDER_NAME } from '@/mocks/connection';
import { InvitationsBanner, type InvitationsBannerProps } from './InvitationsBanner';
import styles from './Screens.module.css';

export interface ProjectsEmptyProps {
  createHref: string;
  /** The first-run checklist; it replaces the static step cards. */
  checklist?: OnboardingChecklistState;
  invitationsBanner?: InvitationsBannerProps;
  /** Whether the viewer may create projects (default false: fail closed); without it the page only explains who does. */
  canCreate?: boolean;
  /** Display name of the code host (`ProviderDto.displayName`). */
  providerName?: string;
}

const createLeadFor = (providerName: string) =>
  `A project connects one ${providerName} repository. Setup takes about five minutes, and you finish ready to trigger a run from an issue comment.`;

const stepsFor = (providerName: string) => [
  { title: 'Connect a repo', body: `Install the ${providerName} App on one repository.` },
  { title: 'Add an agent', body: 'Choose the agent you work with and add its credential.' },
  { title: 'Add skills', body: 'Start from templates or use skills already in the repo.' },
  { title: 'Add a rule', body: 'Map a comment like /code-build to a skill.' },
];

export function ProjectsEmpty({
  createHref,
  checklist,
  invitationsBanner,
  canCreate = false,
  providerName = DEFAULT_PROVIDER_NAME,
}: ProjectsEmptyProps) {
  if (!canCreate) {
    return (
      <main id="main" className={styles.emptyNotice}>
        <div className={styles.emptyNoticeCol}>
          {invitationsBanner && <InvitationsBanner {...invitationsBanner} />}
          <h1>No projects yet</h1>
          <p className="muted">An owner or admin of this organization creates projects.</p>
        </div>
      </main>
    );
  }
  const body = (
    <>
      {checklist ? <OnboardingChecklist state={checklist} /> : <StepCardGrid steps={stepsFor(providerName)} />}
      <div className={styles.emptyActions}>
        <Button variant="primary" size="lg" icon="plus" href={createHref}>
          Create project
        </Button>
        <span className={`faint ${styles.emptyNote}`}>
          You can delete a project at any time. Nothing is written to the repo until you save a skill.
        </span>
      </div>
    </>
  );
  return (
    <main id="main" className={styles.shellMain}>
      <PageHeader
        title="Create your first project"
        meta={<span className="muted">{createLeadFor(providerName)}</span>}
        banner={invitationsBanner && <InvitationsBanner {...invitationsBanner} />}
      />
      {body}
    </main>
  );
}

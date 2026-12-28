import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { useNow } from '@/app/useNow';
import { useToast } from '@/ds';
import { requireProjectPermission, useCan } from '@/features/access/guards';
import { projectPaths, useDeskFrame } from '@/features/desk/frame';
import { capacityOf, limitValuesOf, useLimitsPanes } from '@/features/desk/limits.form';
import { projectResourcesQuery } from '@/features/desk/queries';
import { projectsQueries } from '@/features/projects/queries';
import { DeskAgent, type DeskLimitsProps } from '@/screens';

// `run` (the run's number) and `from` say which run's "Change time limit" led here; any bad value falls back to none.
const LimitsSearch = z.object({
  run: z
    .string()
    .regex(/^[1-9]\d*$/)
    .optional()
    .catch(undefined),
  from: z.enum(['paused', 'timed_out']).optional().catch(undefined),
});

export const Route = createFileRoute('/o/$org/p/$project/desk/limits')({
  staticData: { chrome: { mode: 'standard', scope: 'project', item: 'agentLimits', crumb: 'Limits', fill: true } },
  validateSearch: (search) => LimitsSearch.parse(search),
  // Limits is for roles that hold `agent:read` on this project (owner and admin); the guard runs before any loader.
  // The API stays the authority.
  beforeLoad: ({ context: { queryClient }, params }) =>
    requireProjectPermission(queryClient, params.org, 'agent:read', params.project),
  component: DeskLimitsPage,
});

function DeskLimitsPage() {
  const { org, project: projectId } = Route.useParams();
  const search = Route.useSearch();
  const toast = useToast();
  const now = useNow();
  const frame = useDeskFrame(org, projectId, now);
  const { data: project } = useSuspenseQuery(projectsQueries.detail(org, projectId));

  // Limits are saved with the project-level update permission; everyone who reads the project sees the usage.
  const mayUpdateProject = useCan(org, 'project:update', { projectId });
  const limitsPanes = useLimitsPanes(org, project, {
    mayEdit: mayUpdateProject,
    onSaved: () => toast.show({ tone: 'ok', title: 'Limits saved' }),
  });
  // The capacity is the organization's to change: only who may do that there gets the link.
  const mayAllocate = useCan(org, 'resource-allocation:update');
  const resources = useQuery(projectResourcesQuery(org, projectId));
  const capacity = capacityOf({
    resources: { status: resources.status, data: resources.data },
    onRetry: () => void resources.refetch(),
  });
  const limitsPage: DeskLimitsProps = {
    limits: limitValuesOf(project),
    capacity: { ...capacity, ...(mayAllocate && { resourcesHref: `/o/${org}/settings/resources` }) },
    ...limitsPanes,
    ...(search.from !== undefined &&
      search.run !== undefined && {
        arrival: { from: search.from, runHref: `${projectPaths(org, projectId).runs}/${search.run}` },
      }),
  };

  return <DeskAgent frame={frame} tab="limits" limitsPage={limitsPage} />;
}

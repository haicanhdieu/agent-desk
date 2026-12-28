import { useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Navigate } from '@tanstack/react-router';
import { useRef } from 'react';
import { toastFromError } from '@/app/boundaries';
import { useNow } from '@/app/useNow';
import { useToast } from '@/ds';
import { requireProjectPermission, useCan } from '@/features/access/guards';
import { useDeskFrame } from '@/features/desk/frame';
import { forgetProject, useDeleteProject } from '@/features/desk/mutations';
import { DeskAgent } from '@/screens';

export const Route = createFileRoute('/o/$org/p/$project/desk/advance')({
  staticData: { chrome: { mode: 'standard', scope: 'project', item: 'agentDanger', crumb: 'Advance', fill: true } },
  // `agent:read` on this project first, like the other Desk config pages; the delete itself is `project:delete`.
  beforeLoad: ({ context: { queryClient }, params }) =>
    requireProjectPermission(queryClient, params.org, 'agent:read', params.project),
  component: DeskAdvancePage,
});

function DeskAdvancePage() {
  const { org, project: projectId } = Route.useParams();
  // Delete project is an org-level permission: a project admin never sees it (the API refuses it anyway).
  const mayDelete = useCan(org, 'project:delete');
  if (!mayDelete) {
    return <Navigate to="/o/$org/p/$project/desk/connections" params={{ org, project: projectId }} replace />;
  }
  return <Advance org={org} projectId={projectId} />;
}

function Advance({ org, projectId }: { org: string; projectId: string }) {
  const navigate = Route.useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const now = useNow();
  const frame = useDeskFrame(org, projectId, now);
  const remove = useDeleteProject(org);
  const deleting = useRef(false);
  const onDeleteProject = () => {
    if (deleting.current) return;
    deleting.current = true;
    remove.mutate(projectId, {
      onSuccess: async () => {
        // The project is gone: nothing left in the pane is worth asking about.
        await navigate({ to: '/o/$org/projects', params: { org }, ignoreBlocker: true });
        forgetProject(qc, org, projectId);
      },
      onError: (e) => toast.show(toastFromError(e)),
      onSettled: () => {
        deleting.current = false;
      },
    });
  };

  return <DeskAgent frame={frame} tab="danger" onDeleteProject={onDeleteProject} />;
}

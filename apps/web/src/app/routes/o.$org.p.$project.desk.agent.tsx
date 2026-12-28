import { createFileRoute, redirect } from '@tanstack/react-router';
import { z } from 'zod';
import { requireProjectPermission } from '@/features/access/guards';

// The Agents destination is gone: this address goes to Connections. `agent` is read only to carry an old
// `?agent=<uuid>` link to `?edit=` and `?agent=new` to `?add=new`; any bad value falls back to none.
const AgentSearch = z.object({
  agent: z
    .union([z.literal('new'), z.uuid()])
    .optional()
    .catch(undefined),
});

export const Route = createFileRoute('/o/$org/p/$project/desk/agent')({
  staticData: { chrome: { mode: 'standard', scope: 'project', item: 'agent', crumb: 'Agents', fill: true } },
  validateSearch: (search) => AgentSearch.parse(search),
  // The guard runs before the redirect; Connections' own guard then decides (BR-18).
  beforeLoad: async ({ context: { queryClient }, params, search }) => {
    await requireProjectPermission(queryClient, params.org, 'agent:read', params.project);
    throw redirect({
      to: '/o/$org/p/$project/desk/connections',
      params,
      search: {
        ...(search.agent === 'new' && { add: 'new' }),
        ...(search.agent !== undefined && search.agent !== 'new' && { edit: search.agent }),
      },
      replace: true,
    });
  },
});

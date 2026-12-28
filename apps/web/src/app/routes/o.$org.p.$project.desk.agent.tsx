import { createFileRoute, redirect } from '@tanstack/react-router';
import { z } from 'zod';
import { requireProjectPermission } from '@/features/access/guards';

// The Agents destination is gone: this address only serves old links. `?tab=github|limits|danger` goes to the page that
// now has its own address, and Limits keeps its `run` and `from`. Anything else goes to Connections, where `agent` carries
// an old `?agent=<uuid>` link to `?edit=` and `?agent=new` to `?add=new`. Any bad value falls back to none.
const AgentSearch = z.object({
  tab: z.enum(['github', 'limits', 'danger']).optional().catch(undefined),
  agent: z
    .union([z.literal('new'), z.uuid()])
    .optional()
    .catch(undefined),
  run: z
    .string()
    .regex(/^[1-9]\d*$/)
    .optional()
    .catch(undefined),
  from: z.enum(['paused', 'timed_out']).optional().catch(undefined),
});

export const Route = createFileRoute('/o/$org/p/$project/desk/agent')({
  staticData: { chrome: { mode: 'standard', scope: 'project', item: 'agent', crumb: 'Agents', fill: true } },
  validateSearch: (search) => AgentSearch.parse(search),
  // The guard runs before any redirect; the destination's own guard then decides (BR-18).
  beforeLoad: async ({ context: { queryClient }, params, search }) => {
    await requireProjectPermission(queryClient, params.org, 'agent:read', params.project);
    if (search.tab === 'github') throw redirect({ to: '/o/$org/p/$project/desk/sources', params, replace: true });
    if (search.tab === 'danger') throw redirect({ to: '/o/$org/p/$project/desk/advance', params, replace: true });
    if (search.tab === 'limits') {
      const { run, from } = search;
      throw redirect({ to: '/o/$org/p/$project/desk/limits', params, search: { run, from }, replace: true });
    }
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

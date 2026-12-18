import { createFileRoute, redirect } from '@tanstack/react-router';
import { z } from 'zod';
import { PageSearch } from '@/app/pagination';

/** The old `?rule=` link: `new` or a spawner id, kept as `?spawner=`; anything else opens nothing. */
const LegacySearch = z.object({
  ...PageSearch.shape,
  rule: z
    .union([z.literal('new'), z.uuid()])
    .optional()
    .catch(undefined),
});

// Routing rules became Spawners. The old URL replaces itself, so Back does not bounce forward again; the spawner and the
// page it named are kept. The guard and the data belong to /desk/spawners.
export const Route = createFileRoute('/o/$org/p/$project/desk/rules')({
  validateSearch: (search) => LegacySearch.parse(search),
  beforeLoad: ({ params: { org, project }, search }) => {
    throw redirect({
      to: '/o/$org/p/$project/desk/spawners',
      params: { org, project },
      search: { ...(search.page !== undefined && { page: search.page }), spawner: search.rule },
      replace: true,
    });
  },
});

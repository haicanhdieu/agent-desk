import { createFileRoute, redirect } from '@tanstack/react-router';
import { z } from 'zod';
import { PageSearch } from '@/app/pagination';

// The old search: `tab` is left out for the script tab; bad input of any param falls back to its default.
const LegacySearch = PageSearch.extend({
  tab: z.enum(['script', 'environment']).optional().catch(undefined),
  varsPage: PageSearch.shape.page,
  secretsPage: PageSearch.shape.page,
});

// Workspace setup moved to the Runners page: the old address replaces itself with the default runner's tab, so Back does
// not bounce forward again. The paging params are kept. The guard and the data belong to /desk/runners.
export const Route = createFileRoute('/o/$org/p/$project/desk/setup')({
  validateSearch: (search) => LegacySearch.parse(search),
  beforeLoad: ({ params: { org, project }, search }) => {
    throw redirect({
      to: '/o/$org/p/$project/desk/runners',
      params: { org, project },
      search: {
        tab: search.tab === 'environment' ? 'environment' : 'script',
        ...(search.page !== undefined && { page: search.page }),
        ...(search.varsPage !== undefined && { varsPage: search.varsPage }),
        ...(search.secretsPage !== undefined && { secretsPage: search.secretsPage }),
      },
      replace: true,
    });
  },
});

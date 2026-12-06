import { createFileRoute, notFound } from '@tanstack/react-router';
import { z } from 'zod';
import { isProviderReturnKind } from '@/features/providerReturn/landing';
import { useProviderReturn } from '@/features/providerReturn/useProviderReturn';
import { ProviderReturn } from '@/screens/ProviderReturn';

// Where a provider that returns its result in the address fragment (Trello's token) sends the browser: the fragment
// never reaches a server, so this page reads it, scrubs it from the address and posts it in a request body. The API
// does every check (session, permission, signed state); this page decides nothing.
const Provider = z.string().regex(/^[a-z][a-z0-9-]{1,31}$/);

export const Route = createFileRoute('/provider-return/$kind/$provider')({
  staticData: { chrome: { mode: 'standard', scope: 'personal', crumb: 'Finishing' } },
  beforeLoad: ({ params }) => {
    if (!isProviderReturnKind(params.kind) || !Provider.safeParse(params.provider).success) throw notFound();
  },
  component: ProviderReturnPage,
});

function ProviderReturnPage() {
  const { kind, provider } = Route.useParams();
  // beforeLoad refused any other kind
  const flow = kind === 'link' ? 'link' : 'connect';
  const state = useProviderReturn(flow, provider);
  return (
    <ProviderReturn
      state={state}
      what={flow === 'link' ? 'account link' : 'connection'}
      restartHref={flow === 'link' ? '/profile' : '/'}
      restartLabel={flow === 'link' ? 'Back to Profile' : 'Back to Agent Desk'}
    />
  );
}

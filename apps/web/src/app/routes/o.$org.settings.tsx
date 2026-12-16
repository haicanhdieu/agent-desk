import { createFileRoute, Outlet, useMatch } from '@tanstack/react-router';
import { Forbidden, NotFound } from '@/app/boundaries';

// Settings area: the shell draws the bar and the org menu; each page declares its own item (`staticData.item`). The
// layout renders every page it is given: each sibling guards itself (a route guard, or its own forbidden view as the
// Plugins page does). Only the index has no page: it redirects to the first page the caller may open, and when there is
// none it stays here, so the layout shows the no-access state for it. Access only shows or hides UI; the API refuses
// each action (ADR-0104).
export const Route = createFileRoute('/o/$org/settings')({
  staticData: { chrome: { mode: 'standard', scope: 'org' } },
  component: SettingsLayout,
  // An unknown tab keeps the bar and the side menu.
  notFoundComponent: NotFound,
});

function SettingsLayout() {
  const onIndex = useMatch({ from: '/o/$org/settings/', shouldThrow: false }) !== undefined;
  return onIndex ? <Forbidden /> : <Outlet />;
}

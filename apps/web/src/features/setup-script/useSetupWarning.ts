import { useQuery } from '@tanstack/react-query';
import type { FrameWarning } from '@/screens/DeskFrame';
import { projectPaths } from '../desk/frame';
import { runnerQueries } from '../runners/queries';
import { runnerSetupWarningOf } from './map';

/**
 * The setup warning of a project: the first runner in use whose setup script failed, changed or was never tested, with
 * a link to its Setup script tab. Undefined while loading, on a load error (a warning never blocks anything) and when
 * there is nothing to warn about. Nothing is requested unless `allowed` (the caller holds `setup:read`): a member or
 * viewer would only get a 403 for it. With `cacheOnly` nothing is ever requested; a cached list still counts.
 */
export function useSetupWarning(
  org: string,
  projectId: string,
  allowed: boolean,
  /** `cacheOnly`: read the runner list only if a page already loaded it (the side menu sends no request of its own). */
  opts: { cacheOnly?: boolean } = {},
): FrameWarning | undefined {
  const runners = useQuery({ ...runnerQueries.list(org, projectId), enabled: allowed && opts.cacheOnly !== true });
  if (!allowed || !runners.isSuccess) return undefined;
  const paths = projectPaths(org, projectId);
  return runnerSetupWarningOf(runners.data.items, (runnerId) => paths.runner(runnerId, 'script'));
}

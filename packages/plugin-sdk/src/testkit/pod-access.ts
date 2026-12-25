import { isAnswerRoute, isTemplateEnv, type PodAccess } from '../pod-access';

/** `access` typed as one that only swaps credentials; throws when it declares an answer route or a template. */
export function swapOnly(access: PodAccess | null | undefined) {
  if (access === null || access === undefined) return null;
  const routes = access.routes.map((r) => {
    if (isAnswerRoute(r)) throw new Error('swapOnly: an answer route');
    return r;
  });
  const env = access.env.map((e) => {
    if (isTemplateEnv(e)) throw new Error('swapOnly: a template env entry');
    return e;
  });
  return { ...access, routes, env };
}

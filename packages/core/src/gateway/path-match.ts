import { decodePath, type NetworkRule } from '@agentdesk/contracts';

type PathPattern = NonNullable<NetworkRule['path']>;

/** No request part is empty, so nothing matches this. */
const NO_PATH: PathPattern = { parts: [[]], below: false, trailingSlash: false };

const isWildcard = (part: readonly string[]) => part.length === 1 && part[0] === '*';

function samePart(want: readonly string[], got: readonly string[]): boolean {
  if (isWildcard(want)) return got.length === 1;
  return want.length === got.length && want.every((piece, i) => piece === got[i]);
}

/** `target` is a request path, with or without "?query". One that can be read two ways never matches. */
export function matchesPath(pattern: PathPattern, target: string): boolean {
  const query = target.indexOf('?');
  const path = decodePath(query === -1 ? target : target.slice(0, query));
  if (!path) return false;
  const { parts } = pattern;
  const sameLength = pattern.below
    ? path.parts.length > parts.length
    : path.parts.length === parts.length && path.trailingSlash === pattern.trailingSlash;
  return sameLength && parts.every((part, i) => samePart(part, path.parts[i] ?? []));
}

/**
 * The pattern of a filled grant route template; null means every path. As the broker reads it, a template it cannot
 * decode covers nothing, and neither does one where a filled-in value is a `*`.
 */
export function patternOfTemplate(template: string): PathPattern | null {
  if (template === '/**') return null;
  const below = template.endsWith('/**');
  const path = decodePath(below ? template.slice(0, -3) : template);
  if (!path || path.parts.some(isWildcard) || (below && path.trailingSlash)) return NO_PATH;
  return { ...path, below };
}

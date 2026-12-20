// Works out the container image tags for one release, from its version and the release tags that already exist.
// A release gets `X.Y.Z` and `X.Y`; it also gets `latest` only when no existing release has a higher version, so a
// fix released on an older line (release/0.1 after 0.2.0 shipped) never moves `latest` back.
// CLI: node scripts/release-image-tags.mjs <version> [existing tag ...]   (prints one tag per line)
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)$/;

/** Parses `1.2.3` or `v1.2.3` into numbers; null for anything else, pre-releases included. */
export function parseVersion(text) {
  const m = SEMVER.exec(text.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function compare(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

export function imageTags(version, existingTags = []) {
  const v = parseVersion(version);
  if (!v) throw new Error(`not a release version: ${version}`);
  const tags = [v.join('.'), `${v[0]}.${v[1]}`];
  const newest = existingTags.map(parseVersion).every((other) => other === null || compare(other, v) <= 0);
  if (newest) tags.push('latest');
  return tags;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [version, ...existing] = process.argv.slice(2);
  if (!version) {
    console.error('usage: node scripts/release-image-tags.mjs <version> [existing tag ...]');
    process.exit(1);
  }
  console.log(imageTags(version, existing).join('\n'));
}

import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM module without types
import { imageTags, parseVersion } from './release-image-tags.mjs';

describe('release-image-tags', () => {
  it('tags the first release with its version, its minor line and latest', () => {
    expect(imageTags('0.1.0', ['v0.1.0'])).toEqual(['0.1.0', '0.1', 'latest']);
  });

  it('accepts a leading v on the version', () => {
    expect(imageTags('v1.4.2', [])).toEqual(['1.4.2', '1.4', 'latest']);
  });

  it('moves latest when the release is the highest version', () => {
    expect(imageTags('0.2.0', ['v0.1.0', 'v0.1.1', 'v0.2.0'])).toContain('latest');
  });

  it('keeps latest where it is for a fix on an older line', () => {
    expect(imageTags('0.1.2', ['v0.1.0', 'v0.1.1', 'v0.2.0', 'v0.1.2'])).toEqual(['0.1.2', '0.1']);
  });

  it('compares numerically, not as text', () => {
    expect(imageTags('0.10.0', ['v0.9.0', 'v0.10.0'])).toContain('latest');
    expect(imageTags('0.9.1', ['v0.10.0'])).not.toContain('latest');
  });

  it('ignores tags that are not plain release versions', () => {
    expect(imageTags('0.1.0', ['v9.9.9-rc.1', 'nightly', 'v0.1.0'])).toContain('latest');
  });

  it('refuses a version that is not X.Y.Z', () => {
    expect(() => imageTags('0.1', [])).toThrow(/not a release version/);
    expect(() => imageTags('0.1.0-rc.1', [])).toThrow(/not a release version/);
    expect(parseVersion('main')).toBeNull();
  });
});

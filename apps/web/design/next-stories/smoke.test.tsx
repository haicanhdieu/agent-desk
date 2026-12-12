import { describe, expect, it } from 'vitest';
import { describeStories, type StoryModules } from '../../src/test/storiesSmoke';

const slug: string = import.meta.env.NEXT_STORIES_SLUG ?? '';
const all = import.meta.glob('./*/**/*.stories.tsx', { eager: true }) as StoryModules;
const modules = Object.fromEntries(Object.entries(all).filter(([path]) => path.startsWith(`./${slug}/`)));

describe(`next stories smoke: ${slug}`, () => {
  it('finds at least one next stories file', () => {
    expect(Object.keys(modules).length).toBeGreaterThan(0);
  });

  describeStories(modules, /^Next\/[^/]+\/(Primitives|Components|Screens)\//);
});

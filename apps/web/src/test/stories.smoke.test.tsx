import { describe, expect, it } from 'vitest';
import { describeStories, type StoryModules } from './storiesSmoke';

const modules = import.meta.glob('../**/*.stories.tsx', { eager: true }) as StoryModules;

describe('stories smoke', () => {
  it('finds at least one stories file', () => {
    expect(Object.keys(modules).length).toBeGreaterThan(0);
  });

  describeStories(modules);
});

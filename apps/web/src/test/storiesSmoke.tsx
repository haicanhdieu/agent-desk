import { composeStories } from '@storybook/react-vite';
import type { ComponentType } from 'react';
import { render } from '@testing-library/react';
import axe from 'axe-core';
import { describe, expect, it } from 'vitest';

export type StoryModules = Record<string, Parameters<typeof composeStories>[0]>;

/** Renders every story of `modules` and runs axe on it. Shared by the product and next-stories smoke tests. */
export function describeStories(modules: StoryModules, titles = /^(Primitives|Components|Screens)\//): void {
  for (const [path, mod] of Object.entries(modules)) {
    describe(path, () => {
      const stories = composeStories(mod);
      for (const [name, composed] of Object.entries(stories)) {
        const Story = composed as ComponentType;
        it(`renders ${name}`, () => {
          const { container } = render(<Story />);
          expect(container).not.toBeEmptyDOMElement();
        });
        if (titles.test(String(mod.default.title))) {
          it(`has no axe violations in ${name}`, async () => {
            const { container } = render(<Story />);
            // jsdom cannot compute colours, so contrast is checked in the built Storybook instead.
            const result = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
            expect(
              result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`),
            ).toEqual([]);
          });
        }
      }
    });
  }
}

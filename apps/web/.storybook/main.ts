import type { StorybookConfig } from '@storybook/react-vite';
import { fileURLToPath } from 'node:url';

const config: StorybookConfig = {
  // design/next-stories holds planned UI (dev-plan); its titles start with Next/, and a slug's Overview doc lists its
  // stories.
  stories: [
    '../src/**/*.mdx',
    '../src/**/*.stories.tsx',
    '../design/next-stories/**/*.mdx',
    '../design/next-stories/**/*.stories.tsx',
  ],
  addons: ['@storybook/addon-a11y', '@storybook/addon-docs'],
  framework: '@storybook/react-vite',
  // Serves public/mockServiceWorker.js for the MSW loader in preview.ts.
  staticDirs: ['../public'],
  viteFinal: async (cfg) => {
    cfg.resolve = cfg.resolve ?? {};
    cfg.resolve.alias = {
      ...(cfg.resolve.alias as Record<string, string> | undefined),
      '@': fileURLToPath(new URL('../src', import.meta.url)),
    };
    return cfg;
  },
};
export default config;

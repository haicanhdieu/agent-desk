import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import base from '../../vite.config';

// The next-stories smoke run only: `next-stories.mjs verify` calls it; CI and `pnpm test` never do.
export default defineConfig((env) => {
  const config = base(env);
  return {
    ...config,
    root: fileURLToPath(new URL('../..', import.meta.url)),
    test: { ...config.test, include: ['design/next-stories/smoke.test.tsx'] },
  };
});

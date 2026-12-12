import { defineConfig } from 'vitest/config';

// Static checks on deploy files (no DOM, no network). Run: vitest run --config test/vitest.config.ts <file> -t "<case>"
export default defineConfig({
  test: { environment: 'node', include: ['test/**/*.test.ts'] },
});

import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts', 'runner/test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['json', 'json-summary', 'lcov', 'text-summary'],
      reportsDirectory: './coverage',
      include: ['src/**'],
      exclude: [
        '**/*.d.ts',
        '**/*.test.{ts,tsx}',
        '**/*.stories.{ts,tsx}',
        '**/mocks/**',
        '**/fixtures/**',
        '**/test/**',
      ],
    },
  },
});

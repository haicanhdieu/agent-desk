/// <reference types="vitest/config" />
import { fileURLToPath } from 'node:url';
import { tanstackRouter } from '@tanstack/router-plugin/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv, type ProxyOptions } from 'vite';
import { parseAllowedHosts } from './src/dev/allowed-hosts';

/** The API (`apps/api`) in local dev. `vite --mode mock` serves everything from MSW in the browser instead. */
const API_ORIGIN = 'http://localhost:3000';

const proxy: Record<string, ProxyOptions> = {
  // ws: the run terminal socket (/api/runs/:runId/terminal).
  '/api': { target: API_ORIGIN, ws: true },
  '/auth': { target: API_ORIGIN },
  '/webhooks': { target: API_ORIGIN },
  '/dev': { target: API_ORIGIN },
};

/** Repo root: where `.env` lives (the api and worker read it too). */
const ENV_DIR = fileURLToPath(new URL('../..', import.meta.url));

export default defineConfig(({ mode }) => {
  const allowedHosts = parseAllowedHosts(loadEnv(mode, ENV_DIR, '').WEB_ALLOWED_HOSTS);
  return {
    plugins: [
      // Must run before the React plugin. The generated tree is committed so typecheck works without a Vite run.
      tanstackRouter({
        target: 'react',
        routesDirectory: './src/app/routes',
        generatedRouteTree: './src/app/routeTree.gen.ts',
        quoteStyle: 'single',
        semicolons: true,
        autoCodeSplitting: true,
      }),
      react(),
    ],
    resolve: {
      alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
    },
    // No proxy in mock mode: a request MSW does not handle must fail, not reach a running API.
    server: {
      // Empty keeps Vite's default (localhost only); set WEB_ALLOWED_HOSTS to reach the dev server through another hostname.
      ...(allowedHosts.length > 0 ? { allowedHosts } : {}),
      ...(mode === 'mock' ? {} : { proxy }),
    },
    // `vite preview` serves the built app for the local e2e suite; it needs the same proxy to reach the API (none in mock mode).
    preview: mode === 'mock' ? {} : { proxy },
    test: {
      environment: 'jsdom',
      globals: true,
      setupFiles: ['./src/test/setup.ts'],
      css: { include: [/tokens\.css/], modules: { classNameStrategy: 'non-scoped' } },
      include: ['src/**/*.test.{ts,tsx}', 'test/**/*.test.ts'],
      // @streamdown/mermaid imports 'mermaid'; inlined so the vi.mock('mermaid') double in test/setup.ts reaches it.
      server: { deps: { inline: ['@streamdown/mermaid'] } },
      coverage: {
        provider: 'v8',
        reporter: ['json', 'json-summary', 'lcov', 'text-summary'],
        reportsDirectory: './coverage',
        include: ['src/**/*.{ts,tsx}'],
        exclude: [
          '**/*.d.ts',
          '**/*.test.{ts,tsx}',
          '**/*.stories.{ts,tsx}',
          '**/mocks/**',
          '**/fixtures/**',
          '**/test/**',
          'src/app/routeTree.gen.ts',
        ],
      },
    },
  };
});

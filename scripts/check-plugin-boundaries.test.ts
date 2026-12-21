import { describe, expect, it } from 'vitest';
import { findBoundaryViolations } from './check-plugin-boundaries';

const pkg = (name: string, deps: Record<string, string> = {}, dev: Record<string, string> = {}): string =>
  JSON.stringify({ name, dependencies: deps, devDependencies: dev });

const skeleton = (id: string): Record<string, string> => ({
  [`plugins/${id}/package.json`]: pkg(`@agentdesk/plugin-${id}`, { '@agentdesk/plugin-sdk': 'workspace:*', zod: '^4' }),
  [`plugins/${id}/src/index.ts`]:
    "import { notImplementedPackage } from '@agentdesk/plugin-sdk';\nexport const x = 1;\n",
});

describe('findBoundaryViolations', () => {
  it('flags a plugin package.json that depends on @agentdesk/core', () => {
    const files = {
      'plugins/github-scm/package.json': pkg('@agentdesk/plugin-github-scm', {
        '@agentdesk/plugin-sdk': 'workspace:*',
        '@agentdesk/core': 'workspace:*',
      }),
    };
    expect(findBoundaryViolations(files)).toEqual([
      'plugins/github-scm/package.json: depends on @agentdesk/core (a plugin may depend only on @agentdesk/plugin-sdk)',
    ]);
  });

  it('flags an import of @agentdesk/db in a plugin source file', () => {
    const files = { 'plugins/gitlab-scm/src/client.ts': "import { withOrg } from '@agentdesk/db';\n" };
    expect(findBoundaryViolations(files)).toEqual([
      'plugins/gitlab-scm/src/client.ts: imports @agentdesk/db (a plugin may import only @agentdesk/plugin-sdk)',
    ]);
  });

  it('flags a dev dependency and a re-export of another workspace package', () => {
    const files = {
      'plugins/fake-scm/package.json': pkg('@agentdesk/plugin-fake-scm', {}, { '@agentdesk/contracts': 'workspace:*' }),
      'plugins/fake-scm/test/a.test.ts': "export * from '@agentdesk/contracts/client';\n",
    };
    expect(findBoundaryViolations(files)).toHaveLength(2);
  });

  it('flags a plugin that depends on another plugin', () => {
    const files = {
      'plugins/gitlab-scm/package.json': pkg('@agentdesk/plugin-gitlab-scm', {
        '@agentdesk/plugin-github-scm': 'workspace:*',
      }),
    };
    expect(findBoundaryViolations(files)).toHaveLength(1);
  });

  it('flags the SDK depending on or importing any other @agentdesk package', () => {
    const files = {
      'packages/plugin-sdk/package.json': pkg('@agentdesk/plugin-sdk', { '@agentdesk/contracts': 'workspace:*' }),
      'packages/plugin-sdk/src/a.ts': "const m = await import('@agentdesk/core');\n",
    };
    expect(findBoundaryViolations(files)).toEqual([
      'packages/plugin-sdk/package.json: depends on @agentdesk/contracts (the SDK may not depend on any @agentdesk package)',
      'packages/plugin-sdk/src/a.ts: imports @agentdesk/core (the SDK may not import any @agentdesk package)',
    ]);
  });

  it('flags a relative import that leaves the package', () => {
    const files = { 'plugins/fake-scm/src/a.ts': "import { x } from '../../../apps/api/src/x';\n" };
    expect(findBoundaryViolations(files)).toEqual([
      'plugins/fake-scm/src/a.ts: imports ../../../apps/api/src/x (a relative import may not leave its package)',
    ]);
  });

  it('passes the plugin skeletons', () => {
    const files = {
      ...skeleton('github-scm'),
      ...skeleton('gitlab-scm'),
      ...skeleton('fake-scm'),
      'packages/plugin-sdk/package.json': pkg('@agentdesk/plugin-sdk', { zod: '^4' }),
      'packages/plugin-sdk/src/index.ts': "export * from './ids';\n",
      'plugins/fake-scm/src/store.ts': "import { x } from './index';\nimport { z } from 'zod';\n",
    };
    expect(findBoundaryViolations(files)).toEqual([]);
  });

  it('accepts the google, keycloak and oidc plugin directories', () => {
    const files = {
      ...skeleton('google-login'),
      ...skeleton('keycloak-login'),
      ...skeleton('oidc-login'),
    };
    expect(findBoundaryViolations(files)).toEqual([]);
    expect(
      findBoundaryViolations({
        'plugins/keycloak-login/package.json': pkg('@agentdesk/plugin-keycloak-login', {
          '@agentdesk/plugin-oidc-login': 'workspace:*',
        }),
        'plugins/oidc-login/src/index.ts': "import { x } from '@agentdesk/core';\n",
      }),
    ).toHaveLength(2);
  });

  it('requires a plugin folder named <name>-<agent|scm|tracker|login>', () => {
    for (const bad of ['foo', 'foo-bar', 'foo-connector']) {
      expect(findBoundaryViolations(skeleton(bad))).toContain(
        `plugins/${bad}/package.json: folder must match <name>-(agent|scm|tracker|login)`,
      );
    }
    for (const good of ['foo-agent', 'foo-scm', 'foo-tracker', 'foo-login']) {
      expect(findBoundaryViolations(skeleton(good))).toEqual([]);
    }
  });

  it('requires the package name to be @agentdesk/plugin-<folder>', () => {
    const files = {
      'plugins/foo-agent/package.json': pkg('@agentdesk/plugin-bar-agent', { '@agentdesk/plugin-sdk': 'workspace:*' }),
    };
    expect(findBoundaryViolations(files)).toEqual([
      'plugins/foo-agent/package.json: package name must be @agentdesk/plugin-foo-agent',
    ]);
  });

  it('flags a package.json that is not valid JSON', () => {
    expect(findBoundaryViolations({ 'plugins/fake-scm/package.json': '{' })).toEqual([
      'plugins/fake-scm/package.json: is not valid JSON',
    ]);
  });

  it('ignores files outside plugins and the SDK', () => {
    const files = {
      'packages/core/package.json': pkg('@agentdesk/core', { '@agentdesk/plugin-github-scm': 'workspace:*' }),
      'packages/core/src/a.ts': "import '@agentdesk/db';\n",
    };
    expect(findBoundaryViolations(files)).toEqual([]);
  });

  it('flags a broker file importing a provider plugin and passes the plugin SDK', () => {
    const files = {
      'packages/core/src/broker/a.ts': "import { x } from '@agentdesk/plugin-github-scm';\n",
      'packages/core/src/broker/b.ts': "import type { PodAccess } from '@agentdesk/plugin-sdk';\n",
      'packages/core/src/other.ts': "import { x } from '@agentdesk/plugin-github-scm';\n",
    };
    expect(findBoundaryViolations(files)).toEqual([
      'packages/core/src/broker/a.ts: imports @agentdesk/plugin-github-scm (the broker may import only @agentdesk/plugin-sdk among plugin packages)',
    ]);
  });
});

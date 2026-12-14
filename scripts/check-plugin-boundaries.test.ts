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
      'plugins/github/package.json': pkg('@agentdesk/plugin-github', {
        '@agentdesk/plugin-sdk': 'workspace:*',
        '@agentdesk/core': 'workspace:*',
      }),
    };
    expect(findBoundaryViolations(files)).toEqual([
      'plugins/github/package.json: depends on @agentdesk/core (a plugin may depend only on @agentdesk/plugin-sdk)',
    ]);
  });

  it('flags an import of @agentdesk/db in a plugin source file', () => {
    const files = { 'plugins/gitlab/src/client.ts': "import { withOrg } from '@agentdesk/db';\n" };
    expect(findBoundaryViolations(files)).toEqual([
      'plugins/gitlab/src/client.ts: imports @agentdesk/db (a plugin may import only @agentdesk/plugin-sdk)',
    ]);
  });

  it('flags a dev dependency and a re-export of another workspace package', () => {
    const files = {
      'plugins/fake/package.json': pkg('@agentdesk/plugin-fake', {}, { '@agentdesk/contracts': 'workspace:*' }),
      'plugins/fake/test/a.test.ts': "export * from '@agentdesk/contracts/client';\n",
    };
    expect(findBoundaryViolations(files)).toHaveLength(2);
  });

  it('flags a plugin that depends on another plugin', () => {
    const files = {
      'plugins/gitlab/package.json': pkg('@agentdesk/plugin-gitlab', { '@agentdesk/plugin-github': 'workspace:*' }),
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
    const files = { 'plugins/fake/src/a.ts': "import { x } from '../../../apps/api/src/x';\n" };
    expect(findBoundaryViolations(files)).toEqual([
      'plugins/fake/src/a.ts: imports ../../../apps/api/src/x (a relative import may not leave its package)',
    ]);
  });

  it('passes the plugin skeletons', () => {
    const files = {
      ...skeleton('github'),
      ...skeleton('gitlab'),
      ...skeleton('fake'),
      'packages/plugin-sdk/package.json': pkg('@agentdesk/plugin-sdk', { zod: '^4' }),
      'packages/plugin-sdk/src/index.ts': "export * from './ids';\n",
      'plugins/fake/src/store.ts': "import { x } from './index';\nimport { z } from 'zod';\n",
    };
    expect(findBoundaryViolations(files)).toEqual([]);
  });

  it('accepts the google, keycloak and oidc plugin directories', () => {
    const files = {
      ...skeleton('google'),
      ...skeleton('keycloak'),
      ...skeleton('oidc'),
    };
    expect(findBoundaryViolations(files)).toEqual([]);
    expect(
      findBoundaryViolations({
        'plugins/keycloak/package.json': pkg('@agentdesk/plugin-keycloak', { '@agentdesk/plugin-oidc': 'workspace:*' }),
        'plugins/oidc/src/index.ts': "import { x } from '@agentdesk/core';\n",
      }),
    ).toHaveLength(2);
  });

  it('flags a package.json that is not valid JSON', () => {
    expect(findBoundaryViolations({ 'plugins/fake/package.json': '{' })).toEqual([
      'plugins/fake/package.json: is not valid JSON',
    ]);
  });

  it('ignores files outside plugins and the SDK', () => {
    const files = {
      'packages/core/package.json': pkg('@agentdesk/core', { '@agentdesk/plugin-github': 'workspace:*' }),
      'packages/core/src/a.ts': "import '@agentdesk/db';\n",
    };
    expect(findBoundaryViolations(files)).toEqual([]);
  });
});

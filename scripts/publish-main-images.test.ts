import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

// .github/workflows/publish-main.yml publishes the four images of a main commit that passed CI. It cannot run here, so
// it is read as text; its build and push steps are also run with a stub `docker` that only records its arguments.
const root = resolve(__dirname, '..');
const read = (path: string): string => (existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : '');
const workflow = read('.github/workflows/publish-main.yml');

const SHA = '0123456789abcdef0123456789abcdef01234567';
const IMAGES = ['api', 'worker', 'web', 'runner'];

/**
 * The script of the step with this name: its `run: |` block, without the YAML indent. The step must say `shell: bash`,
 * which the runner starts with `-eo pipefail`; without `shell:` it runs `bash -e` only.
 */
function runBlock(name: string): string {
  const step = workflow.split(/^ {6}- /m).find((s) => s.startsWith(`name: ${name}\n`)) ?? '';
  expect(step).toMatch(/^ {8}shell: bash\n/m);
  const block = /^ {8}run: \|\n((?:(?: {10}.*)?\n)*)/m.exec(`${step}\n`)?.[1] ?? '';
  return block.replace(/^ {10}/gm, '');
}

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

// `buildx imagetools inspect` answers like the registry: found for the images named in EXISTING, else "not found".
// INSPECT_ERROR makes every inspect fail for another reason.
const DOCKER_STUB = `echo "$*" >> "$DOCKER_LOG"
[ "$1 $2 $3" = "buildx imagetools inspect" ] || exit 0
if [ -n "$INSPECT_ERROR" ]; then echo "ERROR: $INSPECT_ERROR" >&2; exit 1; fi
for image in $EXISTING; do
  case "$4" in */agent-desk-$image:*) exit 0 ;; esac
done
echo "ERROR: $4: not found" >&2
exit 1`;

/**
 * Runs a `shell: bash` step with the options the runner gives it (bash -e -o pipefail) and records the docker commands
 * it issued.
 */
function runStep(script: string, registry: { existing?: string[]; inspectError?: string } = {}) {
  expect(script).not.toBe('');
  const dir = mkdtempSync(join(tmpdir(), 'publish-main-'));
  temps.push(dir);
  const log = join(dir, 'docker.log');
  const summary = join(dir, 'summary.md');
  for (const [tool, body] of [
    ['docker', DOCKER_STUB],
    ['node', 'exit 0'],
  ] as const) {
    writeFileSync(join(dir, tool), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, tool), 0o755);
  }
  const r = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
    cwd: root,
    encoding: 'utf8',
    env: {
      PATH: `${dir}:${process.env.PATH ?? ''}`,
      DOCKER_LOG: log,
      EXISTING: (registry.existing ?? []).join(' '),
      INSPECT_ERROR: registry.inspectError ?? '',
      TMPDIR: dir,
      SHA,
      GITHUB_REPOSITORY: 'Acme/agent-desk',
      GITHUB_REPOSITORY_OWNER: 'Acme',
      GITHUB_STEP_SUMMARY: summary,
    },
  });
  return {
    status: r.status,
    stdout: r.stdout,
    stderr: r.stderr,
    calls: readFileSync(log, 'utf8').trim().split('\n'),
    summary: existsSync(summary) ? readFileSync(summary, 'utf8') : '',
  };
}

/** The docker commands of a step that must succeed. */
function dockerCalls(script: string, registry: { existing?: string[] } = {}): string[] {
  const r = runStep(script, registry);
  expect(r.stderr).toBe('');
  expect(r.status).toBe(0);
  return r.calls;
}

describe('publish-main trigger', () => {
  it('runs when the ci workflow completes for main, and on nothing else', () => {
    expect(read('.github/workflows/ci.yml')).toMatch(/^name: ci$/m);
    const on = /^on:\n((?: {2}.*\n)+)/m.exec(workflow)?.[1];
    expect(on).toBe('  workflow_run:\n    workflows: [ci]\n    types: [completed]\n    branches: [main]\n');
  });

  it('publishes only a successful push run of this repository on main', () => {
    const condition = /^ {4}if: >-\n((?: {6}.*\n)+)/m.exec(workflow)?.[1]?.replace(/\s+/g, ' ').trim();
    expect(condition?.split(' && ')).toEqual([
      "github.event.workflow_run.conclusion == 'success'",
      "github.event.workflow_run.event == 'push'",
      "github.event.workflow_run.head_branch == 'main'",
      'github.event.workflow_run.head_repository.full_name == github.repository',
    ]);
  });

  it('checks out and labels the commit that was tested, not the head of main', () => {
    expect(workflow).toContain('SHA: ${{ github.event.workflow_run.head_sha }}');
    expect(workflow).toContain('ref: ${{ github.event.workflow_run.head_sha }}');
  });

  it('does not queue behind the publish of another commit, nor cancel a push', () => {
    expect(workflow).toContain('group: publish-main-${{ github.event.workflow_run.head_sha }}\n');
    expect(workflow).toContain('cancel-in-progress: false\n');
  });
});

describe('publish-main permissions', () => {
  it('gives packages: write to the publishing job only', () => {
    expect(workflow).toMatch(/^permissions:\n {2}contents: read\n\n/m);
    expect(workflow).toMatch(/^ {4}permissions:\n {6}contents: read\n {6}packages: write\n/m);
    expect(workflow.match(/: write\b/g)).toHaveLength(1);
    expect(workflow.match(/^ {2}[\w-]+:\n {4}name:/gm)).toHaveLength(1);
  });

  it('leaves ci.yml, which pull requests run, without packages: write', () => {
    expect(read('.github/workflows/ci.yml')).not.toContain('packages:');
  });
});

describe('publish-main build and smoke', () => {
  it('builds four linux/arm64 images on a native runner, the runner from its assembled context', () => {
    expect(workflow).toContain('runs-on: ubuntu-24.04-arm\n');
    const builds = dockerCalls(runBlock('Build the four images'));
    expect(builds).toHaveLength(4);
    for (const image of IMAGES) {
      const build = builds.find((c) => c.includes(`-t agentdesk-${image}:ci`)) ?? '';
      expect(build).toContain('buildx build --platform linux/arm64 --load');
      expect(build).toContain('--label org.opencontainers.image.source=https://github.com/Acme/agent-desk ');
      expect(build).toContain(`--label org.opencontainers.image.revision=${SHA} `);
      expect(build).toContain('--label org.opencontainers.image.licenses=Apache-2.0 ');
    }
    expect(runBlock('Build the four images')).toContain('node scripts/runner-context.mjs "$ctx"');
  });

  it('passes all four smoke checks and the broker check before it logs in or pushes', () => {
    const order = [
      'name: Build the four images',
      ...IMAGES.map((image) => `run: bash scripts/smoke-app-images.sh ${image}\n`),
      'run: bash scripts/smoke-broker.sh\n',
      'uses: docker/login-action@v3',
      'docker push',
    ].map((text) => workflow.indexOf(text));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // Nothing may run past a failed check.
    expect(workflow).not.toMatch(/continue-on-error|always\(\)|failure\(\)|\|\| true/);
  });

  it('uses no action beyond the ones release.yml already uses', () => {
    const used = workflow.match(/uses: \S+/g) ?? [];
    expect(used.length).toBeGreaterThan(0);
    for (const line of used) expect(read('.github/workflows/release.yml')).toContain(line);
  });
});

describe('publish-main push', () => {
  const ref = (image: string): string => `ghcr.io/acme/agent-desk-${image}:sha-${SHA}`;
  const inspect = (image: string): string => `buildx imagetools inspect ${ref(image)}`;
  const publish = (image: string): string[] => [`tag agentdesk-${image}:ci ${ref(image)}`, `push ${ref(image)}`];

  it('pushes the smoked images as sha-<full commit>, with no moving tag and no rebuild', () => {
    const calls = dockerCalls(runBlock('Push sha- tags'));
    expect(calls).toEqual(IMAGES.flatMap((image) => [inspect(image), ...publish(image)]));
  });

  it('publishes only the missing tags and never overwrites an existing one', () => {
    const r = runStep(runBlock('Push sha- tags'), { existing: ['api', 'web'] });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.calls).toEqual([
      inspect('api'),
      inspect('worker'),
      ...publish('worker'),
      inspect('web'),
      inspect('runner'),
      ...publish('runner'),
    ]);
    expect(r.summary).toContain(`\`${ref('api')}\` already published, left unchanged`);
    expect(r.summary).toContain(`- \`${ref('worker')}\`\n`);
  });

  it('succeeds without pushing when all four tags exist (a re-run)', () => {
    expect(dockerCalls(runBlock('Push sha- tags'), { existing: IMAGES })).toEqual(IMAGES.map(inspect));
  });

  it('fails and pushes nothing when the registry cannot say whether a tag exists', () => {
    const r = runStep(runBlock('Push sha- tags'), { inspectError: 'unexpected status: 503 Service Unavailable' });
    expect(r.status).not.toBe(0);
    expect(r.calls).toEqual([inspect('api')]);
    expect(r.stderr).toContain('503 Service Unavailable');
  });

  // A "not found" about something else (here a credential helper) does not say that the tag is missing.
  it('fails and pushes nothing on a "not found" that is not about the tag', () => {
    const inspectError = 'error getting credentials: docker-credential-desktop: executable file not found in PATH';
    const r = runStep(runBlock('Push sha- tags'), { inspectError });
    expect(r.status).not.toBe(0);
    expect(r.calls).toEqual([inspect('api')]);
    expect(r.stderr).toContain('executable file not found');
  });
});

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Static checks of scripts/smoke-broker.sh, which the `images / build` CI job runs after the image builds (it needs
// docker, so it cannot run here), plus its argument check, which runs before docker is touched.
const root = resolve(__dirname, '..');
const scriptPath = resolve(__dirname, 'smoke-broker.sh');
const script = readFileSync(scriptPath, 'utf8');
const ci = readFileSync(resolve(root, '.github/workflows/ci.yml'), 'utf8');

describe('scripts/smoke-broker.sh arguments', () => {
  it('refuses an argument with a usage line before it touches docker', () => {
    const r = spawnSync('/bin/bash', [scriptPath, 'extra'], {
      encoding: 'utf8',
      env: { PATH: '/nonexistent', HOME: '/nonexistent' },
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('usage: smoke-broker.sh');
  });

  it('is a strict bash script', () => {
    expect(script.startsWith('#!/usr/bin/env bash\n')).toBe(true);
    expect(script).toMatch(/^set -euo pipefail$/m);
    expect(script).not.toMatch(/set -[a-z]*x/);
  });
});

describe('scripts/smoke-broker.sh containers', () => {
  it('puts the broker on a docker network under the alias broker and removes everything on exit', () => {
    expect(script).toMatch(/docker network create/);
    expect(script).toMatch(/--network-alias broker/);
    expect(script).toMatch(/trap cleanup EXIT/);
    expect(script).toMatch(/docker network rm/);
    expect(script).toMatch(/docker rm -f/);
  });

  it('runs the built worker image as the broker in fake mode with the file grant backend', () => {
    expect(script).toContain('IMAGE_PREFIX:-agentdesk');
    expect(script).toContain('IMAGE_TAG:-ci');
    expect(script).toMatch(/-e KUBE_MODE=fake/);
    expect(script).toMatch(/-e RUN_CREDENTIAL_BROKER=on/);
    expect(script).toMatch(/-e FAKE_STATE_DIR=\/state/);
    expect(script).toMatch(/src\/broker-main\.ts/);
    expect(script).toMatch(/-e RUN_EGRESS_ALLOW_CIDRS=/);
  });

  it('mounts the same state directory into the fake-host and the broker containers', () => {
    const mounts = script.match(/-v "\$state:\/state(:[a-z]+)?"/g) ?? [];
    expect(mounts.length).toBeGreaterThanOrEqual(2);
    // The fake host writes the CA the broker trusts, by the local-dev rule.
    expect(script).toContain('dev-hosts');
    expect(script).toContain('ca.crt');
  });

  it('runs the built runner image as the pod through the broker with the run CA mounted', () => {
    expect(script).toMatch(/--env-file "\$state\/pod\.env"/);
    expect(script).toMatch(/:\/run\/agentdesk\/broker-ca\.crt:ro/);
    expect(script).toContain('HTTPS_PROXY');
    expect(script).toMatch(/--read-only/);
  });

  it('checks git clone, git push and a curl swap through the broker', () => {
    expect(script).toContain('agentdesk: checkout');
    expect(script).toContain('smoke: push ok');
    expect(script).toContain('smoke: curl swapped');
    expect(script).toMatch(/git push/);
    expect(script).toMatch(/curl -fsS/);
  });
});

describe('scripts/smoke-broker.sh waits and output', () => {
  it('bounds every wait', () => {
    expect(script).not.toMatch(/while true|while :|until /);
    const loops = script.match(/for _ in \$\(seq 1 "?\$?\{?\w+\}?"?\)/g) ?? [];
    expect(loops.length).toBeGreaterThanOrEqual(2);
    expect(script).not.toMatch(/\bsleep\s+infinity/);
  });

  it('never prints a value: no set -x, no echo of the secret variables, logs are masked', () => {
    expect(script).not.toMatch(/echo[^\n]*\$\{?real/);
    expect(script).not.toMatch(/printf[^\n]*\$\{?real[^\n]*>&[12]/);
    expect(script).toMatch(/sed .*\$real/);
    // The pod must not see the real value, and its log is checked for it.
    expect(script).toMatch(/grep -qF -- "\$real"/);
  });
});

describe('ci.yml images job', () => {
  it('runs the broker smoke check after the image builds and the other smoke steps', () => {
    const images = ci.slice(ci.indexOf('\n  images:'), ci.indexOf('\n  gate:'));
    expect(images).toContain('bash scripts/smoke-broker.sh');
    expect(images.indexOf('bash scripts/smoke-broker.sh')).toBeGreaterThan(images.indexOf('Build runner'));
    expect(images.indexOf('bash scripts/smoke-broker.sh')).toBeGreaterThan(
      images.indexOf('bash scripts/smoke-app-images.sh runner'),
    );
  });
});

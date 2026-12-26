import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Static checks of scripts/smoke-broker.sh (it needs docker, so it cannot run here), plus its argument check, which
// runs before docker is touched. The workflows that run it are read as text too.
const scriptPath = resolve(__dirname, 'smoke-broker.sh');
const script = readFileSync(scriptPath, 'utf8');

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
  it('runs on a docker network with no route out, the broker under the alias broker, and removes everything', () => {
    expect(script).toMatch(/docker network create --internal /);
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
    expect(script.match(/-v "\$state:\/state(:[a-z]+)?"/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });

  it('takes hosts, cases and verdicts from the gate, never from hand-written routes', () => {
    for (const mode of ['gate_main plan', 'main.ts serve', 'gate_main check']) expect(script).toContain(mode);
    expect(script).toContain('current-case');
    expect(script).toContain('GATE_ONLY');
    expect(script).toContain('--add-host "$host:127.0.0.1"');
    expect(script).not.toContain('routes:');
  });

  it('runs the built runner image as the pod, with no privilege and the run CA mounted', () => {
    expect(script).toMatch(/:\/run\/agentdesk\/broker-ca\.crt:ro/);
    expect(script).toMatch(/:\/var\/run\/agentdesk\/workspace-token\/token:ro/);
    expect(script).toContain('--cap-drop ALL');
    expect(script).toContain('--security-opt no-new-privileges');
    expect(script).toContain('--user 10001:10001');
  });

  // With a setup script the pod's HOME is under /workspace, and docker mounts a tmpfs noexec unless told otherwise.
  it('lets a setup pod run the tools installed under its workspace', () => {
    expect(script).toContain("--tmpfs '/workspace:rw,exec,mode=1777,size=1g'");
  });

  // A host no route declares is tunnelled, so the pod meets the fake host's own certificate, as it would a public one.
  // An agent is proven twice: a pod that starts a session, then one that resumes it from the same volume.
  it('runs an agent start and resume on one workspace volume, and stops each once its turn ends', () => {
    expect(script).toContain('volume="agentdesk-smoke-broker-ws-$suffix-$id"');
    expect(script).toContain('-v "$volume:/workspace"');
    expect(script).toContain('^agentdesk: state done declared');
    expect(script).toMatch(/docker stop -t \d+ "\$pod"/);
    expect(script).toContain('docker volume rm');
  });

  it('makes the pod trust the fake hosts for tunnelled connections, beside the run CA', () => {
    expect(script).toContain('$state/dev-hosts/ca.crt:/gate/upstream-ca.crt:ro');
    expect(script).toContain('-e AGENTDESK_SYSTEM_CA_BUNDLE=/gate/upstream-ca.crt');
  });

  it('checks the pinned glab download against its sha256 before any pod', () => {
    const check = script.indexOf('sha256sum -c');
    expect(check).toBeGreaterThan(script.indexOf('curl -fsSL'));
    expect(check).toBeLessThan(script.indexOf('docker run -d --name "$pod"'));
    expect(script).toMatch(/fail "[^"]*glab[^"]*"/);
  });
});

describe('scripts/smoke-broker.sh without wrappers', () => {
  it('reads signed in from a run pod: the agent shell and a shell like the attached terminal, start and resume', () => {
    expect(script).toContain('shell-start | shell-resume)');
    expect(script).toContain('tmux new-window -d -c /workspace/repo -t agent:');
    expect(script).toContain('tmux send-keys -t agent:gate-shell');
    expect(script).toContain('/usr/local/lib/agentdesk/agents/claude/commands.sh:ro');
    for (const name of ['agent_read', 'shell_read']) expect(script).toContain(name);
  });

  it('opens both shells in the repository, as the agent and the attached terminal are', () => {
    const windows = script.split('\n').filter((line) => line.includes('tmux new-window'));
    expect(windows).toHaveLength(2);
    for (const line of windows) expect(line).toContain('-c /workspace/repo ');
  });

  it('resumes over a volume whose tool link points at the removed wrapper', () => {
    const link = script.indexOf(
      'ln -sfn /usr/local/lib/agentdesk/bin/agentdesk-tool /workspace/home/.agentdesk/bin/glab',
    );
    expect(link).toBeGreaterThan(-1);
    expect(link).toBeLessThan(script.indexOf('docker run -d --name "$pod" --network "container:$holder"'));
  });

  it('proves the rotated token in bash -c, login and interactive shells with no broker', () => {
    for (const shell of ["bash -c '", "env -u BASH_ENV bash -lc '", "env -u BASH_ENV bash -ic '"]) {
      expect(script).toContain(shell);
    }
    expect(script).toContain('rotated-two');
    expect(script.indexOf('\ncheck_token_env\n')).toBeGreaterThan(-1);
    expect(script.indexOf('\ncheck_token_env\n')).toBeLessThan(script.indexOf('passed=1'));
  });
});

describe('scripts/smoke-broker.sh waits and output', () => {
  it('bounds every wait', () => {
    expect(script).not.toMatch(/while true|while :|until /);
    expect(script.match(/for _ in \$\(seq 1 "?\$?\{?\w+\}?"?\)/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(script).not.toMatch(/\bsleep\s+infinity/);
  });

  it('shows container logs only through the gate mask', () => {
    const shown = script.split('\n').filter((line) => line.includes('docker logs') && line.includes('>&2'));
    expect(shown.length).toBeGreaterThan(0);
    for (const line of shown) expect(line).toContain('gate_main mask');
  });

  it('cannot end with success unless the gate passed, whatever made it stop', () => {
    expect(script).toMatch(/^passed=0$/m);
    expect(script).toMatch(/\[ "\$passed" = 1 \] \|\| exit/);
    expect(script.indexOf('passed=1')).toBeGreaterThan(script.indexOf('gate_main check'));
  });
});

describe('the broker check in CI and release', () => {
  const workflow = (name: string) => readFileSync(resolve(__dirname, '..', '.github', 'workflows', name), 'utf8');
  /** One job's block: from its two-space key to the next one. */
  const job = (text: string, name: string) => new RegExp(`^  ${name}:\n(?:(?: {4}.*)?\n)*`, 'm').exec(text)?.[0] ?? '';

  it('runs in the images job after the runner smoke', () => {
    const images = job(workflow('ci.yml'), 'images');
    const runner = images.indexOf('name: Smoke runner');
    expect(runner).toBeGreaterThan(-1);
    expect(images.indexOf('bash scripts/smoke-broker.sh')).toBeGreaterThan(runner);
  });

  it('runs on the release tag in a gate job that the image push needs', () => {
    const release = workflow('release.yml');
    const gate = job(release, 'gate');
    expect(gate).toContain('name: release / broker gate');
    expect(gate).toContain('needs: release-please');
    expect(gate).toContain("if: needs.release-please.outputs.release_created == 'true'");
    expect(gate).toContain('runs-on: ubuntu-24.04-arm');
    expect(gate).toContain('ref: ${{ needs.release-please.outputs.tag_name }}');
    expect(gate).toContain('-t agentdesk-worker:ci');
    expect(gate).toContain('-t agentdesk-runner:ci');
    expect(gate).toContain('bash scripts/smoke-broker.sh');
    expect(job(release, 'images')).toContain('needs: [release-please, gate]');
  });
});

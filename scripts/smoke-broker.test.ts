import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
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
    expect(windows).toHaveLength(4);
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

// check_token_env as the script has it, run against a `docker` shell function: `exec` is what the pod's shell does.
function runTokenCheck(exec: string) {
  const fn = /^check_token_env\(\) \{\n[\s\S]*?^\}$/m.exec(script)?.[0];
  const program = `set -euo pipefail
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
pod=pod runner=runner
fail() { echo "smoke(broker): $*" >&2; exit 1; }
docker() {
  [ "$1" = exec ] || return 0
  local value
  value="$(cat "$work/token-env/token")"
  ${exec}
}
${fn}
check_token_env
`;
  return spawnSync('/bin/bash', ['-c', program], { encoding: 'utf8' });
}

describe('scripts/smoke-broker.sh token check', () => {
  // An interactive shell without a terminal warns on stderr, which docker exec may deliver after the token line.
  // More than a pipe holds, so a reader that stops at the token line ends the writer however slow the machine is.
  it('passes when the shell writes more after the token line', () => {
    const r = runTokenCheck(`sh -c "echo token=$value; printf '%01000000d\\n' 0 >&2"`);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('ok token env without the broker');
  });

  it('fails with the output of the shell when the token is not in it', () => {
    const r = runTokenCheck(`echo token=; echo shell-warning >&2`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('bash -c does not show the token rotated-one');
    expect(r.stderr).toContain('token=\nshell-warning');
  });

  it('fails when the shell fails, even after it printed the token', () => {
    const r = runTokenCheck(`echo "token=$value"; return 1`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('does not show the token rotated-one');
  });
});

// broken_pod as the script has it, run against a `docker` shell function: `logs` is what `docker logs` does.
function runBrokenPod(logs: string) {
  const fn = /^broken_pod\(\) \{\n[\s\S]*?^\}$/m.exec(script)?.[0];
  const program = `set -euo pipefail
dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
printf 'arg\\0' > "$dir/args"
pod=pod runner=runner broken_mounts=(--tmpfs /workspace)
fail() { echo "smoke(broker): $*" >&2; exit 1; }
timeout() { shift; "$@"; }
docker() {
  case "$1" in
    run) return 84 ;;
    logs) ${logs} ;;
  esac
}
${fn}
broken_pod "$dir" shared 'without room.sh'
`;
  return spawnSync('/bin/bash', ['-c', program], { encoding: 'utf8' });
}

describe('scripts/smoke-broker.sh pod that cannot be locked', () => {
  it('passes when its log does not show a session', () => {
    const r = runBrokenPod(`echo 'agentdesk: cannot lock'`);
    expect(r.stderr).toBe('');
    expect(r.stdout).toContain('ok a pod without room.sh ends with code 84');
  });

  it('fails when its log shows a session', () => {
    const r = runBrokenPod(`echo 'agentdesk: session started'`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('without room.sh: the agent ran');
  });

  it('fails when its log cannot be read', () => {
    const r = runBrokenPod(`echo 'No such container: pod' >&2; return 1`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('without room.sh: cannot read the pod log: No such container: pod');
  });
});

// The lines of a shell source where a pipe feeds a quiet grep, with continued lines joined first.
function pipedQuietGreps(source: string) {
  const quietGrep = /(?<!\|)\|&?\s*[ef]?grep(?:\s+(?:-\S+|\d+))*?\s+(?:-[a-zA-Z]*q[a-zA-Z]*|--quiet|--silent)(?![\w-])/;
  return source
    .replace(/\\\n/g, ' ')
    .replace(/\|[ \t]*\n/g, '| ')
    .split('\n')
    .filter((line) => quietGrep.test(line))
    .map((line) => line.trim());
}

describe('the smoke scripts', () => {
  // Under pipefail, grep -q exits at its first match and the command feeding it dies of SIGPIPE: a match reads as none.
  it.each([
    'docker logs x | grep -q ready',
    'docker logs x 2>&1 | grep -qE ready',
    'docker logs x |& grep -q ready',
    'docker logs x | grep -E -q ready',
    'docker logs x | grep -m 1 --quiet ready',
    'docker logs x | grep --silent ready',
    'docker logs x | egrep -q ready',
    'docker logs x |\n  grep -q ready',
    'docker logs x \\\n  | grep -q ready',
  ])('see a quiet grep fed by a pipe: %j', (source) => {
    expect(pipedQuietGreps(source)).toHaveLength(1);
  });

  it.each([
    'grep -q ready <<< "$out"',
    'test -f x || grep -q ready file',
    'docker logs x | grep -E ready',
    'docker logs x | grep ready && run -q',
  ])('allow %j', (source) => {
    expect(pipedQuietGreps(source)).toEqual([]);
  });

  it('never pipe a command into grep -q', () => {
    const names = readdirSync(__dirname).filter((name) => /^smoke-.*\.sh$/.test(name));
    expect(names).toContain('smoke-broker.sh');
    const piped = names.flatMap((name) =>
      pipedQuietGreps(readFileSync(resolve(__dirname, name), 'utf8')).map((line) => `${name}: ${line}`),
    );
    expect(piped).toEqual([]);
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

  it('installs the workspace in every job before it builds the runner context', () => {
    const builders: string[] = [];
    for (const file of ['ci.yml', 'publish-main.yml', 'release.yml']) {
      const text = workflow(file);
      const jobs = text.slice(text.indexOf('\njobs:\n'));
      for (const [, name = ''] of jobs.matchAll(/^ {2}([\w-]+):$/gm)) {
        const steps = job(jobs, name).split(/^(?= {6}- )/m);
        const build = steps.findIndex((s) => s.includes('node scripts/runner-context.mjs'));
        if (build === -1) continue;
        builders.push(`${file} ${name}`);
        const setup = steps.findIndex((s) => s.includes('uses: ./.github/actions/setup'));
        expect(setup, `${file} ${name}: setup step`).toBeGreaterThan(-1);
        expect(setup, `${file} ${name}: setup before the build`).toBeLessThan(build);
        // A condition on the setup step must still hold for the leg that builds the runner.
        const condition = /\bif: (.+)/.exec(steps[setup] ?? '')?.[1];
        expect([undefined, "matrix.image == 'runner'"], `${file} ${name}: setup condition`).toContain(condition);
      }
    }
    expect(builders).toEqual(['ci.yml images', 'publish-main.yml images', 'release.yml gate', 'release.yml images']);
  });
});

describe('scripts/smoke-broker.sh locked pods', () => {
  /** One shell function's body. */
  const fn = (name: string) => new RegExp(`^${name}\\(\\) \\{\n[\\s\\S]*?\n\\}`, 'm').exec(script)?.[0] ?? '';

  it('locked: a gateway of its own user holds the network, started from the runner image and probed', () => {
    const gateway = fn('start_gateway');
    expect(gateway).toContain('--user 10002:10001');
    expect(gateway).toContain('--network "container:$holder"');
    expect(gateway).toContain('--cap-drop ALL');
    expect(gateway).toContain('/etc/agentdesk-gateway/policy.json:ro');
    expect(gateway).toContain('/etc/agentdesk-gateway/broker-ca.crt:ro');
    expect(gateway).toContain('/usr/local/lib/agentdesk/gateway.mjs');
    expect(gateway).toContain('--probe');
  });

  it('locked: the pod has no network, the lock profile and a read-only shared folder, and starts in the room', () => {
    const pod = fn('locked_pod');
    expect(pod).toContain('--network none');
    expect(pod).toContain('--security-opt "seccomp=$room_profile"');
    expect(script).toContain('room_profile="$here/../images/runner/seccomp/room.json"');
    expect(pod).toContain('-v "$shared:/run/agentdesk-gateway:ro"');
    expect(pod).toContain('-v "$shared/ca-bundle.crt:/etc/ssl/certs/ca-certificates.crt:ro"');
    expect(pod).toContain('--entrypoint /usr/local/bin/room.sh');
    expect(pod).toContain('/usr/local/bin/entrypoint.sh');
    expect(pod).not.toContain('container:$holder');
    expect(pod).not.toContain('AGENTDESK_SYSTEM_CA_BUNDLE');
  });

  it('locked: asks for comment ids from outside the pod', () => {
    const outside = fn('ask_outside');
    expect(outside).toContain('--network "container:$holder"');
    expect(outside).toContain('http://127.0.0.1:3129$path');
    expect(outside).not.toContain('docker exec');
  });

  it('locked: runs the escape list in setup, in the agent shell and in an attached terminal', () => {
    const shells = fn('escape_in_shells');
    expect(shells).toContain('/gate/escape.sh agent');
    expect(shells).toContain('/gate/escape.sh terminal');
    expect(shells).toMatch(/docker exec -t -e TERM=xterm "\$pod" agentdesk-attach .* > \/dev\/null 2>&1 &$/m);
    expect(shells).toContain('tmux list-clients');
  });

  it('locked: a lock that cannot be made ends the pod, without the agent', () => {
    const lock = fn('check_lock_failures');
    expect(lock).toContain('/usr/local/bin/room.sh:ro');
    expect(lock).toContain('--tmpfs /usr/local/lib/agentdesk');
    expect(lock).toContain('seccomp profile');
    const pod = fn('broken_pod');
    expect(pod).toContain('session started');
    // A pod still running at the time limit did not end: that is not a pass.
    expect(pod).toContain('[ "$rc" != 124 ]');
    expect(script.indexOf('\ncheck_lock_failures ')).toBeLessThan(script.indexOf('passed=1'));
  });

  it('locked: checks the sink is reachable from outside and prints one line per attempt', () => {
    expect(script).toContain('http://$sink_ip:8080/gate-control');
    expect(script).toContain('-e "GATE_SINK=$sink_ip"');
    expect(script).toMatch(/grep -E '\^setup\\\| gate: escape_'/);
  });
});

// annotate as the script has it: a job log may not be readable, the annotations of a run are.
function runAnnotate(env: Record<string, string>) {
  const fn = /^annotate\(\) \{\n[\s\S]*?^\}$/m.exec(script)?.[0] ?? '';
  const program = `set -euo pipefail\n${fn}\nprintf 'gate: FAIL a 100%%\\ngate: FAIL b\\n' | annotate\n`;
  return spawnSync('/bin/bash', ['-c', program], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', ...env } });
}

describe('scripts/smoke-broker.sh failure annotation', () => {
  it('gives the failing lines as one annotation on GitHub Actions', () => {
    const r = runAnnotate({ GITHUB_ACTIONS: 'true' });
    expect(r.stderr).toBe('');
    expect(r.stdout).toBe('::error title=Broker gate::gate: FAIL a 100%25%0Agate: FAIL b\n');
  });

  it('prints nothing elsewhere', () => {
    const r = runAnnotate({});
    expect([r.status, r.stdout]).toEqual([0, '']);
  });
});

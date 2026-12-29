import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AgentRunnerSpec } from '../runner-spec';

export * from './broker-gate';
export { swapOnly } from './pod-access';
export { recordedTransport, type RecordedExchange } from './transport';
export { runLoginContractChecks, type LoginContractOptions } from './login';
export { runAgentContractSuite, type AgentContractFakes } from './agent';
export { guideProblems, runContractChecks, type ContractFixtures, type ContractReport } from './checks';
export { expectConformingUsageMapper, totalTokens, usageCost, type UsageWire } from './usage-conformance';

export interface AgentRunnerContractOptions {
  /** The plugin's `runner/` dir, holding `runner.json` and the files it names. */
  runnerDir: string;
  /** The env name the runner reads its state dir from. Default `AGENTDESK_STATE_DIR`. */
  stateDirEnv?: string;
  /** Hook input fed to the activity script, one run per entry. Default: two distinct JSON payloads. */
  activityPayloads?: string[];
  /** The wire line schema; the host passes its `ActivityWireLine`. Default: a structural check of `v` and `ops`. */
  wireLine?: { safeParse(input: unknown): { success: boolean } };
}

const WireOp = z.object({ id: z.string().min(1), seq: z.number().int().min(0) }).passthrough();
const StructuralWireLine = z.object({ v: z.literal(1), ops: z.array(WireOp) }).passthrough();

function runnerCommand(file: string): [string, string[]] {
  if (/\.(mjs|cjs|js)$/.test(file)) return [process.execPath, [file]];
  if (/\.sh$/.test(file)) return ['bash', [file]];
  return [file, []];
}

function runScript(
  file: string,
  input: string,
  cwd: string,
  env: Record<string, string>,
): { status: number | null; stdout: string } {
  const [cmd, args] = runnerCommand(file);
  const res = spawnSync(cmd, args, { input, cwd, env, encoding: 'utf8', timeout: 20_000 });
  return { status: res.status, stdout: res.stdout };
}

/**
 * Checks a plugin's runner dir against the runner standard and returns what is wrong (empty when it conforms):
 * `runner.json` parses, every file it names exists, a malformed hook payload exits 0, activity wire lines parse,
 * `seq` never goes backwards, a replay adds no new item and nothing is written outside the state dir. The activity
 * checks are skipped while `scripts.activity` is absent.
 */
export function checkAgentRunnerDir(opts: AgentRunnerContractOptions): string[] {
  const problems: string[] = [];
  const stateDirEnv = opts.stateDirEnv ?? 'AGENTDESK_STATE_DIR';
  const specPath = join(opts.runnerDir, 'runner.json');
  if (!existsSync(specPath)) return ['runner.json is missing'];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(specPath, 'utf8'));
  } catch {
    return ['runner.json is not valid JSON'];
  }
  const parsed = AgentRunnerSpec.safeParse(raw);
  if (!parsed.success) {
    return parsed.error.issues.map((i) => `runner.json ${i.path.join('.')}: ${i.message}`);
  }
  const spec = parsed.data;

  const named = [
    ...spec.managedConfigs.map((c) => c.file),
    ...Object.values(spec.scripts).filter((f): f is string => f !== undefined),
  ];
  const missing = named.filter((f) => !existsSync(join(opts.runnerDir, f)));
  for (const f of missing) problems.push(`runner.json names ${f}, which does not exist`);

  const scratch = mkdtempSync(join(tmpdir(), 'runner-contract-'));
  try {
    const stateDir = join(scratch, 'state');
    const cwd = join(scratch, 'cwd');
    mkdirSync(cwd);
    const env: Record<string, string> = { PATH: process.env.PATH ?? '', [stateDirEnv]: stateDir };
    const script = (name: string): string => join(opts.runnerDir, name);

    if (!missing.includes(spec.scripts.hook)) {
      const hook = runScript(script(spec.scripts.hook), 'not json {{{', cwd, env);
      if (hook.status !== 0)
        problems.push(`hook ${spec.scripts.hook} must exit 0 on a malformed payload, got exit ${hook.status}`);
    }

    const activity = spec.scripts.activity;
    if (activity !== undefined && !missing.includes(activity)) {
      const wire = opts.wireLine ?? StructuralWireLine;
      const payloads = opts.activityPayloads ?? ['{"event":"sample-1"}', '{"event":"sample-2"}'];
      const runAll = (): { id: string; seq: number }[] => {
        const ops: { id: string; seq: number }[] = [];
        for (const payload of payloads) {
          const res = runScript(script(activity), payload, cwd, env);
          if (res.status !== 0) problems.push(`activity ${activity} exited ${res.status}`);
          for (const line of res.stdout.split('\n').filter((l) => l.trim() !== '')) {
            let json: unknown;
            try {
              json = JSON.parse(line);
            } catch {
              problems.push(`wire line is not JSON: ${line.slice(0, 80)}`);
              continue;
            }
            const ok = wire.safeParse(json).success;
            const shape = StructuralWireLine.safeParse(json);
            if (!ok || !shape.success) problems.push(`wire line does not parse: ${line.slice(0, 80)}`);
            else ops.push(...shape.data.ops.map((o) => ({ id: o.id, seq: o.seq })));
          }
        }
        return ops;
      };

      const first = runAll();
      let last = -1;
      for (const op of first) {
        if (op.seq < last) problems.push(`seq goes backwards: ${op.seq} after ${last}`);
        last = Math.max(last, op.seq);
      }
      const known = new Set(first.map((o) => o.id));
      const replayed = runAll();
      for (const op of replayed) {
        if (!known.has(op.id)) problems.push(`replay is not idempotent: new item ${op.id}`);
      }
    }

    const stray = readdirSync(cwd);
    if (stray.length > 0) problems.push(`state written outside ${stateDirEnv}: ${stray.join(', ')}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return problems;
}

/** The runner standard as a test suite; each plugin calls it with its own `runner/` dir. */
export function runAgentRunnerContractSuite(opts: AgentRunnerContractOptions): void {
  describe(`agent runner contract: ${opts.runnerDir}`, () => {
    it('follows the runner standard', () => {
      expect(checkAgentRunnerDir(opts)).toEqual([]);
    });
  });
}

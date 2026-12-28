import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';
import { pathToFileURL } from 'node:url';
import { NetworkProfile } from '@agentdesk/contracts';
import { z } from 'zod';
import { systemClock } from '../clock';
import { createBlockedLog } from './blocked-log';
import { loadOrCreateCa } from './ca-store';
import { NetworkPolicySchema, type NetworkPolicy } from './policy';
import { startGateway } from './server';

// The process of the `gateway` container (ADR 0107), shipped in the runner image as one bundled file. It logs nothing
// but blocked sites and its own errors, which name a variable or a file's purpose, never a value or a path.

const SOCKET = 'proxy.sock';
const Env = z.object({
  GATEWAY_POLICY_FILE: z.string().min(1),
  GATEWAY_SHARED_DIR: z.string().min(1),
  GATEWAY_STATE_DIR: z.string().min(1),
  GATEWAY_BROKER_URL: z.string().min(1),
  GATEWAY_BROKER_CA_FILE: z.string().min(1),
  GATEWAY_ALLOW_CIDRS: z.string().default(''),
});

/** A file the other containers of the pod read. */
async function share(file: string, text: string): Promise<void> {
  await writeFile(file, text);
  await chmod(file, 0o644); // past the umask
}

async function readPolicy(file: string) {
  try {
    return NetworkPolicySchema.parse(JSON.parse(await readFile(file, 'utf8')));
  } catch {
    // The parser's own message can quote a rule.
    throw new Error('the network policy cannot be read');
  }
}

const profilesOf = (policy: NetworkPolicy) => NetworkProfile.options.filter((name) => policy.profiles[name]);

/** One gateway per profile of the policy, each on a socket in its profile's own folder. */
export async function runGateway(
  env: NodeJS.ProcessEnv,
  write: (line: string) => void,
  start: typeof startGateway = startGateway,
): Promise<{ close(): Promise<void> }> {
  const config = Env.parse(env);
  const policy = await readPolicy(config.GATEWAY_POLICY_FILE);
  const brokerCa = await readFile(config.GATEWAY_BROKER_CA_FILE, 'utf8').catch(() => {
    throw new Error('the broker CA cannot be read');
  });
  const ca = await loadOrCreateCa(config.GATEWAY_STATE_DIR, systemClock);
  const gateways: Awaited<ReturnType<typeof startGateway>>[] = [];
  const close = async () => {
    await Promise.all(gateways.map((gateway) => gateway.close()));
  };
  try {
    for (const name of NetworkProfile.options) {
      const profile = policy.profiles[name];
      if (!profile) continue;
      const folder = join(config.GATEWAY_SHARED_DIR, name);
      await mkdir(folder, { recursive: true });
      // Written before the socket, so they are there when the startup probe passes and the other containers start.
      await share(join(folder, 'ca.crt'), ca.certPem);
      await share(join(folder, 'ca-bundle.crt'), [...rootCertificates, ca.certPem].join('\n'));
      const socketPath = join(folder, SOCKET);
      await rm(socketPath, { force: true }); // left by the gateway before a restart
      gateways.push(
        await start({
          policy: profile,
          listen: { socketPath },
          ca,
          broker: { url: config.GATEWAY_BROKER_URL, ca: brokerCa },
          allowCidrs: config.GATEWAY_ALLOW_CIDRS,
          onBlocked: createBlockedLog(write, name),
        }),
      );
      // The room's relay runs as another user.
      await chmod(socketPath, 0o666);
    }
  } catch (error) {
    await close();
    throw error;
  }
  return { close };
}

function healthy(socketPath: string): Promise<boolean> {
  return new Promise((done) => {
    const req = httpRequest({ socketPath, path: '/healthz', headers: { host: 'gateway' }, timeout: 5000 }, (res) => {
      res.resume();
      done(res.statusCode === 200);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => done(false));
    req.end();
  });
}

/** The startup probe: asks every running gateway, each of which checks that the broker answers. */
export async function probeGateway(env: NodeJS.ProcessEnv): Promise<boolean> {
  const { GATEWAY_SHARED_DIR: shared, GATEWAY_POLICY_FILE: policyFile } = env;
  if (!shared || !policyFile) return false;
  const policy = await readPolicy(policyFile).catch(() => null);
  if (!policy) return false;
  const answers = await Promise.all(profilesOf(policy).map((name) => healthy(join(shared, name, SOCKET))));
  return answers.every(Boolean);
}

export const isEntry = (moduleUrl: string, script: string | undefined): boolean =>
  script !== undefined && moduleUrl === pathToFileURL(script).href;

async function cli(): Promise<void> {
  if (process.argv.includes('--probe')) {
    process.exit((await probeGateway(process.env)) ? 0 : 1);
  }
  const gateway = await runGateway(process.env, (line) => process.stdout.write(`${line}\n`));
  // As the first process of its container, node would otherwise ignore the signal that stops the pod.
  process.once('SIGTERM', () => void gateway.close().then(() => process.exit(0)));
}

if (isEntry(import.meta.url, process.argv[1])) {
  cli().catch((error: unknown) => {
    process.stderr.write(`agentdesk gateway: ${error instanceof Error ? error.message : 'failed'}\n`);
    process.exit(1);
  });
}

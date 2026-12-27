import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { createRunCa, type PemPair } from '../broker/ca';
import type { Clock } from '../clock';

/** As long as the broker's run CA: a pod's time can be extended. */
const VALID_MS = 30 * 24 * 3_600_000;
const Stored = z.object({ certPem: z.string().min(1), keyPem: z.string().min(1) });

/** The pod's gateway CA, kept in `stateDir` so that a restarted gateway is trusted as before. */
export async function loadOrCreateCa(stateDir: string, clock: Clock): Promise<PemPair> {
  try {
    return await readOrCreate(stateDir, clock);
  } catch {
    // The parser's own message can quote the CA key, and a file error names a path.
    throw new Error('the gateway CA cannot be read or made');
  }
}

async function readOrCreate(stateDir: string, clock: Clock): Promise<PemPair> {
  const file = join(stateDir, 'ca.json');
  const stored = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (stored !== null) return Stored.parse(JSON.parse(stored));
  const ca = await createRunCa({ clock, validForMs: VALID_MS, name: 'CN=Agent Desk run gateway CA' });
  await mkdir(stateDir, { recursive: true });
  // Written aside and renamed: a gateway killed half way leaves no half file.
  await writeFile(`${file}.tmp`, JSON.stringify(ca), { mode: 0o600 });
  await rename(`${file}.tmp`, file);
  return ca;
}

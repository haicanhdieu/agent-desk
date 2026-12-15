import { describe, expect, it } from 'vitest';
import { MemorySecretStore } from '@agentdesk/core';
import { SETUP_CODE_SECRET, deleteSetupCode, ensureSetupCode, verifySetupCode } from './setup-code';

const stored = async (secrets: MemorySecretStore): Promise<string | undefined> =>
  (await secrets.get(SETUP_CODE_SECRET))?.['value'];

describe('setup code', () => {
  it('creates 32 random bytes when no row and none stored', async () => {
    const secrets = new MemorySecretStore();
    await ensureSetupCode(secrets, 0);
    const code = await stored(secrets);
    expect(code).toMatch(/^[0-9a-f]{64}$/);
    const other = new MemorySecretStore();
    await ensureSetupCode(other, 0);
    expect(await stored(other)).not.toBe(code);
  });

  it('keeps a stored code on restart', async () => {
    const secrets = new MemorySecretStore();
    await ensureSetupCode(secrets, 0);
    const first = await stored(secrets);
    await ensureSetupCode(secrets, 0);
    expect(await stored(secrets)).toBe(first);
  });

  it('deletes a stale code when a row exists', async () => {
    const secrets = new MemorySecretStore();
    await ensureSetupCode(secrets, 0);
    await ensureSetupCode(secrets, 1);
    expect(await secrets.get(SETUP_CODE_SECRET)).toBeNull();
    await ensureSetupCode(secrets, 1);
    expect(await secrets.get(SETUP_CODE_SECRET)).toBeNull();
  });

  it('verifies in constant time and rejects empty and wrong-length input', async () => {
    const secrets = new MemorySecretStore();
    await ensureSetupCode(secrets, 0);
    const code = (await stored(secrets)) ?? '';
    expect(await verifySetupCode(secrets, code)).toBe(true);
    const wrong = `${code.slice(0, -1)}${code.endsWith('0') ? '1' : '0'}`;
    expect(await verifySetupCode(secrets, wrong)).toBe(false);
    expect(await verifySetupCode(secrets, '')).toBe(false);
    expect(await verifySetupCode(secrets, undefined)).toBe(false);
    expect(await verifySetupCode(secrets, `${code}0`)).toBe(false);
    expect(await verifySetupCode(secrets, code.slice(1))).toBe(false);
    await deleteSetupCode(secrets);
    expect(await verifySetupCode(secrets, code)).toBe(false);
  });
});

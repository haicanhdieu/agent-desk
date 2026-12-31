import { afterEach, describe, expect, it } from 'vitest';
import { MIN_SECRET_LENGTH, maskCacheSize, redact, setSecretShapes, unfinishedTokenStart } from '../src/redact';

describe('private keys and install state', () => {
  const body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj\nMzEfYyjiWA4R4/M2bS1GB4t7NXp98C3S';

  it('a PKCS#1 and a PKCS#8 PEM block are redacted', () => {
    const rsa = `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`;
    const pkcs8 = `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`;
    expect(redact(`key:\n${rsa}\nafter`, [])).toBe('key:\n***\nafter');
    expect(redact(`key:\n${pkcs8}\nafter`, [])).toBe('key:\n***\nafter');
  });

  it('an install state value is redacted', () => {
    const payload = Buffer.from(JSON.stringify({ orgId: 'o', projectId: 'p', userId: 'u', exp: 1 })).toString(
      'base64url',
    );
    const state = `${payload}.${'A1b2C3d4'.repeat(5)}`;
    expect(redact(`redirect ?state=${state}&code=1`, [])).toBe('redirect ?state=***&code=1');
  });
});

describe('provider secret shapes', () => {
  afterEach(() => setSecretShapes([]));

  it('a declared secret shape is redacted', () => {
    expect(redact('token zz-secret-abcdef end', [])).toBe('token zz-secret-abcdef end');
    setSecretShapes(['zz-secret-[a-z]{6}']);
    expect(redact('token zz-secret-abcdef end', [])).toBe('token *** end');
  });

  it('setSecretShapes replaces the earlier shapes', () => {
    setSecretShapes(['aa-secret-[a-z]{6}']);
    setSecretShapes(['bb-secret-[a-z]{6}']);
    expect(redact('aa-secret-abcdef bb-secret-abcdef', [])).toBe('aa-secret-abcdef ***');
  });
});

describe('redact', () => {
  it('removes access-token URLs and ghs_ tokens', () => {
    const out = redact('https://x-access-token:ghs_abcdefghijklmnopqrstuv@github.com/a/b.git', []);
    expect(out).not.toContain('ghs_');
    expect(out).not.toContain('x-access-token');
    expect(out).toContain('github.com/a/b.git');
  });

  it('removes anthropic keys and supplied secrets everywhere', () => {
    const out = redact('key sk-ant-abc123_DEF-456xyz and hunter2 and hunter2', ['hunter2']);
    expect(out).toBe('key *** and *** and ***');
  });

  it('removes GitHub classic and fine-grained tokens, also glued to a word character', () => {
    for (const prefix of ['ghp_', 'gho_', 'ghu_', 'ghr_']) {
      expect(redact(`a my_${prefix}${'a'.repeat(36)} b`, [])).toBe('a my_*** b');
    }
    expect(redact(`x github_pat_${'B'.repeat(30)} y`, [])).toBe('x *** y');
    expect(redact('ghp_short is not a token', [])).toBe('ghp_short is not a token');
  });

  it('ignores empty secrets and regex metacharacters in secrets', () => {
    expect(redact('a.b+c', ['', 'a.b+c'])).toBe('***');
    expect(redact('abc', [''])).toBe('abc');
  });
});

describe('unfinishedTokenStart', () => {
  it('returns the length when the text does not end inside a token', () => {
    expect(unfinishedTokenStart('plain text')).toBe(10);
    expect(unfinishedTokenStart('')).toBe(0);
    expect(unfinishedTokenStart('ends with x')).toBe(11);
    expect(unfinishedTokenStart('ghs_ then more words')).toBe(20);
  });

  it.each([
    ['x-access-token:ghs_abc', 'x-access-token:'],
    ['sk-ant-api03-AB_c', 'sk-ant-'],
    ['ghs_ABCDEF', 'ghs_'],
    ['ghs_', 'ghs_'],
  ])('finds where an unfinished token starts: %s', (tail, start) => {
    const text = `see ${tail}`;
    expect(unfinishedTokenStart(text)).toBe(4);
    expect(text.slice(4)).toContain(start);
  });

  it.each(['x-acc', 'x-access-toke', 'sk-an', 'sk-ant'])('finds a cut start of a token pattern: %s', (tail) => {
    expect(unfinishedTokenStart(`see ${tail}`)).toBe(4);
  });

  it('does not treat a short cut start (under 4 chars) as a token', () => {
    for (const tail of ['x-', 'gh', 'sk', 'sk-', 'ghs'])
      expect(unfinishedTokenStart(`see ${tail}`)).toBe(4 + tail.length);
  });

  it('covers every token pattern that redact replaces', () => {
    const samples = [
      'x-access-token:ghs_abcdefghijklmnopqrstuv@',
      'ghs_abcdefghijklmnopqrstuv',
      'sk-ant-abc123_DEF-456xyz',
    ];
    for (const sample of samples) {
      expect(redact(sample, [])).toBe('***');
      for (let cut = 4; cut < sample.length; cut += 1) {
        const text = `a ${sample.slice(0, cut)}`;
        expect(unfinishedTokenStart(text), text).toBeLessThanOrEqual(2);
      }
    }
  });
});

describe('redact cost', () => {
  it('stays linear on a long run of access-token prefixes with no @', () => {
    const text = 'x-access-token:'.repeat(20000);
    const start = performance.now();
    expect(redact(text, [])).toBe(text);
    // Unbounded, this took about 3 s for 300k characters (quadratic); bounded it is a few milliseconds.
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it('finds an unfinished token start in linear time on a hostile text', () => {
    const text = `${'x-access-token:'.repeat(20000)} `;
    const start = performance.now();
    expect(unfinishedTokenStart(text)).toBe(text.length);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it('still masks a real access-token URL and a long real token', () => {
    expect(redact('https://x-access-token:abc123@github.com/a/b.git', [])).toBe('https://***github.com/a/b.git');
    const tok = `ghp_${'A'.repeat(400)}`;
    expect(redact(`t ${tok} e`, [])).toBe('t *** e');
  });
});

describe('credentials-file redaction', () => {
  const canary = (n: string): string => `canary-${n}-\u00e9\u4e2d-${'x'.repeat(12)}`;
  const doc = (): Record<string, unknown> => ({
    auth_mode: 'chatgpt',
    short: 'abc',
    n: 123456789,
    flag: true,
    nothing: null,
    d1: canary('d1'),
    nested: {
      d2: canary('d2'),
      deeper: { d3: canary('d3'), list: [canary('arr'), 'tiny', [canary('arr2')], { d4: canary('inarr') }] },
    },
    padding: 'p'.repeat(10_000),
    multi: 'line one\nline two canary',
  });
  const NAMES = ['d1', 'd2', 'd3', 'arr', 'arr2', 'inarr'];

  it.each(['codex', 'opencode'])(
    '%s: masks an auth_json value, each nested string, arrays and a copy without whitespace',
    () => {
      const value = JSON.stringify(doc(), null, 2);
      const compact = value.replace(/\s+/g, '');
      const text = [
        `whole ${value}`,
        `compact ${compact}`,
        ...NAMES.map((n) => `at ${canary(n)} end`),
        'encoded line one\\nline two canary',
        'raw line one\nline two canary',
      ].join('\n');
      const out = redact(text, [value]);
      for (const n of NAMES) expect(out).not.toContain(canary(n));
      expect(out).not.toContain('line two canary');
      expect(out).not.toContain('p'.repeat(MIN_SECRET_LENGTH));
      expect(out).toContain('at *** end');
    },
  );

  it('gemini-cli: masks an oauth_creds.json value and each nested string', () => {
    const creds = {
      access_token: canary('access'),
      refresh_token: canary('refresh'),
      id_token: canary('id'),
      scope: canary('scope'),
      token_type: 'Bearer',
      expiry_date: 4102444800000,
    };
    const value = JSON.stringify(creds, null, 2);
    const text = [`whole ${value}`, ...['access', 'refresh', 'id', 'scope'].map((n) => `at ${canary(n)} end`)].join(
      '\n',
    );
    const out = redact(text, [value]);
    for (const n of ['access', 'refresh', 'id', 'scope']) expect(out).not.toContain(canary(n));
    expect(out).toContain('at *** end');
  });

  it('skips short and non-string values', () => {
    const value = JSON.stringify({ a: 'abc', b: 1234567, c: true, d: null, e: ['xy', 'long-enough-value'] });
    expect(redact('abc 1234567 true null xy', [value])).toBe('abc 1234567 true null xy');
    expect(redact('x long-enough-value y', [value])).toBe('x *** y');
  });

  it('falls back to the whole text when it is not JSON', () => {
    const text = 'not json {\nsecret-line-two-value\n';
    expect(redact(`log: ${text}`, [text])).toBe('log: ***');
    expect(redact('x secret-line-two-value y', [text])).toBe('x *** y');
  });

  it('masks a multi-line pasted value whole', () => {
    const pem = 'line-one-aaaaaaa\nline-two-bbbbbbb\nline-three-ccccccc';
    expect(redact(`before ${pem} after line-two-bbbbbbb`, [pem])).toBe('before *** after ***');
  });

  it('still masks a plain api key, including an own-endpoint key', () => {
    const key = 'sk-own-endpoint-0123456789';
    expect(redact(`Authorization: Bearer ${key}`, [key])).toBe('Authorization: Bearer ***');
  });
});

describe('redact: hostile and repeated secrets', () => {
  it('masks a credential nested 50,000 levels deep without throwing', () => {
    const depth = 50_000;
    const secret = `${'['.repeat(depth)}"deep-secret-value"${']'.repeat(depth)}`;
    let out = '';
    expect(() => {
      out = redact('x deep-secret-value y', [secret]);
    }).not.toThrow();
    expect(out).not.toContain('deep-secret-value');
  });

  it('gives identical output on repeated calls and keeps its memo bounded', () => {
    const secret = JSON.stringify({ token: 'repeat-secret-value' });
    const first = redact('a repeat-secret-value b', [secret]);
    expect(redact('a repeat-secret-value b', [secret])).toBe(first);
    expect(first).not.toContain('repeat-secret-value');
    for (let i = 0; i < 1500; i += 1) redact('x', [`distinct-secret-${i}`]);
    expect(maskCacheSize()).toBeLessThanOrEqual(1024);
    expect(redact('a repeat-secret-value b', [secret])).toBe(first);
  });
});

describe('encoded forms of a secret', () => {
  const secret = 'tok-Abc123XyZ789';

  it('masks the value in base64, base64url, hex, percent-encoded and case-changed', () => {
    const b64 = Buffer.from(secret).toString('base64');
    const b64url = Buffer.from(secret).toString('base64url');
    const hex = Buffer.from(secret).toString('hex');
    for (const form of [b64, b64url, hex, hex.toUpperCase(), secret.toUpperCase(), secret.toLowerCase()]) {
      expect(redact(`before ${form} after`, [secret])).not.toContain(form);
    }
    expect(redact(`p=${encodeURIComponent('a b&c=d/e?f')}`, ['a b&c=d/e?f'])).toBe('p=***');
  });

  it('masks the value inside a longer base64 text, such as a Basic auth header, at any byte offset', () => {
    for (const user of ['x', 'xy', 'xyz', 'x-access-token']) {
      const header = Buffer.from(`${user}:${secret}`).toString('base64');
      const out = redact(`Authorization: Basic ${header}`, [secret]);
      expect(out).toContain('***');
      expect(out).not.toContain(header);
      // The part of the header that depends on the secret's bytes alone is gone, not only the whole header.
      const core = Buffer.from(`${user}:${secret}`).toString('base64').slice(8, -4);
      expect(out).not.toContain(core);
    }
  });

  it('a short secret (the 6 character minimum) also masks its other case in ordinary text', () => {
    expect(redact('Secret and secret and SECRET and other', ['Secret'])).toBe('*** and *** and *** and other');
    expect(redact('Secrets stay', ['Secret'])).toBe('***s stay');
  });

  it('keeps a few hundred secrets over many lines within a time bound, long multi-line values included', () => {
    const secrets = Array.from({ length: 300 }, (_, i) => `secret-value-number-${i}-xyz`);
    const pem = ['-----BEGIN PRIVATE KEY-----', ...Array.from({ length: 60 }, (_, i) => `line${i}-${'Qk'.repeat(30)}`)];
    secrets.push(pem.join('\n'));
    const started = Date.now();
    for (let i = 0; i < 300; i += 1) redact(`output line ${i} secret-value-number-${i}-xyz end`, secrets);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(redact('see secret-value-number-7-xyz', secrets)).toBe('see ***');
    expect(redact(`x ${pem[5]} y`, secrets)).toBe('x *** y');
  });

  it('keeps the expansion of every secret in the list cached, so a full list is not recomputed on each line', () => {
    const secrets = Array.from({ length: 300 }, (_, i) => `cache-fill-secret-${i}-abc`);
    // Twice: a memo that was nearly full may clear once during the first pass; the second pass refills it.
    redact('one line', secrets);
    redact('one line', secrets);
    expect(maskCacheSize()).toBeGreaterThanOrEqual(300);
  });

  it('masks a value over 256 characters as written only: no case, hex or base64 form', () => {
    const long = `Ab${'Cd'.repeat(150)}`;
    expect(long.length).toBeGreaterThan(256);
    expect(redact(`x ${long} y`, [long])).toBe('x *** y');
    const hex = Buffer.from(long).toString('hex');
    const b64 = Buffer.from(long).toString('base64');
    for (const form of [long.toLowerCase(), hex, b64]) expect(redact(`x ${form} y`, [long])).toBe(`x ${form} y`);
    const within = `Ab${'Cd'.repeat(20)}`;
    expect(redact(`x ${within.toLowerCase()} y`, [within])).toBe('x *** y');
  });

  it('adds the encoded forms at exactly 256 characters and not at 257', () => {
    const at256 = `Ab${'Cd'.repeat(127)}`;
    const at257 = `${at256}e`;
    expect(at256.length).toBe(256);
    expect(at257.length).toBe(257);
    expect(redact(`x ${at256.toLowerCase()} y`, [at256])).toBe('x *** y');
    expect(redact(`x ${at257.toLowerCase()} y`, [at257])).toBe(`x ${at257.toLowerCase()} y`);
  });

  it('masks the lines and leaves of a value over 256 characters as written only, so its target list stays small', () => {
    const lines = Array.from({ length: 500 }, (_, i) => `Line${String(i).padStart(3, '0')}-AbCdEfGhIjKl`);
    const multi = lines.join('\n');
    expect(redact(`x ${lines[7]} y`, [multi])).toBe('x *** y');
    expect(redact(`x ${lines[7].toLowerCase()} y`, [multi])).toBe(`x ${lines[7].toLowerCase()} y`);
    const json = JSON.stringify({ items: lines });
    expect(redact(`x ${lines[9]} y`, [json])).toBe('x *** y');
    expect(redact(`x ${lines[9].toUpperCase()} y`, [json])).toBe(`x ${lines[9].toUpperCase()} y`);
  });

  it('does not throw for a pasted JSON credential with a lone surrogate, and still masks it', () => {
    const json = '{"token":"abcdefgh\\ud800ijkl"}';
    const leaf = 'abcdefgh\ud800ijkl';
    expect(() => redact('x y', [json])).not.toThrow();
    expect(redact(`x ${leaf} y`, [json])).toBe('x *** y');
  });

  it('leaves ordinary text alone', () => {
    expect(redact('nothing secret in this line at all', [secret])).toBe('nothing secret in this line at all');
  });
});

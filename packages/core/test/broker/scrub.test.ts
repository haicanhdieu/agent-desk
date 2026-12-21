import { describe, expect, it } from 'vitest';
import { createScrubber, scrubForms } from '../../src/broker';

const SECRET = 'sk-live/abc+123="x"';
const PLACEHOLDER = 'adph/PLACEHOLDER+00="y"';

async function run(pairs: { value: string; placeholder: string }[], chunks: Buffer[]): Promise<Buffer> {
  const t = createScrubber(pairs);
  const out: Buffer[] = [];
  t.on('data', (c: Buffer) => out.push(c));
  const done = new Promise<void>((resolve, reject) => {
    t.on('end', resolve);
    t.on('error', reject);
  });
  for (const c of chunks) t.write(c);
  t.end();
  await done;
  return Buffer.concat(out);
}

function split(buf: Buffer, sizes: number[]): Buffer[] {
  const parts: Buffer[] = [];
  let at = 0;
  let i = 0;
  while (at < buf.length) {
    const n = sizes[i++ % sizes.length] ?? 1;
    parts.push(buf.subarray(at, at + n));
    at += n;
  }
  return parts;
}

describe('broker scrub forms', () => {
  it('lists raw, Basic base64 of :value, percent-encoded and JSON-escaped forms', () => {
    const forms = scrubForms(SECRET);
    expect(forms).toContain(SECRET);
    expect(forms).toContain(Buffer.from(`:${SECRET}`).toString('base64'));
    expect(forms).toContain(encodeURIComponent(SECRET));
    expect(forms).toContain(JSON.stringify(SECRET).slice(1, -1));
  });

  it('lists the lowercase-hex percent-encoded form too', () => {
    const lower = encodeURIComponent(SECRET).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
    expect(lower).not.toBe(encodeURIComponent(SECRET));
    expect(scrubForms(SECRET)).toContain(lower);
  });

  it('lists a plain value once', () => {
    expect(scrubForms('plainvalue')).toContain('plainvalue');
    expect(new Set(scrubForms('plainvalue')).size).toBe(scrubForms('plainvalue').length);
  });
});

describe('broker response scrubber', () => {
  const pairs = [{ value: SECRET, placeholder: PLACEHOLDER }];

  it('replaces each form with the same form of the placeholder', async () => {
    const forms = scrubForms(SECRET);
    const placeholderForms = scrubForms(PLACEHOLDER);
    expect(forms.length).toBe(placeholderForms.length);
    for (let i = 0; i < forms.length; i++) {
      const out = await run(pairs, [Buffer.from(`a ${forms[i]} b`)]);
      expect(out.toString()).toBe(`a ${placeholderForms[i]} b`);
    }
  });

  it('replaces a value split across two, three and one-byte chunks', async () => {
    const input = Buffer.from(`head ${SECRET} tail`);
    const expected = `head ${PLACEHOLDER} tail`;
    for (const sizes of [[9, 100], [4, 5, 100], [1]]) {
      const out = await run(pairs, split(input, sizes));
      expect(out.toString()).toBe(expected);
    }
  });

  it('handles two values that overlap in the stream', async () => {
    const two = [
      { value: 'abcd', placeholder: 'P1' },
      { value: 'cdef', placeholder: 'P2' },
    ];
    expect((await run(two, [Buffer.from('xabcdefx')])).toString()).toBe('xP1efx');
    expect((await run(two, split(Buffer.from('xabcdefx cdef abcd'), [1]))).toString()).toBe('xP1efx P2 P1');
  });

  it('keeps the byte count equal to the input minus the length differences', async () => {
    const input = Buffer.from(`${SECRET} and ${SECRET}`);
    const out = await run(pairs, split(input, [3, 7]));
    expect(out.length).toBe(input.length - 2 * (SECRET.length - PLACEHOLDER.length));
  });

  it('leaves no value in 1 MiB written in random chunk sizes from a fixed seed', async () => {
    let seed = 12345;
    const rnd = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const forms = scrubForms(SECRET);
    const parts: Buffer[] = [];
    let size = 0;
    while (size < 1024 * 1024) {
      const piece = Buffer.from(`${'.'.repeat(Math.floor(rnd() * 200))}${forms[Math.floor(rnd() * forms.length)]}`);
      parts.push(piece);
      size += piece.length;
    }
    const input = Buffer.concat(parts);
    const sizes = Array.from({ length: 64 }, () => 1 + Math.floor(rnd() * 5000));
    const out = await run(pairs, split(input, sizes));
    const text = out.toString();
    for (const f of forms) expect(text.includes(f)).toBe(false);
    expect(text.includes(PLACEHOLDER)).toBe(true);
  });

  it('stops the writer when the reader is paused', async () => {
    const t = createScrubber(pairs);
    const chunk = Buffer.alloc(64 * 1024, 0x61);
    let refused = false;
    for (let i = 0; i < 200 && !refused; i++) refused = !t.write(chunk);
    expect(refused).toBe(true);
    t.destroy();
  });
});

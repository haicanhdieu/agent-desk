import { Transform, type TransformCallback } from 'node:stream';

/** Each encoder maps a value to one of the forms the value can take on the wire. Order is fixed: forms pair by index. */
const ENCODERS: ((v: string) => string)[] = [
  (v) => v,
  // Basic auth with an empty user name: base64(":value")
  (v) => Buffer.from(`:${v}`).toString('base64'),
  (v) => encodeURIComponent(v),
  // Lowercase hex digits in the escapes, as some servers write them
  (v) => encodeURIComponent(v).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
  // The text between the quotes of a JSON string
  (v) => JSON.stringify(v).slice(1, -1),
];

/**
 * The forms one value can take in a response: raw, Basic base64, percent-encoded (upper and lowercase hex) and
 * JSON-escaped. Form encoding, which writes a space as `+`, is not covered.
 */
export function scrubForms(value: string): string[] {
  return [...new Set(ENCODERS.map((encode) => encode(value)))];
}

interface Form {
  from: Buffer;
  to: Buffer;
}

function buildForms(pairs: { value: string; placeholder: string }[]): Form[] {
  const forms: Form[] = [];
  const seen = new Set<string>();
  for (const { value, placeholder } of pairs) {
    if (value === '') continue;
    for (const encode of ENCODERS) {
      const from = encode(value);
      if (from === '' || seen.has(from)) continue;
      seen.add(from);
      forms.push({ from: Buffer.from(from), to: Buffer.from(encode(placeholder)) });
    }
  }
  // Longest first, so the longest form wins at one position.
  return forms.sort((a, b) => b.from.length - a.from.length);
}

/**
 * Streaming scrub: replaces every form of every value with the same form of its placeholder. Keeps only the last
 * (longest form length - 1) bytes between chunks, so a value split across chunks is still found and no body is
 * buffered whole. Backpressure is the Transform's own.
 */
export function createScrubber(pairs: { value: string; placeholder: string }[]): Transform {
  const forms = buildForms(pairs);
  const maxLen = forms.reduce((m, f) => Math.max(m, f.from.length), 0);
  const firstBytes = new Uint8Array(256);
  for (const f of forms) firstBytes[f.from[0] ?? 0] = 1;
  let tail: Buffer = Buffer.alloc(0);

  /** Scans `buf` and returns the output; `limit` is the first position that may not yet be decided. */
  const scan = (buf: Buffer, limit: number): { out: Buffer; rest: Buffer } => {
    const out: Buffer[] = [];
    let copyFrom = 0;
    let i = 0;
    while (i < limit) {
      if (firstBytes[buf[i] ?? 0] === 1) {
        const hit = forms.find(
          (f) => i + f.from.length <= buf.length && buf.subarray(i, i + f.from.length).equals(f.from),
        );
        if (hit) {
          if (i > copyFrom) out.push(buf.subarray(copyFrom, i));
          out.push(hit.to);
          i += hit.from.length;
          copyFrom = i;
          continue;
        }
      }
      i++;
    }
    const keepFrom = Math.max(i, copyFrom);
    if (keepFrom > copyFrom) out.push(buf.subarray(copyFrom, keepFrom));
    return { out: Buffer.concat(out), rest: Buffer.from(buf.subarray(keepFrom)) };
  };

  return new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
      const buf = tail.length > 0 ? Buffer.concat([tail, chunk]) : chunk;
      const limit = Math.max(0, buf.length - Math.max(0, maxLen - 1));
      const { out, rest } = scan(buf, limit);
      tail = rest;
      callback(null, out);
    },
    flush(callback: TransformCallback): void {
      const { out } = scan(tail, tail.length);
      tail = Buffer.alloc(0);
      callback(null, out);
    },
  });
}

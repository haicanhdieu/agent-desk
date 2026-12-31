import { Buffer } from 'node:buffer';

interface TokenPattern {
  /** Literal start of the token. */
  prefix: string;
  /** One character of the token body, as a regex source. */
  body: string;
  /** Fewest body characters of a whole token. */
  min: number;
  /** Literal that ends a whole token, if any. */
  suffix?: string;
  /**
   * Most body characters a whole token has. Only for a pattern that needs its suffix: with no suffix after it, every
   * start of the prefix would scan the whole rest of the text, which is quadratic on a hostile text.
   */
  max?: number;
}

const TOKEN_PATTERNS: TokenPattern[] = [
  { prefix: 'x-access-token:', body: '[^@\\s]', min: 1, max: 512, suffix: '@' },
  { prefix: 'ghs_', body: '[A-Za-z0-9]', min: 20 },
  // GitHub classic user, OAuth, user-to-server and refresh tokens (36 body chars) and fine-grained tokens.
  { prefix: 'ghp_', body: '[A-Za-z0-9]', min: 36 },
  { prefix: 'gho_', body: '[A-Za-z0-9]', min: 36 },
  { prefix: 'ghu_', body: '[A-Za-z0-9]', min: 36 },
  { prefix: 'ghr_', body: '[A-Za-z0-9]', min: 36 },
  { prefix: 'github_pat_', body: '[A-Za-z0-9_]', min: 22 },
  { prefix: 'sk-ant-', body: '[A-Za-z0-9_-]', min: 10 },
  // A signed install state: base64url JSON (starts `eyJ`), a dot, then the MAC.
  { prefix: 'eyJ', body: '[A-Za-z0-9_.-]', min: 40 },
];

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const PATTERNS = TOKEN_PATTERNS.map(
  (p) => new RegExp(`${escape(p.prefix)}${p.body}{${p.min},${p.max ?? ''}}${escape(p.suffix ?? '')}`, 'g'),
);
/** A PEM private key block of any kind (PKCS#1 `RSA`, PKCS#8, EC, ...), armor lines included. Lazy and capped at 16 KiB so a text of many BEGIN lines stays cheap. */
const PEM_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]{0,16384}?-----END [A-Z ]*PRIVATE KEY-----/g;
/** What a cut leaves of each pattern: the prefix and a body so far, at the end of the text. */
const UNFINISHED = TOKEN_PATTERNS.map((p) => new RegExp(`${escape(p.prefix)}${p.body}{0,${p.max ?? ''}}$`));

/** Shortest cut piece of a pattern's literal start that counts as the start of a token (shorter ones hold no secret). */
const MIN_CUT_PREFIX = 4;

/** Secret values shorter than this are not used for redaction (they would blank out ordinary text). */
export const MIN_SECRET_LENGTH = 6;

/** Every string value of a parsed JSON document, at any depth and inside arrays; other types are skipped. Iterative, so a deeply nested value cannot overflow the call stack. */
function stringLeaves(root: unknown): string[] {
  const out: string[] = [];
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (typeof node === 'string') out.push(node);
    else if (Array.isArray(node)) for (const n of node) stack.push(n);
    else if (node !== null && typeof node === 'object') for (const n of Object.values(node)) stack.push(n);
  }
  return out;
}

/**
 * What to mask for one secret: the value whole (a multi-line paste too), its JSON-escaped form and a copy without
 * whitespace. For a JSON object or array (a pasted credentials file: Codex auth.json, an OpenCode export) also each
 * string value inside it that is at least MIN_SECRET_LENGTH long. Text that does not parse is masked whole, and each of
 * its lines on its own, so a log line that holds only a part of a pasted value is masked too. Any failure while reading
 * the JSON falls back to masking the text whole.
 */
function computeMaskTargets(secret: string): string[] {
  const out = [secret, secret.replace(/\s+/g, '')];
  let leaves: string[] | null = null;
  try {
    const parsed: unknown = JSON.parse(secret);
    if (parsed !== null && typeof parsed === 'object') leaves = stringLeaves(parsed);
  } catch {
    // not JSON, or too deep to read: masked whole, and line by line below
  }
  if (leaves !== null) {
    for (const v of leaves) if (v.length >= MIN_SECRET_LENGTH) out.push(v);
  } else if (secret.includes('\n')) {
    for (const line of secret.split(/\r?\n/)) if (line.trim().length >= MIN_SECRET_LENGTH) out.push(line.trim());
  }
  // The same values as a JSON string body (`\n` as two characters, quotes escaped), as they appear inside logged JSON.
  const plain = [...out];
  for (const v of plain) {
    const escaped = JSON.stringify(v).slice(1, -1);
    if (escaped !== v) out.push(escaped);
  }
  // Common encodings of each value, so a token copied as base64 (a Basic auth header), hex, percent-encoded or with
  // its case changed is masked too. Best effort: a value split across lines or encoded some other way still passes.
  // Judged on the whole secret, not each piece: the lines or leaves of a long value are short, but there can be many.
  if (secret.length <= MAX_ENCODED_FORM_LENGTH) {
    for (const v of plain) if (v.length >= MIN_SECRET_LENGTH) out.push(...encodedForms(v));
  }
  return out.filter((v) => v.length > 0 && (v === secret || v.length >= MIN_SECRET_LENGTH));
}

/**
 * The value in upper and lower case, percent-encoded, as hex (both cases), and as base64 and base64url. For base64 it
 * adds, for each of the three byte offsets the value can start at inside a longer encoded text, the run of characters
 * that depends on the value's bytes alone: `user:token` encoded together still shows the token's part.
 */
function encodedForms(value: string): string[] {
  const bytes = Buffer.from(value, 'utf8');
  const hex = bytes.toString('hex');
  const forms = [
    value.toLowerCase(),
    value.toUpperCase(),
    // encodeURIComponent throws on a lone surrogate (a crafted pasted value); encode a copy with each one replaced.
    encodeURIComponent(value.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '�')),
    hex,
    hex.toUpperCase(),
  ];
  for (let offset = 0; offset < 3; offset++) {
    const shifted = Buffer.concat([Buffer.alloc(offset), bytes])
      .toString('base64')
      .replace(/=+$/, '');
    // Characters fully inside the value's bits: from ceil(8*offset/6) to floor(8*(offset+n)/6).
    const core = shifted.slice(Math.ceil((8 * offset) / 6), Math.floor((8 * (offset + bytes.length)) / 6));
    forms.push(core, core.replace(/\+/g, '-').replace(/\//g, '_'));
  }
  return forms.filter((f) => f !== value);
}

/** Secrets longer than this (a pasted key, a credentials file), with their lines and leaves, are masked as written only: no case, hex or base64 forms. */
const MAX_ENCODED_FORM_LENGTH = 256;

/** Above PROJECT_ENV_MAX_ENTRIES, so a full secret list never makes the memo clear itself on every line. */
const MASK_CACHE_MAX = 1024;
/** Per-secret expansion, kept in memory only (never logged); `redact` runs per output line with the same list. */
const maskCache = new Map<string, string[]>();

function maskTargets(secret: string): string[] {
  const hit = maskCache.get(secret);
  if (hit) return hit;
  const targets = computeMaskTargets(secret);
  if (maskCache.size >= MASK_CACHE_MAX) maskCache.clear();
  maskCache.set(secret, targets);
  return targets;
}

/** How many secrets the expansion memo holds (it is bounded). */
export function maskCacheSize(): number {
  return maskCache.size;
}

/** Token shapes the installed plugins declare (manifest `secretShapes`), as compiled global regexes, per registry. */
const pluginPatterns: Record<'providers' | 'agents', RegExp[]> = { providers: [], agents: [] };

/**
 * Replaces the token shapes of one plugin registry that `redact` masks. The provider and the agent registry each call it
 * with every installed manifest's shapes.
 */
export function setSecretShapes(sources: readonly string[], registry: 'providers' | 'agents' = 'providers'): void {
  pluginPatterns[registry] = sources.map((s) => new RegExp(s, 'g'));
}

/** Replaces every given secret (and the values inside a pasted credentials file) and well-known token pattern with `***`. */
export function redact(text: string, secrets: string[]): string {
  let out = text;
  const targets = [...new Set(secrets.filter((x) => x.length > 0).flatMap(maskTargets))];
  // Longest first so a secret that contains another is replaced whole.
  for (const s of targets.sort((a, b) => b.length - a.length)) {
    out = out.split(s).join('***');
  }
  out = out.replace(PEM_BLOCK, '***');
  for (const p of PATTERNS) out = out.replace(p, '***');
  for (const p of [...pluginPatterns.providers, ...pluginPatterns.agents]) out = out.replace(p, '***');
  return out;
}

/**
 * Where the longest tail of `text` that starts one of the given secrets begins, or the text's length when none does: the
 * end of a cut text can hold the start of a secret, which `redact` does not know. One character is enough for a secret
 * itself; for what `redact` derives from it (a value inside pasted JSON, a line, an encoded form) it takes MIN_CUT_PREFIX,
 * since with so many of them some start matches any text.
 */
export function secretFragmentStart(text: string, secrets: string[]): number {
  let start = text.length;
  const find = (value: string, min: number) => {
    for (let k = Math.min(value.length, text.length); k >= min; k -= 1) {
      if (text.endsWith(value.slice(0, k))) {
        start = Math.min(start, text.length - k);
        return;
      }
    }
  };
  for (const secret of secrets) {
    find(secret, 1);
    if (secret !== '') for (const value of maskTargets(secret)) find(value, MIN_CUT_PREFIX);
  }
  return start;
}

/**
 * Where a token that the end of `text` leaves unfinished starts (a text that was cut can end inside a token, which no
 * pattern in `redact` then matches): the earliest such start, or the text's length when it ends in none. The start can be
 * the whole literal start with a body so far, or a cut piece of the literal start at least MIN_CUT_PREFIX long.
 */
export function unfinishedTokenStart(text: string): number {
  let start = text.length;
  for (const tail of UNFINISHED) {
    const m = tail.exec(text);
    if (m) start = Math.min(start, m.index);
  }
  for (const { prefix } of TOKEN_PATTERNS) {
    for (let k = Math.min(prefix.length, text.length); k >= MIN_CUT_PREFIX; k -= 1) {
      if (text.endsWith(prefix.slice(0, k))) {
        start = Math.min(start, text.length - k);
        break;
      }
    }
  }
  return start;
}

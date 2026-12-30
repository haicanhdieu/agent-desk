// A small TOML reader for the plugin preview. It reads the whole syntax far enough to find tables and keys, and throws on
// anything it does not understand, so the preview says "unreadable" instead of guessing. The text is untrusted repo
// content: tables are Maps (no prototype to pollute) and nesting is limited.

/** Numbers and dates are read as `null`: the preview never needs their value. */
export type TomlValue = string | boolean | null | TomlValue[] | TomlTable;
export type TomlTable = Map<string, TomlValue>;

const MAX_DEPTH = 64;

// Each is sticky: it matches at the current position only.
const SPACE = /[ \t]*/y;
const BLANK = /(?:[ \t\r\n]|#[^\n]*)*/y;
const LINE_END = /[ \t]*(?:#[^\n]*)?(?:\r?\n|$)/y;
const BARE_KEY = /[A-Za-z0-9_-]+/y;
const BASIC = /"((?:[^"\\\r\n]|\\[^\r\n])*)"/y;
const LITERAL = /'([^'\r\n]*)'/y;
const MULTI_BASIC = /"""((?:[^\\]|\\[\s\S])*?)"""(?!")/y;
const MULTI_LITERAL = /'''([\s\S]*?)'''(?!')/y;
/** A boolean, number or date; a date and its time may be separated by one space. */
const SCALAR = /[^ \t\r\n,[\]{}#="']+(?: \d[^ \t\r\n,[\]{}#="']*)?/y;
const NUMBER_OR_DATE = /^(?:[+-]?(?:inf|nan)|[+-]?\d[0-9A-Za-z_.:+ -]*)$/;
const ESCAPE = /\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|([ \t]*\r?\n[ \t\r\n]*)|([\s\S]))/g;
const ESCAPES: Record<string, string> = {
  b: '\b',
  t: '\t',
  n: '\n',
  f: '\f',
  r: '\r',
  e: '\x1b',
  '"': '"',
  '\\': '\\',
};

const unreadable = (): Error => new Error('unreadable TOML');

function unescape(body: string, multiline: boolean): string {
  return body.replace(ESCAPE, (_match, short?: string, long?: string, lineBreak?: string, char?: string) => {
    const hex = short ?? long;
    if (hex !== undefined) return String.fromCodePoint(Number.parseInt(hex, 16));
    if (lineBreak !== undefined && multiline) return '';
    const value = char !== undefined && Object.hasOwn(ESCAPES, char) ? ESCAPES[char] : undefined;
    if (value === undefined) throw unreadable();
    return value;
  });
}

export function parseToml(source: string): TomlTable {
  // A byte order mark is not part of the document.
  const text = source.replace(/^\uFEFF/, '');
  let at = 0;
  const root: TomlTable = new Map();
  const headers = new Set<TomlTable>();

  const match = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = at;
    const found = pattern.exec(text);
    if (found) at = pattern.lastIndex;
    return found;
  };
  const take = (token: string): boolean => {
    if (!text.startsWith(token, at)) return false;
    at += token.length;
    return true;
  };
  const expect = (token: string): void => {
    if (!take(token)) throw unreadable();
  };

  const simpleKey = (): string => {
    const quoted = match(BASIC);
    if (quoted) return unescape(quoted[1] ?? '', false);
    const literal = match(LITERAL);
    if (literal) return literal[1] ?? '';
    const bare = match(BARE_KEY);
    if (!bare) throw unreadable();
    return bare[0];
  };
  const key = (): string[] => {
    const path: string[] = [];
    do {
      match(SPACE);
      path.push(simpleKey());
      match(SPACE);
    } while (take('.'));
    return path;
  };

  /** The table `name` of `table`, created when absent. A name of an array of tables means its last table. */
  const child = (table: TomlTable, name: string): TomlTable => {
    let next = table.get(name);
    if (next === undefined) table.set(name, (next = new Map()));
    if (Array.isArray(next)) next = next.at(-1);
    if (!(next instanceof Map)) throw unreadable();
    return next;
  };

  const value = (depth: number): TomlValue => {
    if (depth > MAX_DEPTH) throw unreadable();
    const multi = match(MULTI_BASIC);
    if (multi) return unescape((multi[1] ?? '').replace(/^\r?\n/, ''), true);
    const multiLiteral = match(MULTI_LITERAL);
    if (multiLiteral) return (multiLiteral[1] ?? '').replace(/^\r?\n/, '');
    // Three quotes that did not match above are an unclosed string, not an empty one.
    if (text.startsWith('"""', at) || text.startsWith("'''", at)) throw unreadable();
    const quoted = match(BASIC);
    if (quoted) return unescape(quoted[1] ?? '', false);
    const literal = match(LITERAL);
    if (literal) return literal[1] ?? '';
    if (take('[')) {
      const items: TomlValue[] = [];
      for (;;) {
        match(BLANK);
        if (take(']')) return items;
        items.push(value(depth + 1));
        match(BLANK);
        if (!take(',')) {
          expect(']');
          return items;
        }
      }
    }
    if (take('{')) {
      const table: TomlTable = new Map();
      match(SPACE);
      if (take('}')) return table;
      do {
        keyValue(table, depth + 1);
        match(SPACE);
      } while (take(','));
      expect('}');
      return table;
    }
    const scalar = match(SCALAR)?.[0];
    if (scalar === 'true' || scalar === 'false') return scalar === 'true';
    if (scalar === undefined || !NUMBER_OR_DATE.test(scalar)) throw unreadable();
    return null;
  };

  const keyValue = (table: TomlTable, depth: number): void => {
    const path = key();
    const name = path.pop() ?? '';
    const target = path.reduce(child, table);
    expect('=');
    match(SPACE);
    if (target.has(name)) throw unreadable();
    target.set(name, value(depth));
  };

  const header = (): TomlTable => {
    const isArray = take('[');
    const path = key();
    expect(isArray ? ']]' : ']');
    const name = path.pop() ?? '';
    const parent = path.reduce(child, root);
    if (isArray) {
      const list = parent.has(name) ? parent.get(name) : [];
      if (!Array.isArray(list)) throw unreadable();
      const table: TomlTable = new Map();
      list.push(table);
      parent.set(name, list);
      return table;
    }
    if (Array.isArray(parent.get(name))) throw unreadable();
    const table = child(parent, name);
    if (headers.has(table)) throw unreadable();
    headers.add(table);
    return table;
  };

  let current = root;
  for (;;) {
    match(BLANK);
    if (at >= text.length) return root;
    if (take('[')) current = header();
    else keyValue(current, 0);
    if (!match(LINE_END)) throw unreadable();
  }
}

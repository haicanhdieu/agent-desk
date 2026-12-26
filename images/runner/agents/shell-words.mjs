// Neutral reader of a shell command line (knows no agent CLI and no provider). It splits the text into its simple
// commands and says for each whether its normal output is kept from the caller: sent to a file, on the command, an
// enclosing group or the end of its pipe, or captured by `$(...)` or backticks. It only reads: nothing is run or
// expanded. Anything it cannot read for sure gives no commands.

export const ASSIGNMENT = /^[A-Za-z_]\w*(\[[^\]]*\])?\+?=/;
const MAX_INPUT_BYTES = 64 * 1024;
const MAX_DEPTH = 16;
const SHELLS = new Set(['bash', 'sh']);
// Reserved words that may stand in front of a command.
const PREFIXES = new Set(['!', 'time', 'then', 'else', 'elif', 'do']);
const BLOCKS = new Map([
  ['if', 'fi'],
  ['while', 'done'],
  ['until', 'done'],
  ['for', 'done'],
  ['select', 'done'],
]);
const UNREADABLE = new Set(['case', 'function', 'coproc']);
const OPERATORS = ['&&', '||', ';;', '|&', ';', '&', '|', '(', ')', '\n'];
const REDIRECTS = ['&>>', '<<<', '<<-', '&>', '>>', '>|', '>&', '<<', '<&', '<>', '>', '<'];
const VISIBLE_DEVICES = new Map([
  ['/dev/stdout', 1],
  ['/dev/stderr', 2],
]);

/** @typedef {{ type: 'word', value: string, quoted: boolean, subs: List[] }} Word */
/** @typedef {Word | { type: 'op', op: string } | { type: 'redirect', op: string, fd: number | null } | { type: 'end' }} Token */
/** @typedef {'out' | 'err' | 'file'} Target where a descriptor goes: the enclosing stdout or stderr, or elsewhere */
/** @typedef {{ 1: Target, 2: Target }} Descriptors */
/** @typedef {{ words: string[], list: List | null, fds: Descriptors, subs: List[] }} Node a simple command or a group */
/** @typedef {Node[][]} List pipelines, each a list of members */
/** @typedef {{ words: string[], hidden: boolean }} Command */
/** @typedef {{ out: boolean, err: boolean }} Hidden */

const unreadable = () => new Error('unreadable command');

class Reader {
  /** @param {string} text @param {number} depth */
  constructor(text, depth) {
    this.text = text;
    this.pos = 0;
    this.depth = depth;
    /** @type {Token | null} */
    this.ahead = null;
    /** @type {{ end: string, stripTabs: boolean }[]} here-documents whose bodies start at the next line */
    this.heredocs = [];
  }

  /** @returns {Token} */
  peek() {
    this.ahead ??= this.lex();
    return this.ahead;
  }

  /** @returns {Token} */
  next() {
    const token = this.peek();
    this.ahead = null;
    return token;
  }

  /** @returns {Token} */
  lex() {
    for (;;) {
      if (this.text[this.pos] === ' ' || this.text[this.pos] === '\t' || this.text[this.pos] === '\r') this.pos++;
      else if (this.text.startsWith('\\\n', this.pos)) this.pos += 2;
      else if (this.text[this.pos] === '#') {
        while (this.pos < this.text.length && this.text[this.pos] !== '\n') this.pos++;
      } else break;
    }
    if (this.pos >= this.text.length) {
      if (this.heredocs.length > 0) throw unreadable();
      return { type: 'end' };
    }
    // process substitution: where its output goes depends on the command that reads it
    if (this.text.startsWith('<(', this.pos) || this.text.startsWith('>(', this.pos)) throw unreadable();
    const fd = /^\d+(?=[<>])/.exec(this.text.slice(this.pos, this.pos + 8))?.[0];
    const at = this.pos + (fd?.length ?? 0);
    const redirect = REDIRECTS.find((op) => this.text.startsWith(op, at));
    if (redirect) {
      this.pos = at + redirect.length;
      return { type: 'redirect', op: redirect, fd: fd === undefined ? null : Number(fd) };
    }
    const op = OPERATORS.find((o) => this.text.startsWith(o, this.pos));
    if (op) {
      this.pos += op.length;
      if (op === '\n') this.skipHeredocs();
      return { type: 'op', op };
    }
    return this.word();
  }

  skipHeredocs() {
    for (const { end, stripTabs } of this.heredocs.splice(0)) {
      for (;;) {
        if (this.pos >= this.text.length) throw unreadable();
        const newline = this.text.indexOf('\n', this.pos);
        const stop = newline === -1 ? this.text.length : newline;
        const line = this.text.slice(this.pos, stop);
        this.pos = stop + 1;
        if ((stripTabs ? line.replace(/^\t+/, '') : line) === end) break;
      }
    }
  }

  /** @returns {Word} */
  word() {
    /** @type {Word} */
    const word = { type: 'word', value: '', quoted: false, subs: [] };
    while (this.pos < this.text.length && !' \t\r\n;&|()<>'.includes(this.text.charAt(this.pos))) {
      const c = this.text.charAt(this.pos);
      if (c === '\\') {
        const escaped = this.text.charAt(this.pos + 1);
        this.pos += 2;
        if (escaped === '\n') continue;
        word.value += escaped;
        word.quoted = true;
      } else if (c === "'") {
        const end = this.text.indexOf("'", this.pos + 1);
        if (end === -1) throw unreadable();
        word.value += this.text.slice(this.pos + 1, end);
        word.quoted = true;
        this.pos = end + 1;
      } else if (c === '"') this.doubleQuoted(word);
      else if (this.text.startsWith("$'", this.pos)) this.ansiQuoted(word);
      else if (c === '$') this.dollar(word);
      else if (c === '`') this.backticks(word);
      else {
        word.value += c;
        this.pos++;
      }
    }
    return word;
  }

  /** @param {Word} word */
  doubleQuoted(word) {
    word.quoted = true;
    this.pos++;
    for (;;) {
      if (this.pos >= this.text.length) throw unreadable();
      const c = this.text.charAt(this.pos);
      if (c === '"') break;
      if (c === '\\' && '"\\$`\n'.includes(this.text.charAt(this.pos + 1))) {
        if (this.text[this.pos + 1] !== '\n') word.value += this.text.charAt(this.pos + 1);
        this.pos += 2;
      } else if (c === '$') this.dollar(word);
      else if (c === '`') this.backticks(word);
      else {
        word.value += c;
        this.pos++;
      }
    }
    this.pos++;
  }

  /** @param {Word} word */
  ansiQuoted(word) {
    word.quoted = true;
    for (this.pos += 2; this.text[this.pos] !== "'"; this.pos++) {
      if (this.pos >= this.text.length) throw unreadable();
      if (this.text[this.pos] === '\\') this.pos++;
      word.value += this.text.charAt(this.pos);
    }
    this.pos++;
  }

  /** `$(...)` is read as commands, `$((...))` and `${...}` are stepped over, a plain `$` stays text. @param {Word} word */
  dollar(word) {
    if (this.text.startsWith('$((', this.pos)) {
      this.pos++;
      this.balanced('(', ')');
    } else if (this.text.startsWith('$(', this.pos)) {
      this.pos += 2;
      if (++this.depth > MAX_DEPTH) throw unreadable();
      // the here-documents of the outer line start after the outer newline, not inside the substitution
      const outer = this.heredocs.splice(0);
      word.subs.push(this.list(')'));
      if (this.heredocs.length > 0) throw unreadable();
      this.heredocs = outer;
      this.depth--;
    } else if (this.text.startsWith('${', this.pos)) {
      this.pos++;
      this.balanced('{', '}');
    } else {
      word.value += '$';
      this.pos++;
    }
  }

  /** Step over a bracketed stretch. @param {string} open @param {string} close */
  balanced(open, close) {
    let level = 0;
    do {
      if (this.pos >= this.text.length) throw unreadable();
      if (this.text[this.pos] === open) level++;
      else if (this.text[this.pos] === close) level--;
      this.pos++;
    } while (level > 0);
  }

  /** @param {Word} word */
  backticks(word) {
    let inner = '';
    for (this.pos++; this.text[this.pos] !== '`'; this.pos++) {
      if (this.pos >= this.text.length) throw unreadable();
      if (this.text[this.pos] === '\\' && '`\\$'.includes(this.text.charAt(this.pos + 1))) this.pos++;
      inner += this.text.charAt(this.pos);
    }
    this.pos++;
    word.subs.push(readScript(inner, this.depth + 1));
  }

  /** @param {string | null} close the `)`, `}`, `fi` or `done` that ends the list; null: the end of the text @returns {List} */
  list(close) {
    /** @type {List} */
    const list = [];
    for (;;) {
      const token = this.peek();
      if (token.type === 'end') {
        if (close !== null) throw unreadable();
        return list;
      }
      if (token.type === 'op') {
        if (token.op === ')' && close === ')') {
          this.next();
          return list;
        }
        if (token.op === '(') list.push(this.pipeline());
        else if (token.op === ')') throw unreadable();
        else this.next();
      } else if (token.type === 'word' && !token.quoted && token.value === close) {
        this.next();
        return list;
      } else list.push(this.pipeline());
    }
  }

  /** @returns {Node[]} */
  pipeline() {
    const members = [this.command()];
    for (;;) {
      const token = this.peek();
      if (token.type !== 'op' || (token.op !== '|' && token.op !== '|&')) return members;
      this.next();
      if (token.op === '|&') {
        const last = /** @type {Node} */ (members.at(-1));
        last.fds[2] = last.fds[1];
      }
      for (let t = this.peek(); t.type === 'op' && t.op === '\n'; t = this.peek()) this.next();
      members.push(this.command());
    }
  }

  /** @returns {Node} */
  command() {
    /** @type {Node} */
    const node = { words: [], list: null, fds: { 1: 'out', 2: 'err' }, subs: [] };
    for (;;) {
      const token = this.peek();
      if (token.type === 'redirect') {
        this.next();
        this.redirect(node, token);
      } else if (token.type === 'word') {
        this.next();
        const first = node.words.length === 0 && node.list === null && !token.quoted;
        if (first && PREFIXES.has(token.value)) continue;
        if (first && UNREADABLE.has(token.value)) throw unreadable();
        const close = first ? (token.value === '{' ? '}' : BLOCKS.get(token.value)) : undefined;
        if (close) this.group(node, close);
        else if (node.list) throw unreadable();
        else if (first && token.value === '[[') this.test(node);
        else {
          node.words.push(token.value);
          node.subs.push(...token.subs);
        }
      } else if (token.type === 'op' && token.op === '(') {
        // `((` is arithmetic; a `(` after a word is a function or an array, which this reader does not know
        if (node.words.length > 0 || node.list) throw unreadable();
        if (this.text[this.pos] === '(') {
          this.ahead = null;
          this.pos--;
          this.balanced('(', ')');
          node.words.push('((');
        } else {
          this.next();
          this.group(node, ')');
        }
      } else return node;
    }
  }

  /** @param {Node} node @param {string} close */
  group(node, close) {
    if (++this.depth > MAX_DEPTH) throw unreadable();
    node.list = this.list(close);
    this.depth--;
  }

  /** Inside `[[ ]]`, `<`, `>`, `&&` and brackets belong to the test. @param {Node} node */
  test(node) {
    node.words.push('[[');
    for (;;) {
      const token = this.next();
      if (token.type === 'end') throw unreadable();
      if (token.type !== 'word') continue;
      node.subs.push(...token.subs);
      if (!token.quoted && token.value === ']]') return;
    }
  }

  /** @param {Node} node @param {{ op: string, fd: number | null }} redirect */
  redirect(node, { op, fd }) {
    const target = this.next();
    if (target.type !== 'word') throw unreadable();
    node.subs.push(...target.subs);
    if (op === '<<' || op === '<<-') {
      this.heredocs.push({ end: target.value, stripTabs: op === '<<-' });
      return;
    }
    if (op.startsWith('<')) return;
    const fds = node.fds;
    const source =
      op === '>&' && /^[12]$/.test(target.value) ? Number(target.value) : VISIBLE_DEVICES.get(target.value);
    const value = source === 1 ? fds[1] : source === 2 ? fds[2] : 'file';
    // `&>` and `>&file` move both
    if (op.startsWith('&>') || (op === '>&' && fd === null && !/^(\d+|-)$/.test(target.value))) {
      fds[1] = value;
      fds[2] = value;
    } else if ((fd ?? 1) === 1) fds[1] = value;
    else if (fd === 2) fds[2] = value;
  }
}

/** @param {string} text @param {number} depth @returns {List} */
function readScript(text, depth) {
  if (depth > MAX_DEPTH) throw unreadable();
  return new Reader(text, depth).list(null);
}

/** The script a `bash -c` or `bash -lc` command runs. @param {string[]} words @returns {string | null} */
function shellScript(words) {
  const at = words.findIndex((w) => !/^[A-Za-z_]\w*=/.test(w));
  if (at === -1 || !SHELLS.has(String(words[at]).split('/').at(-1) ?? '')) return null;
  for (let i = at + 1; i < words.length && words[i]?.startsWith('-'); i++) {
    if (/^-[a-z]*c[a-z]*$/.test(words[i] ?? '')) return words[i + 1] ?? null;
  }
  return null;
}

/** @param {List} list @param {Hidden} parent @param {number} depth @param {Command[]} found */
function collect(list, parent, depth, found) {
  for (const members of list) {
    const last = /** @type {Node} */ (members.at(-1));
    const piped = { out: resolve(last.fds[1], parent), err: parent.err };
    for (const node of members) {
      // what the others write to the pipe is seen only if the end of the pipe shows its output
      const around = node === last ? parent : piped;
      const own = { out: resolve(node.fds[1], around), err: resolve(node.fds[2], around) };
      for (const sub of node.subs) collect(sub, { out: true, err: own.err }, depth, found);
      const script = node.list ? null : shellScript(node.words);
      if (node.list) collect(node.list, own, depth, found);
      else if (script !== null) collect(readScript(script, depth + 1), own, depth + 1, found);
      else if (node.words.length > 0) found.push({ words: node.words, hidden: own.out });
    }
  }
}

/** @param {Target} target @param {Hidden} parent @returns {boolean} true when what goes there is not seen */
function resolve(target, parent) {
  return target === 'file' || parent[target];
}

/**
 * The simple commands of a shell command line, or of an argument list, each with `hidden`: its normal output does not
 * reach the caller. No commands when the text is over 64 KiB or cannot be read for sure.
 * @param {string | string[]} input @returns {Command[]}
 */
export function parseCommands(input) {
  try {
    const parts = typeof input === 'string' ? [input] : input;
    if (!Array.isArray(parts) || !parts.every((p) => typeof p === 'string')) return [];
    if (Buffer.byteLength(parts.join(' '), 'utf8') > MAX_INPUT_BYTES) return [];
    /** @type {List} */
    const list =
      typeof input === 'string'
        ? readScript(input, 0)
        : [[{ words: parts, list: null, fds: { 1: 'out', 2: 'err' }, subs: [] }]];
    /** @type {Command[]} */
    const found = [];
    collect(list, { out: false, err: false }, 0, found);
    return found;
  } catch {
    return [];
  }
}

/**
 * The first declared command `words` run (assignments in front are skipped): it starts with the rule's words and has
 * none of its `notWith` words after them.
 * @template {{ words: string[], notWith?: string[] }} Rule
 * @param {string[]} words @param {Rule[]} rules
 * @returns {{ rule: Rule, rest: string[] } | null} the rule and the words after its own
 */
export function matchCommand(words, rules) {
  const start = words.findIndex((w) => !ASSIGNMENT.test(w));
  if (start === -1) return null;
  const own = words.slice(start);
  for (const rule of rules) {
    if (!rule.words.every((w, i) => own[i] === w)) continue;
    const rest = own.slice(rule.words.length);
    if (!(rule.notWith ?? []).some((flag) => rest.some((w) => w === flag || w.startsWith(`${flag}=`)))) {
      return { rule, rest };
    }
  }
  return null;
}

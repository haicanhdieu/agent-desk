// Neutral report of the change requests a command created or edited (knows no agent CLI and no provider). A runner's
// after-tool hook hands it a tool call's input and result; with the commands a code plugin declared
// (AGENTDESK_CHANGE_REQUEST_COMMANDS) it prints `agentdesk: change-request <base64 JSON>`: the refs the command names, else the links
// that are a line of the output, when no other command of the call could have printed one; never any other text of either.
// With AGENTDESK_CHANGE_REQUEST_CREATES (a run whose created links nobody else collects) it also prints
// `agentdesk: change-request-created <base64 JSON>` with the links a create command printed. It never throws: a hook
// must not fail a tool call.

import { flatten } from './comment-claims.mjs';
import { ASSIGNMENT, matchCommand, parseCommands } from './shell-words.mjs';

const PREFIX = 'agentdesk: change-request ';
const CREATED_PREFIX = 'agentdesk: change-request-created ';
const MAX_VALUES = 5;
const MAX_VALUE_CHARS = 500;

/** Commands that print no link of their own. */
const QUIET = new Set(['cd', 'true', 'sleep', 'test', '[', '[[', 'mkdir', 'rm', 'tee']);
const QUIET_GIT = new Set(['add', 'commit', 'push', 'checkout', 'switch', 'fetch', 'pull']);

/** Any command not known here could print the link of a change request the call did not touch. @param {string[]} words */
function isQuiet(words) {
  const at = words.findIndex((w) => !ASSIGNMENT.test(w));
  if (at === -1) return true;
  const [name = '', ...args] = words.slice(at);
  if (name === 'git') return QUIET_GIT.has((args[0] === '-C' ? args[2] : args[0]) ?? '');
  // at the end of a pipe they pass on what they read; with a file they would print it
  if (name === 'head' || name === 'tail') return args.every((a) => /^(-.*|\+?\d+)$/.test(a));
  // without these arguments they print the variables
  if (name === 'set') return args[0]?.startsWith('-') === true;
  if (name === 'export') return args.length > 0 && args.every((a) => ASSIGNMENT.test(a));
  return QUIET.has(name);
}

/**
 * @typedef {{ words: string[], notWith?: string[], link: string, ref?: string, otherRepo?: string[], creates?: boolean, existing?: string }} Rule
 * `link` matches the change request's link, a whole line of the output, `ref` matches the word right after `words`, and with a word of
 * `otherRepo` (another repository) only the link counts. `creates` marks a command that creates one, and a line that
 * matches its `existing` says it was already there.
 */

/** @param {unknown} v @returns {v is string[]} */
const isWords = (v) => Array.isArray(v) && v.every((w) => typeof w === 'string' && w !== '');

/** @param {unknown} v @returns {v is Rule} */
const isRule = (v) =>
  typeof v === 'object' &&
  v !== null &&
  'words' in v &&
  isWords(v.words) &&
  v.words.length > 0 &&
  'link' in v &&
  typeof v.link === 'string' &&
  v.link !== '' &&
  (!('notWith' in v) || v.notWith === undefined || isWords(v.notWith)) &&
  (!('ref' in v) || v.ref === undefined || typeof v.ref === 'string') &&
  (!('otherRepo' in v) || v.otherRepo === undefined || isWords(v.otherRepo)) &&
  (!('creates' in v) || v.creates === undefined || typeof v.creates === 'boolean') &&
  (!('existing' in v) || v.existing === undefined || typeof v.existing === 'string');

/** Anything invalid gives no rules. @param {string | undefined} envValue @returns {Rule[]} */
export function parseRules(envValue) {
  /** @type {unknown} */
  const raw = JSON.parse(envValue || '[]');
  return Array.isArray(raw) && raw.every(isRule) ? raw : [];
}

/**
 * True when the call creates a change request whose link cannot be read from its output: the output of a create is
 * hidden or captured, or another command whose output is seen could print a link. The report and the before-tool guard
 * share it, so what the guard allows is what the report reads.
 * @param {{ words: string[], hidden: boolean }[]} commands @param {Rule[]} rules
 */
export function unreadableCreate(commands, rules) {
  const creating = (/** @type {string[]} */ words) => matchCommand(words, rules)?.rule.creates === true;
  return (
    commands.some((c) => creating(c.words)) &&
    commands.some((c) => (creating(c.words) ? c.hidden : !c.hidden && !isQuiet(c.words)))
  );
}

/** The whole lines that are a link of one of these patterns. @param {string[]} lines @param {Iterable<string>} links */
const linkLines = (lines, links) =>
  [...links].flatMap((link) => {
    const whole = new RegExp(`^(?:${link})$`);
    return lines.filter((line) => whole.test(line));
  });

/** At most MAX_VALUES distinct values of a sendable length. @param {string[]} values */
const bounded = (values) =>
  [...new Set(values)].filter((v) => v.length >= 1 && v.length <= MAX_VALUE_CHARS).slice(0, MAX_VALUES);

/** @param {string} prefix @param {string[]} values */
const encoded = (prefix, values) => `${prefix}${Buffer.from(JSON.stringify(values), 'utf8').toString('base64')}`;

/** `-R` also takes its value in the same word. @param {string} word @param {string} flag */
const isFlag = (word, flag) =>
  word === flag || word.startsWith(`${flag}=`) || (/^-[^-]$/.test(flag) && word.startsWith(flag));

/**
 * @param {{ toolInput: unknown, toolResult: unknown, env: NodeJS.ProcessEnv, write: (line: string) => void }} i
 */
export function reportChangeRequests({ toolInput, toolResult, env, write }) {
  try {
    const rules = parseRules(env.AGENTDESK_CHANGE_REQUEST_COMMANDS);
    if (rules.length === 0 || typeof toolInput !== 'object' || toolInput === null || !('command' in toolInput)) return;
    /** @type {string[]} */
    const refs = [];
    /** @type {Set<string>} */
    const links = new Set();
    const commands = parseCommands(/** @type {string | string[]} */ (toolInput.command));
    // Which command printed a line of the output is not known: a link counts only when every command whose output is seen
    // is a create or edit, or prints no link of its own.
    const onlyOwnLinks = commands.every((c) => c.hidden || matchCommand(c.words, rules) !== null || isQuiet(c.words));
    for (const command of commands) {
      const { words } = command;
      const match = matchCommand(words, rules);
      if (!match) continue;
      const { rule, rest } = match;
      const elsewhere = (rule.otherRepo ?? []).some((flag) => words.some((w) => isFlag(w, flag)));
      const [first] = rest;
      if (!elsewhere && rule.ref && first !== undefined && new RegExp(`^(?:${rule.ref})$`).test(first)) {
        // The ref names what was touched: a link in the output of the same call may be another command's.
        refs.push(first);
      } else if (!command.hidden && onlyOwnLinks) links.add(rule.link);
    }
    // Only a link that is a whole line: a create or edit prints its result so, and a link inside other text (another
    // command's output, such as a description) names no change request this command touched.
    const lines = flatten(toolResult)
      .split('\n')
      .map((line) => line.trim());
    const values = bounded([...refs, ...linkLines(lines, links)]);
    if (values.length > 0) write(encoded(PREFIX, values));

    if (!env.AGENTDESK_CHANGE_REQUEST_CREATES || unreadableCreate(commands, rules)) return;
    const creating = commands.flatMap((c) => {
      const rule = matchCommand(c.words, rules)?.rule;
      return rule?.creates ? [rule] : [];
    });
    // "Already exists" prints the link of a change request this call did not create.
    if (creating.some((r) => r.existing && lines.some((line) => new RegExp(r.existing ?? '').test(line)))) return;
    const created = bounded(linkLines(lines, new Set(creating.map((r) => r.link))));
    if (created.length > 0) write(encoded(CREATED_PREFIX, created));
  } catch {
    // a hook never fails a tool call
  }
}

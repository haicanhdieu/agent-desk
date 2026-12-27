// Neutral rules of the commands that create or edit a change request (knows no agent CLI and no provider). The report
// and the before-tool guard share them; this module needs only the shell words, so a broken report module cannot also
// turn off the comment guard.

import { ASSIGNMENT, matchCommand } from './shell-words.mjs';

/** Commands that print no link of their own. */
const QUIET = new Set(['cd', 'true', 'sleep', 'test', '[', '[[', 'mkdir', 'rm', 'tee']);
const QUIET_GIT = new Set(['add', 'commit', 'push', 'checkout', 'switch', 'fetch', 'pull']);

/** Any command not known here could print the link of a change request the call did not touch. @param {string[]} words */
export function isQuiet(words) {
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

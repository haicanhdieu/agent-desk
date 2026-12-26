// Neutral report of the change requests a command created or edited (knows no agent CLI and no provider). A runner's
// after-tool hook hands it a tool call's input and result; with the commands a code plugin declared
// (AGENTDESK_CHANGE_REQUEST_COMMANDS) it prints `agentdesk: change-request <base64 JSON>`: the refs the command names, else, when it
// is the only command of the call whose output is seen, the links that are a line of it, never any other text of either. It never throws: a hook must not fail a tool call.

import { flatten } from './comment-claims.mjs';
import { matchCommand, parseCommands } from './shell-words.mjs';

const PREFIX = 'agentdesk: change-request ';
const MAX_VALUES = 5;
const MAX_VALUE_CHARS = 500;

/**
 * @typedef {{ words: string[], notWith?: string[], link: string, ref?: string, otherRepo?: string[] }} Rule
 * `link` matches the change request's link, a whole line of the output, `ref` matches the word right after `words`, and with a word of
 * `otherRepo` (another repository) only the link counts.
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
  (!('otherRepo' in v) || v.otherRepo === undefined || isWords(v.otherRepo));

/** Anything invalid gives no rules. @param {string | undefined} envValue @returns {Rule[]} */
function parseRules(envValue) {
  /** @type {unknown} */
  const raw = JSON.parse(envValue || '[]');
  return Array.isArray(raw) && raw.every(isRule) ? raw : [];
}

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
    // Which command printed a line of the output is not known: a link counts only when one command could have.
    const seen = commands.filter((c) => !c.hidden && c.words[0] !== 'cd');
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
      } else if (seen.length === 1 && seen[0] === command) links.add(rule.link);
    }
    if (links.size === 0 && refs.length === 0) return;
    // Only a link that is a whole line: a create or edit prints its result so, and a link inside other text (another
    // command's output, such as a description) names no change request this command touched.
    const lines = flatten(toolResult)
      .split('\n')
      .map((line) => line.trim());
    const found = [...links].flatMap((link) => {
      const whole = new RegExp(`^(?:${link})$`);
      return lines.filter((line) => whole.test(line));
    });
    const values = [...new Set([...refs, ...found])]
      .filter((v) => v.length >= 1 && v.length <= MAX_VALUE_CHARS)
      .slice(0, MAX_VALUES);
    if (values.length > 0) write(`${PREFIX}${Buffer.from(JSON.stringify(values), 'utf8').toString('base64')}`);
  } catch {
    // a hook never fails a tool call
  }
}

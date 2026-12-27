// Neutral report of the change requests a command created or edited (knows no agent CLI and no provider). A runner's
// after-tool hook hands it a tool call's input and result; with the commands a code plugin declared
// (AGENTDESK_CHANGE_REQUEST_COMMANDS) it prints `agentdesk: change-request <base64 JSON>`: the refs the command names, else the links
// that are a line of the output, when no other command of the call could have printed one; never any other text of either.
// With AGENTDESK_CHANGE_REQUEST_CREATES (a run whose created links nobody else collects) it also prints
// `agentdesk: change-request-created <base64 JSON>` with the links a create command printed. It never throws: a hook
// must not fail a tool call.

import { flatten } from './comment-claims.mjs';
import { isQuiet, parseRules, unreadableCreate } from './change-request-rules.mjs';
import { matchCommand, parseCommands } from './shell-words.mjs';

const PREFIX = 'agentdesk: change-request ';
const CREATED_PREFIX = 'agentdesk: change-request-created ';
const MAX_VALUES = 5;
const MAX_VALUE_CHARS = 500;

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

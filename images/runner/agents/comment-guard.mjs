// Neutral check for a comment command that hides its output (knows no agent CLI and no provider). A runner's
// before-tool hook hands it a tool call's input; with the commands a code plugin declared as posting a comment
// (AGENTDESK_COMMENT_COMMANDS) it answers with the refusal text, or null to allow. It never throws and writes nothing:
// a failure here must never block a tool call.

import { matchCommand, parseCommands } from './shell-words.mjs';

export const HIDDEN_COMMENT_MESSAGE =
  'This command posts a comment but hides its output, so Agent Desk cannot link the comment to this run and a command in it would not start. Nothing was posted. Run it again without hiding or capturing its output. Hiding only errors with `2>/dev/null` is fine.';

/** @typedef {{ words: string[], notWith?: string[] }} Rule */

/** @param {unknown} v @returns {v is string[]} */
const isWords = (v) => Array.isArray(v) && v.every((w) => typeof w === 'string' && w !== '');

/** @param {unknown} v @returns {v is Rule} */
const isRule = (v) =>
  typeof v === 'object' &&
  v !== null &&
  'words' in v &&
  isWords(v.words) &&
  v.words.length > 0 &&
  (!('notWith' in v) || v.notWith === undefined || isWords(v.notWith));

/** Anything invalid gives no rules. @param {string | undefined} envValue @returns {Rule[]} */
function parseRules(envValue) {
  /** @type {unknown} */
  const raw = JSON.parse(envValue ?? '[]');
  return Array.isArray(raw) && raw.every(isRule) ? raw : [];
}

/**
 * @param {{ toolInput: unknown, env: NodeJS.ProcessEnv }} i
 * @returns {string | null} why the call is refused, or null to allow it
 */
export function hiddenCommentMessage({ toolInput, env }) {
  try {
    const rules = parseRules(env.AGENTDESK_COMMENT_COMMANDS);
    if (rules.length === 0 || typeof toolInput !== 'object' || toolInput === null || !('command' in toolInput)) {
      return null;
    }
    const commands = parseCommands(/** @type {string | string[]} */ (toolInput.command));
    const refused = commands.some(({ words, hidden }) => hidden && matchCommand(words, rules) !== null);
    return refused ? HIDDEN_COMMENT_MESSAGE : null;
  } catch {
    return null;
  }
}

// Neutral check for a comment command that hides its output (knows no agent CLI and no provider). A runner's
// before-tool hook hands it a tool call's input; with the commands a code plugin declared as posting a comment
// (AGENTDESK_COMMENT_COMMANDS) it answers with the refusal text, or null to allow. With
// AGENTDESK_CHANGE_REQUEST_CREATES it also refuses a command that creates a change request whose link could not be read.
// It never throws and writes nothing: a failure here must never block a tool call.

import { parseRules as parseChangeRequestRules, unreadableCreate } from './change-request-report.mjs';
import { matchCommand, parseCommands } from './shell-words.mjs';

export const HIDDEN_COMMENT_MESSAGE =
  'This command posts a comment but hides its output, so Agent Desk cannot link the comment to this run and a command in it would not start. Nothing was posted. Run it again without hiding or capturing its output. Hiding only errors with `2>/dev/null` is fine.';

export const UNREADABLE_CREATE_MESSAGE =
  'This command creates a change request, but its link could not be read from the output, so Agent Desk cannot link it to this run and a command in it would not start. Nothing was created. Run the create command on its own, with visible output. Hiding only errors with `2>/dev/null` is fine.';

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
  if (typeof toolInput !== 'object' || toolInput === null || !('command' in toolInput)) return null;
  const command = /** @type {string | string[]} */ (toolInput.command);
  try {
    const rules = parseRules(env.AGENTDESK_COMMENT_COMMANDS);
    const hidden =
      rules.length > 0 && parseCommands(command).some((c) => c.hidden && matchCommand(c.words, rules) !== null);
    if (hidden) return HIDDEN_COMMENT_MESSAGE;
  } catch {
    // a failed check allows the call
  }
  try {
    if (!env.AGENTDESK_CHANGE_REQUEST_CREATES) return null;
    const rules = parseChangeRequestRules(env.AGENTDESK_CHANGE_REQUEST_COMMANDS);
    return unreadableCreate(parseCommands(command), rules) ? UNREADABLE_CREATE_MESSAGE : null;
  } catch {
    return null;
  }
}

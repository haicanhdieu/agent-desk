export const AGENT_NAME_MAX = 256;
export const AGENT_ACCOUNT_LABEL_MAX = 256;

/** The one place skills are stored (`<folder>/<name>/SKILL.md`); each agent's own folder holds symlinks to it. */
export const SKILL_STORE_FOLDER = '.agent/skills';
/** The folder Codex and OpenCode share; searched after OpenCode's own folder. Claude Code does not read it. */
export const SKILL_FOLDER_GENERIC = '.agents/skills';

/** The project folder each built-in agent's CLI keeps its own skills in, by agent plugin id. */
const AGENT_SKILL_FOLDER: Readonly<Record<string, string>> = {
  claude: '.claude/skills',
  codex: '.agents/skills',
  opencode: '.opencode/skills',
};

/**
 * The repo folders the Skills page searches for an agent plugin id, in precedence order: only folders that agent's CLI
 * really loads. Claude Code reads `.claude/skills` only; Codex also reads `.agents/skills`; OpenCode reads its own,
 * `.agents/skills` and `.claude/skills`. An id with no folder of its own uses the generic folder. When a skill name is
 * in several, the first folder wins.
 */
export function skillFolders(
  kind: string,
  folderByKind: Readonly<Record<string, string>> = AGENT_SKILL_FOLDER,
): string[] {
  // The shared store comes first: new skills are created there, and a skill in it wins over a same-named one in a
  // provider folder. The provider folders stay after it so skills that predate the shared store keep working.
  const folders = [SKILL_STORE_FOLDER, skillLinkFolder(kind, folderByKind)];
  if (kind !== 'claude') folders.push(SKILL_FOLDER_GENERIC);
  // OpenCode (2.6.6, checked against the CLI) also loads `.claude/skills`, after `.opencode` and `.agents`.
  if (kind === 'opencode') folders.push(skillLinkFolder('claude', folderByKind));
  return [...new Set(folders)];
}

/** The folder the agent's CLI loads skills from: where its symlinks to the shared skills live. */
export function skillLinkFolder(
  kind: string,
  folderByKind: Readonly<Record<string, string>> = AGENT_SKILL_FOLDER,
): string {
  return folderByKind[kind] ?? SKILL_FOLDER_GENERIC;
}

/** The folders to link shared skills into for these agent plugin ids: one per folder, however many agents share it. */
export function skillLinkFolders(
  kinds: readonly string[],
  folderByKind: Readonly<Record<string, string>> = AGENT_SKILL_FOLDER,
): string[] {
  return [...new Set(kinds.map((kind) => skillLinkFolder(kind, folderByKind)))];
}

/**
 * The target of the symlink `<folder>/<name>`: a relative path to `.agent/skills/<name>`, never absolute. The link sits
 * in `folder`, so the target climbs out of it first.
 */
export function skillLinkTarget(folder: string, name: string): string {
  const depth = folder.split('/').length;
  return `${'../'.repeat(depth)}${SKILL_STORE_FOLDER}/${name}`;
}

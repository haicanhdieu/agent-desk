/** The one place skills are stored (`<folder>/<name>/SKILL.md`); each agent's own folder holds symlinks to it. */
export const SKILL_STORE_FOLDER = '.agent/skills';

/** What the host passes an SCM plugin about skills: the repo folders each enabled agent reads them from, in order. */
export interface SkillStoreContext {
  skillFolders: string[];
}

/**
 * The target of the symlink `<folder>/<name>`: a relative path up out of `folder` and into the shared store, never an
 * absolute path. The link sits in `folder`, so the target climbs one level per segment of `folder` first.
 */
export function skillLinkTarget(folder: string, name: string): string {
  return `${'../'.repeat(folder.split('/').length)}${SKILL_STORE_FOLDER}/${name}`;
}

/**
 * Whether a link written at `path` (`<folder>/<name>`) points at exactly `.agent/skills/<name>` and nothing else. A
 * plugin checks this at write time, so a link can never be steered outside the store whatever built the change.
 */
export function isSkillLinkTarget(path: string, target: string): boolean {
  const parts = path.split('/');
  const name = parts.at(-1);
  if (parts.length < 2 || name === undefined) return false;
  const folder = parts.slice(0, -1).join('/');
  // A link inside the store itself would point at its own folder: a loop.
  return folder !== SKILL_STORE_FOLDER && target === skillLinkTarget(folder, name);
}

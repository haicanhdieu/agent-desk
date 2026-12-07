/** The one place skills are stored (`<folder>/<name>/SKILL.md`); each agent's own folder holds symlinks to it. */
export const SKILL_STORE_FOLDER = '.agent/skills';

/**
 * The target of the symlink `<folder>/<name>`: a relative path up out of `folder` and into the shared store, never an
 * absolute path. The link sits in `folder`, so the target climbs one level per segment of `folder` first.
 */
export function skillLinkTarget(folder: string, name: string): string {
  return `${'../'.repeat(folder.split('/').length)}${SKILL_STORE_FOLDER}/${name}`;
}

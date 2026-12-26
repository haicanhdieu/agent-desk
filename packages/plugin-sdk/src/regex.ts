/** Number of capture groups of a regex source, or null when the source is not a valid regex. */
export function captureGroups(source: string): number | null {
  try {
    // Matching the empty string against `source|` always succeeds and lists one entry per group.
    const m = new RegExp(`${source}|`).exec('');
    return m ? m.length - 1 : null;
  } catch {
    return null;
  }
}

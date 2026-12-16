const MAX_REF = 2147483647;
const REF = /^#?([1-9]\d{0,9})$/;

/** An issue number from `12` or `#12`. Anything else (a merge request `!12` included) is null. */
export function parseIssueRef(ref: string): number | null {
  const m = REF.exec(ref);
  if (!m?.[1]) return null;
  const n = Number(m[1]);
  return n <= MAX_REF ? n : null;
}

export function formatIssueRef(iid: number): string {
  return `#${iid}`;
}

export function formatMergeRequestRef(iid: number): string {
  return `!${iid}`;
}

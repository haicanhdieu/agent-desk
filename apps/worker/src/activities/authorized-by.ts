import { isAuthorizedByName, type BoundCode } from '@agentdesk/core';

const PREFIX = 'Authorized by ';
// A pod cannot drive more calls to the code host than these, however often it reports: one follow writes to 20 change
// requests at most, replaces a line 40 times at most, and then checks each of the 20 once at the end (60 writes).
const MAX_CHANGE_REQUESTS = 20;
const MAX_REPLACEMENTS = 40;

export interface AuthorizedByTarget {
  /** The repository the run works on. */
  repoPath: string;
  /** `resolveRunAuthor(...).authorizedBy`; checked again before it is written. */
  login: string;
  code: Pick<BoundCode, 'changeRequestRefOf' | 'ensureChangeRequestLine'>;
}

/**
 * Writes the "Authorized by" line of one follow of a run's pod on the run's change requests, through the code plugin.
 * No method throws: a line that cannot be written costs one warning per follow and nothing else.
 */
export interface AuthorizedByWriter {
  /** The agent created or edited these (links or refs from the pod, untrusted): the line is replaced. */
  reported(texts: string[]): Promise<void>;
  /** The code plugin found this change request for a pushed branch: the line is replaced, once per follow. */
  pushed(ref: string): Promise<void>;
  /** A change request first found when the log ended: not replaced, `end` gives it the line if it has none. */
  foundAtEnd(ref: string): void;
  /** The log ended: every change request of this follow that has no line gets one. */
  end(): Promise<void>;
}

export function createAuthorizedByWriter(o: {
  /** Read at each write. Null: nothing may be written (suspended organization, or the repository changed). */
  load(): Promise<AuthorizedByTarget | null>;
  warn(): void;
}): AuthorizedByWriter {
  const seen = new Set<string>();
  const followed = new Set<string>();
  let warned = false;
  let replacements = 0;
  const warnOnce = (): void => {
    if (warned) return;
    warned = true;
    o.warn();
  };

  /** Runs `write` with a target that can take the line; any failure becomes the one warning. */
  const withTarget = async (write: (target: AuthorizedByTarget) => Promise<void>): Promise<void> => {
    try {
      const target = await o.load();
      if (target?.code.ensureChangeRequestLine && isAuthorizedByName(target.login)) await write(target);
      else warnOnce();
    } catch {
      // Never the error: it may quote the name, the ref or the text of the change request.
      warnOnce();
    }
  };

  /** False when the code host refused; the one warning is already given. */
  const ensure = async (target: AuthorizedByTarget, ref: string, onlyIfMissing: boolean): Promise<boolean> => {
    try {
      await target.code.ensureChangeRequestLine?.({
        repoPath: target.repoPath,
        ref,
        prefix: PREFIX,
        line: `${PREFIX}\`${target.login}\``,
        onlyIfMissing,
      });
      return true;
    } catch {
      warnOnce();
      return false;
    }
  };

  /** Keeps `ref` for `end`; false when the follow already has its full number of change requests. */
  const remember = (ref: string): boolean => {
    if (!seen.has(ref) && seen.size >= MAX_CHANGE_REQUESTS) return false;
    seen.add(ref);
    return true;
  };

  /** True when the line was replaced now. */
  const replace = async (target: AuthorizedByTarget, ref: string): Promise<boolean> => {
    // Remembered also past the replacement limit: `end` still gives it a line if it has none.
    if (!remember(ref)) return false;
    if (replacements >= MAX_REPLACEMENTS) return false;
    replacements += 1;
    return ensure(target, ref, false);
  };

  return {
    reported: (texts) =>
      withTarget(async (target) => {
        if (!target.code.changeRequestRefOf) return warnOnce();
        // One command is often reported twice (the number it names and the link it prints): one write.
        const refs = new Set<string>();
        for (const text of texts) {
          const ref = target.code.changeRequestRefOf({ repoPath: target.repoPath, text });
          if (ref !== null) refs.add(ref);
        }
        for (const ref of refs) await replace(target, ref);
      }),
    // Every status report names the branch again: without this a long session spends all replacements on it.
    pushed: (ref) =>
      withTarget(async (target) => {
        if (!followed.has(ref) && (await replace(target, ref))) followed.add(ref);
      }),
    foundAtEnd: (ref) => void remember(ref),
    end: async () => {
      if (seen.size === 0) return;
      await withTarget(async (target) => {
        for (const ref of seen) await ensure(target, ref, true);
      });
    },
  };
}

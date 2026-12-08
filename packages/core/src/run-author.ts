/** The one thing resolveRunAuthor needs from a code host: the git identity that credits a person. */

export interface CommitIdentityResolver {
  /** Null when the login or id is not valid for the provider. */
  commitIdentity(user: { login: string; externalId: string }): { name: string; email: string } | null;
}

export interface RunAuthor {
  name: string;
  email: string;
  authorizedBy: string;
}

// The identity ends up as env values and git arguments in the run pod. The adapter validates the provider's own
// syntax; this guard is the floor for an adapter that forgets: no whitespace, no control characters, no leading dash.
const hasUnsafeChar = (v: string): boolean => {
  for (let i = 0; i < v.length; i++) {
    const code = v.charCodeAt(i);
    // Space and below are whitespace or control characters; 0x7f is DEL. Unicode whitespace is checked below.
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /\s/.test(v);
};
const isSafeValue = (v: string): boolean => v.length > 0 && !v.startsWith('-') && !hasUnsafeChar(v);

const hasControlChar = (v: string): boolean => {
  for (let i = 0; i < v.length; i++) {
    const code = v.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};
// A person's display name may hold spaces and punctuation ("Zoë O'Brien"), but never control characters, a leading
// dash (it would read as a git option) or more than 100 characters.
const isSafeName = (v: string): boolean => v.length > 0 && v.length <= 100 && !v.startsWith('-') && !hasControlChar(v);
// One @ with text on both sides, no whitespace or control characters, no leading dash, at most 254 characters.
const isSafeEmail = (v: string): boolean => {
  if (v.length > 254 || !isSafeValue(v)) return false;
  const parts = v.split('@');
  return parts.length === 2 && (parts[0] ?? '').length > 0 && (parts[1] ?? '').length > 0;
};

/**
 * The identity a run's commits carry and the name its PR says authorized it, from the run owner only. The owner's
 * mapped provider identity when the code host accepts it; otherwise the owner's own name and email; otherwise the
 * bot. Nothing about who wrote the trigger comment goes in (BR-41). Every value ends up as env values and git
 * arguments, so anything the adapter refuses or that fails the guards falls to the next source.
 */
export function resolveRunAuthor(
  owner: {
    mapping: { login: string; externalId: string } | null;
    user: { name: string; email: string } | null;
  },
  bot: { name: string; email: string },
  code: CommitIdentityResolver,
): RunAuthor {
  const { mapping, user } = owner;
  const userUsable = user !== null && isSafeName(user.name) && isSafeEmail(user.email);
  if (mapping !== null) {
    const identity = code.commitIdentity(mapping);
    if (identity !== null && isSafeValue(identity.name) && isSafeValue(identity.email)) {
      return {
        name: identity.name,
        email: identity.email,
        authorizedBy: userUsable ? user.name : mapping.login,
      };
    }
  }
  if (userUsable) return { name: user.name, email: user.email, authorizedBy: user.name };
  return { ...bot, authorizedBy: bot.name };
}

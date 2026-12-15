/** The pg unique_violation error in `err`'s cause chain (drizzle wraps the driver error), else null. */
function findUniqueViolation(err: unknown): object | null {
  for (let e: unknown = err, depth = 0; typeof e === 'object' && e !== null && depth < 4; depth += 1) {
    if ('code' in e && e.code === '23505') return e;
    e = 'cause' in e ? e.cause : undefined;
  }
  return null;
}

/** True when `err` (or its cause, as wrapped by drizzle) is a Postgres unique_violation. */
export function isUniqueViolation(err: unknown): boolean {
  return findUniqueViolation(err) !== null;
}

/** Error name and pg code (from the error or its drizzle-wrapped cause) only: messages can echo row values. */
export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return 'unknown';
  const cause = err.cause;
  const own = 'code' in err ? err.code : undefined;
  const wrapped = typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined;
  const code = own ?? wrapped;
  return code !== undefined ? `${err.name} (${String(code)})` : err.name;
}

/** The violated constraint's name for a unique_violation (from the error or its drizzle-wrapped cause), else null. */
export function uniqueViolationConstraint(err: unknown): string | null {
  const e = findUniqueViolation(err);
  if (e === null) return null;
  return 'constraint' in e && typeof e.constraint === 'string' ? e.constraint : '';
}

/** True when `err` (or its drizzle-wrapped cause) is a Postgres foreign_key_violation (23503). */
export function foreignKeyViolation(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; typeof e === 'object' && e !== null && depth < 4; depth += 1) {
    if ('code' in e && e.code === '23503') return true;
    e = 'cause' in e ? e.cause : undefined;
  }
  return false;
}

/** The violated constraint's name for a foreign_key_violation (from the error or its drizzle-wrapped cause), else null. */
export function foreignKeyViolationConstraint(err: unknown): string | null {
  for (let e: unknown = err, depth = 0; typeof e === 'object' && e !== null && depth < 4; depth += 1) {
    if ('code' in e && e.code === '23503')
      return 'constraint' in e && typeof e.constraint === 'string' ? e.constraint : '';
    e = 'cause' in e ? e.cause : undefined;
  }
  return null;
}

const UNREACHABLE_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNRESET',
  // Postgres "the database system is starting up".
  '57P03',
]);

/** True when the error says the database could not be reached at all (also inside an AggregateError). */
export function isUnreachable(err: unknown, depth = 0): boolean {
  if (typeof err !== 'object' || err === null || depth > 5) return false;
  const { code, errors, cause } = err as { code?: unknown; errors?: unknown; cause?: unknown };
  if (typeof code === 'string' && UNREACHABLE_CODES.has(code)) return true;
  if (Array.isArray(errors) && errors.length > 0 && errors.every((e) => isUnreachable(e, depth + 1))) return true;
  // drizzle wraps the driver error: the code is on `.cause`.
  return cause !== undefined && isUnreachable(cause, depth + 1);
}

const MILLICORES_PER_CORE = 1000;
const MIB_PER_GB = 1024;
const DECIMAL = /^(\d+(\.\d*)?|\.\d+)$/;

function trim(value: number): string {
  return String(Math.round(value * 100) / 100);
}

function parse(text: string, factor: number): number | null {
  const t = text.trim();
  if (!DECIMAL.test(t)) return null;
  return Math.round(Number(t) * factor);
}

/** Millicores as cores for display, for example 1500 gives "1.5". */
export function formatCores(millicores: number): string {
  return trim(millicores / MILLICORES_PER_CORE);
}

/** MiB as GB for display, for example 4096 gives "4". */
export function formatGb(mib: number): string {
  return trim(mib / MIB_PER_GB);
}

/** Cores typed by a person to millicores; null when it is not a non-negative number. */
export function parseCores(text: string): number | null {
  return parse(text, MILLICORES_PER_CORE);
}

/** GB typed by a person to MiB; null when it is not a non-negative number. */
export function parseGb(text: string): number | null {
  return parse(text, MIB_PER_GB);
}

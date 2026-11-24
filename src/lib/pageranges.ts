/** Page ranges as people type them: "1-3, 5, 8-". */

/** Parses "1-3, 5, 8-" into zero-based indices. */
export function parseRange(text: string, count: number): number[] {
  const out = new Set<number>();
  for (const part of text.split(/[,;\s]+/).filter(Boolean)) {
    const m = part.match(/^(\d*)\s*-\s*(\d*)$/);
    if (m) {
      const a = m[1] ? Number(m[1]) : 1;
      const b = m[2] ? Number(m[2]) : count;
      for (let i = Math.max(1, a); i <= Math.min(count, b); i++) out.add(i - 1);
    } else if (/^\d+$/.test(part)) {
      const n = Number(part);
      if (n >= 1 && n <= count) out.add(n - 1);
    }
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * Ranges for splitting, each one a part: "1-3, 4-6, 7-" gives three parts.
 * Zero-based [from, to] pairs, in the order typed; null if something can't be read.
 */
export function parseParts(text: string, count: number): [number, number][] | null {
  const parts: [number, number][] = [];
  for (const raw of text.split(/[,;]+/).map((t) => t.trim()).filter(Boolean)) {
    const m = raw.match(/^(\d*)\s*-\s*(\d*)$/) ?? raw.match(/^(\d+)()$/);
    if (!m) return null;
    const a = m[1] ? Number(m[1]) : 1;
    const b = m[2] ? Number(m[2]) : raw.includes('-') ? count : a;
    if (a < 1 || b < a || a > count) return null;
    parts.push([a - 1, Math.min(count, b) - 1]);
  }
  return parts.length ? parts : null;
}

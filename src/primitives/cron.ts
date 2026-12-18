/**
 * Minimal 5-field cron matcher (minute hour day-of-month month day-of-week), UTC.
 * Supports `*`, numbers, ranges `a-b`, lists `a,b`, steps `*\/n` and `a-b/n`.
 * Day-of-week 0 and 7 both mean Sunday. Matches Cloudflare cron trigger semantics
 * for the common subset, so a schedule fires at the same minutes on every adapter.
 */

const RANGES: Array<[number, number]> = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

export interface ParsedCron {
  expression: string;
  fields: Array<Set<number>>;
  domStar: boolean;
  dowStar: boolean;
}

function parseField(field: string, [min, max]: [number, number]): Set<number> {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const [rangePart, stepPart] = part.split("/");
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step < 1) throw new Error(`invalid step in "${field}"`);
    let lo: number;
    let hi: number;
    if (rangePart === "*") {
      lo = min;
      hi = max;
    } else if (rangePart!.includes("-")) {
      const [a, b] = rangePart!.split("-").map(Number);
      lo = a!;
      hi = b!;
    } else {
      lo = Number(rangePart);
      hi = stepPart === undefined ? lo : max;
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) {
      throw new Error(`value out of range in "${field}"`);
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expression: string): ParsedCron {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`[plinth] Cron "${expression}" must have 5 fields`);
  try {
    const fields = parts.map((p, i) => parseField(p, RANGES[i]!));
    if (fields[4]!.has(7)) fields[4]!.add(0);
    return { expression, fields, domStar: parts[2] === "*", dowStar: parts[4] === "*" };
  } catch (err) {
    throw new Error(`[plinth] Invalid cron "${expression}": ${(err as Error).message}`);
  }
}

export function cronMatches(cron: ParsedCron | string, date: Date): boolean {
  const c = typeof cron === "string" ? parseCron(cron) : cron;
  const [min, hour, dom, mon, dow] = c.fields as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  if (!min.has(date.getUTCMinutes()) || !hour.has(date.getUTCHours()) || !mon.has(date.getUTCMonth() + 1)) return false;
  const domOk = dom.has(date.getUTCDate());
  const dowOk = dow.has(date.getUTCDay());
  // Standard cron: when both day fields are restricted, either may match.
  if (!c.domStar && !c.dowStar) return domOk || dowOk;
  return domOk && dowOk;
}

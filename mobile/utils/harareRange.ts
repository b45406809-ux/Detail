/** Harare is UTC+2 all year (no daylight saving). */
const OFFSET_MS = 2 * 60 * 60 * 1000;

export type RangeKey = 'today' | 'week' | 'month' | 'lastMonth';
export type HarareRange = { from: string; to: string; label: string };

const startOfHarareDay = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d) - OFFSET_MS);

export function harareRange(key: RangeKey, now: Date = new Date()): HarareRange {
  const local = new Date(now.getTime() + OFFSET_MS); // UTC getters now read Harare wall time
  const y = local.getUTCFullYear(), m = local.getUTCMonth(), d = local.getUTCDate();
  if (key === 'today') {
    return { from: startOfHarareDay(y, m, d).toISOString(), to: startOfHarareDay(y, m, d + 1).toISOString(), label: 'Today' };
  }
  if (key === 'week') {
    const dow = (local.getUTCDay() + 6) % 7; // Monday = 0
    return { from: startOfHarareDay(y, m, d - dow).toISOString(), to: startOfHarareDay(y, m, d - dow + 7).toISOString(), label: 'This week' };
  }
  if (key === 'month') {
    return { from: startOfHarareDay(y, m, 1).toISOString(), to: startOfHarareDay(y, m + 1, 1).toISOString(), label: 'This month' };
  }
  return { from: startOfHarareDay(y, m - 1, 1).toISOString(), to: startOfHarareDay(y, m, 1).toISOString(), label: 'Last month' };
}

/** One calendar month in Harare time. monthIndex 0 = January. */
export function harareMonth(year: number, monthIndex: number): HarareRange {
  const label = new Date(Date.UTC(year, monthIndex, 15)).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  return { from: startOfHarareDay(year, monthIndex, 1).toISOString(), to: startOfHarareDay(year, monthIndex + 1, 1).toISOString(), label };
}

/** Formats a timestamp as day/month/year and time in Harare time. */
export function formatHarare(value: string | null | undefined): string {
  if (!value) return '—';
  const local = new Date(new Date(value).getTime() + OFFSET_MS);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(local.getUTCDate())} ${local.toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' })} ${local.getUTCFullYear()}, ${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}`;
}

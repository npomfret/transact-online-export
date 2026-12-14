// Calendar dates (no time of day) and the UK periods the Transact reports are run for.

declare const isoDateBrand: unique symbol;
/** A calendar date as `YYYY-MM-DD`. */
export type IsoDate = string & { readonly [isoDateBrand]: true };

export function parseIsoDate(text: string, what: string): IsoDate {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) throw new Error(`${what} must be YYYY-MM-DD, got ${JSON.stringify(text)}`);
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (date.toISOString().slice(0, 10) !== text) throw new Error(`${what} is not a real date: ${text}`);
  return text as IsoDate; // validated above
}

export function isoDate(year: number, month: number, day: number): IsoDate {
  const date = new Date(Date.UTC(year, month - 1, day));
  return parseIsoDate(date.toISOString().slice(0, 10), 'computed date');
}

/** The local calendar date of an instant (Transact works in UK local dates). */
export function localDate(instant: Date): IsoDate {
  return isoDate(instant.getFullYear(), instant.getMonth() + 1, instant.getDate());
}

/** `DD/MM/YYYY`, as the Transact forms expect. */
export function ukDate(date: IsoDate): string {
  return date.split('-').reverse().join('/');
}

export function addDays(date: IsoDate, days: number): IsoDate {
  const [y, m, d] = date.split('-').map(Number);
  return isoDate(y, m, d + days);
}

export const maxDate = (a: IsoDate, b: IsoDate): IsoDate => (a > b ? a : b);
export const minDate = (a: IsoDate, b: IsoDate): IsoDate => (a < b ? a : b);

export type Period = { readonly start: IsoDate; readonly end: IsoDate };

export type TaxYear = Period & {
  /** Such as `TY2025-26`. */
  readonly label: string;
  /** False when the year runs past `to` and was cut short at it. */
  readonly complete: boolean;
};

/** UK tax years (6 April to 5 April) overlapping `from`..`to`, the last one cut short at `to`. */
export function taxYears(from: IsoDate, to: IsoDate): TaxYear[] {
  const years: TaxYear[] = [];
  const fromYear = Number(from.slice(0, 4));
  const firstStartYear = from >= isoDate(fromYear, 4, 6) ? fromYear : fromYear - 1;
  for (let y = firstStartYear; isoDate(y, 4, 6) <= to; y++) {
    const end = isoDate(y + 1, 4, 5);
    years.push({
      start: isoDate(y, 4, 6),
      end: minDate(end, to),
      label: `TY${y}-${String(y + 1).slice(2)}`,
      complete: end <= to,
    });
  }
  return years;
}

declare const monthBrand: unique symbol;
/** A calendar month, 1 (January) to 12 (December). */
export type Month = number & { readonly [monthBrand]: true };

export function parseMonth(text: string, what: string): Month {
  if (!/^(?:[1-9]|1[0-2])$/.test(text))
    throw new Error(`${what} must be a month from 1 to 12, got ${JSON.stringify(text)}`);
  return Number(text) as Month; // validated above
}

/**
 * Dates worth a valuation in [from, to): each 5 April (UK tax year end) and, when given, the last day
 * of `yearEndMonth` (1–12, such as a company's financial year end); then `to` itself.
 */
export function valuationDates(from: IsoDate, to: IsoDate, yearEndMonth: Month | null): IsoDate[] {
  const dates = new Set<IsoDate>();
  for (let y = Number(from.slice(0, 4)); y <= Number(to.slice(0, 4)); y++) {
    // Day 0 of the next month is the month's last day; for December that rolls into 31 December.
    const yearEnd = yearEndMonth === null ? [] : [isoDate(y, yearEndMonth + 1, 0)];
    for (const date of [...yearEnd, isoDate(y, 4, 5)]) {
      if (date >= from && date < to) dates.add(date);
    }
  }
  dates.add(to);
  return [...dates].sort();
}

/**
 * Back-to-back periods of at most a year, counted forward from `from`, the last one cut short at `to`.
 * Counting from `from` keeps each finished period's dates the same from one run to the next.
 */
export function yearWindows(from: IsoDate, to: IsoDate): Period[] {
  const windows: Period[] = [];
  const [y, m, d] = from.split('-').map(Number);
  for (let n = 0; ; n++) {
    const start = isoDate(y + n, m, d);
    if (start > to) return windows;
    windows.push({ start, end: minDate(addDays(isoDate(y + n + 1, m, d), -1), to) });
  }
}

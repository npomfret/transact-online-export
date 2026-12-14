// Reads Transact's Portfolio Valuation CSV: each account's cash and the units of each holding.
import BigNumber from 'bignumber.js';
import { accountName, cellReader, DECIMAL, ISIN, parseCsv } from './listing.js';

export const VALUATION_COLUMNS = [
  'Portfolio Number',
  'Investor Name',
  'Adviser Name',
  'Wrapper Ref',
  'Wrapper Name',
  'Account Name',
  'Pension Status',
  'Investment Name',
  'ISIN',
  'Units',
  'Price',
  'Value',
  'Template Name',
  'Investment Manager',
  'Fee Payment Information',
  'Est Withdrawal Bond',
] as const;

/**
 * Today's valuation also carries the gain columns; dated ones don't. Both layouts are accepted.
 * Transact sometimes marks the gain columns with a trailing "~", which is dropped before comparing.
 */
const VALUATION_COLUMNS_WITH_GAINS = [
  ...VALUATION_COLUMNS.slice(0, 9),
  'Original Cost',
  ...VALUATION_COLUMNS.slice(9, 12),
  'Gain/Loss',
  ...VALUATION_COLUMNS.slice(12),
] as const;
const GAIN_COLUMN = /^(Original Cost|Gain\/Loss)~$/;

export type ValuationLine =
  | { readonly kind: 'cash'; readonly wrapperRef: string; readonly account: string; readonly value: BigNumber }
  | {
      readonly kind: 'holding';
      readonly wrapperRef: string;
      readonly account: string;
      readonly investment: string;
      readonly isin: string;
      readonly units: BigNumber;
    };

export type Valuation = { readonly investor: string; readonly lines: readonly ValuationLine[] };

export function parseValuation(csvText: string, source: string): Valuation {
  const fail = (line: number, problem: string): never => {
    throw new Error(`${source} line ${line}: ${problem}`);
  };
  const records = parseCsv(csvText, source);
  const [header, ...rows] = records;
  const names = header?.map((name) => name.replace(GAIN_COLUMN, '$1'));
  const columns = [VALUATION_COLUMNS, VALUATION_COLUMNS_WITH_GAINS].find((c) => c.join('|') === names?.join('|'));
  if (columns === undefined)
    return fail(1, `columns are not one of the two known layouts: ${header?.join(', ') ?? 'none'}`);
  if (rows.length === 0) return fail(2, 'no lines');
  const investors = new Set<string>();
  const lines = rows.map((cells, index): ValuationLine => {
    const line = index + 2;
    const cell = cellReader<(typeof VALUATION_COLUMNS_WITH_GAINS)[number]>(columns, cells);
    const decimal = (column: 'Units' | 'Price' | 'Value'): BigNumber =>
      DECIMAL.test(cell(column))
        ? new BigNumber(cell(column))
        : fail(line, `${column} "${cell(column)}" is not a number`);
    for (const column of ['Investor Name', 'Wrapper Ref', 'Wrapper Name', 'Investment Name'] as const) {
      if (cell(column) === '') fail(line, `${column} is empty`);
    }
    investors.add(cell('Investor Name'));
    const base = { wrapperRef: cell('Wrapper Ref'), account: accountName(cell('Account Name'), cell('Wrapper Name')) };
    if (cell('Investment Name') === 'Cash') {
      if (cell('Units') !== '') fail(line, 'cash line has units');
      return { kind: 'cash', ...base, value: decimal('Value') };
    }
    if (!ISIN.test(cell('ISIN'))) fail(line, `ISIN "${cell('ISIN')}" is not an ISIN`);
    decimal('Price');
    decimal('Value');
    return {
      kind: 'holding',
      ...base,
      investment: cell('Investment Name'),
      isin: cell('ISIN'),
      units: decimal('Units'),
    };
  });
  if (investors.size !== 1) return fail(2, `expected one investor, found ${investors.size}`);
  return { investor: [...investors][0], lines };
}

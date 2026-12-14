// Reads Transact's Transaction Listing CSV into validated transactions. Anything it doesn't
// recognise (a column, a transaction type, a sign, a number format) is rejected, never guessed.
import BigNumber from 'bignumber.js';
import { parse } from 'csv-parse/sync';
import { type IsoDate, parseIsoDate } from '../export/dates.js';

export const LISTING_COLUMNS = [
  'Portfolio Number',
  'Wrapper Name',
  'Account Name',
  'Wrapper Ref',
  'Investment Name',
  'ISIN',
  'Transaction Date',
  'Transaction Name',
  'Transaction Details',
  'Bank Details',
  'Receipts',
  'Payments',
  'Units',
  'Price',
  'Value',
  'Total Consideration',
] as const;

/** Cash movements, by whether money comes in or goes out. */
const CASH_IN = ['Deposit', 'Cash Transfer In', 'Sale', 'Interest', 'Investment Income'] as const;
const CASH_OUT = [
  'Cash Transfer Out',
  'Purchase',
  'Brokerage',
  'Stamp Duty',
  'PTM Levy',
  'Portfolio Establishment Fee',
  'Annual Charge - Transact',
  'Annual Payment - Adviser',
  'Annual Payment - Investment Manager',
  'Wrapper Administration Charge',
] as const;
/** An account's opening balance, carried in the Value column with no receipt or payment. */
const BROUGHT_FORWARD = 'Brought Forward Balance';
/** Cash rows that settle a trade; their Transaction Details name the investment traded. */
export const TRADE_CASH = ['Purchase', 'Sale', 'Brokerage', 'Stamp Duty', 'PTM Levy'] as const;
/**
 * Income that stays inside the fund: accumulation units' notional distributions and ETFs' excess
 * reportable income. They are taxable but move neither cash nor units.
 */
const NOTIONAL = ['Notional Distribution', 'Excess Income Distribution'] as const;

export type CashName = (typeof CASH_IN)[number] | (typeof CASH_OUT)[number] | typeof BROUGHT_FORWARD;

export type Account = { readonly wrapperRef: string; readonly name: string; readonly wrapperName: string };

export type CashMovement = {
  readonly kind: 'cash';
  readonly line: number;
  readonly account: Account;
  readonly date: IsoDate;
  readonly name: CashName;
  /** What the movement relates to, such as the investment traded or the other account; may be empty. */
  readonly details: string;
  /** Positive in, negative out. */
  readonly amount: BigNumber;
};

export type Trade = {
  readonly kind: 'trade';
  readonly line: number;
  readonly account: Account;
  readonly date: IsoDate;
  readonly investment: string;
  /** Empty for holdings without one, such as US shares. */
  readonly isin: string;
  readonly name: 'Purchase' | 'Sale';
  /** Positive bought, negative sold. */
  readonly units: BigNumber;
  /** Cash the trade cost (positive) or raised (negative), dealing costs included. */
  readonly totalConsideration: BigNumber;
};

export type NotionalIncome = {
  readonly kind: 'notional';
  readonly line: number;
  readonly account: Account;
  readonly date: IsoDate;
  readonly investment: string;
  readonly isin: string;
  readonly name: (typeof NOTIONAL)[number];
  readonly value: BigNumber;
};

export type Transaction = CashMovement | Trade | NotionalIncome;

export const DECIMAL = /^-?\d+(\.\d+)?$/;
/** Empty, or two letters, nine letters or digits, and a check digit. */
export const ISIN = /^([A-Z]{2}[A-Z0-9]{9}\d)?$/;

export class ListingError extends Error {
  constructor(line: number, problem: string) {
    super(`line ${line}: ${problem}`);
    this.name = 'ListingError';
  }
}

/** Parses CSV text, naming the file in any error. */
export function parseCsv(csvText: string, source: string): string[][] {
  try {
    return parse(csvText, { bom: true, relax_column_count: false });
  } catch (error) {
    throw new Error(`${source} is not valid CSV`, { cause: error });
  }
}

const includes = <T extends string>(list: readonly T[], value: string): value is T =>
  (list as readonly string[]).includes(value);

/** Wrappers that hold a single account (a pension, say) leave Account Name empty: use the wrapper's name. */
export const accountName = (account: string, wrapper: string): string => (account === '' ? wrapper : account);

export function parseUkDate(text: string, line: number): IsoDate {
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(text);
  if (match === null) throw new ListingError(line, `date "${text}" is not DD/MM/YYYY`);
  try {
    return parseIsoDate(`${match[3]}-${match[2]}-${match[1]}`, 'Transaction Date');
  } catch (error) {
    throw new ListingError(
      line,
      `date "${text}" does not exist: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function parseTransactionListing(csvText: string, source: string): Transaction[] {
  try {
    return parseRows(parseCsv(csvText, source));
  } catch (error) {
    throw new Error(`${source}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

function parseRows(records: string[][]): Transaction[] {
  const [header, ...rows] = records;
  if (header === undefined || header.join('|') !== LISTING_COLUMNS.join('|')) {
    throw new ListingError(
      1,
      `columns are not the expected ${LISTING_COLUMNS.length}: ${header?.join(', ') ?? 'none'}`,
    );
  }
  if (rows.length === 0) throw new ListingError(2, 'no transactions');
  return rows.map((cells, index) => parseRow(cellReader(LISTING_COLUMNS, cells), index + 2));
}

/** Reads a row's cells by column name; csv-parse has already checked every row has every column. */
export function cellReader<C extends string>(columns: readonly C[], cells: readonly string[]): (column: C) => string {
  return (column) => {
    const value = cells[columns.indexOf(column)];
    if (value === undefined) throw new Error(`row has no ${column} column`);
    return value;
  };
}

function parseRow(cell: (column: (typeof LISTING_COLUMNS)[number]) => string, line: number): Transaction {
  const decimal = (column: (typeof LISTING_COLUMNS)[number]): BigNumber => {
    const text = cell(column);
    if (!DECIMAL.test(text)) throw new ListingError(line, `${column} "${text}" is not a number`);
    return new BigNumber(text);
  };
  const blank = (...columns: (typeof LISTING_COLUMNS)[number][]): void => {
    for (const column of columns) {
      if (cell(column) !== '')
        throw new ListingError(line, `${column} should be empty for ${cell('Transaction Name')}, is "${cell(column)}"`);
    }
  };
  for (const column of ['Wrapper Name', 'Wrapper Ref', 'Investment Name', 'Transaction Name'] as const) {
    if (cell(column) === '') throw new ListingError(line, `${column} is empty`);
  }
  blank('Bank Details');
  const account: Account = {
    wrapperRef: cell('Wrapper Ref'),
    name: accountName(cell('Account Name'), cell('Wrapper Name')),
    wrapperName: cell('Wrapper Name'),
  };
  const date = parseUkDate(cell('Transaction Date'), line);
  const name = cell('Transaction Name');

  if (cell('Investment Name') === 'Cash') {
    if (name === BROUGHT_FORWARD) {
      blank('ISIN', 'Units', 'Price', 'Total Consideration', 'Receipts', 'Payments');
      return {
        kind: 'cash',
        line,
        account,
        date,
        name,
        details: cell('Transaction Details'),
        amount: decimal('Value'),
      };
    }
    blank('ISIN', 'Units', 'Price', 'Value', 'Total Consideration');
    const receipts = decimal('Receipts');
    const payments = decimal('Payments');
    if (includes(CASH_IN, name)) {
      if (!receipts.isPositive() || receipts.isZero() || !payments.isZero())
        throw new ListingError(line, `${name} should be a receipt only`);
      return { kind: 'cash', line, account, date, name, details: cell('Transaction Details'), amount: receipts };
    }
    if (includes(CASH_OUT, name)) {
      if (!payments.isNegative() || !receipts.isZero())
        throw new ListingError(line, `${name} should be a payment only`);
      return { kind: 'cash', line, account, date, name, details: cell('Transaction Details'), amount: payments };
    }
    throw new ListingError(line, `unknown cash transaction "${name}"`);
  }

  blank('Receipts', 'Payments', 'Transaction Details');
  const investment = cell('Investment Name');
  const isin = cell('ISIN');
  if (!ISIN.test(isin)) throw new ListingError(line, `ISIN "${isin}" is not an ISIN`);
  if (name === 'Purchase' || name === 'Sale') {
    decimal('Price');
    decimal('Value');
    const units = decimal('Units');
    const totalConsideration = decimal('Total Consideration');
    const direction = name === 'Purchase' ? 1 : -1;
    if (units.isZero() || units.isNegative() !== direction < 0 || totalConsideration.isNegative() !== direction < 0) {
      throw new ListingError(
        line,
        `${name} has units ${units.toFixed()} and consideration ${totalConsideration.toFixed()} of the wrong sign`,
      );
    }
    return { kind: 'trade', line, account, date, investment, isin, name, units, totalConsideration };
  }
  if (includes(NOTIONAL, name)) {
    blank('Total Consideration');
    if (!decimal('Units').isZero() || !decimal('Price').isZero())
      throw new ListingError(line, `${name} should have no units or price`);
    return { kind: 'notional', line, account, date, investment, isin, name, value: decimal('Value') };
  }
  throw new ListingError(
    line,
    `unknown investment transaction "${name}" (in-specie transfers, conversions and mergers need adding when they first appear)`,
  );
}

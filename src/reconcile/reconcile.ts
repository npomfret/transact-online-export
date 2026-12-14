// Rebuilds every account from zero out of the Transaction Listing and checks it three ways:
// each trade against the cash that settled it, each transfer against its other side, and the
// cash and units at each Portfolio Valuation date. Accounts are matched by Wrapper Ref, which
// is unique per account; names are only for reporting.
import BigNumber from 'bignumber.js';
import type { IsoDate } from '../export/dates.js';
import { type Account, type CashMovement, TRADE_CASH, type Trade, type Transaction } from './listing.js';
import type { Valuation } from './valuation.js';

export type Mismatch = {
  readonly check: 'trade-cash' | 'transfer' | 'valuation-cash' | 'valuation-units' | 'account' | 'investment';
  readonly account: string;
  readonly investment?: string;
  readonly date: IsoDate;
  readonly expected: string;
  readonly actual: string;
  readonly detail: string;
};

export type Checked = { readonly check: Mismatch['check']; readonly account: string; readonly date: IsoDate };

export type DatedValuation = { readonly date: IsoDate; readonly valuation: Valuation };

export type ReconcileResult = {
  readonly mismatches: readonly Mismatch[];
  readonly checked: readonly Checked[];
  /** Each account's cash and non-zero holdings after the last transaction. */
  readonly closing: ReadonlyArray<{
    readonly account: string;
    readonly cash: string;
    readonly holdings: Readonly<Record<string, string>>;
  }>;
};

const ZERO = new BigNumber(0);
const sum = (values: readonly BigNumber[]): BigNumber => values.reduce((a, b) => a.plus(b), ZERO);
const add = (map: Map<string, BigNumber>, key: string, value: BigNumber): void => {
  map.set(key, (map.get(key) ?? ZERO).plus(value));
};

export function reconcile(
  transactions: readonly Transaction[],
  valuations: readonly DatedValuation[],
): ReconcileResult {
  const mismatches: Mismatch[] = [];
  const checked: Checked[] = [];
  const accounts = accountsOf(transactions, mismatches);
  const nameOf = (wrapperRef: string): string => accounts.get(wrapperRef)?.name ?? `unknown wrapper ${wrapperRef}`;
  checkIsins(transactions, valuations, mismatches);

  // 1. Each trade's total consideration equals the cash rows that settled it: the same account,
  //    date and investment (in Transaction Details), of the trade-settling kinds. Every such cash
  //    row joins a group, so cash with no trade, or with empty details, is reported too.
  type TradeGroup = { wrapperRef: string; date: IsoDate; investment: string; trades: Trade[]; cash: CashMovement[] };
  const groups = new Map<string, TradeGroup>();
  const group = (wrapperRef: string, date: IsoDate, investment: string): TradeGroup => {
    const key = JSON.stringify([wrapperRef, date, investment]);
    const existing = groups.get(key);
    if (existing !== undefined) return existing;
    const created: TradeGroup = { wrapperRef, date, investment, trades: [], cash: [] };
    groups.set(key, created);
    return created;
  };
  for (const t of transactions) {
    if (t.kind === 'trade') group(t.account.wrapperRef, t.date, t.investment).trades.push(t);
    if (t.kind === 'cash' && (TRADE_CASH as readonly string[]).includes(t.name)) {
      group(t.account.wrapperRef, t.date, t.details).cash.push(t);
    }
  }
  for (const { wrapperRef, date, investment, trades, cash } of groups.values()) {
    const consideration = sum(trades.map((t) => t.totalConsideration));
    const settled = sum(cash.map((c) => c.amount));
    const account = nameOf(wrapperRef);
    if (trades.length === 0 || !consideration.plus(settled).isZero()) {
      mismatches.push({
        check: 'trade-cash',
        account,
        investment,
        date,
        expected: consideration.negated().toFixed(),
        actual: settled.toFixed(),
        detail: `${trades.length === 0 ? 'trade cash with no trade' : 'cash settling the trades'} (lines ${[...trades, ...cash].map((t) => t.line).join(', ')})`,
      });
    }
    checked.push({ check: 'trade-cash', account, date });
  }

  // 2. Each transfer out is matched by a transfer in of the same amount, on the same day, in the
  //    account its details name ("<wrapper> - <account>"), and the other way round.
  const label = (a: Account) => `${a.wrapperName} - ${a.name}`;
  const transfers = transactions.filter(
    (t): t is CashMovement => t.kind === 'cash' && (t.name === 'Cash Transfer Out' || t.name === 'Cash Transfer In'),
  );
  const unmatched = new Set(transfers);
  for (const out of transfers.filter((t) => t.name === 'Cash Transfer Out')) {
    const match = [...unmatched].find(
      (t) =>
        t.name === 'Cash Transfer In' &&
        t.date === out.date &&
        t.amount.plus(out.amount).isZero() &&
        label(t.account) === out.details &&
        t.details === label(out.account),
    );
    if (match !== undefined) {
      unmatched.delete(out);
      unmatched.delete(match);
    }
    checked.push({ check: 'transfer', account: out.account.name, date: out.date });
  }
  for (const t of unmatched) {
    mismatches.push({
      check: 'transfer',
      account: t.account.name,
      date: t.date,
      expected: `a matching ${t.name === 'Cash Transfer Out' ? 'transfer in' : 'transfer out'} of ${t.amount.negated().toFixed()}`,
      actual: 'none',
      detail: `line ${t.line}: ${t.name} "${t.details}"`,
    });
  }

  // 3. At each valuation date, cash and units rebuilt from zero equal the valuation's. A
  //    transaction counts from its Transaction Date (trade date) onwards, that date included.
  for (const { date, valuation } of valuations) {
    const upTo = transactions.filter((t) => t.date <= date);
    for (const line of valuation.lines) {
      const known = accounts.get(line.wrapperRef);
      if (known === undefined || known.name !== line.account) {
        mismatches.push({
          check: 'account',
          account: line.account,
          date,
          expected: known === undefined ? 'an account with transactions' : `account "${known.name}"`,
          actual: known === undefined ? 'none' : `"${line.account}"`,
          detail: 'the valuation names an account the listing does not have under that wrapper',
        });
      }
    }
    for (const [wrapperRef, { name: account }] of accounts) {
      const ledgerCash = sum(
        upTo
          .filter((t): t is CashMovement => t.kind === 'cash' && t.account.wrapperRef === wrapperRef)
          .map((t) => t.amount),
      );
      const cashLines = valuation.lines.filter((l) => l.kind === 'cash' && l.wrapperRef === wrapperRef);
      const valuedCash = sum(cashLines.map((l) => (l.kind === 'cash' ? l.value : ZERO)));
      if (!ledgerCash.eq(valuedCash)) {
        mismatches.push({
          check: 'valuation-cash',
          account,
          date,
          expected: valuedCash.toFixed(),
          actual: ledgerCash.toFixed(),
          detail: `difference ${ledgerCash.minus(valuedCash).toFixed()}${cashLines.length === 0 ? '; the valuation has no cash line' : ''}`,
        });
      }
      checked.push({ check: 'valuation-cash', account, date });

      const ledgerUnits = holdings(upTo, wrapperRef);
      const valuedUnits = new Map<string, BigNumber>();
      for (const l of valuation.lines) {
        if (l.kind === 'holding' && l.wrapperRef === wrapperRef) add(valuedUnits, l.investment, l.units);
      }
      for (const investment of new Set([...ledgerUnits.keys(), ...valuedUnits.keys()])) {
        const ours = ledgerUnits.get(investment) ?? ZERO;
        const theirs = valuedUnits.get(investment) ?? ZERO;
        if (!ours.eq(theirs)) {
          mismatches.push({
            check: 'valuation-units',
            account,
            investment,
            date,
            expected: theirs.toFixed(),
            actual: ours.toFixed(),
            detail: `difference ${ours.minus(theirs).toFixed()} units`,
          });
        }
        checked.push({ check: 'valuation-units', account, date });
      }
    }
  }

  const closing = [...accounts].map(([wrapperRef, { name }]) => ({
    account: name,
    cash: sum(
      transactions
        .filter((t): t is CashMovement => t.kind === 'cash' && t.account.wrapperRef === wrapperRef)
        .map((t) => t.amount),
    ).toFixed(),
    holdings: Object.fromEntries([...holdings(transactions, wrapperRef)].map(([i, u]) => [i, u.toFixed()])),
  }));
  return { mismatches, checked, closing };
}

/** Units held per investment in one account, leaving out those back to zero. */
function holdings(transactions: readonly Transaction[], wrapperRef: string): Map<string, BigNumber> {
  const units = new Map<string, BigNumber>();
  for (const t of transactions) {
    if (t.kind === 'trade' && t.account.wrapperRef === wrapperRef) add(units, t.investment, t.units);
  }
  return new Map([...units].filter(([, u]) => !u.isZero()));
}

/** Accounts by Wrapper Ref. Each ref keeps one name throughout, and no two refs share a name. */
function accountsOf(transactions: readonly Transaction[], mismatches: Mismatch[]): Map<string, Account> {
  const accounts = new Map<string, Account>();
  for (const { account, date, line } of transactions) {
    const known = accounts.get(account.wrapperRef);
    const sameName = [...accounts.values()].find((a) => a.name === account.name && a.wrapperRef !== account.wrapperRef);
    if (known === undefined && sameName === undefined) accounts.set(account.wrapperRef, account);
    else if (sameName !== undefined || known?.name !== account.name || known.wrapperName !== account.wrapperName) {
      mismatches.push({
        check: 'account',
        account: account.name,
        date,
        expected: 'one name per wrapper and one wrapper per name',
        actual:
          sameName !== undefined ? 'the name under a second wrapper' : `"${account.wrapperName} - ${account.name}"`,
        detail: `line ${line}`,
      });
    }
  }
  return accounts;
}

/** An investment name must not carry two different ISINs, which would merge two holdings. */
function checkIsins(
  transactions: readonly Transaction[],
  valuations: readonly DatedValuation[],
  mismatches: Mismatch[],
): void {
  const seen = new Map<string, { isin: string; date: IsoDate; account: string }>();
  const note = (investment: string, isin: string, date: IsoDate, account: string): void => {
    if (isin === '') return; // some holdings (e.g. US shares) have no ISIN
    const first = seen.get(investment);
    if (first === undefined) seen.set(investment, { isin, date, account });
    else if (first.isin !== isin) {
      mismatches.push({
        check: 'investment',
        account,
        investment,
        date,
        expected: first.isin,
        actual: isin,
        detail: `two ISINs for one investment name (first seen ${first.date})`,
      });
    }
  };
  for (const t of transactions) if (t.kind !== 'cash') note(t.investment, t.isin, t.date, t.account.name);
  for (const { date, valuation } of valuations) {
    for (const l of valuation.lines) if (l.kind === 'holding') note(l.investment, l.isin, date, l.account);
  }
}

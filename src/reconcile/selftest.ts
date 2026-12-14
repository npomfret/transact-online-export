// Offline checks of the Transact parser and reconciler, run with `npm run reconcile -- --selftest`.
// Each one shows a case the code must reject as well as one it must accept.
import { deepStrictEqual, strictEqual, throws } from 'node:assert/strict';
import { parseIsoDate } from '../export/dates.js';
import { selectFiles } from './folder.js';
import { LISTING_COLUMNS, parseTransactionListing as parseListingFile } from './listing.js';
import { reconcile } from './reconcile.js';
import { parseValuation, VALUATION_COLUMNS } from './valuation.js';

const parseTransactionListing = (text: string) => parseListingFile(text, 'selftest');

const csv = (columns: readonly string[], rows: readonly (readonly string[])[]): string =>
  [columns, ...rows].map((r) => r.map((c) => `"${c}"`).join(',')).join('\n');

const A = ['P', 'General Investment Account', 'Advisory', 'W1'];
const B = ['P', 'General Investment Account', 'Shares', 'W2'];
const cash = (acct: string[], date: string, name: string, details: string, receipts: string, payments: string) => [
  ...acct,
  'Cash',
  '',
  date,
  name,
  details,
  '',
  receipts,
  payments,
  '',
  '',
  '',
  '',
];
const fund = (
  acct: string[],
  investment: string,
  date: string,
  name: string,
  units: string,
  value: string,
  total: string,
) => [...acct, investment, 'GB0000000001', date, name, '', '', '', '', units, '1', value, total];

const LISTING = csv(LISTING_COLUMNS, [
  cash(A, '13/03/2023', 'Deposit', '', '1000', '0'),
  cash(A, '14/03/2023', 'Purchase', 'Fund X', '0', '-600'),
  cash(A, '14/03/2023', 'Brokerage', 'Fund X', '0', '-3.75'),
  fund(A, 'Fund X', '14/03/2023', 'Purchase', '600', '600', '603.75'),
  fund(A, 'Fund X', '29/09/2023', 'Notional Distribution', '0', '12.5', '').map((c, i) => (i === 13 ? '0' : c)),
  cash(A, '15/03/2023', 'Cash Transfer Out', 'General Investment Account - Shares', '0', '-100'),
  cash(B, '15/03/2023', 'Cash Transfer In', 'General Investment Account - Advisory', '100', '0'),
]);

const valuation = (advisoryCash: string, fundUnits: string, sharesCash: string) =>
  parseValuation(
    csv(VALUATION_COLUMNS, [
      [
        'P',
        'Me',
        'Adv',
        'W1',
        'General Investment Account',
        'Advisory',
        '',
        'Cash',
        '',
        '',
        '',
        advisoryCash,
        '',
        '',
        '',
        '',
      ],
      [
        'P',
        'Me',
        'Adv',
        'W1',
        'General Investment Account',
        'Advisory',
        '',
        'Fund X',
        'GB0000000001',
        fundUnits,
        '1',
        fundUnits,
        '',
        '',
        '',
        '',
      ],
      [
        'P',
        'Me',
        'Adv',
        'W2',
        'General Investment Account',
        'Shares',
        '',
        'Cash',
        '',
        '',
        '',
        sharesCash,
        '',
        '',
        '',
        '',
      ],
    ]),
    'selftest',
  );

const d = (text: string) => parseIsoDate(text, 'selftest');

const checks: ReadonlyArray<readonly [string, () => void]> = [
  [
    'a consistent listing reconciles with no mismatches',
    () => {
      const result = reconcile(parseTransactionListing(LISTING), [
        { date: d('2023-12-31'), valuation: valuation('296.25', '600', '100') },
      ]);
      deepStrictEqual(result.mismatches, []);
      deepStrictEqual(
        result.closing.find((c) => c.account === 'Advisory'),
        { account: 'Advisory', cash: '296.25', holdings: { 'Fund X': '600' } },
      );
    },
  ],
  [
    'cash and unit differences against a valuation are reported',
    () => {
      const result = reconcile(parseTransactionListing(LISTING), [
        { date: d('2023-12-31'), valuation: valuation('300', '599', '100') },
      ]);
      deepStrictEqual(
        result.mismatches.map((m) => [m.check, m.account, m.expected, m.actual]),
        [
          ['valuation-cash', 'Advisory', '300', '296.25'],
          ['valuation-units', 'Advisory', '599', '600'],
        ],
      );
    },
  ],
  [
    'transactions after a valuation date are left out of that valuation',
    () => {
      const result = reconcile(parseTransactionListing(LISTING), [
        { date: d('2023-03-13'), valuation: valuation('1000', '0', '0') },
      ]);
      deepStrictEqual(result.mismatches, []);
    },
  ],
  [
    'a trade without matching settlement cash is reported',
    () => {
      const listing = LISTING.replace('"-3.75"', '"-3.70"');
      const result = reconcile(parseTransactionListing(listing), []);
      deepStrictEqual(
        result.mismatches.map((m) => [m.check, m.investment, m.expected, m.actual]),
        [['trade-cash', 'Fund X', '-603.75', '-603.7']],
      );
    },
  ],
  [
    'a transfer without its other side is reported',
    () => {
      const listing = LISTING.split('\n')
        .filter((l) => !l.includes('Cash Transfer In'))
        .join('\n');
      const result = reconcile(parseTransactionListing(listing), []);
      deepStrictEqual(
        result.mismatches.map((m) => m.check),
        ['transfer'],
      );
    },
  ],
  [
    'the parser rejects unknown columns, types, signs, numbers and dates',
    () => {
      throws(() => parseTransactionListing(LISTING.replace('"Bank Details"', '"Bank"')), /columns/);
      throws(() => parseTransactionListing(LISTING.replace('"Deposit"', '"Gift"')), /unknown cash transaction/);
      throws(
        () =>
          parseTransactionListing(
            LISTING.replace('"Brokerage","Fund X","","0","-3.75"', '"Brokerage","Fund X","","3.75","0"'),
          ),
        /payment only/,
      );
      throws(
        () => parseTransactionListing(LISTING.replace('"Notional Distribution"', '"Conversion"')),
        /unknown investment transaction/,
      );
      throws(() => parseTransactionListing(LISTING.replace('"1000"', '"1,000"')), /not a number/);
      throws(() => parseTransactionListing(LISTING.replace('"13/03/2023"', '"31/02/2023"')), /does not exist/);
      throws(() => parseTransactionListing(LISTING.replace('"603.75"', '"-603.75"')), /wrong sign/);
    },
  ],
  [
    'the valuation parser rejects other layouts and mixed investors',
    () => {
      strictEqual(valuation('1', '2', '3').investor, 'Me');
      throws(() => parseValuation(csv(['Investment Name'], [['Cash']]), 'v'), /columns/);
      const withGains = [
        ...VALUATION_COLUMNS.slice(0, 9),
        'Original Cost~',
        ...VALUATION_COLUMNS.slice(9, 12),
        'Gain/Loss~',
        ...VALUATION_COLUMNS.slice(12),
      ];
      strictEqual(
        parseValuation(
          csv(withGains, [
            [
              'P',
              'Me',
              'Adv',
              'W1',
              'G',
              'Advisory',
              '',
              'Fund X',
              'GB0000000001',
              '5',
              '2',
              '1',
              '2',
              '-3',
              '',
              '',
              '',
              '',
            ],
          ]),
          'v',
        ).lines[0].kind,
        'holding',
      );
      throws(
        () =>
          parseValuation(
            csv(VALUATION_COLUMNS, [
              ['P', 'Me', 'Adv', 'W1', 'G', 'Advisory', '', 'Cash', '', '', '', '1', '', '', '', ''],
              ['P', 'You', 'Adv', 'W1', 'G', 'Advisory', '', 'Cash', '', '', '', '1', '', '', '', ''],
            ]),
            'v',
          ),
        /one investor/,
      );
    },
  ],
  [
    'trade cash without a trade, or with empty details, is reported',
    () => {
      const orphan = LISTING.replace('"Brokerage","Fund X"', '"Brokerage","Fund Y"');
      deepStrictEqual(
        reconcile(parseTransactionListing(orphan), []).mismatches.map((m) => [m.check, m.investment]),
        [
          ['trade-cash', 'Fund X'],
          ['trade-cash', 'Fund Y'],
        ],
      );
      const empty = LISTING.replace('"Brokerage","Fund X"', '"Brokerage",""');
      strictEqual(
        reconcile(parseTransactionListing(empty), []).mismatches.some((m) => m.investment === ''),
        true,
      );
    },
  ],
  [
    'accounts: a valuation account without transactions, and one name under two wrappers, are reported',
    () => {
      const v = valuation('296.25', '600', '100');
      const extra = {
        ...v,
        lines: [
          ...v.lines,
          {
            kind: 'cash' as const,
            wrapperRef: 'W9',
            account: 'Other',
            value: v.lines[0].kind === 'cash' ? v.lines[0].value : v.lines[0].units,
          },
        ],
      };
      strictEqual(
        reconcile(parseTransactionListing(LISTING), [{ date: d('2023-12-31'), valuation: extra }]).mismatches.some(
          (m) => m.check === 'account' && m.account === 'Other',
        ),
        true,
      );
      const twoWrappers = LISTING.replace('"Shares","W2"', '"Advisory","W2"').replace(
        /General Investment Account - Shares/g,
        'General Investment Account - Advisory',
      );
      strictEqual(
        reconcile(parseTransactionListing(twoWrappers), []).mismatches.some((m) => m.check === 'account'),
        true,
      );
    },
  ],
  [
    'single-account wrappers, brought-forward balances and excess income are read',
    () => {
      const listing = csv(LISTING_COLUMNS, [
        [
          'P',
          'Personal Pension',
          '',
          'W3',
          'Cash',
          '',
          '10/01/2023',
          'Brought Forward Balance',
          '',
          '',
          '',
          '',
          '',
          '',
          '50',
          '',
        ],
        [
          'P',
          'Personal Pension',
          '',
          'W3',
          'Cash',
          '',
          '01/04/2023',
          'Wrapper Administration Charge',
          '',
          '',
          '0',
          '-20',
          '',
          '',
          '',
          '',
        ],
        [
          'P',
          'Personal Pension',
          '',
          'W3',
          'ETF',
          'GB0000000003',
          '31/05/2023',
          'Excess Income Distribution',
          '',
          '',
          '',
          '',
          '0',
          '0',
          '7.5',
          '',
        ],
      ]);
      const result = reconcile(parseTransactionListing(listing), []);
      deepStrictEqual(result.closing, [{ account: 'Personal Pension', cash: '30', holdings: {} }]);
      throws(() => parseTransactionListing(listing.replace('"50"', '"5O"')), /not a number/);
    },
  ],
  [
    'an investment name with two ISINs is reported, and malformed ISINs, prices and values are rejected',
    () => {
      const second = LISTING.replace(
        /("Fund X","GB0000000001","29\/09\/2023")/,
        '"Fund X","GB0000000002","29/09/2023"',
      );
      strictEqual(
        reconcile(parseTransactionListing(second), []).mismatches.some((m) => m.check === 'investment'),
        true,
      );
      throws(
        () => parseTransactionListing(LISTING.replace('"GB0000000001","14/03/2023"', '"gb1","14/03/2023"')),
        /not an ISIN/,
      );
      throws(
        () => parseTransactionListing(LISTING.replace('"600","1","600","603.75"', '"600","","600","603.75"')),
        /Price/,
      );
    },
  ],
  [
    'file selection rejects stray CSVs, ties and a missing closing valuation',
    () => {
      const listing = [
        'X_TransactionListing_2024-08-21_to_2026-12-14.csv',
        'X_TransactionListing_2024-08-21_to_2026-12-14.pdf',
      ];
      const vals = [
        'X_PortfolioValuation_2026-04-05.csv',
        'X_PortfolioValuation_2026-12-14.csv.zip',
        'X_PortfolioValuation_2027-01-01.csv',
        'manual.pdf',
      ];
      const picked = selectFiles(listing, vals);
      deepStrictEqual(
        picked.valuations.map((v) => [v.date, v.zipped]),
        [
          ['2026-04-05', false],
          ['2026-12-14', true],
        ],
      );
      deepStrictEqual(picked.later, ['X_PortfolioValuation_2027-01-01.csv']);
      throws(() => selectFiles(listing, [...vals, 'X_PortfolioValuation_2026_12_14.csv']), /not named/);
      throws(() => selectFiles([...listing, 'Y_TransactionListing_2024-01-01_to_2026-12-14.csv'], vals), /end on/);
      throws(
        () => selectFiles(listing, ['X_PortfolioValuation_2026-04-05.csv']),
        /no Portfolio Valuation CSV for 2026-12-14/,
      );
      throws(() => selectFiles(listing, [...vals, 'X_PortfolioValuation_2026-12-14.csv']), /two Portfolio Valuation/);
    },
  ],
];

export async function runSelftest(): Promise<ReadonlyArray<{ name: string; error: unknown }>> {
  const failures: { name: string; error: unknown }[] = [];
  for (const [name, check] of checks) {
    try {
      await Promise.resolve(check());
    } catch (error) {
      failures.push({ name, error });
    }
  }
  return failures;
}

export const SELFTEST_COUNT = checks.length;

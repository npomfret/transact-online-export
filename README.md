# transact-online-export

Download every report from your [Transact Online](https://www.transact-online.co.uk/) account, as PDF, CSV and
XLSX, and check that the transactions add up from zero.

Transact's official API is open only to registered software providers, with an adviser firm's approval. This tool
instead uses your own logged-in browser session to fill in Transact Online's report forms, the same ones you'd use by
hand, and saves what they produce.

> **Unofficial.** Not affiliated with or endorsed by Transact or IntegraFin. It only reads and downloads reports for
> the account you're logged in as, about one request a second. Check that your use fits Transact's terms. If
> Transact changes its pages, the tool stops with an error rather than guessing.

## Requirements

Node.js 22 or later, Chrome (or another browser with DevTools), and `unzip`.

```
npm install
npm run selftest
```

## Export

1. Log in to Transact Online.
2. DevTools → Network → select **Doc**, reload, right-click the page row → **Copy → Copy as cURL**. The text must
   contain `-b '…'`: background requests such as `/menu/get-menu` carry no cookies.
3. Within 15 minutes, while the session is still live:

   ```
   mkdir -p private ~/transact-reports
   pbpaste > private/transact-curl.txt
   npm run export -- --curl-file private/transact-curl.txt --out-dir ~/transact-reports \
     --investor "Example Holdings Ltd" --from 2024-01-15
   ```

`--investor` is the account name exactly as Transact shows it, and `--from` the date the accounts opened. A company
can add `--year-end-month` for valuations at its financial year end. `npm run export -- --help` lists every option.

It takes about 4 minutes and prints only the path of its log. Each report gets a subfolder of `--out-dir`, with files
named `<Account>_<Report>_<period>.<ext>`.

| Report                                                | Periods                                               |
| ----------------------------------------------------- | ----------------------------------------------------- |
| Portfolio Valuation                                   | Each 5 April (and year end) since `--from`, and today |
| Transaction Listing, Cash Summary, Investment Summary | `--from` to today                                     |
| Taxable Investment Income, Capital Gains (realised)   | Each tax year                                         |
| Capital Gains (unrealised), Regular Transactions      | Today                                                 |
| Costs & Charges                                       | 12 months to each 5 April, and to today               |
| Authorisation Requests                                | Yearly from `--from` (the form allows a year at most) |

Not exported:

- Recent Transactions: over long ranges Transact sends it to the online Pickup Page, and the Transaction Listing has
  the same transactions.
- Historical Unit Holding: it needs an uploaded spreadsheet.
- ISA subscription and pension contribution reports.

Transact keeps some reports only about three years back, so run the export at least yearly. Reruns skip periods that
ended more than 31 days ago and were already exported.

### Safety

- The cookies are your login. They are sent only to `https://user.transact-online.co.uk`, never written to the log,
  and expire after 15 minutes idle. Keep the cURL file in the gitignored `private/` folder.
- An output folder belongs to one account. Its `.transact-export.json` records which, and a run with another login
  stops before writing anything. `.transact-export.lock` keeps two runs out of one folder; delete it after a crash.
- The export stops if the login holds an account that isn't open, as it has only been checked against open accounts.

## Reconcile

```
npm run reconcile -- --folder ~/transact-reports
```

It rebuilds every account from zero out of the newest Transaction Listing CSV, then checks:

- each trade's total consideration against the cash that settled it (price, brokerage, stamp duty, PTM levy);
- each cash transfer between accounts against its other side;
- cash and units per holding against every Portfolio Valuation up to the listing's end, which must include one on its
  last day.

Mismatches are logged with the account, investment, date and difference, and the exit status is 1. Notional and
excess income distributions, which stay inside accumulation funds and ETFs, move neither cash nor units. Any
transaction type, column or number format it doesn't know stops the run. In-specie transfers, fund conversions and
mergers aren't supported yet: add them when they first appear.

A transaction counts towards a valuation from its trade date, that date included. Settlement-date effects around a
valuation date haven't been tested against real data; if the convention is wrong, it shows as a mismatch.

## How it works

Transact Online is server-rendered; it has no JSON API underneath. For each report the exporter:

1. Loads `/`, which redirects to the dashboard with the per-session `CIDT` token every URL needs.
2. Reads the account (wrapper) keys from `/entity-selector/get-entity-details`.
3. Opens the report's selection form and posts it back with the dates, a JSON view-state field and the submit
   button's name, as the page's own script does. Capital Gains uses an older form with plain fields.
4. Posts the result page's download form with the format (`PDF`, `CSV`, `XLSX` or `ZIP`); some formats arrive zipped.

Every page is checked against what was seen when this was written, so a change on Transact's side fails loudly with
`PageChangedError`.

## Development

```
npm run typecheck
npm run lint
npm run selftest
```

There is no test suite beyond the offline self-tests. Exports and reconciliations write a JSON-lines audit log under
`tmp/logs/`.

## Licence

MIT

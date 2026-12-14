// Downloads every Transact Online report for the logged-in account into a folder, one subfolder per report.
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { FileAuditLog } from '../audit-log.js';
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
import { type IsoDate, localDate, parseIsoDate, type Month, parseMonth } from './dates.js';
import { exportReports } from './exporter.js';
import { ExportFolder } from './output.js';
import { TransactPortal } from './portal.js';
import { runSelftest, SELFTEST_COUNT } from './selftest.js';
import { parseCurlSession, SessionClient } from './session.js';

const HELP = `Export every Transact Online report for the logged-in account.

Usage:
  npm run export -- --curl-file <path> --out-dir <dir> --investor <name> --from <YYYY-MM-DD>
                    [--year-end-month <1-12>] [--refresh] [--dry-run]
  npm run export -- --selftest

Options:
  --curl-file       A request to user.transact-online.co.uk copied in Chrome DevTools ("Copy as
                    cURL") while logged in; it must carry the cookies (-b '…'). Its cookies are the
                    session; the file is never printed or logged.
  --out-dir         Existing folder for the reports. Each report gets a subfolder; a manifest there
                    (.transact-export.json) records the account and finished runs.
  --investor        Account name exactly as Transact shows it, e.g. "Example Holdings Ltd". The
                    export stops if the session belongs to anyone else.
  --from            Earliest date to cover, normally the date the accounts opened.
  --year-end-month  Also value the portfolio on the last day of this month each year, such as a
                    company's financial year end (2 for 28/29 February). Default: none.
  --refresh         Download reports for closed periods again, even if already exported.
  --dry-run         Check the session and log the planned runs, without generating any report.
  --selftest        Run the offline checks (dates, page classification, manifest, session guard)
                    and exit. Makes no network requests.
  --help            Show this help.

Reports and periods:
  Portfolio Valuation           each 5 April (and year end) since --from, and today
  Transaction Listing, Cash Summary, Investment Summary   --from to today
  Taxable Income, Capital Gains (realised)                each tax year
  Capital Gains (unrealised), Regular Transactions        today
  Costs & Charges               12 months to each 5 April, and to today
  Authorisation Requests        yearly from --from (the form's limit)
Not exported: Recent Transactions (the Transaction Listing has the same data), Historical Unit
Holding (needs an upload), ISA and pension contribution reports. The export stops if any account
isn't open. Reports for periods that ended over 31 days ago are skipped once exported. If a run
crashes, delete .transact-export.lock.

Only the audit-log path is printed; progress and results go to that log under tmp/logs/.
Exit status: 0 success, 1 failure, 2 invalid usage.

Example:
  npm run export -- --curl-file private/transact-curl.txt --out-dir ~/transact-reports \\
    --investor "Example Holdings Ltd" --from 2024-01-15 --year-end-month 3
`;

const REQUEST_TIMEOUT_MS = 60_000; // the slowest page seen (Investment Summary) took ~6 s in the browser
const PAUSE_BETWEEN_REQUESTS_MS = 1_000; // paced like a person clicking; a full export is ~150 requests
const MAX_REDIRECTS = 10;

async function main(): Promise<number> {
  let values;
  try {
    values = parseArgs({
      options: {
        'curl-file': { type: 'string' },
        'out-dir': { type: 'string' },
        investor: { type: 'string' },
        from: { type: 'string' },
        'year-end-month': { type: 'string' },
        refresh: { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        selftest: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${HELP}`);
    return 2;
  }
  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const now = (): Date => new Date();
  const newLog = (name: string): { log: FileAuditLog; logPath: string } => {
    const logPath = resolve(projectRoot, 'tmp/logs', `${name}-${now().toISOString().replace(/[:.]/g, '-')}.log`);
    mkdirSync(dirname(logPath), { recursive: true });
    process.stdout.write(`${logPath}\n`);
    return { log: new FileAuditLog(logPath, now), logPath };
  };

  if (values.selftest) {
    const { log } = newLog('transact-export-selftest');
    const failures = await runSelftest();
    for (const { name, error } of failures) log.error('check-failed', error, { check: name });
    log.info('end', {
      status: failures.length === 0 ? 'ok' : 'failed',
      checks: SELFTEST_COUNT,
      failed: failures.length,
    });
    return failures.length === 0 ? 0 : 1;
  }

  const curlFile = values['curl-file'];
  const outDir = values['out-dir'];
  const investor = values.investor;
  if (curlFile === undefined || outDir === undefined || investor === undefined || values.from === undefined) {
    process.stderr.write(`--curl-file, --out-dir, --investor and --from are required.\n\n${HELP}`);
    return 2;
  }
  const today = localDate(now());
  let from: IsoDate;
  let yearEndMonth: Month | null;
  try {
    from = parseIsoDate(values.from, '--from');
    if (from > today) throw new Error(`--from ${from} is in the future`);
    const month = values['year-end-month'];
    yearEndMonth = month === undefined ? null : parseMonth(month, '--year-end-month');
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${HELP}`);
    return 2;
  }

  const { log } = newLog('transact-export');
  const started = now().getTime();
  let folder: ExportFolder | undefined;
  try {
    log.info('start', {
      outDir,
      investor,
      from,
      today,
      yearEndMonth,
      refresh: values.refresh,
      dryRun: values['dry-run'],
    });
    const session = parseCurlSession(readFileSync(resolve(curlFile), 'utf8'));
    const client = new SessionClient(
      session,
      { timeoutMs: REQUEST_TIMEOUT_MS, pauseMs: PAUSE_BETWEEN_REQUESTS_MS, maxRedirects: MAX_REDIRECTS },
      log,
      { fetch, nowMs: () => now().getTime(), sleep },
    );
    folder = ExportFolder.open(resolve(outDir), now);
    const summary = await exportReports(new TransactPortal(client), folder, log, {
      expectedInvestor: investor,
      from,
      today,
      yearEndMonth,
      refresh: values.refresh,
      dryRun: values['dry-run'],
    });
    log.info('end', { status: 'ok', ms: now().getTime() - started, ...summary });
    return 0;
  } catch (error) {
    log.error('end', error, { status: 'failed', ms: now().getTime() - started });
    return 1;
  } finally {
    folder?.close();
  }
}

process.exitCode = await main();

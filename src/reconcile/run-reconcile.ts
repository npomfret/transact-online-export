// Checks a Transact export folder's Transaction Listing adds up: see reconcile.ts.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { FileAuditLog } from '../audit-log.js';
import { parseManifest } from '../export/output.js';
import { selectFiles } from './folder.js';
import { parseTransactionListing } from './listing.js';
import { type DatedValuation, reconcile } from './reconcile.js';
import { runSelftest, SELFTEST_COUNT } from './selftest.js';
import { parseValuation } from './valuation.js';

const HELP = `Check that a Transact export's transactions add up.

Usage:
  npm run reconcile -- --folder <export folder>
  npm run reconcile -- --selftest

Rebuilds each account from zero out of the newest Transaction Listing CSV in the folder (as
written by npm run export), then checks:
  - each trade's total consideration against the cash rows that settled it;
  - each cash transfer between accounts against its other side;
  - cash and units per holding against every Portfolio Valuation CSV up to the listing's end.
Every mismatch is logged with its account, investment, date and difference.

Options:
  --folder     The export folder (its .transact-export.json names the account).
  --selftest   Run the offline checks of the parser and reconciler, and exit.
  --help       Show this help.

Only the audit-log path is printed; results go to that log under tmp/logs/.
Exit status: 0 everything adds up, 1 a mismatch or failure, 2 invalid usage.

Example:
  npm run reconcile -- --folder ~/transact-reports
`;

/** The single CSV inside one of Transact's zipped downloads (the other entry is a disclaimer). */
function unzipCsv(path: string): string {
  const entries = execFileSync('unzip', ['-Z1', path], { encoding: 'utf8' })
    .split('\n')
    .filter((e) => e.endsWith('.csv'));
  if (entries.length !== 1) throw new Error(`${path} holds ${entries.length} CSV files, expected 1`);
  // unzip reads the entry name as a pattern; Transact's names have no pattern characters.
  if (/[*?[\]\\]/.test(entries[0])) throw new Error(`${path} entry "${entries[0]}" has pattern characters`);
  return execFileSync('unzip', ['-p', path, entries[0]], { encoding: 'utf8' });
}

async function main(): Promise<number> {
  let values;
  try {
    values = parseArgs({
      options: {
        folder: { type: 'string' },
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
  const folderArg = values.folder;
  if (values.selftest ? folderArg !== undefined : folderArg === undefined || folderArg === '') {
    process.stderr.write(`Give either --folder <dir> or --selftest.\n\n${HELP}`);
    return 2;
  }

  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const now = (): Date => new Date();
  const name = values.selftest ? 'transact-reconcile-selftest' : 'transact-reconcile';
  const logPath = resolve(projectRoot, 'tmp/logs', `${name}-${now().toISOString().replace(/[:.]/g, '-')}.log`);
  mkdirSync(dirname(logPath), { recursive: true });
  const log = new FileAuditLog(logPath, now);
  process.stdout.write(`${logPath}\n`);

  if (values.selftest) {
    const failures = await runSelftest();
    for (const { name: check, error } of failures) log.error('check-failed', error, { check });
    log.info('end', {
      status: failures.length === 0 ? 'ok' : 'failed',
      checks: SELFTEST_COUNT,
      failed: failures.length,
    });
    return failures.length === 0 ? 0 : 1;
  }

  if (folderArg === undefined) throw new Error('unreachable: --folder was checked above');
  try {
    const folder = resolve(folderArg);
    const manifestPath = join(folder, '.transact-export.json');
    if (!existsSync(manifestPath))
      throw new Error(`${folder} has no .transact-export.json: is it a transact-export folder?`);
    const investor = parseManifest(readFileSync(manifestPath, 'utf8'), manifestPath).investor;

    const selection = selectFiles(
      readdirSync(join(folder, 'transaction-listings')),
      readdirSync(join(folder, 'valuations')),
    );
    const { listing } = selection;
    log.info('listing', { file: listing.file, from: listing.from, to: listing.to });
    for (const file of selection.later) log.info('valuation-skipped', { file, reason: 'after the listing ends' });
    const transactions = parseTransactionListing(
      readFileSync(join(folder, 'transaction-listings', listing.file), 'utf8'),
      listing.file,
    );
    log.info('listing-read', { transactions: transactions.length });

    const valuations: DatedValuation[] = selection.valuations.map(({ file, date, zipped }) => {
      const path = join(folder, 'valuations', file);
      const valuation = parseValuation(zipped ? unzipCsv(path) : readFileSync(path, 'utf8'), file);
      if (valuation.investor !== investor) {
        throw new Error(`${file} is for "${valuation.investor}", but the folder is "${investor}"`);
      }
      return { date, valuation };
    });

    const result = reconcile(transactions, valuations);
    for (const mismatch of result.mismatches) log.warn('mismatch', mismatch);
    const counts = Object.fromEntries(
      [...new Set(result.checked.map((c) => c.check))].map((check) => [
        check,
        result.checked.filter((c) => c.check === check).length,
      ]),
    );
    log.info('valuations-checked', { dates: valuations.map((v) => v.date) });
    for (const account of result.closing) log.info('closing', account);
    log.info('end', {
      status: result.mismatches.length === 0 ? 'ok' : 'mismatches',
      mismatches: result.mismatches.length,
      checks: counts,
    });
    return result.mismatches.length === 0 ? 0 : 1;
  } catch (error) {
    log.error('end', error, { status: 'failed' });
    return 1;
  }
}

process.exitCode = await main();

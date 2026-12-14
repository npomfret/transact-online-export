import type { AuditLog } from '../audit-log.js';
import type { IsoDate, Month } from './dates.js';
import type { ExportFolder } from './output.js';
import type { TransactPortal } from './portal.js';
import { planRuns } from './reports.js';

export type ExportOptions = {
  /** The account name Transact shows, such as "Example Holdings Ltd". Guards against exporting the wrong login. */
  readonly expectedInvestor: string;
  readonly from: IsoDate;
  readonly today: IsoDate;
  /** Month (1–12) whose last day is a financial year end worth a valuation, or null for none. */
  readonly yearEndMonth: Month | null;
  /** Download closed periods again even when the manifest says they're done. */
  readonly refresh: boolean;
  /** Plan and log the runs without generating or downloading any report. */
  readonly dryRun: boolean;
};

export type ExportSummary = {
  readonly runs: number;
  readonly skipped: number;
  readonly empty: number;
  readonly files: number;
};

/** File-name prefix from the account name: "Example Holdings Ltd" → "ExampleHoldingsLtd". */
export const investorSlug = (name: string): string => name.replace(/[^A-Za-z0-9]/g, '');

export async function exportReports(
  portal: TransactPortal,
  folder: ExportFolder,
  log: AuditLog,
  options: ExportOptions,
): Promise<ExportSummary> {
  const cidt = await portal.start();
  const investor = await portal.investor(cidt);
  if (investor.name.toLowerCase() !== options.expectedInvestor.toLowerCase()) {
    throw new Error(
      `Logged in as "${investor.name}", but --investor is "${options.expectedInvestor}". Nothing was exported.`,
    );
  }
  // The folder belongs to one account: refuse before writing anything if it holds another's reports.
  if (options.dryRun) folder.checkOwner(investor.name);
  else folder.claimFor(investor.name);
  log.info('investor', { name: investor.name, accounts: investor.wrapperKeys.length });

  const runs = await planRuns({
    portal,
    cidt,
    investor,
    from: options.from,
    today: options.today,
    yearEndMonth: options.yearEndMonth,
  });
  log.info('plan', { runs: runs.length, ids: runs.map((r) => r.id) });
  const prefix = investorSlug(investor.name);
  let skipped = 0;
  let empty = 0;
  let files = 0;

  for (const run of runs) {
    if (run.closed && !options.refresh && folder.isComplete(run.id)) {
      skipped++;
      log.info('run-skipped', { run: run.id, reason: 'closed period already exported' });
      continue;
    }
    if (options.dryRun) {
      log.info('run-planned', { run: run.id, folder: run.folder });
      continue;
    }
    const result = await run.generate();
    if (result.kind === 'empty') {
      empty++;
      folder.markComplete(run.id, []);
      log.info('run-empty', { run: run.id, reason: 'Transact: nothing to report' });
      continue;
    }
    const written: string[] = [];
    for (const format of result.formats) {
      const file = await portal.download(result, format);
      // Some formats arrive zipped (e.g. CSV as .zip); keep the format in the name: ….csv.zip.
      const kind = file.extension === format.toLowerCase() ? '' : `.${format.toLowerCase()}`;
      const relative = `${run.folder}/${prefix}_${run.fileTitle}_${run.label}${kind}.${file.extension}`;
      if (written.includes(relative)) throw new Error(`${run.id}: two formats would both be saved as ${relative}`);
      written.push(folder.writeFile(relative, file.bytes));
      log.info('file-saved', {
        run: run.id,
        format,
        file: relative,
        bytes: file.bytes.length,
        contentType: file.contentType,
      });
    }
    files += written.length;
    folder.markComplete(run.id, written);
    log.info('run-done', { run: run.id, files: written.length });
  }
  return { runs: runs.length, skipped, empty, files };
}

// Picks the files to reconcile from an export folder's file names. A CSV that doesn't follow the
// exporter's naming is an error, never silently left out, and there must be a valuation on the
// listing's last day so the closing balances are checked.
import { type IsoDate, parseIsoDate } from '../export/dates.js';

const LISTING_FILE = /_TransactionListing_(\d{4}-\d{2}-\d{2})_to_(\d{4}-\d{2}-\d{2})\.csv$/;
const VALUATION_FILE = /_PortfolioValuation_(\d{4}-\d{2}-\d{2})\.csv(\.zip)?$/;
/** Files holding CSV data; anything else (PDF, XLSX) is not read. */
const CSV_DATA = /\.csv(\.zip)?$/;

export type ListingFile = { readonly file: string; readonly from: IsoDate; readonly to: IsoDate };
export type ValuationFile = { readonly file: string; readonly date: IsoDate; readonly zipped: boolean };
export type Selection = {
  readonly listing: ListingFile;
  readonly valuations: readonly ValuationFile[];
  /** Valuations dated after the listing ends, which can't be checked against it. */
  readonly later: readonly string[];
};

export function selectFiles(listingDir: readonly string[], valuationDir: readonly string[]): Selection {
  const listings = listingDir
    .filter((f) => CSV_DATA.test(f))
    .map((file): ListingFile => {
      const match = LISTING_FILE.exec(file);
      if (match === null)
        throw new Error(`transaction-listings/${file} is not named as the exporter names a Transaction Listing CSV`);
      return { file, from: parseIsoDate(match[1], file), to: parseIsoDate(match[2], file) };
    });
  if (listings.length === 0) throw new Error('transaction-listings has no exported Transaction Listing CSV');
  const to = listings.map((l) => l.to).reduce((a, b) => (a > b ? a : b));
  const newest = listings.filter((l) => l.to === to);
  if (newest.length !== 1) throw new Error(`${newest.length} Transaction Listing CSVs end on ${to}: keep one`);
  const listing = newest[0];

  const valuations = valuationDir
    .filter((f) => CSV_DATA.test(f))
    .map((file): ValuationFile => {
      const match = VALUATION_FILE.exec(file);
      if (match === null)
        throw new Error(`valuations/${file} is not named as the exporter names a Portfolio Valuation CSV`);
      return { file, date: parseIsoDate(match[1], file), zipped: match[2] !== undefined };
    });
  const dates = valuations.map((v) => v.date);
  const repeated = dates.find((d, i) => dates.indexOf(d) !== i);
  if (repeated !== undefined) throw new Error(`two Portfolio Valuation CSVs for ${repeated}: keep one`);
  if (!dates.includes(listing.to)) {
    throw new Error(
      `no Portfolio Valuation CSV for ${listing.to}, the listing's last day, so its closing balances can't be checked`,
    );
  }
  return {
    listing,
    valuations: valuations.filter((v) => v.date <= listing.to).sort((a, b) => (a.date < b.date ? -1 : 1)),
    later: valuations.filter((v) => v.date > listing.to).map((v) => v.file),
  };
}

// Which Transact reports are exported, for which periods, and the form each one posts.
// The form shapes were captured from the browser on 2026-12-14.
import {
  addDays,
  maxDate,
  parseIsoDate,
  taxYears,
  ukDate,
  valuationDates,
  yearWindows,
  type IsoDate,
  type Period,
  type TaxYear,
  type Month,
} from './dates.js';
import { PageChangedError } from './html.js';
import type { Investor, LegacyForm, ReportResult, SilkForm, TransactPortal } from './portal.js';

/** One report for one period. `label` names its files; a closed period's files never change. */
export type ReportRun = {
  readonly id: string;
  readonly folder: string;
  readonly fileTitle: string;
  readonly label: string;
  readonly closed: boolean;
  readonly generate: () => Promise<ReportResult>;
};

export type PlanContext = {
  readonly portal: TransactPortal;
  readonly cidt: string;
  readonly investor: Investor;
  /** Earliest date to cover, normally the date the accounts opened. */
  readonly from: IsoDate;
  readonly today: IsoDate;
  /** Month (1–12) whose last day is a financial year end worth a valuation, or null for none. */
  readonly yearEndMonth: Month | null;
};

type Labelled = Period & { readonly label: string };

const range = (start: IsoDate, end: IsoDate): Labelled => ({ start, end, label: `${start}_to_${end}` });

function viewDate(form: SilkForm, key: string): IsoDate {
  const value = form.initialView[key];
  if (typeof value !== 'string') throw new PageChangedError(`view data has no ${key}`);
  try {
    return parseIsoDate(value, `view data ${key}`);
  } catch (error) {
    throw new PageChangedError(`view data ${key} is not a date`, { cause: error });
  }
}

/**
 * Days after a period ends before its reports count as final. Transact can still add late items
 * (such as fund distributions) for a while; until then each run downloads the period again.
 */
const SETTLING_DAYS = 31;

/** Copies the given keys of the page's initial state, failing if the page no longer has one. */
function fromInitialView(form: SilkForm, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(
    keys.map((key) => {
      if (!(key in form.initialView)) throw new PageChangedError(`view data has no ${key}`);
      return [key, form.initialView[key]];
    }),
  );
}

function silkFields(form: SilkForm, view: Record<string, unknown>, dates?: Period): URLSearchParams {
  const fields = new URLSearchParams();
  if (dates !== undefined) {
    fields.set('startDateInput', ukDate(dates.start));
    fields.set('endDateInput', ukDate(dates.end));
  }
  fields.set(form.buttonName, '');
  fields.set(form.viewFieldName, JSON.stringify(view));
  return fields;
}

type SilkReport = {
  readonly id: string;
  readonly folder: string;
  readonly fileTitle: string;
  readonly path: string;
  readonly periods: (form: SilkForm, ctx: PlanContext) => Labelled[];
  readonly fields: (form: SilkForm, period: Labelled, ctx: PlanContext) => URLSearchParams;
};

const SILK_REPORTS: readonly SilkReport[] = [
  {
    id: 'portfolio-valuation',
    folder: 'valuations',
    fileTitle: 'PortfolioValuation',
    path: '/wmp/investor-valuation',
    periods: (form, ctx) =>
      valuationDates(maxDate(ctx.from, viewDate(form, 'minDate')), ctx.today, ctx.yearEndMonth).map((date) => ({
        start: date,
        end: date,
        label: date,
      })),
    fields: (form, period) =>
      silkFields(form, {
        ...fromInitialView(form, [
          'reportIndividual',
          'selectedDate',
          'showGainLossColumns',
          'selectedGroupByOption',
          'showDetailedReport',
          'pupLaterReportFileType',
        ]),
        selectedDate: period.end,
      }),
  },
  {
    id: 'transaction-listing',
    folder: 'transaction-listings',
    fileTitle: 'TransactionListing',
    path: '/wmp/transaction-listing',
    periods: (form, ctx) => [range(maxDate(ctx.from, viewDate(form, 'minDate')), ctx.today)],
    fields: (form, period, ctx) =>
      silkFields(
        form,
        { selectedKeys: ctx.investor.wrapperKeys, selectedRange: { startDate: period.start, endDate: period.end } },
        period,
      ),
  },
  {
    id: 'cash-summary',
    folder: 'cash-summary',
    fileTitle: 'CashSummary',
    path: '/wmp/cash-summary',
    periods: (form, ctx) => [range(maxDate(ctx.from, viewDate(form, 'minDate')), ctx.today)],
    fields: (form, period, ctx) =>
      silkFields(
        form,
        { selectedWrappers: ctx.investor.wrapperKeys, selectedRange: { startDate: period.start, endDate: period.end } },
        period,
      ),
  },
  {
    id: 'taxable-income',
    folder: 'taxable-income',
    fileTitle: 'TaxableInvestmentIncome',
    path: '/wmp/taxable-income',
    periods: (form, ctx) => taxYearsWithin(viewDate(form, 'minDate'), ctx),
    fields: (form, period) =>
      silkFields(
        form,
        {
          selectedEntities: [],
          selectedRange: { startDate: period.start, endDate: period.end },
          ...fromInitialView(form, ['selectedReportFileType', 'reportOneByOne']),
        },
        period,
      ),
  },
  {
    id: 'investment-summary',
    folder: 'investment-summary',
    fileTitle: 'InvestmentSummary',
    path: '/wmp/investment-summary',
    periods: (form, ctx) => [range(maxDate(ctx.from, viewDate(form, 'minDate')), ctx.today)],
    fields: (form, period) =>
      silkFields(
        form,
        {
          selectedRange: { startDate: period.start, endDate: period.end },
          ...fromInitialView(form, ['reportIndividual', 'reportBreakdown', 'wrapperKey']),
        },
        period,
      ),
  },
  {
    id: 'costs-charges',
    folder: 'costs-and-charges',
    fileTitle: 'CostsChargesSummary',
    path: '/wmp/costs-charges',
    // 12 months ending each tax year end, plus 12 months ending today.
    periods: (form, ctx) => {
      const earliestEnd = maxDate(ctx.from, viewDate(form, 'minimumEndDate'));
      return [...taxYears(earliestEnd, ctx.today).map((y) => y.end), ctx.today]
        .filter((end, i, ends) => end >= earliestEnd && ends.indexOf(end) === i)
        .map((end) => ({ start: end, end, label: `12m_to_${end}` }));
    },
    fields: (form, period) =>
      silkFields(form, {
        selectedInvestors: [],
        ...fromInitialView(form, ['detailedReport', 'reportOneByOne', 'pupReportFileType']),
        dateRangeOption: 'TWELVE_MONTHS_ENDING',
        selectedEndDate: period.end,
      }),
  },
  {
    id: 'authorisation-requests',
    folder: 'authorisation-requests',
    fileTitle: 'AuthorisationRequests',
    path: '/wmp/iar-audit',
    // The form allows at most one year per report. Windows count from --from, so their dates stay put;
    // only one the form's earliest date cuts into is trimmed (and relabelled while that date moves).
    periods: (form, ctx) => {
      const formMin = viewDate(form, 'minDate');
      return yearWindows(ctx.from, ctx.today)
        .filter((w) => w.end >= formMin)
        .map((w) => range(maxDate(w.start, formMin), w.end));
    },
    fields: (form, period) =>
      silkFields(
        form,
        {
          selectedEntities: [],
          selectionType: '',
          selectedDateRange: { startDate: period.start, endDate: period.end },
          selectedStatusGroups: [],
          showAllStatuses: false,
        },
        period,
      ),
  },
];

/** Whole tax years from the one containing `from`; a year cut short by the form's limit says so in its label. */
function taxYearsWithin(formMin: IsoDate, ctx: PlanContext): Labelled[] {
  return taxYears(ctx.from, ctx.today)
    .filter((y) => y.end >= formMin)
    .map((y) => {
      const start = maxDate(y.start, formMin);
      return { start, end: y.end, label: taxYearLabel(y, start) };
    });
}

/** `TY2025-26`, with `_from_…` when the start was cut short and `_to_…` for the year in progress. */
function taxYearLabel(year: TaxYear, start: IsoDate = year.start): string {
  return `${year.label}${start === year.start ? '' : `_from_${start}`}${year.complete ? '' : `_to_${year.end}`}`;
}

function legacyFields(form: LegacyForm, choice: string, period: Period): URLSearchParams {
  if (!form.radioValues.includes(choice)) throw new PageChangedError(`capital gains form has no "${choice}" option`);
  const fields = new URLSearchParams(form.hidden.map(([name, value]) => [name, value]));
  fields.set(form.radioName, choice);
  fields.set(form.textName, `${ukDate(period.start)} - ${ukDate(period.end)}`);
  fields.set(form.buttonName, 'clicked');
  return fields;
}

/** Every report run to export, in order. Reads each report's selection form once for its date limits. */
export async function planRuns(ctx: PlanContext): Promise<ReportRun[]> {
  const runs: ReportRun[] = [];
  const closed = (period: Period): boolean => addDays(period.end, SETTLING_DAYS) < ctx.today;

  for (const report of SILK_REPORTS) {
    const form = await ctx.portal.openSilkForm(ctx.cidt, report.path);
    for (const period of report.periods(form, ctx)) {
      runs.push({
        id: `${report.id}:${period.label}`,
        folder: report.folder,
        fileTitle: report.fileTitle,
        label: period.label,
        closed: closed(period),
        // A fresh form per run: each page view carries its own one-time tokens.
        generate: async () => {
          const fresh = await ctx.portal.openSilkForm(ctx.cidt, report.path);
          return ctx.portal.submit(fresh, report.fields(fresh, period, ctx));
        },
      });
    }
  }

  // Capital gains: realised per tax year, and unrealised as at today.
  const cgPath = '/wmp/cg-report';
  const cg = async (choice: string, period: Period): Promise<ReportResult> => {
    const form = await ctx.portal.openLegacyForm(ctx.cidt, cgPath, 'cgInvestorForm');
    return ctx.portal.submit(form, legacyFields(form, choice, period));
  };
  for (const year of taxYears(ctx.from, ctx.today)) {
    const label = taxYearLabel(year);
    runs.push({
      id: `capital-gains-realised:${label}`,
      folder: 'capital-gains',
      fileTitle: 'CapitalGainsRealised',
      label,
      closed: closed(year),
      generate: () => cg('realised', year),
    });
  }
  const currentYear = taxYears(ctx.today, ctx.today)[0];
  runs.push({
    id: `capital-gains-unrealised:${ctx.today}`,
    folder: 'capital-gains',
    fileTitle: 'CapitalGainsUnrealised',
    label: ctx.today,
    closed: false,
    generate: () => cg('unrealised', currentYear),
  });

  runs.push({
    id: `regular-transactions:${ctx.today}`,
    folder: 'regular-transactions',
    fileTitle: 'RegularTransactions',
    label: ctx.today,
    closed: false,
    generate: () => ctx.portal.openReport(ctx.cidt, '/regular-transactions'),
  });
  return runs;
}

// Offline checks of the exporter's own rules, run with `npm run export -- --selftest`.
// Each check that guards against bad input is also shown a case it must reject.
import { deepStrictEqual, rejects, strictEqual, throws } from 'node:assert/strict';
import type { AuditLog } from '../audit-log.js';
import { type Month, parseIsoDate, parseMonth, taxYears, valuationDates, yearWindows } from './dates.js';
import { investorSlug } from './exporter.js';
import { PageChangedError } from './html.js';
import { parseManifest } from './output.js';
import { classifyResult } from './portal.js';
import { parseCurlSession, SessionClient } from './session.js';

const d = (text: string) => parseIsoDate(text, 'selftest');
const m = (text: string): Month => parseMonth(text, 'selftest');

const silentLog: AuditLog = { info: () => undefined, warn: () => undefined, error: () => undefined };

const DOWNLOAD_FORM = `<form action="/x"><input type="hidden" name="FormName" value="ContextMenuFrame.omWebFormDownload">
  <button>PDF</button><button>CSV</button></form>`;

const checks: ReadonlyArray<readonly [string, () => void | Promise<void>]> = [
  [
    'parseIsoDate accepts real dates and rejects others',
    () => {
      strictEqual(d('2024-02-29'), '2024-02-29');
      for (const bad of ['2025-02-29', '2026-2-1', '2026-13-01', '', 'x']) throws(() => d(bad));
    },
  ],
  [
    'taxYears run 6 April to 5 April and mark the current one incomplete',
    () => {
      deepStrictEqual(taxYears(d('2024-08-21'), d('2026-12-14')), [
        { start: '2024-04-06', end: '2025-04-05', label: 'TY2024-25', complete: true },
        { start: '2025-04-06', end: '2026-04-05', label: 'TY2025-26', complete: true },
        { start: '2026-04-06', end: '2026-12-14', label: 'TY2026-27', complete: false },
      ]);
      deepStrictEqual(
        taxYears(d('2025-01-10'), d('2025-04-05')).map((y) => [y.label, y.complete]),
        [['TY2024-25', true]],
      );
    },
  ],
  [
    'valuationDates are each 5 April and, if given, each year end, then the end date',
    () => {
      deepStrictEqual(valuationDates(d('2024-08-21'), d('2026-12-14'), null), [
        '2025-04-05',
        '2026-04-05',
        '2026-12-14',
      ]);
      deepStrictEqual(valuationDates(d('2024-08-21'), d('2026-12-14'), m('2')), [
        '2025-02-28',
        '2025-04-05',
        '2026-02-28',
        '2026-04-05',
        '2026-12-14',
      ]);
      deepStrictEqual(valuationDates(d('2027-07-01'), d('2028-03-01'), m('2')), ['2028-02-29', '2028-03-01']);
      deepStrictEqual(valuationDates(d('2025-06-01'), d('2026-06-01'), m('12')), [
        '2025-12-31',
        '2026-04-05',
        '2026-06-01',
      ]);
      for (const bad of ['0', '13', '02', 'x', '']) throws(() => parseMonth(bad, 'selftest'), /month from 1 to 12/);
    },
  ],
  [
    'yearWindows count forward from the start, so finished windows keep their dates',
    () => {
      const today = yearWindows(d('2024-08-21'), d('2026-12-14'));
      const tomorrow = yearWindows(d('2024-08-21'), d('2026-12-15'));
      deepStrictEqual(today, [
        { start: '2024-08-21', end: '2025-08-20' },
        { start: '2025-08-21', end: '2026-08-20' },
        { start: '2026-08-21', end: '2026-12-14' },
      ]);
      deepStrictEqual(tomorrow.slice(0, 2), today.slice(0, 2));
      deepStrictEqual(yearWindows(d('2024-02-29'), d('2025-03-01')), [
        { start: '2024-02-29', end: '2025-02-28' },
        { start: '2025-03-01', end: '2025-03-01' },
      ]);
    },
  ],
  [
    'classifyResult: downloads, empty reports, error banners and unknown pages',
    () => {
      const report = classifyResult(DOWNLOAD_FORM, '/r');
      strictEqual(report.kind, 'report');
      if (report.kind === 'report') deepStrictEqual(report.formats, ['PDF', 'CSV']);
      const emptyForm = DOWNLOAD_FORM.replace(/<button>.*<\/button>/s, '');
      deepStrictEqual(classifyResult(`${emptyForm}<p>Nothing to report</p>`, '/r'), { kind: 'empty' });
      throws(() => classifyResult('<p>There are errors on the page</p><p>Nothing to report</p>', '/r'), /rejected/);
      throws(() => classifyResult(emptyForm, '/r'), PageChangedError);
      throws(() => classifyResult('<html></html>', '/r'), PageChangedError);
    },
  ],
  [
    'parseManifest accepts a valid manifest and rejects malformed ones',
    () => {
      const valid = {
        version: 1,
        investor: 'Example Holdings Ltd',
        runs: { a: { files: ['x/y.pdf'], completedAt: 't' } },
      };
      strictEqual(parseManifest(JSON.stringify(valid), 'm').investor, 'Example Holdings Ltd');
      for (const bad of [
        'not json',
        JSON.stringify({ ...valid, version: 2 }),
        JSON.stringify({ ...valid, investor: '' }),
        JSON.stringify({ version: 1, runs: {} }),
        JSON.stringify({ ...valid, runs: { a: { files: [1], completedAt: 't' } } }),
        JSON.stringify({ ...valid, runs: { a: { files: [] } } }),
      ]) {
        throws(() => parseManifest(bad, 'm'));
      }
    },
  ],
  [
    'investorSlug keeps letters and digits only',
    () => strictEqual(investorSlug('Example Holdings Ltd.'), 'ExampleHoldingsLtd'),
  ],
  [
    'parseCurlSession needs a Cookie and a User-Agent',
    () => {
      strictEqual(parseCurlSession(`curl 'u' -H 'User-Agent: UA' -b 'a=1'`).userAgent, 'UA');
      throws(() => parseCurlSession(`curl 'u' -H 'User-Agent: UA'`));
      throws(() => parseCurlSession(`curl 'u' -b 'a=1'`));
    },
  ],
  [
    'SessionClient never sends the session to another origin, even via a redirect',
    async () => {
      const requested: string[] = [];
      const fakeFetch: typeof fetch = (input) => {
        requested.push(String(input));
        return Promise.resolve(
          new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } }),
        );
      };
      const client = new SessionClient(
        { cookieHeader: 'a=1', userAgent: 'UA' },
        { timeoutMs: 1000, pauseMs: 0, maxRedirects: 5 },
        silentLog,
        { fetch: fakeFetch, nowMs: () => 0, sleep: () => Promise.resolve() },
      );
      await rejects(client.request('/start'), /Refusing to send the Transact session to https:\/\/evil\.example/);
      deepStrictEqual(requested, ['https://user.transact-online.co.uk/start']);
      await rejects(client.request('https://evil.example/direct'), /Refusing/);
      strictEqual(requested.length, 1);
    },
  ],
];

/** Runs every check; returns the names of those that failed, with their errors. */
export async function runSelftest(): Promise<ReadonlyArray<{ name: string; error: unknown }>> {
  const failures: { name: string; error: unknown }[] = [];
  for (const [name, check] of checks) {
    try {
      await check();
    } catch (error) {
      failures.push({ name, error });
    }
  }
  return failures;
}

export const SELFTEST_COUNT = checks.length;

// Transact Online's report pages, as the browser uses them: read a selection form, submit it,
// and download the result in each format the result page offers.
import { buttonLabels, findForms, findTags, PageChangedError, requireAttr, requireOne } from './html.js';
import { pathOf, type HttpResult, type SessionClient } from './session.js';

export const FORMATS = ['PDF', 'CSV', 'XLSX', 'ZIP'] as const;
export type Format = (typeof FORMATS)[number];
const EXTENSIONS = ['pdf', 'csv', 'xlsx', 'zip'] as const;
export type Extension = (typeof EXTENSIONS)[number];

export class SessionExpiredError extends Error {
  constructor(endedAt: string) {
    super(`Not logged in to Transact (ended at ${endedAt}). Log in in Chrome and copy a fresh request as cURL.`);
    this.name = 'SessionExpiredError';
  }
}

export type Investor = {
  readonly name: string;
  /** Keys of the accounts (wrappers), as the report forms send them. All are open. */
  readonly wrapperKeys: readonly string[];
};

/** A report's selection form in the Vue-based ("silk") style: dates as fields, everything else as JSON state. */
export type SilkForm = {
  readonly url: string;
  readonly action: string;
  readonly viewFieldName: string;
  readonly buttonName: string;
  readonly initialView: Readonly<Record<string, unknown>>;
};

/** A report's selection form in the older style: plain fields with opaque names. */
export type LegacyForm = {
  readonly url: string;
  readonly action: string;
  readonly hidden: readonly (readonly [string, string])[];
  readonly radioName: string;
  readonly radioValues: readonly string[];
  readonly textName: string;
  readonly buttonName: string;
};

export type ReportResult =
  | {
      readonly kind: 'report';
      readonly url: string;
      readonly downloadForm: string;
      readonly formats: readonly Format[];
    }
  | { readonly kind: 'empty' };

export type DownloadedFile = {
  readonly bytes: Buffer;
  readonly extension: Extension;
  readonly contentType: string | null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new PageChangedError(`${what} is not JSON`, { cause: error });
  }
}

/**
 * What a report request produced. The error banner is checked first, so a rejected request is never
 * taken for an empty report. An empty report ("Nothing to report") may still carry a download form,
 * with no formats in it.
 */
export function classifyResult(
  html: string,
  path: string,
): { kind: 'report'; downloadForm: string; formats: Format[] } | { kind: 'empty' } {
  if (/There are errors on the page/i.test(html)) throw new Error(`Transact rejected the report request at ${path}`);
  const downloadForm = findForms(html).find((f) => f.includes('ContextMenuFrame.omWebFormDownload'));
  const formats =
    downloadForm === undefined ? [] : buttonLabels(downloadForm).flatMap((label) => FORMATS.filter((f) => f === label));
  if (downloadForm !== undefined && formats.length > 0) return { kind: 'report', downloadForm, formats };
  if (/Nothing to report/i.test(html)) return { kind: 'empty' };
  if (downloadForm !== undefined) throw new PageChangedError(`${path} download form offers no known format`);
  throw new PageChangedError(`${path} has neither a download form nor "Nothing to report"`);
}

export class TransactPortal {
  constructor(private readonly http: SessionClient) {}

  /** Checks the session and returns the per-session token (CIDT) every page URL needs. */
  async start(): Promise<string> {
    const home = await this.http.request('/');
    const cidt = new URL(home.url).searchParams.get('CIDT');
    if (home.response.status !== 200 || cidt === null || cidt === '') throw new SessionExpiredError(pathOf(home.url));
    return cidt;
  }

  async investor(cidt: string): Promise<Investor> {
    const { url, response } = await this.http.request(
      `/entity-selector/get-entity-details?CIDT=${encodeURIComponent(cidt)}`,
    );
    if (pathOf(url) === '/') throw new SessionExpiredError(pathOf(url));
    if (response.status !== 200) throw new PageChangedError(`get-entity-details returned ${response.status}`);
    const body = parseJson(await response.text(), 'get-entity-details response');
    if (!isRecord(body) || !Array.isArray(body.entityDetails))
      throw new PageChangedError('get-entity-details has no entityDetails');
    const investors = body.entityDetails.flatMap((group: unknown) => {
      if (!isRecord(group) || !Array.isArray(group.entities))
        throw new PageChangedError('entityDetails group has no entities');
      return group.entities;
    });
    const investor: unknown = requireOne(investors, 'investor in get-entity-details (is Family View on?)');
    if (!isRecord(investor) || typeof investor.name !== 'string' || !Array.isArray(investor.wrapperEntityDetails)) {
      throw new PageChangedError('investor entry has no name or wrapperEntityDetails');
    }
    const wrappers = investor.wrapperEntityDetails.map((wrapper: unknown) => {
      if (
        !isRecord(wrapper) ||
        typeof wrapper.key !== 'string' ||
        wrapper.key === '' ||
        typeof wrapper.status !== 'string'
      ) {
        throw new PageChangedError('wrapper entry without key or status');
      }
      return { key: wrapper.key, status: wrapper.status };
    });
    if (wrappers.length === 0) throw new PageChangedError('investor has no accounts');
    // Only open accounts were seen (2026-12-14), and it's unknown whether the report forms accept closed ones.
    // Stop rather than export an incomplete history without them.
    const notOpen = wrappers.filter((w) => w.status !== 'OPEN');
    if (notOpen.length > 0) {
      throw new Error(
        `${investor.name} has ${notOpen.length} account(s) that aren't open (${notOpen.map((w) => w.status).join(', ')}). ` +
          'The exporter only handles open accounts; extend it before exporting this login.',
      );
    }
    return { name: investor.name, wrapperKeys: wrappers.map((w) => w.key) };
  }

  async openSilkForm(cidt: string, reportPath: string): Promise<SilkForm> {
    const { url, html } = await this.page(`${reportPath}?CIDT=${encodeURIComponent(cidt)}`);
    const form = requireOne(
      findTags(html, 'form').filter((t) => t.attrs.get('id') === 'silk-view'),
      'form#silk-view',
    );
    const view = requireOne(
      findTags(html, 'input').filter((t) => t.attrs.get('id') === 'silk-viewdata'),
      'input#silk-viewdata',
    );
    const initialView = parseJson(
      requireAttr(view, 'data-view-data', 'input#silk-viewdata'),
      `${reportPath} view data`,
    );
    if (!isRecord(initialView)) throw new PageChangedError('view data is not a JSON object');
    const button = requireOne(
      findTags(html, 'silk-button').filter((t) => t.attrs.get('type') === 'submit'),
      'submit silk-button',
    );
    return {
      url,
      action: requireAttr(form, 'action', 'form#silk-view'),
      viewFieldName: requireAttr(view, 'name', 'input#silk-viewdata'),
      buttonName: requireAttr(button, 'name', 'submit silk-button'),
      initialView,
    };
  }

  async openLegacyForm(cidt: string, reportPath: string, formId: string): Promise<LegacyForm> {
    const { url, html } = await this.page(`${reportPath}?CIDT=${encodeURIComponent(cidt)}`);
    const formHtml = requireOne(
      findForms(html).filter((f) => findTags(f, 'form')[0]?.attrs.get('id') === formId),
      `form#${formId}`,
    );
    const inputs = findTags(formHtml, 'input');
    const radios = inputs.filter((t) => t.attrs.get('type') === 'radio');
    const radioName = requireOne([...new Set(radios.map((t) => requireAttr(t, 'name', 'radio')))], 'radio group');
    return {
      url,
      action: requireAttr(findTags(formHtml, 'form')[0], 'action', `form#${formId}`),
      hidden: inputs
        .filter((t) => t.attrs.get('type') === 'hidden')
        .map((t) => [requireAttr(t, 'name', 'hidden input'), t.attrs.get('value') ?? ''] as const),
      radioName,
      radioValues: radios.map((t) => requireAttr(t, 'value', 'radio')),
      textName: requireAttr(
        requireOne(
          inputs.filter((t) => t.attrs.get('type') === 'text'),
          'text input',
        ),
        'name',
        'text input',
      ),
      buttonName: requireAttr(
        requireOne(
          findTags(formHtml, 'button').filter((t) => t.attrs.get('type') === 'submit'),
          'submit button',
        ),
        'name',
        'submit button',
      ),
    };
  }

  async submit(
    form: { readonly url: string; readonly action: string },
    fields: URLSearchParams,
  ): Promise<ReportResult> {
    const result = await this.http.request(form.action, { method: 'POST', form: fields, referer: form.url });
    return this.readResult(result);
  }

  /** A report shown straight away, with no selection form. */
  async openReport(cidt: string, reportPath: string): Promise<ReportResult> {
    return this.readResult(await this.http.request(`${reportPath}?CIDT=${encodeURIComponent(cidt)}`));
  }

  async download(report: Extract<ReportResult, { kind: 'report' }>, format: Format): Promise<DownloadedFile> {
    const formTag = findTags(report.downloadForm, 'form')[0];
    const fields = new URLSearchParams();
    for (const input of findTags(report.downloadForm, 'input')) {
      if (input.attrs.get('type') === 'hidden')
        fields.set(requireAttr(input, 'name', 'hidden input'), input.attrs.get('value') ?? '');
    }
    fields.set('ContextMenuFrame.MultipleDownloadButton', format);
    const { url, response } = await this.http.request(requireAttr(formTag, 'action', 'download form'), {
      method: 'POST',
      form: fields,
      referer: report.url,
    });
    const disposition = response.headers.get('content-disposition') ?? '';
    const filename = /filename="?([^";]+)/i.exec(disposition)?.[1];
    if (response.status !== 200 || !/attachment/i.test(disposition) || filename === undefined) {
      throw new Error(`${format} download from ${pathOf(url)} returned ${response.status} without an attachment`);
    }
    const extension = filename.split('.').pop()?.toLowerCase();
    const known = EXTENSIONS.find((e) => e === extension);
    if (known === undefined) throw new Error(`${format} download has an unexpected file type: .${extension}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length === 0) throw new Error(`${format} download from ${pathOf(url)} is empty`);
    return { bytes, extension: known, contentType: response.headers.get('content-type') };
  }

  private async page(path: string): Promise<{ url: string; html: string }> {
    const { url, response } = await this.http.request(path);
    if (response.status !== 200) throw new PageChangedError(`${pathOf(url)} returned ${response.status}`);
    if (pathOf(url) === '/') throw new SessionExpiredError(pathOf(url));
    return { url, html: await response.text() };
  }

  private async readResult({ url, response }: HttpResult): Promise<ReportResult> {
    if (pathOf(url) === '/') throw new SessionExpiredError(pathOf(url));
    if (response.status !== 200)
      throw new Error(`Report request ended at ${pathOf(url)} with status ${response.status}`);
    const result = classifyResult(await response.text(), pathOf(url));
    return result.kind === 'report' ? { ...result, url } : result;
  }
}

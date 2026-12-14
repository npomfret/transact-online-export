// HTTP access to Transact Online as a logged-in browser session.
// Login stays manual: the session comes from a request copied in Chrome DevTools as cURL.
import type { AuditLog } from '../audit-log.js';

export const TRANSACT_ORIGIN = 'https://user.transact-online.co.uk';

/** Cookie and User-Agent of a logged-in browser. Secret: never log or print. */
export type BrowserSession = { readonly cookieHeader: string; readonly userAgent: string };

export function parseCurlSession(curlText: string): BrowserSession {
  const flat = curlText.replace(/\\\r?\n/g, ' ');
  const header = (name: string): string | undefined =>
    new RegExp(`-H\\s+'${name}:\\s*([^']*)'`, 'i').exec(flat)?.[1] ??
    new RegExp(`-H\\s+"${name}:\\s*([^"]*)"`, 'i').exec(flat)?.[1];
  const cookieHeader = header('cookie') ?? /(?:-b|--cookie)\s+'([^']*)'/.exec(flat)?.[1];
  if (!cookieHeader)
    throw new Error('The cURL file has no Cookie header (-H "Cookie: …" or -b). Copy a request as cURL again.');
  const userAgent = header('user-agent');
  if (!userAgent) throw new Error('The cURL file has no User-Agent header. Copy a request as cURL again.');
  return { cookieHeader, userAgent };
}

export type HttpResult = { readonly url: string; readonly response: Response };
export type RequestOptions = {
  readonly method?: 'GET' | 'POST';
  readonly form?: URLSearchParams;
  readonly referer?: string;
};

/** The platform capabilities the client uses, injected so it can run against a fake server. */
export type HttpPlatform = {
  readonly fetch: typeof fetch;
  readonly nowMs: () => number;
  readonly sleep: (ms: number) => Promise<void>;
};

export type SessionClientOptions = {
  /** Per request; one report page or file takes about 5 s in the browser. */
  readonly timeoutMs: number;
  /** Pause before every request, so the session's traffic looks like a person clicking. */
  readonly pauseMs: number;
  readonly maxRedirects: number;
};

/** Only the path is logged: query strings carry session tokens (CIDT, IDHTTPSESSIONID). */
export const pathOf = (url: string): string => new URL(url, TRANSACT_ORIGIN).pathname;

/**
 * Sends requests with the browser session's cookies and follows redirects itself,
 * so cookies set on any hop are kept for the rest of the run.
 */
export class SessionClient {
  private readonly cookies = new Map<string, string>();

  constructor(
    private readonly session: BrowserSession,
    private readonly options: SessionClientOptions,
    private readonly log: AuditLog,
    private readonly platform: HttpPlatform,
  ) {
    for (const part of session.cookieHeader.split(';')) this.keepCookie(part);
    if (this.cookies.size === 0) throw new Error('The cURL file has an empty Cookie header');
  }

  async request(url: string, options: RequestOptions = {}): Promise<HttpResult> {
    let current = new URL(url, TRANSACT_ORIGIN).toString();
    let method = options.method ?? 'GET';
    let body = options.form?.toString();
    for (let hop = 0; hop <= this.options.maxRedirects; hop++) {
      // The cookies are the login: never send them anywhere but Transact Online.
      const origin = new URL(current).origin;
      if (origin !== TRANSACT_ORIGIN) throw new Error(`Refusing to send the Transact session to ${origin}`);
      await this.platform.sleep(this.options.pauseMs);
      const started = this.platform.nowMs();
      const response = await this.platform.fetch(current, {
        method,
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(this.options.timeoutMs),
        headers: {
          Cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '),
          'User-Agent': this.session.userAgent,
          Accept: 'text/html,application/json,*/*',
          ...(body === undefined
            ? {}
            : { 'Content-Type': 'application/x-www-form-urlencoded', Origin: TRANSACT_ORIGIN }),
          ...(options.referer === undefined ? {} : { Referer: options.referer }),
        },
      });
      for (const setCookie of response.headers.getSetCookie()) this.keepCookie(setCookie.split(';')[0]);
      this.log.info('http', {
        method,
        path: pathOf(current),
        status: response.status,
        ms: this.platform.nowMs() - started,
      });
      const location = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && location !== null) {
        current = new URL(location, current).toString();
        if (response.status !== 307 && response.status !== 308) {
          method = 'GET';
          body = undefined;
        }
        continue;
      }
      return { url: current, response };
    }
    throw new Error(`More than ${this.options.maxRedirects} redirects from ${pathOf(url)}`);
  }

  private keepCookie(pair: string): void {
    const eq = pair.indexOf('=');
    if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
}

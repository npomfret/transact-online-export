import { appendFileSync } from 'node:fs';

export type LogFields = Readonly<Record<string, unknown>>;

/** Structured audit log: one JSON line per event, with a fixed label and data fields. */
export interface AuditLog {
  info(label: string, fields?: LogFields): void;
  warn(label: string, fields?: LogFields): void;
  error(label: string, error: unknown, fields?: LogFields): void;
}

const DIAGNOSTIC_KEYS: ReadonlySet<string> = new Set(['code', 'errno', 'syscall', 'status']);

/** Serialises an error with its stack and full cause chain, safely across cycles. */
export function serializeError(error: unknown, seen: Set<unknown> = new Set()): unknown {
  if (!(error instanceof Error)) return { value: String(error) };
  if (seen.has(error)) return { circular: true };
  seen.add(error);
  // Known diagnostic fields only: they explain network failures (e.g. UND_ERR_CONNECT_TIMEOUT). Other own
  // properties can hold secrets, such as ERR_INVALID_URL's `input`, the whole URL with its session token.
  const diagnostics = Object.fromEntries(
    Object.entries(error).filter(
      ([key, value]) => DIAGNOSTIC_KEYS.has(key) && ['string', 'number', 'boolean'].includes(typeof value),
    ),
  );
  return {
    type: error.name,
    message: error.message,
    stack: error.stack,
    ...diagnostics,
    ...(error.cause === undefined ? {} : { cause: serializeError(error.cause, seen) }),
    ...(error instanceof AggregateError ? { errors: error.errors.map((e: unknown) => serializeError(e, seen)) } : {}),
  };
}

export class FileAuditLog implements AuditLog {
  constructor(
    private readonly path: string,
    private readonly now: () => Date,
  ) {}

  info(label: string, fields: LogFields = {}): void {
    this.write('info', label, fields);
  }

  warn(label: string, fields: LogFields = {}): void {
    this.write('warn', label, fields);
  }

  error(label: string, error: unknown, fields: LogFields = {}): void {
    this.write('error', label, { ...fields, error: serializeError(error) });
  }

  private write(severity: string, label: string, fields: LogFields): void {
    appendFileSync(this.path, `${JSON.stringify({ ts: this.now().toISOString(), severity, label, ...fields })}\n`);
  }
}

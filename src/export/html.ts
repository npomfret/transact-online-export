// Minimal HTML reading for Transact Online's server-rendered pages. Only what the exporter needs:
// opening tags with their attributes, form blocks and button labels.

export type Tag = { readonly name: string; readonly attrs: ReadonlyMap<string, string> };

export class PageChangedError extends Error {
  constructor(what: string, options?: { cause: unknown }) {
    super(`Transact page changed: ${what}`, options);
    this.name = 'PageChangedError';
  }
}

export function decodeEntities(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** Opening tags called `name`, such as `input` or `silk-button`, with decoded attribute values. */
export function findTags(html: string, name: string): Tag[] {
  return [...html.matchAll(new RegExp(`<${name}\\b([^>]*)>`, 'gi'))].map((match) => ({
    name,
    attrs: new Map(
      [...match[1].matchAll(/([\w:;.@-]+)\s*=\s*"([^"]*)"/g)].map((attr) => [
        attr[1].toLowerCase(),
        decodeEntities(attr[2]),
      ]),
    ),
  }));
}

/** Whole `<form>…</form>` blocks, so fields can be read per form. */
export function findForms(html: string): string[] {
  return [...html.matchAll(/<form\b[^>]*>[\s\S]*?<\/form>/gi)].map((match) => match[0]);
}

/** Visible text of each `<button>` element. */
export function buttonLabels(html: string): string[] {
  return [...html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/gi)].map((match) =>
    decodeEntities(match[1].replace(/<[^>]*>/g, '')).trim(),
  );
}

export function requireAttr(tag: Tag, attr: string, what: string): string {
  const value = tag.attrs.get(attr);
  if (value === undefined) throw new PageChangedError(`${what} has no ${attr}`);
  return value;
}

export function requireOne<T>(items: readonly T[], what: string): T {
  if (items.length !== 1) throw new PageChangedError(`expected one ${what}, found ${items.length}`);
  return items[0];
}

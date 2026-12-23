// How dates and numbers are written: the locale the person picked, else their browser's. The words
// around them stay English.

export const DEFAULT_LOCALE = "en-GB";

/** Offered in Profile & account. Any other is still used when a browser asks for it. */
export const LOCALES = [
  "en-US",
  "en-GB",
  "en-AU",
  "en-CA",
  "en-IE",
  "en-NZ",
  "cs-CZ",
  "da-DK",
  "de-AT",
  "de-CH",
  "de-DE",
  "es-ES",
  "es-MX",
  "fi-FI",
  "fr-CA",
  "fr-FR",
  "it-IT",
  "ja-JP",
  "nb-NO",
  "nl-NL",
  "pl-PL",
  "pt-BR",
  "pt-PT",
  "sv-SE",
] as const;

/** A locale this runtime can write dates in. */
export function isLocale(value: string | undefined | null): value is string {
  if (!value || !/^[A-Za-z0-9-]{2,35}$/.test(value)) return false;
  try {
    return Intl.DateTimeFormat.supportedLocalesOf(value).length > 0;
  } catch {
    return false;
  }
}

/** The first locale an Accept-Language header asks for that this runtime knows. */
export function localeFrom(header: string | null | undefined): string | null {
  const wanted = (header ?? "")
    .split(",")
    .map((part) => {
      const [tag, ...params] = part.trim().split(";");
      const q = params.map((p) => /^\s*q=([\d.]+)\s*$/.exec(p)?.[1]).find(Boolean);
      return { tag: tag!.trim(), q: q === undefined ? 1 : Number(q) };
    })
    .filter((w) => w.q > 0)
    .sort((a, b) => b.q - a.q);
  return wanted.find((w) => isLocale(w.tag))?.tag ?? null;
}

/** Writes a number with a fixed count of decimals. */
export type Digits = (value: number, decimals: number, options?: { group?: boolean }) => string;

const cache = new Map<string, Intl.NumberFormat>();

export function digitsIn(locale: string): Digits {
  return (value, decimals, { group = true } = {}) => {
    const key = `${locale}|${decimals}|${group}`;
    let fmt = cache.get(key);
    if (!fmt) {
      fmt = new Intl.NumberFormat(locale, {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
        useGrouping: group,
      });
      cache.set(key, fmt);
    }
    return fmt.format(value);
  };
}

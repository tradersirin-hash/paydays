// The page is in English, so dates, month names and number marks are English too, whatever the browser's language.
// The visitor's own region still decides the currency and, for English speakers, the date order.

/** The locale numbers and dates are written in: the visitor's own English, or US English. */
export function pageLocale(languages) {
  const first = (languages || []).find(Boolean) || "";
  return /^en(-|$)/i.test(first) ? first : "en-US";
}

/** "narrowSymbol" when it turns a bare code into a sign (TRY → ₺); never into a "$" that isn't the US dollar. */
export function currencyDisplay(locale, code) {
  const sign = (display) => new Intl.NumberFormat(locale, { style: "currency", currency: code, currencyDisplay: display }).formatToParts(0).find((p) => p.type === "currency").value;
  try {
    return /^[A-Z]{3}$/.test(sign("symbol")) && sign("narrowSymbol") !== "$" ? "narrowSymbol" : "symbol";
  } catch {
    return "symbol";
  }
}

export const REGION_CUR = { TR: "try", US: "usd", GB: "gbp", IN: "inr", NG: "ngn", BR: "brl", JP: "jpy", KR: "krw", ID: "idr", PH: "php", VN: "vnd", MX: "mxn", AR: "ars", CA: "cad", AU: "aud", NZ: "nzd", CH: "chf", CN: "cny", HK: "hkd", TW: "twd", SG: "sgd", MY: "myr", TH: "thb", PK: "pkr", BD: "bdt", LK: "lkr", ZA: "zar", AE: "aed", SA: "sar", KW: "kwd", BH: "bhd", IL: "ils", PL: "pln", CZ: "czk", HU: "huf", SE: "sek", NO: "nok", DK: "dkk", UA: "uah", GE: "gel", CL: "clp" };
const EURO = new Set(["DE", "FR", "ES", "IT", "NL", "BE", "AT", "PT", "IE", "FI", "GR", "SK", "SI", "LT", "LV", "EE", "LU", "MT", "CY", "HR"]);

/** The currency of the first browser language that names a region Paydays has a currency for; US dollars otherwise. */
export function guessCurrency(languages) {
  for (const lang of languages || []) {
    const region = (/-([A-Za-z]{2})(-|$)/.exec(lang || "")?.[1] || "").toUpperCase();
    if (EURO.has(region)) return "eur";
    if (REGION_CUR[region]) return REGION_CUR[region];
  }
  return "usd";
}

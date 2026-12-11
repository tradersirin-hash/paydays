// Currencies Coingecko prices SOL in that are national money (its supported list also has crypto and metals).
const NAMES = {
  usd: "US dollar", eur: "Euro", gbp: "British pound", jpy: "Japanese yen", cny: "Chinese yuan", inr: "Indian rupee",
  try: "Turkish lira", brl: "Brazilian real", ngn: "Nigerian naira", idr: "Indonesian rupiah", krw: "South Korean won",
  aud: "Australian dollar", cad: "Canadian dollar", chf: "Swiss franc", mxn: "Mexican peso", ars: "Argentine peso",
  php: "Philippine peso", vnd: "Vietnamese dong", thb: "Thai baht", myr: "Malaysian ringgit", sgd: "Singapore dollar",
  hkd: "Hong Kong dollar", twd: "New Taiwan dollar", pkr: "Pakistani rupee", bdt: "Bangladeshi taka", lkr: "Sri Lankan rupee",
  zar: "South African rand", aed: "UAE dirham", sar: "Saudi riyal", kwd: "Kuwaiti dinar", bhd: "Bahraini dinar",
  ils: "Israeli new shekel", pln: "Polish zloty", czk: "Czech koruna", huf: "Hungarian forint", sek: "Swedish krona",
  nok: "Norwegian krone", dkk: "Danish krone", rub: "Russian ruble", uah: "Ukrainian hryvnia", gel: "Georgian lari",
  clp: "Chilean peso", nzd: "New Zealand dollar", mmk: "Myanmar kyat", bmd: "Bermudian dollar",
};
export const FIAT = new Set(Object.keys(NAMES));
export const fiatName = (code) => NAMES[code] || code.toUpperCase();

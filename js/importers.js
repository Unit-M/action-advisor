// Import de relevés CSV de courtiers, 100 % local (aucune IA, aucun token).
// Revolut (compte titres) : « Date,Ticker,Type,Quantity,Price per share,Total Amount,Currency,FX Rate ».
// Produit un fichier « aa-import » (même format que le modèle à faire remplir par une IA), avec replace: true.
import { getState } from "./store.js";
import { searchSymbols } from "./data.js";

// CSV simple avec guillemets
export function parseCSV(text) {
  const rows = [];
  let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((x) => x !== "")) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x !== "")) rows.push(row);
  return rows;
}

const REVOLUT_HEAD = ["date", "ticker", "type", "quantity", "price per share", "total amount", "currency"];
export function isRevolutCSV(text) {
  const head = (parseCSV(text.slice(0, 500))[0] || []).map((h) => h.trim().toLowerCase());
  return REVOLUT_HEAD.every((h) => head.includes(h));
}

// « USD 930.87 », « EUR -100 », « $1,234.50 » → 930.87 / -100 / 1234.5
const num = (s) => {
  const v = parseFloat(String(s || "").replace(/[^0-9.,-]/g, "").replace(/,(?=\d{3}\b)/g, "").replace(",", "."));
  return isFinite(v) ? v : NaN;
};

// Symbole Yahoo d'un ticker Revolut. Les titres en dollars sont américains (pas de suffixe).
// Les autres (ETF européens…) : un symbole déjà connu dans l'app, sinon recherche Yahoo (Xetra en priorité).
async function yahooSymbol(ticker, currency) {
  if (currency === "USD") return ticker;
  const known = Object.values(getState().assets).find((a) => a.symbol?.toUpperCase().startsWith(ticker.toUpperCase() + "."));
  if (known) return known.symbol;
  try {
    const { items } = await searchSymbols(ticker);
    const cands = items.map((x) => x.symbol).filter((s) => s.toUpperCase().startsWith(ticker.toUpperCase() + "."));
    for (const suf of [".DE", ".F", ".PA", ".AS", ".MI", ".BR", ".MC"]) {
      const hit = cands.find((s) => s.toUpperCase().endsWith(suf));
      if (hit) return hit;
    }
    if (cands[0]) return cands[0];
  } catch {}
  return ticker + ".DE";
}

export async function revolutToImport(text, accountName) {
  const rows = parseCSV(text);
  const head = rows.shift().map((h) => h.trim().toLowerCase());
  const col = (r, name) => r[head.indexOf(name)] ?? "";
  // date et heure locales (heure du téléphone) à partir de l'horodatage UTC de Revolut
  const local = (ts) => {
    const d = new Date(ts);
    if (isNaN(d)) return { date: ts.slice(0, 10), time: "" };
    const p = (n) => String(n).padStart(2, "0");
    return { date: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`, time: /T\d/.test(ts) ? `${p(d.getHours())}:${p(d.getMinutes())}` : "" };
  };
  const recs = rows.map((r) => ({
    ...local(col(r, "date")),
    ts: col(r, "date"),
    ticker: col(r, "ticker").trim(),
    type: col(r, "type").trim().toUpperCase(),
    qty: num(col(r, "quantity")),
    price: num(col(r, "price per share")),
    total: Math.abs(num(col(r, "total amount"))),
    currency: col(r, "currency").trim().toUpperCase(),
  })).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x.date)).sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));

  // symboles
  const symOf = {};
  for (const r of recs) if (r.ticker && !symOf[r.ticker] && (r.type.startsWith("BUY") || r.type.startsWith("SELL"))) symOf[r.ticker] = await yahooSymbol(r.ticker, r.currency);

  const tx = [], flows = [], assets = {}, held = {}, skipped = [];
  for (const r of recs) {
    const t = r.type;
    if (t === "CASH TOP-UP" || t === "CASH WITHDRAWAL" || t === "DIVIDEND" || t === "REWARD" || /INTEREST/.test(t) || /FEE/.test(t)) {
      if (!(r.total > 0)) continue;
      const kind = t === "CASH TOP-UP" ? "DEP" : t === "CASH WITHDRAWAL" ? "WD" : "DIV";
      const neg = kind === "WD" || /FEE/.test(t);
      const f = { account: accountName, date: r.date, kind, amount: neg ? -r.total : r.total, currency: r.currency };
      if (t === "DIVIDEND") f.note = "Dividende " + (symOf[r.ticker] || r.ticker);
      else if (kind === "DIV") f.note = t.charAt(0) + t.slice(1).toLowerCase();
      flows.push(f);
      continue;
    }
    if (t === "STOCK SPLIT") {
      // la ligne donne la variation de quantité : on ajuste les opérations précédentes (quantité × k, prix ÷ k)
      const sym = symOf[r.ticker];
      const h = held[sym] || 0;
      if (!sym || !(h > 0) || !isFinite(r.qty)) { skipped.push(r); continue; }
      const k = (h + r.qty) / h;
      for (const x of tx) if (x.symbol === sym) { x.qty *= k; x.price /= k; }
      held[sym] = h + r.qty;
      continue;
    }
    const buy = t.startsWith("BUY"), sell = t.startsWith("SELL");
    if (!buy && !sell) { skipped.push(r); continue; }
    if (!(r.qty > 0) || !(r.total > 0)) { skipped.push(r); continue; }
    const sym = symOf[r.ticker];
    let px = r.price > 0 ? r.price : r.total / r.qty;
    // frais = écart entre montant payé (ou reçu) et quantité × prix ; un écart d'arrondi garde le montant exact
    let fee = buy ? r.total - r.qty * px : r.qty * px - r.total;
    if (fee < 0.005) { px = r.total / r.qty; fee = 0; }
    assets[sym] = { symbol: sym, name: sym, currency: r.currency, type: /\./.test(sym) ? "ETF" : "Action" };
    tx.push({ account: accountName, symbol: sym, type: buy ? "BUY" : "SELL", qty: r.qty, price: px, fees: Math.round(fee * 10000) / 10000, date: r.date, ...(r.time ? { time: r.time } : {}) });
    held[sym] = (held[sym] || 0) + (buy ? r.qty : -r.qty);
  }
  for (const x of tx) { x.qty = Math.round(x.qty * 1e8) / 1e8; x.price = Math.round(x.price * 1e8) / 1e8; }

  // résumé pour vérifier avant d'importer : positions finales et espèces par devise
  const cash = {};
  for (const f of flows) cash[f.currency] = (cash[f.currency] || 0) + f.amount;
  for (const x of tx) {
    const c = assets[x.symbol].currency, v = x.qty * x.price;
    cash[c] = (cash[c] || 0) + (x.type === "BUY" ? -(v + x.fees) : v - x.fees);
  }
  const positions = Object.entries(held).filter(([, q]) => q > 1e-6).map(([s, q]) => ({ symbol: s, qty: q }));
  return {
    file: { type: "aa-import", accounts: [{ name: accountName, type: "broker", replace: true }], assets: Object.values(assets), transactions: tx, cashFlows: flows },
    summary: { tx: tx.length, flows: flows.length, positions, cash, skipped: skipped.length, from: recs[0]?.date, to: recs.at(-1)?.date },
  };
}

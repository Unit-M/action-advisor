import { getState, update, onChange, uid, upsertAsset, computePositions, exportJSON, importJSON, purgeCache, resetData, DEFAULT_SETTINGS, AI_MODELS, aiMissing } from "./store.js";
import { searchSymbols, getCandles, getNews, cachedCandles, cachedNews, getFx, cachedFx, dataReady, getSeries, PERIODS, getFxSeries, cachedFxSeries, getWeekly, cachedWeekly, extendedPrice } from "./data.js";
import { portfolioHistory, summarize } from "./history.js";
import { advise, ACTIONS } from "./advisor.js";
import { scoreHeadline } from "./sentiment.js";
import { sma } from "./indicators.js";
import { t, LANGS, locale, applyDocumentLang, lang } from "./i18n.js";
import { TERMS, SECTIONS, COURSE } from "./guide.js";
import { isRevolutCSV, revolutToImport } from "./importers.js";

// ---------- utilitaires ----------
const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const num = (x, d = 2) => (x == null || !isFinite(x) ? "—" : x.toLocaleString(locale(), { minimumFractionDigits: d, maximumFractionDigits: d }));
// quantités : au plus 2 décimales (1,04 ; 9 ; 11,67)
const qtyTxt = (x) => (x == null || !isFinite(x) ? "—" : x.toLocaleString(locale(), { maximumFractionDigits: 2 }));
const money = (x, cur = "EUR") => {
  if (x == null || !isFinite(x)) return "—";
  try { return x.toLocaleString(locale(), { style: "currency", currency: cur || "EUR", maximumFractionDigits: 2 }); } catch { return num(x) + " " + (cur || ""); }
};
const pctTxt = (x) => (x == null || !isFinite(x) ? "—" : (x >= 0 ? "+" : "") + num(x * 100, 1) + " %");
const tone = (x) => (x > 0 ? "good" : x < 0 ? "bad" : "neutral");
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const nowHM = () => { const d = new Date(); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
const txKeyT = (x) => x.date + (x.time || "");
const txMs = (x) => Date.parse(`${x.date}T${x.time || "12:00"}:00`); // heure locale du téléphone
const ago = (ts) => {
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 1) return t("now");
  if (m < 60) return t("agoMin", { n: m });
  const h = Math.round(m / 60);
  return h < 48 ? t("agoH", { n: h }) : t("agoD", { n: Math.round(h / 24) });
};
const actLabel = (action) => t("act_" + action);
const decLabel = (d) => (d ? t("dec_" + d) : "");

function toast(msg, kind = "") {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = msg;
  // une boîte de dialogue ouverte passe au-dessus de tout : on y place alors le message
  const dlg = [...document.querySelectorAll("dialog[open]")].pop();
  let host = $("#toasts");
  if (dlg) {
    host = dlg.querySelector(".toasts");
    if (!host) { host = document.createElement("div"); host.className = "toasts"; dlg.append(host); }
  }
  host.append(el);
  setTimeout(() => el.remove(), 4500);
}

// Charge cours (+ devise) et actus d'une ligne
const loadErrors = {}; // id -> dernière erreur de chargement des cours (affichée sur la fiche)
async function loadAsset(asset, force = false) {
  let res;
  try {
    res = await getCandles(asset, { force });
    if (res.error) loadErrors[asset.id] = res.error; else delete loadErrors[asset.id];
    // cours hors séance (actions US) : la journée en 5 min, gardée 5 min en cache, sert aussi à la courbe 1J
    if (!asset.manual) await getSeries(getState().assets[asset.id] || asset, "1D").catch(() => {});
  } catch (e) {
    loadErrors[asset.id] = e.message;
    throw e;
  }
  if (res.currency && res.currency !== asset.currency) {
    update((s) => { if (s.assets[asset.id]) s.assets[asset.id].currency = res.currency; });
    asset = getState().assets[asset.id];
    await getFx(asset.currency, getState().settings.baseCurrency);
  }
  // actualités en arrière-plan (GDELT est lent : 1 requête / 5 s), sans bloquer l'affichage
  getNews(getState().assets[asset.id] || asset).then(() => render()).catch(() => {});
  return res;
}

// ---------- calcul du tableau de bord (100 % local) ----------
let view = { tab: "portfolio", detail: null, chartPeriod: "6M", pfPeriod: "1M" };
let busy = false;
let liveTotal = null; // « Valeur totale » de l'en-tête (actions + liquidités du compte affiché, hors épargne)

// ---------- comptes (Revolut, PEA…) ----------
const accounts = () => getState().accounts;
const accName = (a) => a?.name || t("mainAccount");
// deux sortes de comptes : « broker » = compte titres (actions + espèces pour acheter), « savings » = compte d'épargne (argent seulement)
const isSavings = (a) => a?.type === "savings";
const brokers = () => { const b = accounts().filter((a) => !isSavings(a)); return b.length ? b : accounts(); };
const acctOf = (x) => x.accountId || accounts()[0].id;
const viewAcc = () => { const v = getState().settings.viewAccount; return v && accounts().some((a) => a.id === v) ? v : "all"; };
const visibleTx = () => { const v = viewAcc(); return v === "all" ? getState().transactions : getState().transactions.filter((x) => acctOf(x) === v); };
// Liquidités calculées : dès qu'un compte a des versements saisis, ses espèces = versements − retraits + dividendes
// − achats (+ frais) + ventes (− frais), devise par devise, converties au taux du jour. Sinon : montant saisi à la main.
function computedCash(accId) {
  const s = getState();
  const flows = (s.cashFlows || []).filter((f) => f.accountId === accId);
  if (!flows.length) return null;
  const base = s.settings.baseCurrency;
  const byCur = {};
  for (const f of flows) byCur[f.currency] = (byCur[f.currency] || 0) + (Number(f.amount) || 0);
  for (const x of s.transactions) {
    if (acctOf(x) !== accId) continue;
    const cur = s.assets[x.assetId]?.currency || base;
    const gross = x.qty * x.price, fees = Number(x.fees) || 0;
    byCur[cur] = (byCur[cur] || 0) + (x.type === "BUY" ? -(gross + fees) : x.type === "SELL" ? gross - fees : 0);
  }
  let total = 0, missingFx = false;
  for (const [cur, amt] of Object.entries(byCur)) {
    if (Math.abs(amt) < 0.005) { delete byCur[cur]; continue; }
    const fx = cachedFx(cur, base);
    if (fx == null) missingFx = true;
    total += amt * (fx ?? 1);
  }
  return { total, byCur, missingFx };
}
const isTracked = (accId) => (getState().cashFlows || []).some((f) => f.accountId === accId);
const accCash = (a) => { const c = computedCash(a.id); return c ? Math.max(0, c.total) : Number(a.cash) || 0; };
const inView = (a) => { const v = viewAcc(); return v === "all" || a.id === v; };
// viewCash = espèces des comptes titres (servent à acheter) ; viewSavings = argent des comptes d'épargne (à part)
const viewCash = () => accounts().filter((a) => inView(a) && !isSavings(a)).reduce((n, a) => n + accCash(a), 0);
const viewSavings = () => accounts().filter((a) => inView(a) && isSavings(a)).reduce((n, a) => n + accCash(a), 0);
const hasSavings = () => accounts().some(isSavings);
const syncCash = (s) => { s.settings.cash = Math.round(s.accounts.reduce((n, a) => n + (Number(a.cash) || 0), 0) * 100) / 100; };
function applyAccFields(s, f) {
  // le 1er compte garde son id : les anciennes opérations sans compte lui restent rattachées
  for (const a of s.accounts) {
    const n = f.get("accname:" + a.id), c = f.get("acccash:" + a.id), ty = f.get("acctype:" + a.id);
    if (n != null) a.name = String(n).trim();
    if (ty === "savings" || ty === "broker") a.type = ty;
    if (c != null && c !== "") a.cash = Math.max(0, +c || 0);
  }
  syncCash(s);
}
function accFilter() {
  if (accounts().length < 2) return "";
  const v = viewAcc();
  return `<div class="accfilter">${[{ id: "all", name: t("allAccounts") }, ...accounts()].map((a) =>
    `<button type="button" class="period ${a.id === v ? "active" : ""}" data-acc="${esc(a.id)}">${esc(a.id === "all" ? a.name : accName(a))}</button>`).join("")}</div>`;
}

function compute() {
  const s = getState();
  const st = s.settings;
  const positions = computePositions(visibleTx());
  const ids = new Set([...Object.values(positions).filter((p) => p.qty > 0).map((p) => p.assetId), ...s.watch]);
  const rows = [];
  let totalBase = viewCash(), investedBase = 0, missingFx = false;

  for (const id of ids) {
    const asset = s.assets[id];
    if (!asset) continue;
    const candles = cachedCandles(asset);
    const position = positions[id]?.qty > 0 ? positions[id] : null;
    const fx = cachedFx(asset.currency, st.baseCurrency);
    if (fx == null) missingFx = true;
    const price = extendedPrice(asset) ?? (candles?.length ? candles[candles.length - 1].close : null);
    if (position && price != null) {
      totalBase += position.qty * price * (fx ?? 1);
      investedBase += position.cost * (fx ?? 1);
    }
    rows.push({ id, asset, candles, position, fx: fx ?? 1, price });
  }
  for (const r of rows) {
    // l'advisor raisonne dans la devise du titre
    r.a = advise({
      candles: r.candles,
      news: cachedNews(r.asset),
      position: r.position,
      portfolioValue: totalBase / r.fx,
      cash: viewCash() / r.fx,
      settings: st,
      alert: s.alerts[r.id],
    });
    // signal d'achat bloqué faute de liquidités : l'épargne suffirait-elle ? (calcul local, sans IA)
    const sav = accounts().filter(isSavings).reduce((n, a) => n + accCash(a), 0);
    if (sav > 0 && r.a.qty === 0 && (r.a.action === "WAIT" || r.a.action === "HOLD") && r.a.score >= st.buyScore && r.price) {
      const alt = advise({ candles: r.candles, news: cachedNews(r.asset), position: r.position, portfolioValue: totalBase / r.fx,
        cash: (viewCash() + sav) / r.fx, settings: st, alert: s.alerts[r.id] });
      if (alt.qty > 0) {
        const amt = alt.qty * r.price * r.fx;
        r.a.reasons.unshift({ pts: 0, key: true, txt: t("k_fromSavings", { n: alt.qty, amt: money(amt, st.baseCurrency) }) });
        r.a.fromSavings = { qty: alt.qty, amt };
      }
    }
    // placement à valeur manuelle : pas de cours quotidien, donc pas de conseil
    if (r.asset.manual) r.a = { action: "HOLD", qty: 0, score: 0, reasons: [{ pts: 0, txt: t("manualNoAdvice") }], ind: null, levels: {}, price: r.price, alerts: [], urgent: false };
  }
  rows.sort((x, y) => (y.a.urgent - x.a.urgent) || (ACTIONS[x.a.action].rank - ACTIONS[y.a.action].rank) || Math.abs(y.a.score) - Math.abs(x.a.score));
  return { rows, positions, totalBase, investedBase, missingFx };
}

// ---------- rafraîchissement réseau ----------
async function refreshAll(force = false) {
  if (busy) return;
  const s = getState();
  if (!dataReady()) { toast(t("configureSource"), "warn"); return; }
  busy = true;
  render();
  const { rows } = compute();
  const currencies = [...new Set([...rows.map((r) => r.asset.currency), ...(s.cashFlows || []).map((f) => f.currency)].filter(Boolean))];
  let done = 0, errors = 0;
  const progress = () => { const el = $("#progress"); if (el) el.textContent = t("updating", { done, total: rows.length }); };
  progress();
  try {
    await Promise.all(currencies.map((c) => getFx(c, s.settings.baseCurrency)));
    await Promise.all(rows.map(async (r) => {
      try {
        const res = await loadAsset(r.asset, force);
        if (res.error) errors++;
      } catch (e) {
        errors++;
        console.warn(r.asset.symbol, e);
        toast(`${r.asset.symbol} : ${e.message}`, "bad");
      }
      done++;
      progress();
    }));
  } finally {
    busy = false;
    update((st) => { st.lastRefresh = Date.now(); });
    if (!errors) toast(t("dataUpToDate"), "good");
  }
}

// Taux de change manquants (nouvelle devise, nouveau titre…) : chargés en arrière-plan, puis on redessine.
// Sans eux, un montant en $ serait compté comme s'il était en €.
let fxLoading = false;
async function ensureFx() {
  if (fxLoading) return;
  const s = getState(), base = s.settings.baseCurrency;
  const curs = [...new Set([...Object.values(s.assets).map((a) => a.currency), ...(s.cashFlows || []).map((f) => f.currency)])]
    .filter((c) => c && c !== base && cachedFx(c, base) == null);
  if (!curs.length) return;
  fxLoading = true;
  try { await Promise.all(curs.map((c) => getFx(c, base).catch(() => null))); } finally { fxLoading = false; }
  if (curs.some((c) => cachedFx(c, base) != null)) render();
}

// ---------- rendu ----------
function renderChrome() {
  applyDocumentLang();
  document.title = "Action Advisor";
  const navs = { portfolio: ["◧", "navPortfolio"], signals: ["⚑", "navSignals"], news: ["☰", "navNews"], guide: ["?", "navGuide"], settings: ["⚙", "navSettings"] };
  document.querySelectorAll("nav button").forEach((b) => {
    const [icon, key] = navs[b.dataset.tab];
    b.innerHTML = `<span>${icon}</span>${esc(t(key))}`;
    b.classList.toggle("active", b.dataset.tab === view.tab);
  });
  $("#refresh").setAttribute("aria-label", t("refresh"));
  $("#add-btn").setAttribute("aria-label", t("add"));
  $("#acc-btn").setAttribute("aria-label", t("accountsTitle"));
}

function render() {
  const s = getState();
  const data = compute();
  liveTotal = data.totalBase;
  if (data.missingFx) ensureFx();
  const app = $("#app");
  renderChrome();
  const gain = data.totalBase - viewCash() - data.investedBase;
  const savAcc = accounts().find((a) => a.id === viewAcc() && isSavings(a));
  const statusHtml = `<div class="status">${busy ? `<span id="progress">${t("updatingShort")}</span>` : s.lastRefresh ? t("refreshedAgo", { ago: ago(s.lastRefresh) }) : t("neverRefreshed")}
      ${data.missingFx ? " · " + t("fxMissing") : ""}</div>`;
  if (savAcc) {
    // compte d'épargne affiché seul : son solde s'appelle « Épargne », plus l'argent versé et les intérêts
    const base = s.settings.baseCurrency;
    const fl = (s.cashFlows || []).filter((f) => f.accountId === savAcc.id);
    const conv = (f) => f.amount * (cachedFx(f.currency, base) ?? 1);
    const net = fl.filter((f) => f.kind !== "DIV").reduce((n, f) => n + conv(f), 0);
    const intr = fl.filter((f) => f.kind === "DIV").reduce((n, f) => n + conv(f), 0);
    $("#summary").innerHTML = `${accFilter()}
    <div class="kpi"><span>${term("savings", t("savings"))}</span><b>${money(accCash(savAcc), base)}</b></div>
    <div class="kpi"><span>${t("netDeposits")}</span><b>${fl.length ? money(net, base) : "—"}</b></div>
    <div class="kpi"><span>${t("interestReceived")}</span><b class="${tone(intr)}">${fl.length ? money(intr, base) : "—"}</b></div>
    ${statusHtml}`;
  } else
  $("#summary").innerHTML = `${accFilter()}
    ${viewAcc() === "all" && hasSavings()
      ? `<div class="kpi"><span>${term("wealth", t("wealth"))}</span><b>${money(data.totalBase + viewSavings(), s.settings.baseCurrency)}</b></div>`
      : `<div class="kpi"><span>${term("totalValue", t("totalValue"))}</span><b>${money(data.totalBase, s.settings.baseCurrency)}</b></div>`}
    <div class="kpi"><span>${term("unrealized", t("unrealized"))}</span><b class="${tone(gain)}">${money(gain, s.settings.baseCurrency)}</b></div>
    <div class="kpi"><span>${term("cash", t("cash"))}</span><b>${money(viewCash(), s.settings.baseCurrency)}</b></div>
    ${statusHtml}`;
  $("#refresh").disabled = busy;
  // Réglages : seulement les réglages (pas de comptes, de montants ni de bouton +)
  const inSettings = view.tab === "settings" || view.tab === "guide";
  $("#summary").hidden = inSettings;
  $("#add-btn").hidden = inSettings;

  if (view.tab === "portfolio") { app.innerHTML = renderPortfolio(data); drawPortfolio(); }
  else if (view.tab === "signals") app.innerHTML = renderSignals(data);
  else if (view.tab === "news") app.innerHTML = renderNews(data);
  else if (view.tab === "guide") app.innerHTML = renderGuide();
  else if (view.tab === "settings" && !$("#settings")?.dataset.dirty) app.innerHTML = renderSettings();
  // on ne reconstruit pas une fiche dont le formulaire est en cours de saisie
  if (view.detail && !$("#alert-form")?.dataset.dirty) openDetail(view.detail, data, true);
}

// ---------- logos d'entreprise ----------
// Logo par symbole (financialmodelingprep, sans clé). Absent ou trop petit (flou) → logo par défaut : initiale sur rond coloré.
const LOGO_FAIL_KEY = "aa:logofail";
let logoFail = new Set();
const LOGO_BAD = ["WGS"]; // logos connus comme faux ou moches → logo par défaut
try { logoFail = new Set(JSON.parse(localStorage.getItem(LOGO_FAIL_KEY) || "[]")); } catch {}
function logo(asset, cls = "") {
  const sym = String(asset?.symbol || "?").toUpperCase();
  let h = 0; for (const ch of sym) h = (h * 31 + ch.charCodeAt(0)) % 360;
  const img = asset?.manual || logoFail.has(sym) || LOGO_BAD.includes(sym) ? "" : `<img class="logo-img" alt="" loading="lazy" data-sym="${esc(sym)}" src="https://financialmodelingprep.com/image-stock/${encodeURIComponent(sym)}.png">`;
  return `<span class="logo ${cls}" style="--h:${h}" aria-hidden="true"><i>${esc(sym.replace(/[^A-Z0-9]/g, "").charAt(0) || "?")}</i>${img}</span>`;
}
const markLogoFail = (img) => {
  img.remove();
  logoFail.add(img.dataset.sym);
  try { localStorage.setItem(LOGO_FAIL_KEY, JSON.stringify([...logoFail].slice(-500))); } catch {}
};
document.addEventListener("load", (e) => {
  const img = e.target;
  if (!img.classList?.contains("logo-img")) return;
  if (img.naturalWidth < 64) markLogoFail(img); else img.classList.add("ok");
}, true);
document.addEventListener("error", (e) => { if (e.target.classList?.contains("logo-img")) markLogoFail(e.target); }, true);

// jauge « moment d'achat »
function timingPill(tm) {
  if (!tm) return "";
  return `<span class="tpill ${tm.level}">${term("buyTiming", t("buyTiming"))} <b>${tm.score}</b> · ${esc(t("bt_" + tm.level))}</span>`;
}
function timingBlock(tm) {
  if (!tm) return "";
  return `<section class="timing">
    <h3>${term("buyTiming", t("buyTiming"))}</h3>
    <div class="tgauge"><div class="tbar ${tm.level}" style="width:${tm.score}%"></div></div>
    <p><b class="tlabel ${tm.level}">${tm.score}/100 · ${esc(t("bt_" + tm.level))}</b></p>
    <ul class="reasons">${tm.reasons.map((x) => `<li class="${tone(x.pts)}"><b>${x.pts > 0 ? "+" : ""}${x.pts}</b> ${esc(x.txt)}</li>`).join("")}</ul>
  </section>`;
}

function badge(a) {
  const A = ACTIONS[a.action];
  const q = a.qty ? ` ${qtyTxt(a.qty)}` : "";
  return `<span class="badge ${A.tone}">${esc(actLabel(a.action))}${q}</span>`;
}

function sparkline(candles, w = 90, h = 30) {
  if (!candles?.length) return `<span class="spark"></span>`;
  const c = candles.slice(-60).map((x) => x.close);
  const min = Math.min(...c), max = Math.max(...c), span = max - min || 1;
  const pts = c.map((v, i) => `${((i / (c.length - 1)) * w).toFixed(1)},${(h - ((v - min) / span) * h).toFixed(1)}`).join(" ");
  const up = c[c.length - 1] >= c[0];
  return `<svg class="spark ${up ? "good" : "bad"}" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>`;
}

function renderPortfolio({ rows }) {
  const held = rows.filter((r) => r.position);
  const watched = rows.filter((r) => !r.position);
  if (!held.length && !watched.length) {
    return `<div class="empty"><h2>${t("noStock")}</h2><p>${t("tapPlus")}</p>
      ${dataReady() ? "" : `<p>${t("startSettings")}</p>`}</div>`;
  }
  const heldHtml = held.map((r) => {
    const p = r.position, price = r.price;
    const g = price != null ? price / p.avgPrice - 1 : null;
    const val = price != null ? p.qty * price : null, base = getState().settings.baseCurrency;
    return `<li class="card" data-open="${esc(r.id)}">
      <div class="row1">${logo(r.asset)}<b>${esc(r.asset.symbol)}</b><span class="muted name">${esc(r.asset.name)}</span>${badge(r.a)}</div>
      <div class="info"><span class="muted">${qtyTxt(p.qty)} × ${term("avgCost", t("avgCost"))}</span> ${money(p.avgPrice, r.asset.currency)}</div>
      ${val != null ? `<div class="info"><span class="muted">${term("posValue", t("posValue"))}</span> <b>${money(val, r.asset.currency)}</b>${base !== r.asset.currency ? ` <span class="muted">(${money(val * r.fx, base)})</span>` : ""}
        · <span class="${tone(val - p.cost)}">${val - p.cost >= 0 ? "+" : ""}${money(val - p.cost, r.asset.currency)}</span></div>` : ""}
      ${r.a.timing ? `<div class="info">${timingPill(r.a.timing)}</div>` : ""}
      <div class="chartrow">${sparkline(r.candles)}<div class="end"><b>${money(price, r.asset.currency)}</b><br><span class="${tone(g)}">${pctTxt(g)}</span></div></div>
      ${r.a.urgent ? `<div class="alert">${esc(r.a.reasons[0]?.txt)}${r.a.alerts.map((x) => " · " + esc(x)).join("")}</div>` : ""}
    </li>`;
  }).join("");
  const watchHtml = watched.map((r) => {
    const m = r.a.ind?.perf1m;
    return `<li class="card" data-open="${esc(r.id)}">
      <div class="row1">${logo(r.asset)}<b>${esc(r.asset.symbol)}</b><span class="muted name">${esc(r.asset.name)}</span>${badge(r.a)}</div>
      <div class="info muted small">${r.candles?.length ? `${t("oneMonth")} : <span class="${tone(m)}">${pctTxt(m)}</span>` : t("pricesNotLoaded")}</div>
      ${r.a.timing ? `<div class="info">${timingPill(r.a.timing)}</div>` : ""}
      <div class="chartrow">${sparkline(r.candles)}<div class="end"><b>${money(r.price, r.asset.currency)}</b></div></div>
      ${r.a.urgent ? `<div class="alert">${r.a.alerts.map(esc).join(" · ")}</div>` : ""}
    </li>`;
  }).join("");
  // vue « Tous » : synthèse seulement (courbe + répartition, dont chaque ligne ouvre la fiche) ; les listes restent dans chaque compte et dans Signaux
  if (viewAcc() === "all" && held.length) return `${visibleTx().length ? pfShell() : ""}${allocHtml(held)}<p class="muted small">${t("allHint")}</p>`;
  return `${visibleTx().length ? pfShell() : ""}${allocHtml(held)}${held.length ? `<h3>${t("myPositions")}</h3><ul class="list">${heldHtml}</ul>` : `<p class="muted">${t("noPositionYet")}</p>`}
    ${watched.length ? `<h3>${t("watchlist")}</h3><ul class="list">${watchHtml}</ul>` : ""}`;
}

function renderSignals({ rows }) {
  if (!rows.length) return `<div class="empty"><p>${t("nothingToAnalyze")}</p></div>`;
  return `<div class="toolbar"><button class="btn ai" id="ai-portfolio">${t("aiPortfolioBtn")}</button></div>
    <div id="ai-portfolio-out">${renderAIPortfolio(view.aiPortfolio)}</div>
    <ul class="list">${rows.map((r) => `
      <li class="card" data-open="${esc(r.id)}">
        <div class="row1">${logo(r.asset)}<b>${esc(r.asset.symbol)}</b><span class="muted name">${esc(r.asset.name)}</span>${badge(r.a)}</div>
        <div class="row2 small">
          <span>${term("score", t("score"))} <b class="${tone(r.a.score)}">${r.a.score > 0 ? "+" : ""}${r.a.score}</b></span>
          <span>${t("stop")} ${num(r.a.levels.stop)}</span>
          <span>${t("target")} ${num(r.a.levels.target)}</span>
          ${r.a.levels.buyZone ? `<span>${t("buyZone")} ${num(r.a.levels.buyZone)}</span>` : ""}
        </div>
        <div class="muted small">${esc(r.a.reasons[0]?.txt || "")}</div>
      </li>`).join("")}</ul>
    <p class="disclaimer">${t("disclaimer")}</p>`;
}

// ---------- guide / lexique ----------
const gl = () => (["fr", "en", "fa"].includes(lang()) ? lang() : "en");
// libellé touchable : affiche la définition du terme
const term = (key, label) => `<span class="term" data-term="${key}">${label}</span>`;
function renderGuide() {
  const L = gl();
  return `<section class="guide">
    ${SECTIONS.map((sec) => `<h3>${esc(sec[L])}</h3>
      <table class="gloss">${sec.keys.map((k) => `<tr><th>${esc(TERMS[k][L][0])}</th><td>${esc(TERMS[k][L][1])}</td></tr>`).join("")}</table>`).join("")}
    <h3>${{ fr: "Petit cours : comprendre les indicateurs", en: "Mini course: understanding the indicators", fa: "درس کوتاه: آشنایی با شاخص‌ها" }[L]}</h3>
    <div class="course card">${COURSE[L]}</div>
  </section>`;
}
function showTerm(key) {
  const d = TERMS[key];
  if (!d) return;
  const [name, def] = d[gl()];
  let dlg = $("#term-dlg");
  if (!dlg) { dlg = document.createElement("dialog"); dlg.id = "term-dlg"; document.body.appendChild(dlg); dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); }); }
  dlg.innerHTML = `<div class="term-box"><b>${esc(name)}</b><p>${esc(def)}</p>
    <div class="actions"><button class="btn" data-term-guide>${esc(t("navGuide"))}</button><button class="btn primary" data-term-close>OK</button></div></div>`;
  if (!dlg.open) dlg.showModal();
}

function renderNews({ rows }) {
  const items = [];
  for (const r of rows) for (const n of cachedNews(r.asset).slice(0, 10)) items.push({ ...n, sym: r.asset.symbol, s: scoreHeadline(n.title) });
  items.sort((a, b) => b.datetime - a.datetime);
  if (!items.length) return `<div class="empty"><p>${t("noNews")}</p></div>`;
  return `<ul class="list news">${items.slice(0, 80).map((n) => `
    <li><a href="${esc(n.url)}" target="_blank" rel="noopener noreferrer">
      <span class="dot ${n.s > 0.15 ? "good" : n.s < -0.15 ? "bad" : "neutral"}"></span>
      <span class="sym">${esc(n.sym)}</span> <bdi>${esc(n.title)}</bdi>
      <span class="muted small"> — ${esc(n.source)} · ${ago(n.datetime)}</span></a></li>`).join("")}</ul>`;
}

function field(key, label, type = "number", extra = "") {
  const v = getState().settings[key];
  return `<label>${label}<input name="${key}" type="${type}" value="${esc(v)}" ${extra}></label>`;
}
const getLink = (url) => ` <a href="${url}" target="_blank" rel="noopener">${t("get")}</a>`;

function renderSettings() {
  const st = getState().settings;
  const u = aiUsageSafe();
  return `<form id="settings" class="settings" autocomplete="off">
    <h3>${t("language")}</h3>
    <label>${t("language")}<select name="lang">${LANGS.map((l) => `<option value="${l.id}" ${l.id === (st.lang || "fr") ? "selected" : ""}>${l.label}</option>`).join("")}</select></label>

    <h3>${t("currencyL")}</h3>
    <label>${t("baseCurrency")}<select name="baseCurrency">${["EUR", "USD", "GBP", "CHF"].map((c) => `<option ${c === st.baseCurrency ? "selected" : ""}>${c}</option>`).join("")}</select></label>

    <h3>${t("riskRules")}</h3>
    ${field("riskPerTradePct", t("riskPerTrade"), "number", 'step="0.1" min="0.1"')}
    ${field("targetPositionPct", t("targetWeight"), "number", 'step="1" min="1"')}
    ${field("maxPositionPct", t("maxWeight"), "number", 'step="1" min="1"')}
    ${field("stopAtrMult", t("trailingStop"), "number", 'step="0.1" min="0.5"')}
    ${field("takeProfitPct", t("takeProfit"), "number", 'step="1" min="1"')}
    ${field("buyScore", t("buyScoreL"), "number", 'step="1"')}
    ${field("sellScore", t("sellScoreL"), "number", 'step="1"')}

    <h3>${t("marketData")}</h3>
    <label>${t("priceSource")}<select name="dataProvider">
      <option value="yahoo" ${st.dataProvider === "yahoo" ? "selected" : ""}>${t("srcYahoo")}</option>
      <option value="twelvedata" ${st.dataProvider === "twelvedata" ? "selected" : ""}>${t("srcTd")}</option>
    </select></label>
    ${field("proxyUrl", t("relayUrl"), "url", 'placeholder="https://…workers.dev" dir="ltr"')}
    ${field("twelveDataKey", t("tdKey") + getLink("https://twelvedata.com/pricing"), "password", 'dir="ltr"')}
    ${field("finnhubKey", t("fhKey") + getLink("https://finnhub.io/register"), "password", 'dir="ltr"')}
    ${field("priceRefreshMinutes", t("priceCache"), "number", 'min="5"')}
    ${field("newsRefreshMinutes", t("newsCache"), "number", 'min="15"')}

    <h3>${t("aiSection")}</h3>
    <label>${t("aiProvider")}<select name="aiProvider">
      <option value="anthropic" ${st.aiProvider !== "openai" ? "selected" : ""}>Anthropic (Claude)</option>
      <option value="openai" ${st.aiProvider === "openai" ? "selected" : ""}>OpenAI</option>
    </select></label>
    <fieldset class="ai-group" data-provider="anthropic" ${st.aiProvider === "openai" ? "hidden" : ""}>
      ${field("anthropicKey", t("anthropicKey") + getLink("https://console.anthropic.com/settings/keys"), "password", 'dir="ltr"')}
      <label>${t("claudeModel")}<select name="aiModel">${AI_MODELS.map((m) => `<option value="${m.id}" ${m.id === st.aiModel ? "selected" : ""}>${esc(m.label)}</option>`).join("")}</select></label>
    </fieldset>
    <fieldset class="ai-group" data-provider="openai" ${st.aiProvider === "openai" ? "" : "hidden"}>
      ${field("openaiKey", t("openaiKey") + getLink("https://platform.openai.com/api-keys"), "password", 'dir="ltr"')}
      <label>${t("openaiModel")}
        <span class="inline-row"><input name="openaiModel" list="oai-models" value="${esc(st.openaiModel)}" placeholder="${esc(t("loadListPh"))}" autocomplete="off" dir="ltr">
        <button type="button" class="btn" id="oai-load">${t("loadList")}</button></span>
      </label>
      <datalist id="oai-models"></datalist>
      <p class="muted small" id="oai-hint">${t("oaiHint")}</p>
    </fieldset>
    ${field("aiMonthlyTokenBudget", t("monthlyBudget"), "number", 'step="10000" min="0"')}
    ${field("aiCacheHours", t("aiCacheHours"), "number", 'min="1"')}
    <p class="muted small">${t("usageLine", { calls: u.calls, total: u.total.toLocaleString(locale()), budget: u.budget.toLocaleString(locale()) })}${u.estCostUsd != null ? ` (≈ ${u.estCostUsd.toFixed(3)} $)` : " — " + t("usageCostOpenai")}.</p>

    <div class="actions">
      <button type="submit" class="btn primary">${t("save")}</button>
      <button type="button" class="btn" id="export">${t("export")}</button>
      <label class="btn">${t("import")}<input type="file" id="import" accept="application/json" hidden></label>
      <button type="button" class="btn" id="purge">${t("purge")}</button>
      <button type="button" class="btn" id="reset-rules">${t("resetRules")}</button>
    </div>
    <p class="muted small">${t("purgeHelp")}</p>
    <p class="muted small">${t("localData")}</p>
    <button type="button" class="btn bad" id="reset-data">${t("resetData")}</button>
    <h3>${t("shareTitle")}</h3>
    <button type="button" class="btn primary" id="share-app">${t("shareBtn")}</button>
  </form>`;
}

// ---------- partager l'appli ----------
const APP_URL = "https://unit-m.github.io/action-advisor/";
const shareText = () => t("shareMsg", { url: APP_URL });
function openShare() {
  let dlg = $("#term-dlg");
  if (!dlg) { dlg = document.createElement("dialog"); dlg.id = "term-dlg"; document.body.appendChild(dlg); dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); }); }
  dlg.innerHTML = `<div class="term-box"><b>${esc(t("shareBtn"))}</b>
    <p class="share-text">${esc(shareText())}</p>
    <div class="actions"><button class="btn" data-share-copy>${esc(t("copy"))}</button>${navigator.share ? `<button class="btn primary" data-share-send>${esc(t("send"))}</button>` : ""}<button class="btn" data-term-close>OK</button></div></div>`;
  if (!dlg.open) dlg.showModal();
}

let aiMod = null;
async function loadAI() {
  if (!aiMod) aiMod = await import("./ai.js");
  return aiMod;
}
function aiUsageSafe() {
  if (aiMod) return aiMod.usage();
  const s = getState();
  const cur = s.aiUsage.month === new Date().toISOString().slice(0, 7) ? s.aiUsage : { input: 0, output: 0, calls: 0 };
  const [pi, po] = AI_MODELS.find((m) => m.id === s.settings.aiModel)?.price || [0, 0];
  const est = s.settings.aiProvider === "openai" ? null : ((cur.input || 0) * pi + (cur.output || 0) * po) / 1e6;
  return { calls: cur.calls || 0, total: (cur.input || 0) + (cur.output || 0), budget: s.settings.aiMonthlyTokenBudget, estCostUsd: est };
}

// ---------- courbe interactive ----------
const PERIOD_LABEL = {
  fr: { "1D": "1J", "1W": "1S", "1M": "1M", "6M": "6M", "1Y": "1A", "2Y": "2A", "5Y": "5A", ALL: "Tout" },
  en: { "1D": "1D", "1W": "1W", "1M": "1M", "6M": "6M", "1Y": "1Y", "2Y": "2Y", "5Y": "5Y", ALL: "All" },
  fa: { "1D": "۱ روز", "1W": "۱ هفته", "1M": "۱ ماه", "6M": "۶ ماه", "1Y": "۱ سال", "2Y": "۲ سال", "5Y": "۵ سال", ALL: "همه" },
};
const periodLabel = (p) => (PERIOD_LABEL[getState().settings.lang] || PERIOD_LABEL.fr)[p];
let chartToken = 0;

// ---------- évolution du portefeuille (toutes les actions) ----------
const PF_DAYS = { "1D": 1, "1W": 6, "1M": 22, "6M": 127, "1Y": 253, "2Y": 505, ALL: Infinity };
const pfTried = new Set();
let pfLoading = false;
function pfShell() {
  return `<section class="chart-box pf" id="pf-box">
    <div class="pf-title"><b>${t("pfTitle")}</b>${hasSavings() ? ` <span class="muted small">${t("excludingSavings")}</span>` : ""}</div>
    <div class="periods">${Object.keys(PF_DAYS).map((p) => `<button type="button" class="period ${p === view.pfPeriod ? "active" : ""}" data-pfperiod="${p}">${esc(periodLabel(p))}</button>`).join("")}</div>
    <div class="chart-head"><b id="pf-val"></b> <span id="pf-chg"></span> <span class="muted small" id="pf-date"></span></div>
    <div id="pf-area" class="chart-area"><div class="chart-msg muted">${t("loading")}</div></div>
    <div class="legend small"><span class="l price">${term("posValue", t("posValue"))}</span><span class="l inv">${term("invested", t("invested"))}</span></div>
    <div class="grid2" id="pf-kpis"></div>
  </section>`;
}
// répartition : valeur de chaque ligne (et des liquidités) en % du total
function allocHtml(held) {
  const base = getState().settings.baseCurrency;
  // deux groupes qui partagent le même total : la bourse (actions + liquidités) et l'épargne (un compte par ligne)
  const stocks = held.filter((r) => r.price != null).map((r) => ({ id: r.id, asset: r.asset, label: r.asset.symbol, v: r.position.qty * r.price * r.fx }));
  const cash = viewCash();
  if (cash > 0) stocks.push({ label: t("cash"), v: cash, icon: "€", h: 140 });
  const savs = accounts().filter((a) => inView(a) && isSavings(a)).map((a) => ({ label: accName(a), v: accCash(a), icon: "🐷", h: 45 })).filter((x) => x.v > 0);
  stocks.sort((a, b) => b.v - a.v); savs.sort((a, b) => b.v - a.v);
  const all = [...stocks, ...savs];
  const total = all.reduce((n, x) => n + x.v, 0);
  if (all.length < 2 || !(total > 0)) return "";
  const max = Math.max(...all.map((x) => x.v));
  const pct = (v) => `${num((v / total) * 100, 1)} %`;
  const row = (x) => `<div class="arow" ${x.id ? `data-open="${esc(x.id)}"` : ""}>
      ${x.asset ? logo(x.asset) : `<span class="logo" style="--h:${x.h}" aria-hidden="true"><i>${x.icon}</i></span>`}
      <div class="amain"><div class="atop"><b>${esc(x.label)}</b><span><b>${pct(x.v)}</b> <span class="muted small">${money(x.v, base)}</span></span></div>
        <div class="abar ${x.icon === "🐷" ? "sav" : ""}"><div style="width:${((x.v / max) * 100).toFixed(1)}%"></div></div></div>
    </div>`;
  const group = (title, items) => {
    const sum = items.reduce((n, x) => n + x.v, 0);
    return `<div class="agroup"><span>${title}</span><span><b>${pct(sum)}</b> <span class="muted small">${money(sum, base)}</span></span></div>${items.map(row).join("")}`;
  };
  return `<section class="chart-box alloc">
    <div class="pf-title"><b>${t("allocTitle")}</b> <span class="muted small">${money(total, base)}</span></div>
    ${savs.length ? (stocks.length ? group(t("stockMarket"), stocks) : "") + group(t("savings"), savs) : stocks.map(row).join("")}
  </section>`;
}
// taux de change du jour d (ou du dernier jour connu avant)
const fxIdx = {};
function fxRateAt(cur, d) {
  const base = getState().settings.baseCurrency;
  if (!cur || cur === base) return 1;
  const ser = cachedFxSeries(cur, base);
  if (!ser) return cachedFx(cur, base);
  const k = cur + base;
  if (!fxIdx[k] || fxIdx[k].ser !== ser) fxIdx[k] = { ser, keys: Object.keys(ser).sort() };
  const keys = fxIdx[k].keys;
  let lo = 0, hi = keys.length - 1, best = null;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (keys[m] <= d) { best = keys[m]; lo = m + 1; } else hi = m - 1; }
  return ser[best ?? keys[0]];
}
async function loadPortfolioHistory(ids, currencies, weeklyIds = []) {
  if (pfLoading || !dataReady()) return;
  pfLoading = true;
  const base = getState().settings.baseCurrency;
  try {
    await Promise.all([
      ...currencies.map((c) => getFxSeries(c, base).catch(() => null)),
      ...ids.map((id) => getCandles(getState().assets[id]).catch(() => null)),
      ...weeklyIds.map((id) => getWeekly(getState().assets[id]).catch(() => null)),
    ]);
  } finally {
    pfLoading = false;
    if (view.tab === "portfolio") render();
  }
}
function drawPortfolio() {
  const box = $("#pf-box");
  if (!box) return;
  const s = getState(), base = s.settings.baseCurrency;
  const txAll = visibleTx();
  const ids = [...new Set(txAll.map((x) => x.assetId))].filter((id) => s.assets[id]);
  const candlesById = {};
  const missing = [];
  for (const id of ids) {
    const c = cachedCandles(s.assets[id]);
    if (c?.length) candlesById[id] = c;
    else if (!pfTried.has(id)) { pfTried.add(id); missing.push(id); }
  }
  // versements / retraits des comptes affichés : ces comptes sont « suivis » (valeur = actions + espèces)
  const v = viewAcc();
  const flows = (s.cashFlows || []).filter((f) => (v === "all" || f.accountId === v) && !accounts().some((a) => a.id === f.accountId && isSavings(a)));
  const tracked = new Set(flows.map((f) => f.accountId));
  // « Tout » : avant les 2 ans de cours journaliers, on complète avec 1 point par semaine
  const weeklyMissing = [];
  if (view.pfPeriod === "ALL") {
    const firstTx = {};
    for (const x of txAll) if (!firstTx[x.assetId] || x.date < firstTx[x.assetId]) firstTx[x.assetId] = x.date;
    for (const id of ids) {
      const c = candlesById[id];
      if (!c?.length || s.assets[id].manual || firstTx[id] >= c[0].date) continue;
      const wk = cachedWeekly(s.assets[id]);
      if (wk?.length) candlesById[id] = [...wk.filter((x) => x.date < c[0].date), ...c];
      else if (!pfTried.has("wk:" + id)) { pfTried.add("wk:" + id); weeklyMissing.push(id); }
    }
  }
  const curs = [...new Set([...ids.map((id) => s.assets[id].currency), ...flows.map((f) => f.currency)].filter((c) => c && c !== base))];
  const missingFx = curs.filter((c) => !cachedFxSeries(c, base) && !pfTried.has("fx:" + c));
  missingFx.forEach((c) => pfTried.add("fx:" + c));
  if (missing.length || missingFx.length || weeklyMissing.length) loadPortfolioHistory(missing, missingFx, weeklyMissing);

  const all = portfolioHistory({ transactions: txAll, assets: s.assets, candlesById, fxRate: fxRateAt, cashFlows: flows, tracked, acctOf });
  if (["1D", "1W", "1M"].includes(view.pfPeriod)) { drawPortfolioIntra(all, view.pfPeriod); return; }
  plotPortfolio(all.slice(-(PF_DAYS[view.pfPeriod] || 22)));
}

// 1J / 1S / 1M : plus de points (5 min, 15 min, 1 h). Positions et espèces de chaque jour reprises de l'historique journalier.
let pfIntraToken = 0;
async function drawPortfolioIntra(all, period) {
  const my = ++pfIntraToken;
  const s = getState(), area = $("#pf-area");
  if (!all.length) { area.innerHTML = `<div class="chart-msg muted">${t("pricesNotLoaded")}</div>`; return; }
  const txs = visibleTx();
  const ids = [...new Set(txs.map((x) => x.assetId))].filter((id) => s.assets[id] && !s.assets[id].manual);
  const now = computePositions(txs);
  const from = all.at(-Math.min(all.length, { "1D": 2, "1W": 7, "1M": 24 }[period]))?.date || "";
  // titres détenus à un moment de la période
  const used = ids.filter((id) => now[id]?.qty > 0 || txs.some((x) => x.assetId === id && x.date >= from));
  const series = await Promise.all(used.map((id) => getSeries(s.assets[id], period).catch(() => null)));
  if (my !== pfIntraToken || !$("#pf-area") || view.pfPeriod !== period) return;
  const dOf = (ts) => new Date(ts).toISOString().slice(0, 10);
  const times = [...new Set(series.flatMap((sr) => (sr?.points || []).map((x) => x.t)))].sort((a, b) => a - b);
  if (times.length < 2) { area.innerHTML = `<div class="chart-msg muted">${t("pricesNotLoaded")}</div>`; return; }
  // par jour : quantités détenues, point de l'historique, clôture journalière de chaque titre
  const histAt = (d) => { let h = null; for (const p of all) { if (p.date <= d) h = p; else break; } return h || all[0]; };
  const closeAt = (id, d) => { const c = cachedCandles(s.assets[id]) || []; let v = null; for (const x of c) { if (x.date <= d) v = x.close; else break; } return v; };
  const dayInfo = {};
  for (const d of new Set(times.map(dOf))) {
    const q = computePositions(txs, d), h = histAt(d);
    let stocks = 0;
    for (const id of used) {
      const px = closeAt(id, d), qty = q[id]?.qty || 0;
      if (qty > 0 && px != null) stocks += qty * px * (fxRateAt(s.assets[id].currency, d) ?? 1);
    }
    dayInfo[d] = { q, other: h.value - stocks, cost: h.cost, pnl0: h.pnl - h.value, realized: h.realized };
  }
  const idx = used.map(() => 0), cur = used.map((id, k) => series[k]?.base ?? series[k]?.points?.[0]?.close ?? null);
  const pts = times.map((tm) => {
    const d = dOf(tm), info = dayInfo[d];
    let v = info.other;
    used.forEach((id, k) => {
      const ps = series[k]?.points || [];
      while (idx[k] < ps.length && ps[idx[k]].t <= tm) cur[k] = ps[idx[k]++].close;
      const qty = info.q[id]?.qty || 0;
      if (qty > 0 && cur[k] != null) v += qty * cur[k] * (fxRateAt(s.assets[id].currency, d) ?? 1);
    });
    return { t: tm, value: v, cost: info.cost, pnl: v + info.pnl0, realized: info.realized,
      label: new Date(tm).toLocaleString(locale(), period === "1M" ? { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" } : { weekday: "short", hour: "2-digit", minute: "2-digit" }) };
  });
  plotPortfolio(pts, period === "1D");
}

function plotPortfolio(pts, hideCost = false) {
  const base = getState().settings.baseCurrency;
  // dernier point = exactement la « Valeur totale » du haut (mêmes cours et même taux de change que l'en-tête) :
  // l'historique utilise les cours de clôture et le taux du jour concerné, d'où de petits écarts sinon
  if (pts.length >= 2 && liveTotal != null) {
    const lp = pts[pts.length - 1], dv = liveTotal - lp.value;
    pts = [...pts.slice(0, -1), { ...lp, value: liveTotal, pnl: lp.pnl + dv }];
  }
  const area = $("#pf-area");
  if (pts.length < 2) { area.innerHTML = `<div class="chart-msg muted">${t(pfLoading ? "loading" : "pricesNotLoaded")}</div>`; return; }
  const sum = summarize(pts);
  const W = 340, H = 150, n = pts.length;
  const intraday = hideCost;
  // 1 jour : la ligne « investi » est souvent loin de la valeur ; l'inclure dans l'échelle aplatirait la courbe.
  // Si elle est loin, on la dessine collée au bord (haut ou bas) avec son montant, sans changer l'échelle.
  const hasCost = pts.every((p) => p.cost != null);
  const vMin = Math.min(...pts.map((p) => p.value)), vMax = Math.max(...pts.map((p) => p.value));
  const cMin = hasCost ? Math.min(...pts.map((p) => p.cost)) : 0, cMax = hasCost ? Math.max(...pts.map((p) => p.cost)) : 0;
  const vSpan = vMax - vMin || Math.abs(vMax) * 0.01 || 1;
  const pinned = intraday && hasCost && (cMin < vMin - vSpan || cMax > vMax + vSpan);
  const vals = pts.flatMap((p) => (hasCost && !pinned ? [p.value, p.cost] : [p.value]));
  const min = Math.min(...vals), max = Math.max(...vals), span = max - min || 1;
  const X = (i) => (i / (n - 1)) * W, Y = (v) => H - 6 - ((v - min) / span) * (H - 12);
  const pinY = cMax < vMin ? H - 2 : 2;
  const line = (key) => pts.map((p, i) => `${X(i).toFixed(1)},${(key === "cost" && pinned ? pinY : Y(p[key])).toFixed(1)}`).join(" ");
  const last = pts[n - 1];
  const up = last.cost != null ? last.value >= last.cost : sum.pnl >= 0;
  const fill = `M0,${H} ` + pts.map((p, i) => `L${X(i).toFixed(1)},${Y(p.value).toFixed(1)}`).join(" ") + ` L${W},${H} Z`;
  area.innerHTML = `<svg class="chart ${up ? "up" : "down"}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
      <path class="fill" d="${fill}"/>${hasCost ? `<polyline class="inv" points="${line("cost")}"/>` : ""}<polyline class="price" points="${line("value")}"/>
      <line class="cross" id="pf-cross" x1="0" x2="0" y1="0" y2="${H}" visibility="hidden"/></svg><div class="cross-dot" id="pf-dot" hidden></div>
      ${pinned ? `<div class="inv-pin ${pinY > 10 ? "bottom" : "top"}">${pinY > 10 ? "↓" : "↑"} ${t("invested")} ${money(last.cost, base)}</div>` : ""}`;
  const sign = (v) => (v >= 0 ? "+" : "");
  let show = (i) => {
    // écart avec la ligne pointillée « investi » à cette date (ce que l'œil compare sur la courbe) ;
    // 1 jour (pas de ligne investi) : variation depuis le début de la journée
    // 1 jour : la ligne n'est pas dessinée (elle écraserait les petites variations de la journée), mais l'écart est affiché pareil
    const p = pts[i], d = p.cost != null ? p.value - p.cost : p.pnl - pts[0].pnl;
    $("#pf-val").textContent = money(p.value, base);
    const c = $("#pf-chg"); c.textContent = `${sign(d)}${money(d, base)}${p.cost != null ? " " + t("vsInvested") : ""}`; c.className = tone(d);
    $("#pf-date").textContent = p.label || new Date(p.date + "T12:00:00").toLocaleDateString(locale(), { day: "numeric", month: "short", year: "numeric" });
  };
  // Performance et profit : du début de la période jusqu'au point touché (toute la période quand on lâche)
  let kpiAt = -1;
  const kpis = (i) => {
    if (i === kpiAt) return;
    kpiAt = i;
    const sm = i >= 1 ? summarize(pts.slice(0, i + 1)) : { perf: 0, pnl: 0, realized: 0, unrealized: 0 };
    $("#pf-kpis").innerHTML = `
    <div class="kpi"><span>${term("perfPf", t("performance"))}</span><b class="${tone(sm.perf)}">${pctTxt(sm.perf)}</b></div>
    <div class="kpi"><span>${term("pnl", t("pnl"))}</span><b class="${tone(sm.pnl)}">${sign(sm.pnl)}${money(sm.pnl, base)}</b>
      <small class="muted">${money(sm.realized, base)} ${t("realizedW")} · ${money(sm.unrealized, base)} ${t("unrealizedW")}</small></div>`;
  };
  const show0 = show;
  show = (i) => { show0(i); kpis(i); };
  show(n - 1);
  const svg = area.querySelector("svg"), cross = $("#pf-cross"), dot = $("#pf-dot");
  const onMove = (ev) => {
    const r = svg.getBoundingClientRect();
    const i = Math.max(0, Math.min(n - 1, Math.round(((ev.clientX - r.left) / r.width) * (n - 1))));
    cross.setAttribute("x1", X(i)); cross.setAttribute("x2", X(i)); cross.setAttribute("visibility", "visible");
    dot.style.left = `${(X(i) / W) * 100}%`; dot.style.top = `${(Y(pts[i].value) / H) * 100}%`; dot.hidden = false;
    show(i);
  };
  const onLeave = () => { cross.setAttribute("visibility", "hidden"); dot.hidden = true; show(n - 1); };
  svg.addEventListener("pointerdown", (ev) => { svg.setPointerCapture?.(ev.pointerId); onMove(ev); });
  svg.addEventListener("pointermove", onMove);
  svg.addEventListener("pointerup", onLeave);
  svg.addEventListener("pointerleave", onLeave);
  svg.addEventListener("pointercancel", onLeave);
}
function clearChartHead() {
  for (const id of ["chart-val", "chart-chg", "chart-date", "chart-legend"]) { const el = $("#" + id); if (el) el.textContent = ""; }
}

function chartShell() {
  return `<div class="chart-box">
    <div class="periods" role="tablist">${PERIODS.map((p) => `<button type="button" class="period ${p === view.chartPeriod ? "active" : ""}" data-period="${p}" role="tab" aria-selected="${p === view.chartPeriod}">${esc(periodLabel(p))}</button>`).join("")}</div>
    <div class="chart-head"><b id="chart-val"></b> <span id="chart-chg"></span> <span class="muted small" id="chart-date"></span></div>
    <div id="chart-area" class="chart-area"><div class="chart-msg muted">${t("loading")}</div></div>
    <div class="legend small" id="chart-legend"></div>
  </div>`;
}

// Dessine la courbe de la durée choisie et branche l'interaction (toucher / survoler = prix à cette date)
async function drawChart(r) {
  const my = ++chartToken;
  const area = $("#chart-area");
  if (!area) return;
  let series;
  try {
    series = await getSeries(r.asset, view.chartPeriod);
  } catch (e) {
    if (my === chartToken && $("#chart-area")) { clearChartHead(); $("#chart-area").innerHTML = `<div class="chart-msg muted">${esc(e.message)}</div>`; }
    return;
  }
  if (my !== chartToken || !$("#chart-area")) return; // une autre durée a été choisie entre-temps
  const pts = series.points;
  if (pts.length < 2) { clearChartHead(); $("#chart-area").innerHTML = `<div class="chart-msg muted">${t("pricesNotLoaded")}</div>`; return; }

  const W = 340, H = 180, cur = r.asset.currency;
  const closes = pts.map((p) => p.close);
  // moyennes mobiles et stop : seulement sur les durées en données journalières
  let m50 = [], m200 = [];
  const stopLvl = series.daily || series.hourly ? r.a.levels.stop : null;
  if (series.daily && series.candles?.length) {
    const all = series.candles.map((c) => c.close);
    m50 = sma(all, 50).slice(-pts.length);
    m200 = sma(all, 200).slice(-pts.length);
  } else if (series.hourly && series.candles?.length) {
    // points horaires : on reporte la moyenne journalière du jour de chaque point
    const all = series.candles.map((c) => c.close);
    const s50 = sma(all, 50), s200 = sma(all, 200), at = {};
    series.candles.forEach((c, i) => { at[c.date] = [s50[i], s200[i]]; });
    const dOf = (ts) => new Date(ts).toISOString().slice(0, 10);
    m50 = pts.map((p) => at[dOf(p.t)]?.[0] ?? null);
    m200 = pts.map((p) => at[dOf(p.t)]?.[1] ?? null);
  }
  // achats / ventes de ce titre sur la période affichée
  const n = pts.length;
  const dayOf = (ts) => new Date(ts).toISOString().slice(0, 10);
  const firstDay = dayOf(pts[0].t);
  const txs = visibleTx().filter((x) => x.assetId === r.asset.id && x.date >= firstDay);
  const txAt = {};
  for (const x of txs) {
    // courbes 1J / 1S / 1M : si l'heure est connue, le point se place au bon moment de la journée
    const ms = series.intraday && x.time ? txMs(x) : null;
    let i = ms != null ? pts.findIndex((p) => p.t >= ms) : pts.findIndex((p) => dayOf(p.t) >= x.date);
    if (ms != null && i > 0 && ms - pts[i - 1].t < pts[i].t - ms) i--; // point le plus proche
    if (i < 0) i = n - 1;
    (txAt[i] ||= []).push(x);
  }
  const vals = [...closes, ...m50, ...m200, stopLvl].filter((v) => v != null && isFinite(v));
  const min = Math.min(...vals), max = Math.max(...vals), span = max - min || 1;
  const X = (i) => (i / (n - 1)) * W;
  const Y = (v) => H - 6 - ((v - min) / span) * (H - 12);
  const line = (arr, cls) => {
    const p = arr.map((v, i) => (v == null ? null : `${X(i).toFixed(1)},${Y(v).toFixed(1)}`)).filter(Boolean).join(" ");
    return p ? `<polyline class="${cls}" points="${p}"/>` : "";
  };
  const first = series.base || closes[0], lastV = closes[n - 1];
  const up = lastV >= first;
  const areaPath = `M0,${H} ` + closes.map((v, i) => `L${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join(" ") + ` L${W},${H} Z`;
  $("#chart-area").innerHTML = `<svg class="chart ${up ? "up" : "down"}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${esc(t("chartLabel", { n }))}">
      <path class="fill" d="${areaPath}"/>
      ${stopLvl ? `<line class="stop" x1="0" x2="${W}" y1="${Y(stopLvl).toFixed(1)}" y2="${Y(stopLvl).toFixed(1)}"/>` : ""}
      ${line(m200, "m200")}${line(m50, "m50")}${line(closes, "price")}
      <line class="cross" id="cross" x1="0" x2="0" y1="0" y2="${H}" visibility="hidden"/>
    </svg>${Object.entries(txAt).flatMap(([i, list]) => list.map((x) =>
      `<div class="tx-dot ${x.type === "BUY" ? "buy" : "sell"}" style="left:${(X(+i) / W) * 100}%;top:${(Y(closes[+i]) / H) * 100}%"></div>`)).join("")}<div class="cross-dot" id="cross-dot" hidden></div>`;
  $("#chart-legend").innerHTML = `<span class="l price" data-term="price">${t("legendPrice")}</span>${txs.length ? `<span class="l txl buy" data-term="buySell">${t("buy")}</span><span class="l txl sell" data-term="buySell">${t("sell")}</span>` : ""}${m50.some((v) => v != null) ? `<span class="l m50" data-term="ma50">${t("ma50")}</span><span class="l m200" data-term="ma200">${t("ma200")}</span>` : ""}${stopLvl ? `<span class="l stop" data-term="stop">${t("stop")}</span>` : ""}`;

  const fmtDate = (ts) => new Date(ts).toLocaleString(locale(), series.hourly
    ? { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }
    : series.intraday
    ? { weekday: "short", hour: "2-digit", minute: "2-digit" }
    : { day: "numeric", month: "short", year: "numeric" });
  const show = (i) => {
    const v = closes[i], chg = v / first - 1;
    $("#chart-val").textContent = money(v, cur);
    const c = $("#chart-chg");
    c.textContent = pctTxt(chg);
    c.className = tone(chg);
    const near = [i, i - 1, i + 1].find((k) => txAt[k]);
    const txt = near != null ? " · " + txAt[near].map((x) => `${x.type === "BUY" ? t("buy") : t("sell")} ${qtyTxt(x.qty)} × ${money(x.price, cur)}`).join(", ") : "";
    $("#chart-date").textContent = fmtDate(pts[i].t) + txt;
  };
  show(n - 1);

  const svg = $("#chart-area svg");
  const cross = $("#cross"), dot = $("#cross-dot");
  const onMove = (ev) => {
    const rect = svg.getBoundingClientRect();
    const i = Math.max(0, Math.min(n - 1, Math.round(((ev.clientX - rect.left) / rect.width) * (n - 1))));
    const x = X(i), y = Y(closes[i]);
    cross.setAttribute("x1", x); cross.setAttribute("x2", x); cross.setAttribute("visibility", "visible");
    dot.style.left = `${(x / W) * 100}%`; dot.style.top = `${(y / H) * 100}%`; dot.hidden = false;
    show(i);
  };
  const onLeave = () => { cross.setAttribute("visibility", "hidden"); dot.hidden = true; show(n - 1); };
  svg.addEventListener("pointerdown", (ev) => { svg.setPointerCapture?.(ev.pointerId); onMove(ev); });
  svg.addEventListener("pointermove", onMove);
  svg.addEventListener("pointerup", onLeave);
  svg.addEventListener("pointerleave", onLeave);
  svg.addEventListener("pointercancel", onLeave);
}

// ---------- fiche détaillée ----------
function openDetail(id, data = compute(), silent = false) {
  view.detail = id;
  const s = getState();
  const r = data.rows.find((x) => x.id === id) || { id, asset: s.assets[id], fx: 1, a: advise({ settings: s.settings }), candles: s.assets[id] ? cachedCandles(s.assets[id]) : null };
  if (!r.asset) { view.detail = null; return; }
  const a = r.a, ind = a.ind || {}, cur = r.asset.currency;
  const tx = visibleTx().filter((x) => x.assetId === id).sort((x, y) => (txKeyT(x) < txKeyT(y) ? 1 : -1));
  const alert = s.alerts[id] || {};
  const news = cachedNews(r.asset).slice(0, 8);
  const dlg = $("#detail");
  const chartKey = `${id}|${view.chartPeriod}|${r.candles?.at(-1)?.date}|${r.candles?.at(-1)?.close}|${getState().settings.lang}`;
  const oldChart = dlg.querySelector(".chart-box");
  const keepChart = silent && oldChart && oldChart.dataset.key === chartKey && $("#chart-val")?.textContent;
  dlg.innerHTML = `<div class="sheet">
    <header><button class="close" data-close aria-label="${t("close")}">✕</button>
      ${logo(r.asset, "big")}<div><h2>${esc(r.asset.symbol)} ${badge(a)}</h2><div class="muted small">${esc(r.asset.name)} · ${esc(r.asset.exchange || "")} · ${esc(cur || "")}</div></div></header>
    ${r.candles?.length ? "" : `<div class="alert">
      <b>${t("pricesNotLoadedTitle")}</b><br>
      ${!dataReady()
        ? (getState().settings.dataProvider === "yahoo" ? t("relayEmpty") : t("tdKeyNeeded"))
        : esc(t("reason", { r: loadErrors[id] || t("notTriedYet") }))}
      <div class="actions"><button class="btn" id="retry-load">${t("retry")}</button><button class="btn" data-tab="settings">${t("navSettings")}</button></div>
    </div>`}
    ${r.candles?.length ? chartShell() : ""}
    ${r.position ? `<div class="grid3">
        <div><span class="muted small">${term("quantity", t("quantity"))}</span><b>${qtyTxt(r.position.qty)}</b></div>
        <div><span class="muted small">${term("avgCost", t("avgCost"))}</span><b>${money(r.position.avgPrice, cur)}</b></div>
        <div><span class="muted small">${term("unrealized", t("unrealizedShort"))}</span><b class="${tone((ind.price ?? r.price) - r.position.avgPrice)}">${pctTxt((ind.price ?? r.price) / r.position.avgPrice - 1)}</b></div>
      </div>` : ""}

    ${r.asset.manual ? `<section>
      <h3>${t("manualUpdate")}</h3>
      <form id="manual-form" class="inline">
        <label>${t("manualValue")}<input name="value" type="number" step="any" min="0" required value="${esc(r.price ?? "")}"></label>
        <label>${t("date")}<input name="date" type="date" required value="${today()}"></label>
        <button class="btn primary">${t("save")}</button>
      </form>
      <p class="muted small">${t("manualHelp")}</p>
    </section>` : ""}
    ${timingBlock(a.timing)}
    <section class="advice">
      <h3>${t("adviceRules")}</h3>
      <p><b>${esc(actLabel(a.action))}${a.qty ? " " + t("shares", { n: qtyTxt(a.qty) }) : ""}</b> — ${term("score", t("score"))} ${a.score > 0 ? "+" : ""}${a.score}/100</p>
      <div class="grid3">
        <div><span class="muted small">${term("stop", t("stop"))}</span><b>${num(a.levels.stop)}</b></div>
        <div><span class="muted small">${term("target", t("target"))}</span><b>${num(a.levels.target)}</b></div>
        <div><span class="muted small">${term("buyZone", t("buyZone"))}</span><b>${num(a.levels.buyZone)}</b></div>
      </div>
      <ul class="reasons">${a.reasons.map((x) => `<li class="${x.key ? "key" : tone(x.pts)}">${x.pts ? `<b>${x.pts > 0 ? "+" : ""}${x.pts}</b> ` : ""}${esc(x.txt)}</li>`).join("")}</ul>
      ${a.alerts?.length ? `<div class="alert">${a.alerts.map(esc).join("<br>")}</div>` : ""}
    </section>

    <section>
      <button class="btn ai" id="ai-asset">${esc(t("aiOn", { s: r.asset.symbol }))}</button>
      <div id="ai-asset-out"></div>
    </section>

    <section>
      <h3>${t("indicators")}</h3>
      <table class="ind">
        <tr><td>${term("rsi", "RSI 14")}</td><td>${num(ind.rsi14, 0)}</td><td>${term("atr", "ATR 14")}</td><td>${num(ind.atr14)}</td></tr>
        <tr><td>${term("ma50", t("ma50"))}</td><td>${num(ind.sma50)}</td><td>${term("ma200", t("ma200"))}</td><td>${num(ind.sma200)}</td></tr>
        <tr><td>${term("high52", t("high52"))}</td><td>${num(ind.high52)}</td><td>${term("low52", t("low52"))}</td><td>${num(ind.low52)}</td></tr>
        <tr><td>${term("perf", t("oneMonth"))}</td><td class="${tone(ind.perf1m)}">${pctTxt(ind.perf1m)}</td><td>${term("perf", t("oneYear"))}</td><td class="${tone(ind.perf1y)}">${pctTxt(ind.perf1y)}</td></tr>
        <tr><td>${term("volatility", t("volatility"))}</td><td>${ind.volatility != null ? num(ind.volatility * 100, 0) + " %" : "—"}</td><td>${term("news", t("newsShort"))}</td><td>${a.sentiment?.count ? `${a.sentiment.pos}+ / ${a.sentiment.neg}−` : "—"}</td></tr>
      </table>
    </section>

    <section>
      <h3>${t("priceAlerts")}</h3>
      <form id="alert-form" class="inline">
        <label>${t("ifBelow")}<input name="below" type="number" step="0.01" value="${esc(alert.below ?? "")}"></label>
        <label>${t("ifAbove")}<input name="above" type="number" step="0.01" value="${esc(alert.above ?? "")}"></label>
        <button class="btn">OK</button>
      </form>
    </section>

    ${news.length ? `<section><h3>${t("news")}</h3><ul class="list news">${news.map((n) => {
      const sc = scoreHeadline(n.title);
      return `<li><a href="${esc(n.url)}" target="_blank" rel="noopener noreferrer"><span class="dot ${sc > 0.15 ? "good" : sc < -0.15 ? "bad" : "neutral"}"></span><bdi>${esc(n.title)}</bdi> <span class="muted small">— ${esc(n.source)} · ${ago(n.datetime)}</span></a></li>`;
    }).join("")}</ul></section>` : ""}

    <section>
      <h3>${t("transactions")}</h3>
      <div class="actions"><button class="btn good" data-tx="BUY">${t("buyBtn")}</button><button class="btn bad" data-tx="SELL" ${r.position ? "" : "disabled"}>${t("sellBtn")}</button>
        ${s.watch.includes(id) ? `<button class="btn" id="unwatch">${t("unwatch")}</button>` : r.position ? "" : `<button class="btn" id="watch">${t("watch")}</button>`}</div>
      <ul class="tx">${tx.map((x) => `<li><span class="${x.type === "BUY" ? "good" : "bad"}">${x.type === "BUY" ? t("buy") : t("sell")}</span> ${x.date}${x.time ? " " + x.time : ""} · ${qtyTxt(x.qty)} × ${money(x.price, cur)}${x.fees ? ` (+${money(x.fees, cur)} ${t("fees")})` : ""}
        <button class="link" data-deltx="${esc(x.id)}">${t("delete")}</button></li>`).join("") || `<li class="muted">${t("none")}</li>`}</ul>
    </section>
  </div>`;
  if (!dlg.open) dlg.showModal();
  if (!silent) dlg.scrollTop = 0;
  if (r.candles?.length) {
    const box = dlg.querySelector(".chart-box");
    if (keepChart) box.replaceWith(oldChart); else { box.dataset.key = chartKey; drawChart(r); }
    dlg.querySelectorAll("[data-period]").forEach((b) => (b.onclick = () => {
      view.chartPeriod = b.dataset.period;
      const cb = dlg.querySelector(".chart-box");
      if (cb) cb.dataset.key = `${id}|${view.chartPeriod}|${r.candles?.at(-1)?.date}|${r.candles?.at(-1)?.close}|${getState().settings.lang}`;
      dlg.querySelectorAll("[data-period]").forEach((x) => {
        x.classList.toggle("active", x === b);
        x.setAttribute("aria-selected", x === b);
      });
      clearChartHead();
      $("#chart-area").innerHTML = `<div class="chart-msg muted">${t("loading")}</div>`;
      drawChart(r);
    }));
  }
  const prevAI = view.aiAsset?.[id];
  if (prevAI) {
    $("#ai-asset-out").innerHTML = renderAIAsset(prevAI, cur);
    const f = $("#ai-asset-force");
    if (f) f.onclick = () => runAIAsset(r, data, true);
  }

  // gestionnaires
  $("#ai-asset").onclick = () => runAIAsset(r, data);
  const retry = $("#retry-load");
  if (retry) retry.onclick = async () => {
    retry.disabled = true;
    retry.textContent = t("loading");
    try { await loadAsset(r.asset, true); toast(t("pricesLoaded"), "good"); } catch (e) { toast(e.message, "bad"); }
    render();
  };
  $("#alert-form").onsubmit = (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const below = parseFloat(f.get("below")), above = parseFloat(f.get("above"));
    delete e.target.dataset.dirty;
    update((st) => { st.alerts[id] = { below: isFinite(below) ? below : null, above: isFinite(above) ? above : null }; });
    toast(t("alertSaved"), "good");
  };
  dlg.querySelectorAll("[data-tx]").forEach((b) => (b.onclick = () => openTxForm(r.asset, b.dataset.tx, a)));
  dlg.querySelectorAll("[data-deltx]").forEach((b) => (b.onclick = () => {
    if (!confirm(t("deleteTxConfirm"))) return;
    update((st) => { st.transactions = st.transactions.filter((x) => x.id !== b.dataset.deltx); });
  }));
  const w = $("#watch"), uw = $("#unwatch");
  if (w) w.onclick = () => update((st) => { if (!st.watch.includes(id)) st.watch.push(id); });
  if (uw) uw.onclick = () => { update((st) => { st.watch = st.watch.filter((x) => x !== id); }); };
}

function renderAIAsset(x, cur) {
  if (x.error) return `<div class="alert">${esc(x.error)}</div>`;
  return `<div class="ai-box">
    <p><b>${esc(decLabel(x.decision))}${x.quantite ? " " + t("shares", { n: qtyTxt(+x.quantite) }) : ""}</b> · ${t("confidence", { n: x.confiance })}
      · ${x.accord_avec_regles ? t("agreesRules") : `<b>${t("disagreesRules")}</b>`}</p>
    <p>${esc(x.resume)}</p>
    ${x.moment_achat_ia != null ? `<p><b>${t("aiTiming")} : ${x.moment_achat_ia}/100</b>${x.avis_jauge ? ` — ${esc(x.avis_jauge)}` : ""}</p>` : ""}
    <div class="grid3">
      <div><span class="muted small">${t("limitPrice")}</span><b>${x.prix_limite ? money(x.prix_limite, cur) : "—"}</b></div>
      <div><span class="muted small">${t("stop")}</span><b>${x.stop ? money(x.stop, cur) : "—"}</b></div>
      <div><span class="muted small">${t("target")}</span><b>${x.objectif ? money(x.objectif, cur) : "—"}</b></div>
    </div>
    ${x.points_cles?.length ? `<h4>${t("keyPoints")}</h4><ul>${x.points_cles.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>` : ""}
    ${x.risques?.length ? `<h4>${t("risks")}</h4><ul>${x.risques.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>` : ""}
    <p class="muted small">${x._cached ? t("cachedOpinion", { ago: ago(x._at) }) : t("tokens", { n: x._tokens })} · ${esc(x._model || "")}
      ${x._cached ? ` · <button class="link" id="ai-asset-force">${t("askAgain")}</button>` : ""}</p>
  </div>`;
}

async function runAIAsset(r, data, force = false) {
  const out = $("#ai-asset-out");
  const missing = aiMissing(getState().settings);
  if (missing) { out.innerHTML = `<div class="alert">${esc(t(missing))}</div>`; return; }
  out.innerHTML = `<p class="muted">${t("aiRunning")}</p>`;
  try {
    const ai = await loadAI();
    const s = getState();
    const news = cachedNews(r.asset).length ? cachedNews(r.asset) : await getNews(r.asset).catch(() => []);
    const res = await ai.adviseAsset({
      asset: r.asset, a: r.a, position: r.position, news,
      portfolioValue: data.totalBase / r.fx, cash: viewCash() / r.fx, settings: s.settings, force,
    });
    (view.aiAsset ||= {})[r.id] = res;
  } catch (e) {
    (view.aiAsset ||= {})[r.id] = { error: e.message };
  }
  if (view.detail === r.id) {
    $("#ai-asset-out").innerHTML = renderAIAsset(view.aiAsset[r.id], r.asset.currency);
    const f = $("#ai-asset-force");
    if (f) f.onclick = () => runAIAsset(r, data, true);
  }
}

function renderAIPortfolio(x) {
  if (!x) return "";
  if (x.pending) return `<p class="muted">${t("aiReviewRunning")}</p>`;
  if (x.error) return `<div class="alert">${esc(x.error)}</div>`;
  return `<div class="ai-box"><p>${esc(x.synthese)}</p>
    <ol>${(x.priorites || []).map((p) => `<li><b>${esc(p.symbole)}</b> — ${esc(decLabel(p.decision))}${p.quantite ? ` ${p.quantite}` : ""} : ${esc(p.raison)}</li>`).join("")}</ol>
    <p><i>${esc(x.diversification)}</i></p>
    <p class="muted small">${x._cached ? t("cached", { ago: ago(x._at) }) : t("tokens", { n: x._tokens })}</p></div>`;
}

// Le résultat est gardé dans `view` : un rafraîchissement de l'écran pendant l'appel ne le perd pas.
async function runAIPortfolio() {
  const missing = aiMissing(getState().settings);
  if (missing) { view.aiPortfolio = { error: t(missing) }; render(); return; }
  view.aiPortfolio = { pending: true };
  render();
  try {
    const ai = await loadAI();
    const s = getState();
    const data = compute();
    view.aiPortfolio = await ai.reviewPortfolio({ rows: data.rows.filter((r) => r.a.ind), portfolioValue: data.totalBase, cash: viewCash(), settings: s.settings });
  } catch (e) {
    view.aiPortfolio = { error: e.message };
  }
  render();
}

// ---------- ajout / transaction ----------
// ---------- comptes : fiche d'un compte (nom, type, liquidités, versements / retraits) ----------
function openAccount(accId) {
  const dlg = $("#add");
  const s = getState(), base = s.settings.baseCurrency;
  const acc = accounts().find((a) => a.id === accId);
  if (!acc) {
    // « Tous » : liste des comptes, on choisit celui à ouvrir
    dlg.innerHTML = `<div class="sheet">
      <header><button class="close" data-close aria-label="${t("close")}">✕</button><h2>${t("accountsTitle")}</h2></header>
      <ul class="acclist">${accounts().map((a) => `<li><button type="button" class="accitem" data-accopen="${esc(a.id)}">
        <span class="logo" style="--h:${isSavings(a) ? 45 : 140}" aria-hidden="true"><i>${isSavings(a) ? "🐷" : "📈"}</i></span>
        <span class="amain"><b>${esc(accName(a))}</b><span class="muted small">${t(isSavings(a) ? "typeSavings" : "typeBroker")}</span></span>
        <b>${money(accCash(a), base)}</b><span class="muted">›</span></button></li>`).join("")}</ul>
      <div class="actions"><button type="button" class="btn" data-history="all">📜 ${t("historyTitle")}</button><button type="button" class="btn" data-newacc>${t("addAccount")}</button></div>
    </div>`;
    if (!dlg.open) dlg.showModal();
    return;
  }
  const sv = isSavings(acc), cc = computedCash(acc.id);
  const hasTx = s.transactions.some((x) => acctOf(x) === acc.id);
  const list = (s.cashFlows || []).filter((f) => f.accountId === acc.id).sort((a, b) => (a.date < b.date ? 1 : -1));
  const kindLabel = { DEP: t("flowDep"), WD: t("flowWd"), DIV: t("flowDiv") };
  dlg.innerHTML = `<div class="sheet">
    <header><button class="close" data-close aria-label="${t("close")}">✕</button><h2>${sv ? "🐷" : "📈"} ${esc(accName(acc))}</h2></header>
    <div class="sheet-links"><button type="button" class="link small" data-accopen="all">‹ ${t("accountsTitle")}</button>
      <button type="button" class="link small" data-history="${esc(acc.id)}">📜 ${t("historyTitle")}</button></div>
    <div class="autocash big"><span>${t(sv ? "balance" : "availableCash")}</span><b class="${cc && cc.total < 0 ? "bad" : ""}">${money(cc ? cc.total : Number(acc.cash) || 0, base)}</b>
      ${cc && Object.keys(cc.byCur).some((c) => c !== base) ? `<span class="muted small">(${Object.entries(cc.byCur).map(([c, v]) => money(v, c)).join(" + ")})</span>` : ""}
      <p class="muted small">${cc ? t(cc.total < 0 ? "cashNegative" : sv ? "savingsAuto" : "cashAuto") + (cc.missingFx ? " " + t("cashFxMissing") : "") : t(sv ? "savingsManual" : "cashManual")}</p></div>

    <h3>${t("flowsTitle")}</h3>
    <form id="flow-form" class="settings">
      <label>${t("flowType")}<select name="kind"><option value="DEP">${t("flowDep")}</option><option value="WD">${t("flowWd")}</option><option value="DIV">${t("flowDiv")}</option></select></label>
      <label>${t("flowAmount")}<input name="amount" type="number" step="0.01" min="0" required></label>
      <label>${t("currencyL")}<select name="currency">${["EUR", "USD", "GBP", "CHF"].map((c) => `<option ${c === base ? "selected" : ""}>${c}</option>`).join("")}</select></label>
      <label>${t("date")}<input name="date" type="date" required value="${today()}"></label>
      <button class="btn primary">${t("addFlow")}</button>
    </form>
    <p class="muted small">${t("flowsHelp")}</p>
    <div class="stmt">
      <h4>${t("stmtTitle")}</h4>
      <div class="actions">
        <label class="btn">📄 ${t("pickPdf")}<input type="file" id="stmt-file" accept=".csv,text/csv,application/pdf,.pdf,.json,application/json" hidden></label>
        <button type="button" class="btn ai" id="stmt-ai" disabled>✦ ${t("readWithAI")}</button>
        <button type="button" class="btn span2" data-acctemplate="${esc(acc.id)}">📋 ${t("templateBtn")}</button>
      </div>
      <p class="muted small">${t("templateHelp2")}</p>
      <p class="muted small" id="stmt-info">${t("stmtHelp")}</p>
      <div id="stmt-out"></div>
    </div>
    <ul class="tx">${list.map((f) => `<li><span class="${f.amount < 0 ? "bad" : "good"}">${esc(kindLabel[f.kind] || f.kind)}</span> ${f.date} · ${money(f.amount, f.currency)}${f.note ? ` <span class="muted small">· ${esc(f.note)}</span>` : ""}
      <button class="link" data-delflow="${esc(f.id)}" data-flowacc="${esc(acc.id)}">${t("delete")}</button></li>`).join("") || `<li class="muted">${t("none")}</li>`}</ul>

    <h3>${t("accountSettings")}</h3>
    <form id="acc-form" class="settings">
      <label>${t("accountName")}<input name="name" value="${esc(acc.name || "")}" placeholder="${esc(t(sv ? "savingsAccount" : "mainAccount"))}"></label>
      <label>${t("accountType")}<select name="type" ${hasTx ? "disabled" : ""}>
        <option value="broker" ${sv ? "" : "selected"}>${t("typeBroker")}</option>
        <option value="savings" ${sv ? "selected" : ""}>${t("typeSavings")}</option></select></label>
      ${hasTx ? `<p class="muted small">${t("typeLocked")}</p>` : ""}
      ${cc ? "" : `<label>${t(sv ? "balance" : "availableCash")}<input name="cash" type="number" step="0.01" min="0" value="${esc(acc.cash ?? 0)}"></label>`}
      <button class="btn primary">${t("save")}</button>
    </form>
    ${accounts().length > 1 ? `<button type="button" class="btn bad" data-delacc="${esc(acc.id)}">${t("deleteAccount")}</button>` : ""}
  </div>`;
  if (!dlg.open) dlg.showModal();
  $("#flow-form").onsubmit = (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const amt = Math.abs(+f.get("amount"));
    if (!(amt > 0)) return;
    const kind = f.get("kind");
    update((st) => { st.cashFlows.push({ id: uid(), accountId: acc.id, date: f.get("date"), kind, amount: kind === "WD" ? -amt : amt, currency: f.get("currency") }); });
    toast(t("txSaved"), "good");
    openAccount(acc.id);
  };
  setupStatement(acc);
  $("#acc-form").onsubmit = (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    update((st) => {
      const A = st.accounts.find((x) => x.id === acc.id);
      A.name = String(f.get("name") || "").trim();
      const ty = f.get("type");
      if (!hasTx && (ty === "broker" || ty === "savings")) A.type = ty;
      if (f.get("cash") != null && f.get("cash") !== "") A.cash = Math.max(0, +f.get("cash") || 0);
      syncCash(st);
    });
    toast(t("settingsSaved"), "good");
    openAccount(acc.id);
  };
}

// relevé PDF → mouvements proposés par l'IA → vous cochez → ajoutés au compte
function setupStatement(acc) {
  let pdf = null;
  const info = $("#stmt-info"), btn = $("#stmt-ai"), out = $("#stmt-out");
  $("#stmt-file").onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    btn.disabled = true; out.innerHTML = ""; pdf = null;
    // JSON rempli par une IA à partir du modèle
    if (/\.json$/i.test(file.name) || /json/.test(file.type)) {
      try {
        const data = JSON.parse(await file.text());
        if (data?.type !== "aa-import") { info.textContent = t("jsonUnknown"); return; }
        showJsonImport(acc, data, file.name);
        info.textContent = file.name;
      } catch { info.textContent = t("jsonUnknown"); }
      return;
    }
    // CSV de courtier (Revolut) : lu directement sur le téléphone, sans IA
    if (/\.csv$/i.test(file.name) || /csv/.test(file.type)) {
      try {
        const text = await file.text();
        if (!isRevolutCSV(text)) { info.textContent = t("csvUnknown"); return; }
        info.textContent = t("csvReading");
        showCsvImport(acc, await revolutToImport(text, acc.name || ""), file.name);
        info.textContent = t("csvReady", { f: file.name });
      } catch (err) { info.textContent = err.message; }
      return;
    }
    info.textContent = t("pdfReading");
    try {
      const ai = await loadAI();
      pdf = await ai.pdfText(file);
      info.textContent = pdf.text.length >= 200
        ? t("pdfReady", { f: file.name, p: pdf.pages, n: Math.round(Math.min(pdf.text.length, 120000) / 4).toLocaleString(locale()) })
        : t("pdfScanned", { f: file.name });
      btn.disabled = false;
    } catch (err) { info.textContent = err.message; }
  };
  btn.onclick = async () => {
    const missing = aiMissing(getState().settings);
    if (missing) { out.innerHTML = `<div class="alert">${esc(t(missing))}</div>`; return; }
    if (!pdf) return;
    btn.disabled = true;
    out.innerHTML = `<p class="muted">${t("aiRunning")}</p>`;
    try {
      const ai = await loadAI();
      const r = await ai.readStatement({ text: pdf.text, bytes: pdf.bytes, accountName: accName(acc), accountType: isSavings(acc) ? "savings" : "broker" });
      showStatement(acc, r);
    } catch (err) {
      out.innerHTML = `<div class="alert">${esc(err.message)}</div>`;
    } finally { btn.disabled = false; }
  };
}

function showCsvImport(acc, r, fname) {
  const base = getState().settings.baseCurrency, sm = r.summary;
  $("#stmt-out").innerHTML = `<div class="stmt-res">
    <p class="small"><b>Revolut</b> · ${esc(fname)}${sm.from ? ` · ${t("stmtPeriod", { a: sm.from, b: sm.to })}` : ""}</p>
    <p class="small">${t("csvCounts", { tx: sm.tx, f: sm.flows })}</p>
    <p class="small">${t("cash")} : <b>${Object.entries(sm.cash).filter(([, v]) => Math.abs(v) >= 0.005).map(([c, v]) => money(v, c)).join(" + ") || money(0, base)}</b></p>
    <ul class="tx">${sm.positions.map((p) => `<li><b>${esc(p.symbol)}</b> · ${num(p.qty, p.qty < 1 ? 4 : 2)}</li>`).join("")}</ul>
    ${sm.skipped ? `<p class="muted small">${t("csvSkipped", { n: sm.skipped })}</p>` : ""}
    <p class="muted small">${t("csvReplaceWarn", { a: esc(accName(acc)) })}</p>
    <button type="button" class="btn primary" id="csv-apply">${t("csvApply")}</button>
  </div>`;
  $("#csv-apply").onclick = () => {
    if (!confirm(t("csvConfirm", { a: accName(acc) }))) return;
    try {
      const res = importJSON(JSON.stringify(r.file));
      toast(t("mergedImported", { tx: res.tx, f: res.flows }), "good");
      openAccount(acc.id);
      refreshAll().catch(() => {});
    } catch (err) { toast(err.message, "bad"); }
  };
}

function showStatement(acc, r) {
  const s = getState(), base = s.settings.baseCurrency;
  const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "");
  const cur = (c) => (/^[A-Z]{3}$/.test(String(c || "").toUpperCase()) ? String(c).toUpperCase() : /^[A-Z]{3}$/.test(String(r.devise || "").toUpperCase()) ? r.devise.toUpperCase() : base);
  const map = { VERSEMENT: ["DEP", 1], RETRAIT: ["WD", -1], INTERETS_DIVIDENDES: ["DIV", 1], FRAIS: ["DIV", -1] };
  const key = (f) => [f.date, f.kind, (Math.round(f.amount * 100) / 100).toFixed(2), f.currency].join("|");
  const have = new Set((s.cashFlows || []).filter((f) => f.accountId === acc.id).map(key));
  const items = (r.mouvements || []).filter((m) => isDate(m.date) && +m.montant > 0 && map[m.type]).map((m) => {
    const [kind, sign] = map[m.type];
    const f = { date: m.date, kind, amount: sign * Math.abs(+m.montant), currency: cur(m.devise), note: String(m.libelle || "").slice(0, 40) };
    return { f, dup: have.has(key(f)), fee: m.type === "FRAIS" };
  });
  // solde de début du relevé : utile comme « versement initial » si rien n'est saisi avant cette date
  const earlier = (s.cashFlows || []).some((f) => f.accountId === acc.id && isDate(r.debut_periode) && f.date < r.debut_periode);
  const opening = r.solde_debut > 0 && isDate(r.debut_periode) && !earlier
    ? { date: r.debut_periode, kind: "DEP", amount: Math.round(r.solde_debut * 100) / 100, currency: cur(r.devise), note: t("openingBalance") } : null;
  const kindLabel = { DEP: t("flowDep"), WD: t("flowWd"), DIV: t("flowDiv") };
  const out = $("#stmt-out");
  out.innerHTML = `<div class="stmt-res">
    <p class="small">${isDate(r.debut_periode) ? t("stmtPeriod", { a: r.debut_periode, b: r.fin_periode || "?" }) : ""}
      ${r.solde_fin ? ` · ${t("stmtClosing")} <b>${money(r.solde_fin, cur(r.devise))}</b>` : ""}</p>
    ${r.note ? `<p class="muted small">${esc(r.note)}</p>` : ""}
    <form id="stmt-form">
      ${opening ? `<label class="check"><input type="checkbox" name="open" checked> ${t("useOpening", { m: money(opening.amount, opening.currency), d: opening.date })}</label>` : ""}
      ${items.map((x, i) => `<label class="check ${x.dup ? "muted" : ""}"><input type="checkbox" name="m${i}" ${x.dup ? "" : "checked"}>
        <span><span class="${x.f.amount < 0 ? "bad" : "good"}">${esc(x.fee ? t("flowFee") : kindLabel[x.f.kind])}</span> ${x.f.date} · <b>${money(x.f.amount, x.f.currency)}</b>
        <span class="muted small">${esc(x.f.note)}${x.dup ? " · " + t("alreadyThere") : ""}</span></span></label>`).join("") || `<p class="muted">${t("stmtNothing")}</p>`}
      ${items.length || opening ? `<button class="btn primary">${t("addSelected")}</button>` : ""}
    </form>
    <p class="muted small">${t("aiTokens", { n: (r._tokens || 0).toLocaleString(locale()) })}${r._cached ? " · " + t("fromCache") : ""}</p>
  </div>`;
  const form = $("#stmt-form");
  form.onsubmit = (e) => {
    e.preventDefault();
    const f = new FormData(form);
    const add = items.filter((x, i) => f.get("m" + i)).map((x) => x.f);
    if (opening && f.get("open")) add.unshift(opening);
    if (!add.length) return;
    update((st) => { for (const fl of add) st.cashFlows.push({ id: uid(), accountId: acc.id, ...fl }); });
    toast(t("flowsAdded", { n: add.length }), "good");
    openAccount(acc.id);
  };
}

// ---------- toutes les opérations : achats, ventes, versements, retraits, dividendes — filtrables par compte ----------
let hist = { acc: "all", kind: "all" };
function openHistory(accId) {
  if (accId) hist.acc = accId;
  if (hist.acc !== "all" && !accounts().some((a) => a.id === hist.acc)) hist.acc = "all";
  const dlg = $("#add"), s = getState(), base = s.settings.baseCurrency;
  const inAcc = (id) => hist.acc === "all" || id === hist.acc;
  const fx = (c) => cachedFx(c, base) ?? 1;
  const items = [];
  if (hist.kind !== "money") for (const x of s.transactions) {
    if (!inAcc(acctOf(x))) continue;
    const a = s.assets[x.assetId], cur = a?.currency || base, amt = x.qty * x.price + (x.type === "BUY" ? 1 : -1) * (Number(x.fees) || 0);
    items.push({ k: txKeyT(x), date: x.date, time: x.time, acc: acctOf(x), tx: x, a, cur, amt, base: amt * fx(cur) });
  }
  if (hist.kind !== "trades") for (const f of s.cashFlows || []) {
    if (!inAcc(f.accountId)) continue;
    items.push({ k: f.date, date: f.date, acc: f.accountId, fl: f, cur: f.currency, amt: f.amount, base: f.amount * fx(f.currency) });
  }
  items.sort((a, b) => (a.k < b.k ? 1 : a.k > b.k ? -1 : 0));
  const sum = (pred) => items.filter(pred).reduce((n, x) => n + x.base, 0);
  const tot = {
    dep: sum((x) => x.fl && x.fl.kind !== "DIV"),
    div: sum((x) => x.fl && x.fl.kind === "DIV"),
    buy: sum((x) => x.tx?.type === "BUY"),
    sell: sum((x) => x.tx?.type === "SELL"),
  };
  const kindLabel = { DEP: t("flowDep"), WD: t("flowWd"), DIV: t("flowDiv") };
  const chip = (attr, id, label, on) => `<button type="button" class="period ${on ? "active" : ""}" ${attr}="${esc(id)}">${esc(label)}</button>`;
  const month = (d) => new Date(d + "T12:00:00").toLocaleDateString(locale(), { month: "long", year: "numeric" });
  let lastM = "";
  const rows = items.map((x) => {
    const m = month(x.date), head = m !== lastM ? `<li class="hmonth">${esc(m)}</li>` : "";
    lastM = m;
    const when = `${new Date(x.date + "T12:00:00").toLocaleDateString(locale(), { day: "numeric", month: "short" })}${x.time ? " · " + x.time : ""}`;
    const accTxt = hist.acc === "all" ? ` · ${esc(accName(accounts().find((a) => a.id === x.acc)))}` : "";
    if (x.tx) {
      const b = x.tx.type === "BUY";
      return `${head}<li class="hrow" data-open="${esc(x.tx.assetId)}">
        <span class="hico ${b ? "buy" : "sell"}">${b ? "↓" : "↑"}</span>
        <span class="hmain"><b>${b ? t("buy") : t("sell")} ${esc(x.a?.symbol || "?")}</b><span class="muted small">${qtyTxt(x.tx.qty)} × ${money(x.tx.price, x.cur)}${x.tx.fees ? ` · ${t("fees")} ${money(x.tx.fees, x.cur)}` : ""}</span>
          <span class="muted small">${when}${accTxt}</span></span>
        <b class="${b ? "" : "good"}">${b ? "−" : "+"}${money(Math.abs(x.amt), x.cur)}</b></li>`;
    }
    const f = x.fl;
    return `${head}<li class="hrow">
      <span class="hico money">${f.kind === "DIV" ? "%" : f.amount < 0 ? "↗" : "↘"}</span>
      <span class="hmain"><b>${esc(kindLabel[f.kind] || f.kind)}</b>${f.note ? `<span class="muted small">${esc(f.note)}</span>` : ""}
        <span class="muted small">${when}${accTxt}</span></span>
      <b class="${f.amount < 0 ? "bad" : "good"}">${f.amount < 0 ? "" : "+"}${money(f.amount, f.currency)}</b></li>`;
  }).join("");
  dlg.innerHTML = `<div class="sheet">
    <header><button class="close" data-close aria-label="${t("close")}">✕</button><h2>📜 ${t("historyTitle")}</h2></header>
    <button type="button" class="link small" data-accopen="all">‹ ${t("accountsTitle")}</button>
    <div class="accfilter">${chip("data-hacc", "all", t("allAccounts"), hist.acc === "all")}${accounts().map((a) => chip("data-hacc", a.id, accName(a), hist.acc === a.id)).join("")}</div>
    <div class="accfilter">${chip("data-hkind", "all", t("histAll"), hist.kind === "all")}${chip("data-hkind", "trades", t("histTrades"), hist.kind === "trades")}${chip("data-hkind", "money", t("histMoney"), hist.kind === "money")}</div>
    <div class="grid2 htot">
      ${hist.kind !== "trades" ? `<div class="kpi"><span>${t("netDeposits")}</span><b>${money(tot.dep, base)}</b></div><div class="kpi"><span>${t("flowDiv")}</span><b class="good">${money(tot.div, base)}</b></div>` : ""}
      ${hist.kind !== "money" ? `<div class="kpi"><span>${t("histBuys")}</span><b>${money(tot.buy, base)}</b></div><div class="kpi"><span>${t("histSells")}</span><b>${money(tot.sell, base)}</b></div>` : ""}
    </div>
    <p class="muted small">${t("histCount", { n: items.length })}</p>
    <ul class="hist">${rows || `<li class="muted">${t("none")}</li>`}</ul>
  </div>`;
  if (!dlg.open) dlg.showModal();
}

// nouveau compte : nom + type, puis OK
function openNewAccount() {
  const dlg = $("#add");
  dlg.innerHTML = `<div class="sheet">
    <header><button class="close" data-close aria-label="${t("close")}">✕</button><h2>${t("newAccount")}</h2></header>
    <form id="newacc-form" class="settings">
      <label>${t("accountName")}<input name="name" required placeholder="Revolut Saving"></label>
      <label>${t("accountType")}<select name="type">
        <option value="broker">${t("typeBroker")}</option>
        <option value="savings">${t("typeSavings")}</option></select></label>
      <button class="btn primary">OK</button>
    </form>
  </div>`;
  if (!dlg.open) dlg.showModal();
  $("#newacc-form").onsubmit = (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const name = String(f.get("name") || "").trim();
    if (!name) return;
    const id = uid();
    update((st) => { st.accounts.push({ id, name, cash: 0, type: f.get("type") === "savings" ? "savings" : "broker" }); });
    const form = $("#settings"); if (form) delete form.dataset.dirty;
    render();
    toast(t("accountAdded", { n: name }), "good");
    openAccount(id);
  };
}

// ---------- placement sans cotation (FCPE, fonds d'épargne salariale…) ----------
function openManualForm() {
  const dlg = $("#add");
  const v = viewAcc();
  dlg.innerHTML = `<div class="sheet">
    <header><button class="close" data-close aria-label="${t("close")}">✕</button><h2>${t("manualTitle")}</h2></header>
    <p class="muted small">${t("manualIntro")}</p>
    <form id="manual-new" class="settings">
      <label>${t("manualName")}<input name="name" required placeholder="CASTOR"></label>
      <label>${t("manualQty")}<input name="qty" type="number" step="any" min="0" required></label>
      <label>${t("manualBuyPrice")}<input name="buy" type="number" step="any" min="0" required></label>
      <label>${t("manualBuyDate")}<input name="buyDate" type="date" required value="${today()}"></label>
      <label>${t("manualValue")}<input name="value" type="number" step="any" min="0" required></label>
      <label>${t("manualValueDate")}<input name="valueDate" type="date" required value="${today()}"></label>
      <label>${t("currencyL")}<select name="currency">${["EUR", "USD", "GBP", "CHF"].map((c) => `<option ${c === getState().settings.baseCurrency ? "selected" : ""}>${c}</option>`).join("")}</select></label>
      ${brokers().length > 1 ? `<label>${t("account")}<select name="account">${brokers().map((a) => `<option value="${esc(a.id)}" ${a.id === v ? "selected" : ""}>${esc(accName(a))}</option>`).join("")}</select></label>` : ""}
      <button class="btn primary">${t("save")}</button>
    </form></div>`;
  if (!dlg.open) dlg.showModal();
  $("#manual-new").onsubmit = (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const name = String(f.get("name")).trim(), qty = +f.get("qty"), buy = +f.get("buy"), value = +f.get("value");
    if (!name || !(qty > 0) || !(buy > 0) || !(value > 0)) { toast(t("qtyPriceRequired"), "bad"); return; }
    const id = "MAN-" + uid();
    const acc = f.get("account") || (brokers().some((a) => a.id === v) ? v : brokers()[0].id);
    update((s) => {
      s.assets[id] = { id, provider: "manual", manual: true, symbol: name.toUpperCase(), name: t("manualAsset"), exchange: "", currency: f.get("currency"), type: "Fonds" };
      s.transactions.push({ id: uid(), assetId: id, accountId: acc, type: "BUY", qty, price: buy, fees: 0, date: f.get("buyDate") });
      const pts = [{ date: f.get("buyDate"), close: buy }].filter((x) => x.date !== f.get("valueDate"));
      pts.push({ date: f.get("valueDate"), close: value });
      s.manualPrices[id] = pts;
    });
    dlg.close();
    toast(t("txSaved"), "good");
  };
}

function openAdd() {
  const dlg = $("#add");
  dlg.innerHTML = `<div class="sheet">
    <header><button class="close" data-close aria-label="${t("close")}">✕</button><h2>${t("addStock")}</h2></header>
    <input id="q" type="search" placeholder="${esc(t("searchPh"))}" autocomplete="off" autocapitalize="characters" autofocus>
    <ul id="results" class="list results"></ul>
    <button type="button" class="btn manual-add" id="manual-open">${t("manualBtn")}</button>
  </div>`;
  dlg.showModal();
  const q = $("#q");
  let timer;
  q.oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const res = $("#results");
      if (!q.value.trim()) { res.innerHTML = ""; return; }
      res.innerHTML = `<li class="muted">${t("searching")}</li>`;
      try {
        const { items, note } = await searchSymbols(q.value.trim());
        res.innerHTML = (note ? `<li class="alert">${esc(note)}</li>` : "") + items.map((it, i) => `<li class="card" data-i="${i}">${logo(it)}<b>${esc(it.symbol)}</b> <span class="muted">${esc(it.exchange)}${it.currency ? " · " + esc(it.currency) : ""}${it.type && it.type !== "Action" && it.type !== "Common Stock" ? " · " + esc(it.type) : ""}</span><br><span class="small">${esc(it.name)}</span></li>`).join("") || `<li class="muted">${esc(t("noResult", { q: q.value.trim() }))}</li>`;
        res.querySelectorAll("[data-i]").forEach((li) => (li.onclick = () => {
          const it = items[+li.dataset.i];
          const id = upsertAsset(it);
          dlg.close();
          chooseAddMode(getState().assets[id]);
        }));
      } catch (e) {
        res.innerHTML = `<li class="alert">${esc(e.message)}</li>`;
      }
    }, 350);
  };
}

function chooseAddMode(asset) {
  const dlg = $("#add");
  dlg.innerHTML = `<div class="sheet">
    <header><button class="close" data-close aria-label="${t("close")}">✕</button><h2>${logo(asset)}${esc(asset.symbol)}</h2></header>
    <p class="muted">${esc(asset.name)}</p>
    <div class="actions"><button class="btn good" id="m-buy">${t("iBought")}</button><button class="btn" id="m-watch">${t("watchOnly")}</button></div>
  </div>`;
  dlg.showModal();
  $("#m-buy").onclick = async () => {
    $("#m-buy").disabled = true;
    // on charge d'abord le cours (et la devise) pour pré-remplir le formulaire
    try { await loadAsset(asset); } catch (e) { toast(e.message, "warn"); }
    dlg.close();
    openTxForm(getState().assets[asset.id], "BUY");
  };
  $("#m-watch").onclick = () => {
    update((s) => { if (!s.watch.includes(asset.id)) s.watch.push(asset.id); });
    dlg.close();
    loadAsset(asset).then(render).catch((e) => toast(e.message, "bad"));
    toast(t("addedToWatch", { s: asset.symbol }), "good");
  };
}

function openTxForm(asset, type, a = null) {
  const dlg = $("#add");
  const last = cachedCandles(asset)?.at(-1)?.close;
  const v = viewAcc();
  const lastTx = [...getState().transactions].reverse().find((x) => x.assetId === asset.id);
  const okAcc = (id) => brokers().some((a) => a.id === id);
  const defAcc = okAcc(v) ? v : lastTx && okAcc(acctOf(lastTx)) ? acctOf(lastTx) : brokers()[0].id;
  const txOfAcc = (acc) => getState().transactions.filter((x) => acctOf(x) === acc);
  const pos = computePositions(txOfAcc(defAcc))[asset.id];
  const suggestedQty = a && ((type === "BUY" && a.action.startsWith("BUY")) || (type === "SELL" && a.action.startsWith("SELL"))) ? a.qty : "";
  dlg.innerHTML = `<div class="sheet">
    <header><button class="close" data-close aria-label="${t("close")}">✕</button><h2>${type === "BUY" ? t("buy") : t("sell")} ${esc(asset.symbol)}</h2></header>
    <form id="tx-form" class="settings">
      <label>${t("quantity")}<input name="qty" type="number" step="any" min="0" required value="${suggestedQty}" ${type === "SELL" && pos ? `max="${pos.qty}"` : ""}></label>
      <label>${t("unitPrice", { c: esc(asset.currency || "") })}<input name="price" type="number" step="any" min="0" required value="${last ?? ""}"></label>
      <label>${t("feesLabel")}<input name="fees" type="number" step="any" min="0" value="0"></label>
      <div class="inline-row"><label>${t("date")}<input name="date" type="date" required value="${today()}"></label>
        <label>${t("timeOpt")}<input name="time" type="time" value="${nowHM()}"></label></div>
      ${brokers().length > 1 ? `<label>${t("account")}<select name="account">${brokers().map((a) => `<option value="${esc(a.id)}" ${a.id === defAcc ? "selected" : ""}>${esc(accName(a))}</option>`).join("")}</select></label>` : ""}
      <label class="check" id="cash-check" ${isTracked(defAcc) ? "hidden" : ""}><input name="cash" type="checkbox" checked> ${t("updateCash")}</label>
      <p class="muted small" id="cash-auto" ${isTracked(defAcc) ? "" : "hidden"}>${t("cashAutoTx")}</p>
      <button class="btn primary">${t("save")}</button>
    </form></div>`;
  if (!dlg.open) dlg.showModal();
  const accSel = $("#tx-form select[name=account]");
  if (accSel) accSel.onchange = () => { const tr = isTracked(accSel.value); $("#cash-check").hidden = tr; $("#cash-auto").hidden = !tr; };
  $("#tx-form").onsubmit = (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const acc = f.get("account") || defAcc;
    const tr = { id: uid(), assetId: asset.id, accountId: acc, type, qty: +f.get("qty"), price: +f.get("price"), fees: +f.get("fees") || 0, date: f.get("date") };
    if (/^\d{2}:\d{2}$/.test(f.get("time") || "")) tr.time = f.get("time");
    if (!(tr.qty > 0) || !(tr.price > 0)) { toast(t("qtyPriceRequired"), "bad"); return; }
    if (type === "SELL") {
      // quantité détenue à la date de la vente ET aujourd'hui (une vente antidatée ne peut pas vendre des titres achetés après)
      const all = txOfAcc(acc);
      const held = Math.min(computePositions(all, tr.date)[asset.id]?.qty || 0, computePositions(all)[asset.id]?.qty || 0);
      if (tr.qty > held + 1e-9) { toast(t("heldOnly", { n: num(held, 0) }), "bad"); return; }
    }
    const fx = cachedFx(asset.currency, getState().settings.baseCurrency) ?? 1;
    update((s) => {
      s.transactions.push(tr);
      s.watch = s.watch.filter((x) => x !== asset.id || type === "SELL");
      // ligne entièrement vendue : on continue de la surveiller
      const left = computePositions(s.transactions)[asset.id]?.qty || 0;
      if (type === "SELL" && left <= 1e-9 && !s.watch.includes(asset.id)) s.watch.push(asset.id);
      if (f.get("cash") && !isTracked(acc)) {
        const amount = (tr.qty * tr.price + (type === "BUY" ? tr.fees : -tr.fees)) * fx;
        const A = s.accounts.find((x) => x.id === acc) || s.accounts[0];
        A.cash = Math.max(0, Math.round(((Number(A.cash) || 0) + (type === "BUY" ? -amount : amount)) * 100) / 100);
        syncCash(s);
      }
    });
    dlg.close();
    toast(t("txSaved"), "good");
    loadAsset(asset).then(render).catch((err) => toast(err.message, "bad"));
  };
}

// ---------- événements globaux ----------
document.addEventListener("click", (e) => {
  if (e.target.closest("#manual-open")) { openManualForm(); return; }
  // 🏦 : depuis un compte sélectionné → sa fiche ; depuis « All », Réglages ou Guide → la liste de tous les comptes
  if (e.target.closest("#acc-btn")) { openAccount(view.tab === "settings" || view.tab === "guide" ? "all" : viewAcc()); return; }
  const ao = e.target.closest("[data-accopen]");
  if (ao) { e.preventDefault(); openAccount(ao.dataset.accopen); return; }
  if (e.target.closest("[data-newacc]")) { e.preventDefault(); openNewAccount(); return; }
  const hb = e.target.closest("[data-history]");
  if (hb) { e.preventDefault(); openHistory(hb.dataset.history); return; }
  const hacc = e.target.closest("[data-hacc]");
  if (hacc) { hist.acc = hacc.dataset.hacc; openHistory(); return; }
  const hk = e.target.closest("[data-hkind]");
  if (hk) { hist.kind = hk.dataset.hkind; openHistory(); return; }
  const dfl = e.target.closest("[data-delflow]");
  if (dfl) { const acc = dfl.dataset.flowacc; update((s) => { s.cashFlows = s.cashFlows.filter((f) => f.id !== dfl.dataset.delflow); }); openAccount(acc); return; }
  const accb = e.target.closest("[data-acc]");
  if (accb) { update((s) => { s.settings.viewAccount = accb.dataset.acc; }); return; }
  const dacc = e.target.closest("[data-delacc]");
  if (dacc) {
    const id = dacc.dataset.delacc;
    if (getState().transactions.some((x) => acctOf(x) === id)) { toast(t("accountHasTx"), "bad"); return; }
    if (!confirm(t("deleteAccountConfirm"))) return;
    update((s) => { s.accounts = s.accounts.filter((a) => a.id !== id); s.cashFlows = s.cashFlows.filter((f) => f.accountId !== id); if (s.settings.viewAccount === id) s.settings.viewAccount = "all"; syncCash(s); });
    const form = $("#settings"); if (form) delete form.dataset.dirty;
    $("#add").close();
    render();
    return;
  }
  const pfp = e.target.closest("[data-pfperiod]");
  if (pfp) { view.pfPeriod = pfp.dataset.pfperiod; document.querySelectorAll("[data-pfperiod]").forEach((b) => b.classList.toggle("active", b === pfp)); drawPortfolio(); return; }
  const tm = e.target.closest("[data-term]");
  if (tm) { e.preventDefault(); e.stopPropagation(); showTerm(tm.dataset.term); return; }
  if (e.target.closest("[data-share-copy]")) {
    navigator.clipboard?.writeText(shareText()).then(() => toast(t("copied"), "good"), () => toast(t("copyFail"), "bad"));
    return;
  }
  if (e.target.closest("[data-share-send]")) { navigator.share({ text: shareText() }).catch(() => {}); return; }
  if (e.target.closest("#share-app")) { e.preventDefault(); openShare(); return; }
  if (e.target.closest("[data-term-close]")) { $("#term-dlg")?.close(); return; }
  if (e.target.closest("[data-term-guide]")) { $("#term-dlg")?.close(); document.querySelectorAll("dialog[open]").forEach((d) => d.close()); view.tab = "guide"; render(); window.scrollTo(0, 0); return; }
  const el = e.target.closest("[data-tab],[data-open],[data-close],#refresh,#add-btn,#ai-portfolio,#export,[data-acctemplate],#purge,#reset-rules");
  if (!el) return;
  if (el.dataset.tab) { e.preventDefault(); el.closest("dialog")?.close(); view.tab = el.dataset.tab; render(); return; }
  if (el.dataset.open) { openDetail(el.dataset.open); return; }
  if (el.hasAttribute("data-close")) { el.closest("dialog").close(); return; }
  if (el.id === "refresh") refreshAll(true); // force les cours ; les actus gardent leur cache
  if (el.id === "add-btn") openAdd();
  if (el.id === "ai-portfolio") runAIPortfolio();
  if (el.dataset.acctemplate) { const a = accounts().find((x) => x.id === el.dataset.acctemplate); if (a) shareJSON("action-advisor-modele.json", JSON.stringify(accountTemplate(a), null, 2)); }
  if (el.id === "export") shareJSON(`action-advisor-${today()}.json`, exportJSON());
});

// partage d'un fichier JSON : menu Partager sur iPhone (Enregistrer dans Fichiers, Messages…), sinon téléchargement
function shareJSON(name, text) {
  {
    const file = new File([text], name, { type: "application/json" });
    // Sur iPhone (app écran d'accueil), le menu Partager permet d'enregistrer dans Fichiers
    if (navigator.canShare?.({ files: [file] })) {
      navigator.share({ files: [file], title: name }).catch(() => {});
      return;
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(file);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
}

// modèle à donner à une IA (ChatGPT, Claude…) avec un relevé de courtier : elle le remplit, puis Réglages → Importer
function importTemplate() {
  return {
    type: "aa-import",
    _instructions_pour_IA: [
      "Remplis ce fichier à partir du relevé de courtier fourni. Réponds UNIQUEMENT avec le JSON complet, valide, sans commentaire.",
      "Garde exactement les mêmes noms de champs. Supprime les exemples et mets les vraies données.",
      "accounts : un objet par compte (nom libre, ex. « Revolut », « PEA BoursoBank ») ; cash = espèces non investies à la fin du relevé, dans la devise de base de l'utilisateur. type = \"broker\" pour un compte titres (actions), \"savings\" pour un compte d'épargne qui ne contient que de l'argent (supprimez l'exemple « Livret A » s'il n'y en a pas).",
      "assets : symbole au format Yahoo Finance — actions US sans suffixe (AAPL, NVDA) ; Paris .PA (AIR.PA, CW8.PA) ; Xetra .DE ; Amsterdam .AS ; Milan .MI ; Londres .L. currency = devise de cotation (EUR, USD…).",
      "transactions : type BUY ou SELL ; date AAAA-MM-JJ ; qty = nombre de titres (décimales autorisées) ; price = prix unitaire d'exécution dans la devise du titre ; fees = frais + commissions + taxes de l'opération ; account = nom exact d'un compte ci-dessus.",
      "Divisions d'actions (split) : ajuste qty et price des opérations ANTÉRIEURES au split (ex. split 10:1 → qty × 10, price ÷ 10) ; regroupement : l'inverse.",
      "cashFlows : virements vers le compte (kind DEP, montant positif), retraits (kind WD, montant négatif), dividendes / intérêts / bonus (kind DIV, positif) ; currency = devise du mouvement. Ne compte PAS les conversions de devise internes comme des versements.",
      "Vérification : en rejouant achats et ventes, les quantités finales doivent correspondre aux positions de fin du relevé.",
    ],
    _instructions_for_AI: "Fill this file from the attached broker statement. Reply ONLY with the complete valid JSON. Keep field names; replace the examples. Yahoo Finance symbols (US no suffix, Paris .PA, Xetra .DE). type BUY/SELL, dates YYYY-MM-DD, price per share in the asset currency, fees = all costs. cashFlows: DEP (+), WD (−), DIV (+). Adjust pre-split trades. Final quantities must match the statement's closing positions.",
    accounts: [{ name: "Mon courtier", type: "broker", cash: 0 }, { name: "Livret A", type: "savings", cash: 0 }],
    assets: [
      { symbol: "NVDA", name: "NVIDIA", currency: "USD" },
      { symbol: "CW8.PA", name: "Amundi MSCI World", currency: "EUR" },
    ],
    transactions: [
      { account: "Mon courtier", symbol: "NVDA", type: "BUY", date: "2025-01-15", qty: 2, price: 135.5, fees: 1 },
      { account: "Mon courtier", symbol: "CW8.PA", type: "BUY", date: "2025-02-03", qty: 1, price: 540.2, fees: 0 },
      { account: "Mon courtier", symbol: "NVDA", type: "SELL", date: "2025-06-10", qty: 1, price: 150, fees: 1 },
    ],
    cashFlows: [
      { account: "Mon courtier", date: "2025-01-10", kind: "DEP", amount: 1000, currency: "EUR" },
      { account: "Mon courtier", date: "2025-03-27", kind: "DIV", amount: 0.31, currency: "USD" },
      { account: "Mon courtier", date: "2025-07-01", kind: "WD", amount: -200, currency: "EUR" },
    ],
  };
}

// modèle pour UN compte (depuis sa fiche) : tout est déjà rattaché à ce compte
function accountTemplate(acc) {
  const tp = importTemplate(), name = acc.name || t("mainAccount"), sv = isSavings(acc);
  const swap = (x) => ({ ...x, account: name });
  tp._instructions_pour_IA = tp._instructions_pour_IA.map((l) => l.startsWith("accounts :")
    ? `accounts : un seul compte, « ${name} » (${sv ? "compte d'épargne : uniquement de l'argent, pas de transactions ni d'assets" : "compte titres"}). Garde ce nom exact partout dans "account".`
    : l);
  tp.accounts = [{ name, type: sv ? "savings" : "broker" }];
  if (sv) { tp.assets = []; tp.transactions = []; }
  else tp.transactions = tp.transactions.map(swap);
  tp.cashFlows = tp.cashFlows.map(swap);
  if (sv) tp.cashFlows = [{ account: name, date: "2025-01-10", kind: "DEP", amount: 1000, currency: "EUR" }, { account: name, date: "2025-12-31", kind: "DIV", amount: 25, currency: "EUR" }];
  return tp;
}

// fichier JSON rempli par une IA, importé depuis la fiche d'un compte : tout va dans CE compte
function showJsonImport(acc, data, fname) {
  const name = acc.name || "";
  const tx = (data.transactions || []).map((x) => ({ ...x, account: name }));
  const fl = (data.cashFlows || []).map((x) => ({ ...x, account: name }));
  $("#stmt-out").innerHTML = `<div class="stmt-res">
    <p class="small"><b>JSON</b> · ${esc(fname)}</p>
    <p class="small">${t("csvCounts", { tx: tx.length, f: fl.length })}</p>
    <label class="check"><input type="checkbox" id="json-replace"> ${t("jsonReplace", { a: esc(accName(acc)) })}</label>
    <button type="button" class="btn primary" id="json-apply">${t("jsonApply")}</button>
  </div>`;
  $("#json-apply").onclick = () => {
    const replace = $("#json-replace").checked;
    if (replace && !confirm(t("csvConfirm", { a: accName(acc) }))) return;
    try {
      const file = { type: "aa-import", accounts: [{ name, type: isSavings(acc) ? "savings" : "broker", ...(replace ? { replace: true } : {}) }], assets: data.assets || [], transactions: tx, cashFlows: fl };
      const res = importJSON(JSON.stringify(file));
      toast(t("mergedImported", { tx: res.tx, f: res.flows }), "good");
      openAccount(acc.id);
      refreshAll().catch(() => {});
    } catch (err) { toast(err.message, "bad"); }
  };
}

document.addEventListener("click", (e) => {
  const el = e.target.closest("#purge,#reset-rules,#reset-data");
  if (!el) return;
  if (el.id === "purge") { purgeCache(); toast(t("cacheCleared")); render(); }
  if (el.id === "reset-data") {
    if (!confirm(t("resetDataConfirm1")) || !confirm(t("resetDataConfirm2"))) return;
    resetData();
    view.detail = null; view.aiPortfolio = null;
    toast(t("resetDataDone"), "good");
  }
  if (el.id === "reset-rules") {
    const keep = ["lang", "dataProvider", "proxyUrl", "twelveDataKey", "finnhubKey", "anthropicKey", "openaiKey", "openaiModel", "aiProvider", "cash", "baseCurrency", "aiModel", "aiMonthlyTokenBudget"];
    update((s) => { for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) if (!keep.includes(k)) s.settings[k] = v; });
    toast(t("rulesReset"));
  }
});

document.addEventListener("submit", (e) => {
  if (e.target.id !== "manual-form") return;
  e.preventDefault();
  const f = new FormData(e.target), id = view.detail, v = +f.get("value"), d = f.get("date");
  if (!(v > 0) || !id) return;
  update((s) => {
    const list = (s.manualPrices[id] ||= []).filter((x) => x.date !== d);
    list.push({ date: d, close: v });
    s.manualPrices[id] = list;
  });
  toast(t("manualUpdated"), "good");
  openDetail(id);
});

document.addEventListener("submit", (e) => {
  if (e.target.id !== "settings") return;
  e.preventDefault();
  const f = new FormData(e.target);
  update((s) => {
    applyAccFields(s, f);
    for (const [k, v] of f.entries()) {
      if (!(k in DEFAULT_SETTINGS)) continue;
      s.settings[k] = typeof DEFAULT_SETTINGS[k] === "number" ? (v === "" ? DEFAULT_SETTINGS[k] : +v) : String(v).trim();
    }
  });
  delete e.target.dataset.dirty;
  toast(t("settingsSaved"), "good");
  render();
  ensureFx(); // nouvelle devise : charger tout de suite les taux de change manquants
});

document.addEventListener("change", (e) => {
  // Langue : appliquée immédiatement, sans attendre « Enregistrer »
  if (e.target.name === "lang") {
    const form = $("#settings");
    // on garde ce qui a été tapé mais pas encore enregistré, puis on réaffiche dans la nouvelle langue
    const pending = form ? Object.fromEntries(new FormData(form).entries()) : {};
    if (form) delete form.dataset.dirty;
    update((s) => { s.settings.lang = e.target.value; });
    const nf = $("#settings");
    if (nf) {
      for (const [k, v] of Object.entries(pending)) if (nf.elements[k] && k !== "lang") nf.elements[k].value = v;
      const changed = Object.entries(pending).some(([k, val]) => k !== "lang" && String(getState().settings[k] ?? "") !== String(val));
      if (changed) nf.dataset.dirty = "1";
    }
    return;
  }
  // Réglages IA : afficher les champs du fournisseur choisi
  if (e.target.name === "aiProvider") {
    document.querySelectorAll(".ai-group").forEach((g) => { g.hidden = g.dataset.provider !== e.target.value; });
  }
});

// Réglages IA : charger la liste des modèles du compte OpenAI
document.addEventListener("click", async (e) => {
  if (e.target.id !== "oai-load") return;
  const form = $("#settings");
  const key = form.elements.openaiKey.value.trim();
  const hint = $("#oai-hint");
  if (!key) { hint.textContent = t("oaiPasteFirst"); return; }
  e.target.disabled = true;
  hint.textContent = t("loading");
  try {
    const ai = await import("./ai.js");
    const models = await ai.listOpenAIModels(key);
    $("#oai-models").innerHTML = models.map((m) => `<option value="${esc(m)}">`).join("");
    const cheap = models.find((m) => /(mini|nano|luna)/i.test(m));
    if (!form.elements.openaiModel.value && (cheap || models[0])) form.elements.openaiModel.value = cheap || models[0];
    form.dataset.dirty = "1";
    hint.textContent = t("oaiFound", { n: models.length });
  } catch (err) {
    hint.textContent = err.message;
  }
  e.target.disabled = false;
});

// formulaire modifié mais pas encore enregistré : on évite de l'écraser lors d'un rafraîchissement
document.addEventListener("input", (e) => {
  const f = e.target.closest("#settings, #alert-form");
  if (f) f.dataset.dirty = "1";
});

document.addEventListener("change", async (e) => {
  if (e.target.id !== "import" || !e.target.files[0]) return;
  try {
    const r = importJSON(await e.target.files[0].text());
    toast(r?.merged ? t("mergedImported", { tx: r.tx, f: r.flows }) : r?.flows != null ? t("flowsImported", { n: r.flows, a: r.account || t("mainAccount") }) : t("backupImported"), "good");
  } catch (err) { toast(err.message, "bad"); }
});

document.querySelectorAll("dialog").forEach((d) => d.addEventListener("close", () => { if (d.id === "detail") { view.detail = null; chartToken++; } }));

onChange(() => render());
render();

// Au démarrage : rafraîchissement automatique si les données sont anciennes (le cache évite les appels inutiles)
const s0 = getState();
if (dataReady() && (!s0.lastRefresh || Date.now() - s0.lastRefresh > s0.settings.priceRefreshMinutes * 60000)) refreshAll(false);

if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});

// pas de zoom (pincement / double-tap) : Safari iOS ignore parfois user-scalable=no
for (const ev of ["gesturestart", "gesturechange", "gestureend"]) document.addEventListener(ev, (e) => e.preventDefault(), { passive: false });
let lastTouchEnd = 0;
document.addEventListener("touchend", (e) => { const now = Date.now(); if (now - lastTouchEnd < 300) e.preventDefault(); lastTouchEnd = now; }, { passive: false });

// Couche IA (Claude d'Anthropic, ou OpenAI au choix) — appelée UNIQUEMENT quand vous appuyez sur un bouton « Avis IA ».
// Économie de tokens :
//   • on envoie un résumé chiffré déjà calculé localement (indicateurs, verdict des règles), pas l'historique brut ;
//   • au plus 8 titres d'actualité, tronqués ;
//   • effort de réflexion « low » et réponse JSON courte ;
//   • résultat mis en cache (12 h par défaut) : même question = 0 token ;
//   • plafond mensuel de tokens réglable : au-delà, l'IA est bloquée.
import { getState, update, cacheGet, cacheSet, AI_MODELS, aiMissing, activeModel } from "./store.js";
import { t, langInfo, locale } from "./i18n.js";

// SDK Anthropic chargé seulement si on l'utilise
let Anthropic = null;
async function anthropicSdk() {
  if (!Anthropic) Anthropic = (await import("https://esm.sh/@anthropic-ai/sdk@1.12.0")).default;
  return Anthropic;
}

const PRICES = Object.fromEntries(AI_MODELS.map((m) => [m.id, m.price]));
// Modèles pour lesquels on active le repli serveur en cas de refus de sécurité
const FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-sonnet-5-5"]);

const SYSTEM = `Tu es un analyste actions prudent qui conseille un investisseur particulier français.
On te fournit un résumé chiffré déjà calculé (indicateurs techniques, position, verdict d'un moteur de règles) et quelques titres d'actualité.
Ta valeur ajoutée : interpréter les actualités et nuancer ou contredire le moteur de règles quand c'est justifié.
Règles : sois concis et concret ; ne promets jamais de gain ; si les données sont insuffisantes, dis-le et recommande d'attendre ;
la quantité proposée doit respecter les liquidités et le poids maximum fournis ; 0 si aucune transaction.
Écris tous les textes de ta réponse en {LANGUE} (les valeurs de "decision" restent les codes imposés).`;
const systemPrompt = () => SYSTEM.replace("{LANGUE}", langInfo().aiName);

const ASSET_SCHEMA = {
  type: "object",
  properties: {
    decision: { type: "string", enum: ["ACHETER", "RENFORCER", "CONSERVER", "ALLEGER", "VENDRE_TOUT", "ATTENDRE"] },
    quantite: { type: "integer", description: "Nombre de titres à acheter ou vendre, 0 si aucun" },
    prix_limite: { type: "number", description: "Prix limite conseillé pour l'ordre, 0 si sans objet" },
    stop: { type: "number", description: "Stop de protection conseillé, 0 si sans objet" },
    objectif: { type: "number", description: "Objectif de cours, 0 si sans objet" },
    confiance: { type: "integer", description: "0 à 100" },
    accord_avec_regles: { type: "boolean" },
    resume: { type: "string", description: "2 phrases maximum" },
    points_cles: { type: "array", items: { type: "string" }, description: "3 points maximum" },
    risques: { type: "array", items: { type: "string" }, description: "3 risques maximum" },
    moment_achat_ia: { type: "integer", description: "Ta propre note 0 à 100 : est-ce un bon moment pour acheter ce titre maintenant ?" },
    avis_jauge: { type: "string", description: "1 à 2 phrases : d'accord ou non avec la jauge automatique « moment d'achat », et pourquoi (actualités, contexte)" },
  },
  required: ["decision", "quantite", "prix_limite", "stop", "objectif", "confiance", "accord_avec_regles", "resume", "points_cles", "risques", "moment_achat_ia", "avis_jauge"],
  additionalProperties: false,
};

const PORTFOLIO_SCHEMA = {
  type: "object",
  properties: {
    synthese: { type: "string", description: "3 phrases maximum sur l'état du portefeuille" },
    priorites: {
      type: "array",
      description: "Actions à mener, la plus importante d'abord, 5 maximum",
      items: {
        type: "object",
        properties: {
          symbole: { type: "string" },
          decision: { type: "string", enum: ["ACHETER", "RENFORCER", "CONSERVER", "ALLEGER", "VENDRE_TOUT", "ATTENDRE"] },
          quantite: { type: "integer" },
          raison: { type: "string" },
        },
        required: ["symbole", "decision", "quantite", "raison"],
        additionalProperties: false,
      },
    },
    diversification: { type: "string", description: "1 à 2 phrases" },
  },
  required: ["synthese", "priorites", "diversification"],
  additionalProperties: false,
};

function monthKey() { return new Date().toISOString().slice(0, 7); }

export function usage() {
  const s = getState();
  const u = s.aiUsage.month === monthKey() ? s.aiUsage : { month: monthKey(), input: 0, output: 0, calls: 0 };
  const price = s.settings.aiProvider === "openai" ? null : PRICES[s.settings.aiModel];
  const estCostUsd = price ? (u.input * price[0] + u.output * price[1]) / 1e6 : null; // inconnu pour OpenAI
  return { ...u, total: u.input + u.output, budget: s.settings.aiMonthlyTokenBudget, estCostUsd };
}

function record(u) {
  update((s) => {
    if (s.aiUsage.month !== monthKey()) s.aiUsage = { month: monthKey(), input: 0, output: 0, calls: 0 };
    s.aiUsage.input += u.input_tokens || 0;
    s.aiUsage.output += u.output_tokens || 0;
    s.aiUsage.calls += 1;
  });
}

// Petite empreinte stable pour la clé de cache
function hash(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

// ---- Claude (SDK officiel Anthropic) ----
async function askAnthropic(settings, userContent, schema, system = systemPrompt(), maxTokens = 8000) {
  const Sdk = await anthropicSdk();
  const client = new Sdk({ apiKey: settings.anthropicKey, dangerouslyAllowBrowser: true });
  const base = {
    model: settings.aiModel,
    max_tokens: maxTokens, // la réflexion compte dans ce plafond ; la dépense réelle reste faible (effort low, JSON court)
    system,
    output_config: { effort: "low", format: { type: "json_schema", schema } },
    messages: [{ role: "user", content: userContent }],
  };
  let response;
  try {
    response = FALLBACK_MODELS.has(settings.aiModel)
      ? await client.beta.messages.create({ ...base, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" })
      : await client.messages.create(base);
  } catch (error) {
    if (error instanceof Sdk.AuthenticationError) throw new Error(t("aiBadKey", { p: "Anthropic" }));
    if (error instanceof Sdk.RateLimitError) throw new Error(t("aiRateLimit"));
    if (error instanceof Sdk.BadRequestError) throw new Error(t("aiError", { s: 400, m: error.message }));
    if (error instanceof Sdk.APIError) throw new Error(t("aiError", { s: error.status ?? "", m: error.message }));
    throw error;
  }
  const usage = { input: response.usage?.input_tokens || 0, output: response.usage?.output_tokens || 0 };
  if (response.stop_reason === "refusal") return { usage, error: t("aiRefused") };
  if (response.stop_reason === "max_tokens") return { usage, error: t("aiTruncated") };
  const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  return { usage, text, model: response.model };
}

// ---- OpenAI (API Chat Completions, appel HTTP direct) ----
const OPENAI = "https://api.openai.com/v1";
async function openaiFetch(path, key, body) {
  let r;
  try {
    r = await fetch(OPENAI + path, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${key}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error(t("cannotReach", { h: "api.openai.com" }));
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = j.error?.message || `HTTP ${r.status}`;
    const err = new Error(
      r.status === 401 ? t("aiBadKey", { p: "OpenAI" })
      : r.status === 429 ? t("aiNoCredit", { p: "OpenAI", m: msg })
      : t("aiError", { s: r.status, m: msg }),
    );
    err.status = r.status;
    err.param = j.error?.param;
    err.raw = msg;
    throw err;
  }
  return j;
}

async function askOpenAI(settings, userContent, schema, system = systemPrompt(), maxTokens = 8000) {
  // contenu au format Anthropic (blocs) → format OpenAI (le PDF devient un « file » en data URL)
  const content = Array.isArray(userContent)
    ? userContent.map((b) => b.type === "document"
      ? { type: "file", file: { filename: "releve.pdf", file_data: `data:application/pdf;base64,${b.source.data}` } }
      : { type: "text", text: b.text })
    : userContent;
  const body = {
    model: settings.openaiModel,
    messages: [
      { role: "system", content: system },
      { role: "user", content },
    ],
    response_format: { type: "json_schema", json_schema: { name: "avis", strict: true, schema } },
    max_completion_tokens: maxTokens,
    reasoning_effort: "low", // économise des tokens sur les modèles qui réfléchissent
  };
  let j;
  try {
    j = await openaiFetch("/chat/completions", settings.openaiKey, body);
  } catch (e) {
    // certains modèles n'acceptent pas reasoning_effort : on réessaie sans
    if (e.status === 400 && (e.param === "reasoning_effort" || /reasoning/i.test(e.raw || ""))) {
      delete body.reasoning_effort;
      j = await openaiFetch("/chat/completions", settings.openaiKey, body);
    } else throw e;
  }
  const usage = { input: j.usage?.prompt_tokens || 0, output: j.usage?.completion_tokens || 0 };
  const choice = j.choices?.[0];
  if (choice?.message?.refusal) return { usage, error: t("aiRefused") };
  if (choice?.finish_reason === "length") return { usage, error: t("aiTruncated") };
  return { usage, text: choice?.message?.content || "", model: j.model };
}

// Liste des modèles de texte disponibles sur le compte OpenAI (les plus récents d'abord)
export async function listOpenAIModels(key) {
  const j = await openaiFetch("/models", key);
  return (j.data || [])
    .filter((m) => /^(gpt|o\d|chatgpt)/i.test(m.id))
    .filter((m) => !/(audio|realtime|tts|transcribe|image|search|embedding|instruct|moderation|codex)/i.test(m.id))
    .sort((a, b) => (b.created || 0) - (a.created || 0))
    .map((m) => m.id);
}

async function ask(userContent, schema, cacheKey, system, maxTokens) {
  const { settings } = getState();
  const hit = cacheGet(cacheKey, settings.aiCacheHours * 3600000);
  if (hit?.v) return { ...hit.v, _cached: true, _at: hit.t };

  const missing = aiMissing(settings);
  if (missing) throw new Error(t(missing));
  const u = usage();
  if (u.total >= u.budget) throw new Error(t("aiBudget", { n: u.total.toLocaleString(locale()) }));

  const res = settings.aiProvider === "openai"
    ? await askOpenAI(settings, userContent, schema, system, maxTokens)
    : await askAnthropic(settings, userContent, schema, system, maxTokens);
  record({ input_tokens: res.usage.input, output_tokens: res.usage.output });
  if (res.error) throw new Error(res.error);

  let parsed;
  try { parsed = JSON.parse(res.text); } catch { throw new Error(t("aiUnreadable")); }
  const result = { ...parsed, _model: res.model, _tokens: res.usage.input + res.usage.output };
  cacheSet(cacheKey, result);
  return { ...result, _cached: false, _at: Date.now() };
}

const r2 = (x) => (x == null ? null : Math.round(x * 100) / 100);
const pct = (x) => (x == null ? null : Math.round(x * 1000) / 10);

// Avis IA sur une ligne. `a` = résultat de advise(), asset, position, news
export async function adviseAsset({ asset, a, position, news, portfolioValue, cash, settings, force = false }) {
  const ind = a.ind || {};
  const payload = {
    titre: `${asset.symbol} — ${asset.name}`,
    devise: asset.currency,
    date: ind.date,
    cours: r2(ind.price),
    indicateurs: {
      mm20: r2(ind.sma20), mm50: r2(ind.sma50), mm200: r2(ind.sma200), rsi14: r2(ind.rsi14),
      macd_hist: r2(ind.macdHist), atr14: r2(ind.atr14), plus_haut_52s: r2(ind.high52), plus_bas_52s: r2(ind.low52),
      perf_1s_pct: pct(ind.perf1w), perf_1m_pct: pct(ind.perf1m), perf_3m_pct: pct(ind.perf3m), perf_1a_pct: pct(ind.perf1y),
      volatilite_annuelle_pct: pct(ind.volatility),
    },
    position: position?.qty ? { quantite: position.qty, pru: r2(position.avgPrice), plus_value_pct: pct(ind.price / position.avgPrice - 1) } : null,
    portefeuille: { valeur_totale: r2(portfolioValue), liquidites: r2(cash), poids_max_pct: settings.maxPositionPct, poids_cible_pct: settings.targetPositionPct },
    moteur_de_regles: {
      verdict: a.action, quantite: a.qty, score: a.score, stop: a.levels.stop, objectif: a.levels.target, zone_achat: a.levels.buyZone,
      raisons: a.reasons.slice(0, 6).map((r) => r.txt),
    },
    jauge_moment_achat: a.timing ? { note: a.timing.score, niveau: a.timing.level, raisons: a.timing.reasons.map((r) => r.txt) } : null,
    actualites: (news || []).slice(0, 8).map((n) => `${new Date(n.datetime).toISOString().slice(0, 10)} ${String(n.title).slice(0, 140)}`),
  };
  const content = `Donne ton avis sur cette ligne, et dis notamment si c'est le bon moment pour acheter, en commentant la jauge automatique « moment d'achat ».\n${JSON.stringify(payload)}`;
  const key = `ai:${asset.id}:${settings.aiProvider}:${activeModel(settings)}:${langInfo().id}:${hash(content)}`;
  if (force) cacheSet(key, null);
  return ask(content, ASSET_SCHEMA, key);
}

// Bilan IA du portefeuille complet : une seule requête pour toutes les lignes.
export async function reviewPortfolio({ rows, portfolioValue, cash, settings }) {
  const payload = {
    valeur_totale: r2(portfolioValue),
    liquidites: r2(cash),
    poids_max_pct: settings.maxPositionPct,
    lignes: rows.map(({ asset, a, position }) => ({
      s: asset.symbol,
      nom: asset.name?.slice(0, 40),
      pays: asset.country,
      qte: position?.qty || 0,
      pru: r2(position?.avgPrice),
      cours: r2(a.price),
      poids_pct: position?.qty ? pct((position.qty * a.price) / portfolioValue) : 0,
      score: a.score,
      regle: a.action,
      rsi: r2(a.ind?.rsi14),
      perf_3m_pct: pct(a.ind?.perf3m),
      actus: a.sentiment?.count ? `${a.sentiment.pos}+/${a.sentiment.neg}-` : "",
    })),
  };
  const content = `Fais le bilan de ce portefeuille et donne les priorités.\n${JSON.stringify(payload)}`;
  return ask(content, PORTFOLIO_SCHEMA, `aiport:${settings.aiProvider}:${activeModel(settings)}:${langInfo().id}:${hash(content)}`);
}

// ---- Lecture d'un relevé de compte (PDF) ----
// Le texte du PDF est extrait SUR LE TÉLÉPHONE (pdf.js) et seul ce texte est envoyé : bien moins de tokens qu'un PDF.
// PDF scanné (sans texte) : on envoie alors le fichier lui-même.
const STATEMENT_SYSTEM = `Tu extrais les mouvements d'argent d'un relevé de compte bancaire ou de courtier, avec exactitude.
Ne devine rien : si une information n'est pas dans le relevé, mets 0 ou une chaîne vide. Écris "note" en {LANGUE}.`;

const STATEMENT_SCHEMA = {
  type: "object",
  properties: {
    debut_periode: { type: "string", description: "AAAA-MM-JJ, ou vide" },
    fin_periode: { type: "string", description: "AAAA-MM-JJ, ou vide" },
    devise: { type: "string", description: "Devise principale du compte (EUR, USD…)" },
    solde_debut: { type: "number", description: "Solde en espèces au début du relevé, 0 si absent" },
    solde_fin: { type: "number", description: "Solde en espèces à la fin du relevé, 0 si absent" },
    mouvements: {
      type: "array",
      items: {
        type: "object",
        properties: {
          date: { type: "string", description: "AAAA-MM-JJ" },
          type: { type: "string", enum: ["VERSEMENT", "RETRAIT", "INTERETS_DIVIDENDES", "FRAIS"] },
          montant: { type: "number", description: "Toujours positif" },
          devise: { type: "string" },
          libelle: { type: "string", description: "Libellé court (40 caractères max)" },
        },
        required: ["date", "type", "montant", "devise", "libelle"],
        additionalProperties: false,
      },
    },
    note: { type: "string", description: "1 phrase : ce qui a été ignoré ou douteux" },
  },
  required: ["debut_periode", "fin_periode", "devise", "solde_debut", "solde_fin", "mouvements", "note"],
  additionalProperties: false,
};

let pdfjs = null;
export async function pdfText(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  try {
    if (!pdfjs) {
      pdfjs = await import("https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs");
      pdfjs.GlobalWorkerOptions.workerSrc = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs";
    }
    const doc = await pdfjs.getDocument({ data: buf.slice() }).promise;
    let text = "";
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      text += `\n--- page ${i} ---\n` + tc.items.map((it) => it.str + (it.hasEOL ? "\n" : " ")).join("");
    }
    return { text: text.replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim(), pages: doc.numPages, bytes: buf };
  } catch (e) {
    console.warn("pdf.js", e);
    return { text: "", pages: 0, bytes: buf };
  }
}

function toBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// accountType : "broker" (compte titres) ou "savings" (épargne)
export async function readStatement({ text, bytes, accountName, accountType }) {
  const { settings } = getState();
  const kind = accountType === "savings" ? "compte d'épargne / compte bancaire" : "compte titres chez un courtier";
  const rules = `Compte : « ${accountName} » (${kind}).
Liste chaque mouvement d'argent entre ce compte et l'extérieur :
- VERSEMENT : argent qui arrive sur le compte (virement entrant, dépôt, approvisionnement, transfert depuis un autre compte de la personne) ;
- RETRAIT : argent qui part (virement sortant, retrait, transfert vers un autre compte) ;
- INTERETS_DIVIDENDES : intérêts, dividendes, coupons, bonus, cashback reçus ;
- FRAIS : frais de tenue de compte, abonnement, impôts ou prélèvements sociaux prélevés.
N'inclus PAS les achats ni les ventes d'actions/ETF ni leurs frais de courtage (déjà saisis ailleurs), ni les conversions de devise internes.
Soldes : uniquement les ESPÈCES (pas la valeur des titres).`;
  const useText = (text || "").length >= 200;
  const content = useText
    ? `${rules}\n\nTexte du relevé :\n${text.slice(0, 120000)}`
    : [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: toBase64(bytes) } }, { type: "text", text: rules }];
  const key = `aistmt:${settings.aiProvider}:${activeModel(settings)}:${hash(useText ? text : String(bytes.length) + toBase64(bytes.subarray(0, 4096)))}`;
  return ask(content, STATEMENT_SCHEMA, key, STATEMENT_SYSTEM.replace("{LANGUE}", langInfo().aiName), 16000);
}

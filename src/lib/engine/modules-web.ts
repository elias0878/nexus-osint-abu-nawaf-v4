import { confirmSame, imagePrint } from "./reverse-image";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import { parsePhoneNumberFromString } from "libphonenumber-js/max";
import exifr from "exifr";
import { canonicalImageUrl, classifyUrl, isXPostUrl } from "@/lib/detect";
import { dedupeCandidates, directProfileSearchLead, isoDate, isSharedPlatformHost, mineTextCandidates, profileUrlFor, stripTags, textCandidates, urlToCandidate, handleFitsName, isPublisherMail, isSiteBrand } from "./helpers";
import { fxUser, enumerateUsername, ghHeaders } from "./modules-social";
import { fail, ok, type Candidate, type ModuleCtx, type ModuleDef } from "./types";
import { extractContent } from "./extract";
import { mineItems, type TextItem } from "./text-miner";
import { countPageReads, multiSearch, OPERATOR_ENGINES, QUOTE_RESPECTING, readSearchPage, termPattern, xRealtimeSearch, type EngineStat, type PageRead, type XRealtimeResult } from "./search-engines";
import {
  cleanProfileTitle,
  computeImageFingerprints,
  dHashDistance,
  extractCryptoAddresses,
  extractEmails,
  extractPersonNamesFromDisplay,
  extractPhones,
  getJson,
  handleEntropy,
  hitRelevance,
  hostOf,
  http,
  isBoilerplate,
  isGarbageText,
  isGenericName,
  isValidExtractedEmail,
  limiter,
  looksLikeRealName,
  parsePage,
  pool,
  safeStr,
  sleep,
  type HttpOpts,
  type HttpRes,
  normAr,
  toAsciiDigits,
} from "./util";

/* =============================== web_search =============================== */

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
  engine: string;
}

/** مواقع طعم البحث عن الأشخاص التي تولّد مقتطفات وهمية ومضللة */
const SPAM_SEARCH_DOMAINS =
  /(^|\.)(spokeo\.com|radaris\.com|mylife\.com|beenverified\.com|truthfinder\.com|instantcheckmate\.com|peekyou\.com|peoplefinders\.com|fastpeoplesearch\.com|truepeoplesearch\.com|whitepages\.com|nuwber\.com|clustrmaps\.com|yasni\.com|192\.com|zabasearch\.com|intelius\.com|ussearch\.com|socialcatfish\.com|idiocorporate\.com)$/i;

/**
 * Brave Search (بلا مفتاح): يحترم علامات الاقتباس من عناوين مراكز البيانات، بخلاف Bing الذي يعيد صفحات عامة
 * لا علاقة لها للمصطلحات النادرة، وDuckDuckGo الذي يعيد 202 (تحدي آلي). الروابط مُخفاة خلف /go/v1 فتُحلّ
 * فقط للنتائج التي يظهر فيها المصطلح (حتى 8 طلبات).
 */
const braveState = { next: 0, openUntil: 0, cache: new Map<string, SearchHit[]>() };
export async function braveSearch(q: string, term: string, signal: AbortSignal): Promise<SearchHit[]> {
  const ck = `${q}\u0000${term}`;
  const cached = braveState.cache.get(ck);
  if (cached) return cached;
  // قاطع الدائرة: Brave يحجب العنوان بعد ~10 طلبات متتالية (429) — نتوقف عنه 5 دقائق بدل إهدار مهلة كل وحدة
  if (Date.now() < braveState.openUntil) throw new Error("Brave محدود مؤقتاً (429) — متوقف 5 دقائق");
  // تباعد ≥2.5ث بين الطلبات داخل نفس النسخة
  const wait = braveState.next - Date.now();
  braveState.next = Math.max(Date.now(), braveState.next) + 2500;
  if (wait > 0) {
    if (wait > 20000) throw new Error("طابور Brave مزدحم — تخطٍّ");
    await new Promise((res) => setTimeout(res, wait));
  }
  const cheerio = await import("cheerio");
  const r = await http(`https://search.brave.com/search?q=${encodeURIComponent(q)}&source=web`, {
    timeout: 15000,
    signal,
    trusted: true,
    maxBytes: 2_500_000,
    headers: { accept: "text/html", "accept-language": "en-US,en;q=0.9", "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36" },
  });
  if (r.status === 429) braveState.openUntil = Date.now() + 5 * 60_000;
  if (!r.ok) throw new Error(`Brave HTTP ${r.status}`);
  const $ = cheerio.load(r.text);
  const raw: (SearchHit & { go?: string; cite: string })[] = [];
  $('div.snippet[data-type="web"]').each((_, el) => {
    const a = $(el).find("a[href]").first();
    const href = a.attr("href") ?? "";
    const title = $(el).find(".title, .search-snippet-title").first().text().trim();
    const snippet = $(el).find(".generic-snippet .content, .snippet-description").first().text().replace(/\s+/g, " ").trim();
    const cite = $(el).find("cite").first().text().replace(/\s+/g, " ").trim();
    if (!title && !snippet) return;
    if (/^https?:\/\//i.test(href)) raw.push({ title, url: href, snippet, engine: "brave", cite });
    else if (href.startsWith("/go/")) raw.push({ title, url: "", snippet, engine: "brave", cite, go: `https://search.brave.com${href}` });
  });
  const t = term.toLowerCase();
  const digits = /^\+?\d{7,}$/.test(term) ? term.replace(/\D/g, "").slice(-9) : "";
  const matches = (h: { title: string; snippet: string; cite: string }) => {
    if (isGarbageText(`${h.title} ${h.snippet}`)) return false;
    const blob = `${h.title} ${h.snippet} ${h.cite}`.toLowerCase();
    return digits ? blob.replace(/\D/g, "").includes(digits) : blob.includes(t);
  };
  let resolved = 0;
  const out: SearchHit[] = [];
  for (const h of raw) {
    if (!h.url && h.go) {
      if (!matches(h) || resolved >= 8) continue;
      resolved++;
      const g = await http(h.go, { timeout: 8000, signal, trusted: true, maxBytes: 200_000, headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36" } }).catch(() => null);
      const real = g?.text.match(/https?:\/\/(?![^"'<>\s]*(?:brave\.com|w3\.org))[^"'<>\s]+/)?.[0];
      if (!real) continue;
      h.url = real.replace(/&amp;/g, "&");
    }
    out.push({ title: h.title, url: h.url, snippet: h.snippet, engine: "brave" });
  }
  if (braveState.cache.size > 200) braveState.cache.delete(braveState.cache.keys().next().value as string);
  braveState.cache.set(ck, out);
  return out;
}

export function buildQueries(type: string, value: string): { q: string; term: string }[] {
  const v = value.replace(/^@/, "");
  const isHandle = type === "username" || type.endsWith("_account") || type === "youtube_channel";
  if (isHandle) {
    return [
      { q: `"${v}"`, term: v },
      // إشارات/وسوم على TikTok: فيديوهات تذكر المعرّف في أوصافها (دويت/ستيتش/تثبيت) — أثر تعليقاته خارج حسابه
      { q: `"@${v}" site:tiktok.com`, term: v },
      // صيّادو إعادة النشر: محتوى TikTok المحذوف يُعاد نشره على يوتيوب/إنستغرام/X/فيسبوك
      { q: `"${v}" (tiktok OR fyp OR "تيك توك") (site:youtube.com OR site:instagram.com OR site:facebook.com OR site:twitter.com OR site:x.com)`, term: v },
      { q: `"${v}" (site:linkedin.com/in OR site:instagram.com OR site:t.me OR site:tiktok.com OR site:x.com OR site:github.com)`, term: v },
      { q: `"@${v}" OR "u/${v}"`, term: v },
    ];
  }
  if (type === "email") {
    const [l, d] = v.split("@");
    return [
      { q: `"${v}"`, term: v },
      { q: `"${v}" (github OR gitlab OR pastebin OR keybase OR author)`, term: v },
      { q: `"${l}" "${d}"`, term: v },
    ];
  }
  if (type === "phone") {
    const pn = parsePhoneNumberFromString(v);
    const digits = v.replace(/\D/g, "");
    // الصيغة المحلية المتصلة (مثل 01559467755) هي الأكثر انتشاراً في الإعلانات والصفحات العربية — كانت غائبة
    const localJoined = pn ? pn.formatNational().replace(/\D/g, "") : "";
    const forms = [localJoined, pn?.number, pn?.formatInternational(), pn?.formatNational(), digits].filter((f): f is string => Boolean(f) && f!.replace(/\D/g, "").length >= 7);
    return [...new Set(forms)].slice(0, 5).map((f) => ({ q: `"${f}"`, term: digits.slice(-9) }));
  }
  if (type === "domain") return [{ q: `"${v}" -site:${v}`, term: v }, { q: `site:${v} (contact OR about OR team OR "@${v}")`, term: v }];
  if (type === "name") {
    const isAr = /[\u0600-\u06FF]/.test(v);
    return [
      { q: `"${v}"`, term: v },
      { q: `"${v}" (${isAr ? "site:facebook.com OR site:instagram.com OR site:x.com OR site:t.me OR site:youtube.com" : "site:linkedin.com/in OR site:github.com OR site:x.com OR site:orcid.org"})`, term: v },
      { q: `"${v}" (${isAr ? "جامعة OR شركة OR مهندس OR دكتور OR بريد OR هاتف" : "email OR contact OR github OR author"})`, term: v },
    ];
  }
  if (type === "crypto") return [{ q: `"${v}"`, term: v }];
  if (type === "url") return [{ q: `"${v}"`, term: v }];
  return [{ q: `"${v}"`, term: v }];
}

/** تحقق صارم من حدود الكلمة حتى لا يتطابق "ali" داخل "california" أو "quality" */

const PLATFORM_TAIL = "Instagram|TikTok|YouTube|X|Twitter|Facebook|LinkedIn|Threads|Snapchat|Telegram|Pinterest|Reddit|GitHub|SoundCloud|Twitch|Linktree|Medium|انستقرام|إنستغرام|تيك توك|يوتيوب|فيسبوك|تويتر|سناب شات|تيليجرام";
/** الاسم الظاهر من عنوان نتيجة ملف شخصي: «أحمد علي (@handle) • Instagram photos» · «Dan Abramov - YouTube» */
export function nameFromTitle(title: string, handle: string): string | undefined {
  const t = title.replace(/\s+/g, " ").trim();
  const h = handle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = t.match(new RegExp(`^(.{2,60}?)\\s*[(（]\\s*@?${h}\\s*[)）]`, "iu")) ?? t.match(new RegExp(`^(.{2,60}?)\\s*(?:[-–—|•·:/]|\\bon\\b|على)\\s*(?:${PLATFORM_TAIL})(?![\\p{L}])`, "iu"));
  const v = m?.[1]?.replace(/^[«"“]+|[»"”]+$/g, "").replace(/\s*[-–—|•·,]\s*$/, "").trim();
  if (!v || /^(?:file |page )?not found|rate limit|too many requests|just a moment|access denied|log ?in|sign ?(?:in|up)|error\b|untitled/i.test(v) || isGenericName(v, handle) || v.replace(/^@/, "").toLowerCase() === handle.toLowerCase()) return undefined;
  return v;
}

const webSearch: ModuleDef = {
  id: "web_search",
  name: "البحث المتقدم متعدد المحركات (Dorks + تحقق حدود التطابق)",
  category: "search",
  accepts: ["username", "email", "phone", "name", "domain", "keyword", "crypto", "x_account", "github_account", "tiktok_account", "instagram_account", "facebook_account", "telegram_account", "youtube_channel", "url"],
  collect: "search",
  description:
    "بحث متقدم بالدوركات عبر Yahoo! Japan (فهرس Google) وSeznam وNaver وBrave وDuckDuckGo وBing وMwmbl (+Google عبر SerpAPI/CSE وSearXNG إن ضُبطت)، ثم قراءة صفحات النتائج نفسها: مقاطع السياق حول كل ذكر للهدف، التاريخ والكاتب والصورة، والبريد/الهواتف/الحسابات المجاورة للذكر — مع التحقق الصارم من حدود التطابق.",
  async run(ctx) {
    if (ctx.entity.depth > 0 && ctx.entity.data?.origin === "handle_match" && ctx.entity.data?.corroborated === false && !ctx.entity.data?.manual_run && (ctx.entity.confidence ?? 0) < (ctx.opts.verifiedThreshold ?? 68) && ![...(ctx.seedHandles ?? [])].some((s) => s && String(ctx.entity.value ?? "").toLowerCase().includes(s.toLowerCase()))) {
      return ok({ skipped: "تخطّي البحث الموسّع لحساب غير مؤكّد الارتباط" }, [], { engine: "multi-search" });
    }
    const { type, value } = ctx.entity;
    if (type === "keyword" && ctx.entity.depth > 0 && !ctx.entity.data?.manual_run && [...value.replace(/[^\p{L}\p{N}]/gu, "")].length < 5) return ok({ skipped: `«${value}» كلمة قصيرة عامة — البحث بها يعيد صفحات عن غير الهدف` }, [], { engine: "multi-search" });
    // نفس المعرّف مُحوَّر إلى كيان «اسم مستخدم» → البحث هناك نفسه حرفياً؛ لا نكرّر الاستعلامات (كانت تُستهلك حصة المحركات مرتين)
    if (type !== "username" && type.endsWith("_account")) {
      const h = (/^https?:\/\//i.test(value) ? classifyUrl(value)?.handle ?? "" : value).replace(/^@/, "").toLowerCase();
      if (h && (await ctx.allEntities()).some((e) => e.type === "username" && e.value.replace(/^@/, "").toLowerCase() === h)) {
        return ok({ skipped: `يُغطّى عبر كيان اسم المستخدم «${h}» — لا تكرار للاستعلامات نفسها` }, [], { engine: "multi-search" });
      }
    }
    const qs = buildQueries(type, value);
    // الاسم الظاهر (nickname) بحثاً مستقلاً: يعثر على تعليقات المنشئ ومشاركاته خارج حسابه —
    // الأسماء الزخرفية تحديداً بصمة فريدة تجدها في شبكات التعليقات (من الكيان أو حسابه التوأم المُغطّى)
    const kindPre: "phone" | "handle" | "text" = type === "phone" ? "phone" : type === "username" || type.endsWith("_account") ? "handle" : "text";
    let nick = typeof ctx.entity.data?.nickname === "string" ? (ctx.entity.data.nickname as string).trim() : typeof ctx.entity.data?.name === "string" ? (ctx.entity.data.name as string).trim() : "";
    if (!nick && kindPre === "handle") {
      const h0 = value.replace(/^@/, "").toLowerCase();
      const twin = (await ctx.allEntities()).find((e) => e.type !== "username" && typeof e.data?.nickname === "string" && String(e.value ?? "").toLowerCase().includes(h0));
      if (twin) nick = String(twin.data.nickname).trim();
    }
    if (nick && nick.toLowerCase() !== value.toLowerCase() && [...nick].length >= 3 && /[\p{L}\p{N}]/u.test(nick)) {
      qs.splice(1, 0, { q: `"${nick}"`, term: nick });
    }
    const t0 = Date.now();
    // البذرة تُبحث بكل الدوركات؛ الفروع بأقل (حصة المحركات تتقاسمها كل كيانات التحقيق)
    // حساب ضعيف الصلة: استعلام واحد يكفي لاكتشاف ما يربطه بالهدف، بدل إنفاق حصة المحركات على شخص آخر
    const weak = ctx.entity.depth > 0 && !ctx.entity.data?.corroborated && !ctx.entity.data?.provisional && !ctx.entity.data?.manual_run && type !== "phone" && type !== "email" && Number(ctx.entity.confidence ?? 0) < 70;
    const nQueries = weak ? 1 : Math.min(qs.length, ctx.opts.searchPages >= 2 ? (ctx.entity.depth === 0 || ctx.entity.data?.manual_run ? 5 : 3) : 2);
    const kind: "phone" | "handle" | "text" = type === "phone" ? "phone" : type === "username" || type.endsWith("_account") ? "handle" : "text";
    const primaryTerm = qs[0].term.toLowerCase().replace(/^@/, "");

    // 0) منشورات X العامة (فهرس Yahoo Realtime) بالتوازي مع محركات الويب — أسرع مصدر لمحتوى فعلي بالمعرّف/الرقم/النص
    const rtTerm = kind === "phone" ? value : kind === "handle" ? primaryTerm : qs[0].term;
    const rtPromise: Promise<XRealtimeResult | null> = type === "url" || type === "domain" || type === "email" ? Promise.resolve(null) : xRealtimeSearch(rtTerm, kind, ctx.signal).catch(() => null);

    // 1) نختبر الاستعلام الأساسي أولاً، ثم نتابع الدوركات فقط على المحركات التي أثبتت أنها ليست محجوبة.
    // هذا يمنع دفعات متزامنة من نفس الطلب إلى DDG/Brave/Wayback-like sources بعد أن يعلن أحدها الحجب.
    const engineAgg = new Map<string, EngineStat & { queries: number }>();
    const raw: SearchHit[] = [];
    let ran = 0;
    let deferredQueries = 0;
    const plans = qs.slice(0, nQueries).map((x, i) => ({ ...x, i }));
    const runQuery = async ({ q, term: qTerm, i }: (typeof plans)[number], only?: ReadonlySet<EngineStat["engine"]>) => {
      if (ctx.signal.aborted || Date.now() - t0 > 30_000 || (only && !only.size)) return;
      ran++;
      const operators = kind === "phone" ? i > 1 : i > 0;
      const restricted = operators ? new Set([...only ?? OPERATOR_ENGINES].filter((id) => OPERATOR_ENGINES.has(id))) : only;
      const { hits, stats } = await multiSearch(q, {
        pages: i === 0 && !weak ? ctx.opts.searchPages : 1,
        keys: ctx.keys,
        useLocal: ctx.opts.useLocalEngines,
        signal: ctx.signal,
        term: value.replace(/^@/, ""),
        altTerms: qTerm.toLowerCase() !== primaryTerm ? [qTerm] : undefined,
        withMwmbl: i === 0 && kind !== "phone",
        only: restricted,
      });
      raw.push(...hits);
      for (const s of stats) {
        const prev = engineAgg.get(s.engine);
        if (!prev) engineAgg.set(s.engine, { ...s, queries: 1 });
        else {
          prev.total += s.total;
          prev.ms = Math.max(prev.ms, s.ms);
          prev.queries++;
          if (s.off_topic) prev.off_topic = (prev.off_topic ?? 0) + s.off_topic;
          if (s.status === "ok" || (prev.status !== "ok" && s.status === "empty")) prev.status = s.status;
          if (s.error && !prev.error) prev.error = s.error;
        }
      }
    };
    const primary = plans.shift();
    if (primary) await runQuery(primary);
    // المحرك الذي أعاد نتيجة فارغة يمكن أن يفيد بدورك آخر؛ المحجوب/المتعثر لا يُعاد استدعاؤه في هذه الوحدة.
    const viable = new Set([...engineAgg.values()].filter((s) => s.status === "ok" || s.status === "empty").map((s) => s.engine));
    if (plans.length && viable.size && !ctx.signal.aborted && Date.now() - t0 < 30_000) {
      // إن لم يلتقط الاستعلام الأساسي شيئاً نجرّب دوركاً واحداً فقط كبديل منخفض الكلفة، لا كل خطة البحث.
      const follow = plans.slice(0, engineAgg.size && [...engineAgg.values()].some((s) => s.status === "ok") ? plans.length : 1);
      deferredQueries = plans.length - follow.length;
      await pool(follow, 1, (plan) => runQuery(plan, viable));
    } else {
      deferredQueries = plans.length;
    }
    const engineStats = [...engineAgg.values()];
    const used = engineStats.map((s) => s.engine);

    // 2) دمج النتائج المكررة عبر المحركات (نفس الرابط من محركين = دليل أقوى)
    const byKey = new Map<string, SearchHit & { found_by: string[] }>();
    for (const h of raw) {
      const hd = hostOf(h.url);
      if (!h.url || !hd || SPAM_SEARCH_DOMAINS.test(hd)) continue;
      const k = h.url.replace(/^https?:\/\/(www\.)?/i, "").replace(/[?#].*$/, "").replace(/\/$/, "").toLowerCase();
      const ex = byKey.get(k);
      if (ex) {
        if (!ex.found_by.includes(h.engine)) ex.found_by.push(h.engine);
        if (!ex.snippet && h.snippet) ex.snippet = h.snippet;
        if (!ex.title && h.title) ex.title = h.title;
      } else byKey.set(k, { ...h, found_by: [h.engine] });
    }
    const hits = [...byKey.values()];
    const rt = await rtPromise;
    const rtPosts = rt?.posts ?? [];
    if (rt) engineStats.push({ engine: "x_realtime", label: "X عبر Yahoo Realtime", status: rt.ok ? (rtPosts.length ? "ok" : "empty") : "error", total: rtPosts.length, ms: 0, error: rt.error, queries: rt.queries.length });
    if (!hits.length && !rtPosts.length) {
      const blocked = engineStats.filter((s) => s.status === "blocked" || s.status === "error").map((s) => `${s.label}: ${s.error ?? s.status}`);
      return fail(blocked.length === engineStats.length ? "كل محركات البحث محجوبة مؤقتاً — أعد المحاولة لاحقاً" : "لا نتائج من محركات البحث", { queries: qs.map((x) => x.q), engines: used, engine_stats: engineStats, errors: blocked });
    }

    // 3) فحص الصلة من المقتطف
    const rejectReasons: Record<string, number> = {};
    type Row = SearchHit & { found_by: string[]; relevant: boolean; verified_by?: "snippet" | "page"; page?: PageRead };
    const rows: Row[] = hits.map((h) => {
      const rv = hitRelevance(h, primaryTerm, kind);
      if (!rv.ok && rv.reason) rejectReasons[rv.reason] = (rejectReasons[rv.reason] ?? 0) + 1;
      return { ...h, relevant: rv.ok, verified_by: rv.ok ? "snippet" : undefined };
    });

    // 4) قراءة صفحات النتائج نفسها: المطابقة (لاستخراج المحتوى) + غير المؤكدة من المحركات التي تحترم الاقتباس (للتحقق)
    const readBudget = weak ? 4 : Math.max(6, Math.min(16, ctx.opts.searchPages * 5));
    // الأولوية لما يُقرأ فعلاً: مواقع/منتديات/مقالات تذكر الهدف، ثم المنشورات، وآخراً ملفات المنصات (لها وحداتها، وغالباً جدار دخول)
    const WALLED = /(^|\.)(instagram|facebook|tiktok|snapchat|linkedin|x|twitter|threads)\.(com|net)$/i;
    const readCost = (r: Row) => {
      const cls = classifyUrl(r.url);
      if (!WALLED.test(hostOf(r.url))) return cls ? 1 : 0;
      // منشورات X والجدران الاجتماعية تُقرأ أخيراً: القارئ غالباً لا يرى إلا الغلاف، بينما المحتوى المفتوح دليل أرخص.
      if (isXPostUrl(r.url)) return 4;
      return cls?.handle.toLowerCase() === primaryTerm ? 3 : 2;
    };
    const toRead: Row[] = [
      ...rows.filter((r) => r.relevant).sort((a, b) => readCost(a) - readCost(b) || b.found_by.length - a.found_by.length),
      ...rows.filter((r) => !r.relevant && r.found_by.some((e) => QUOTE_RESPECTING.has(e))).slice(0, 5),
    ].slice(0, readBudget);
    let pagesAttempted = 0;
    const pageReads: PageRead[] = [];
    await pool(toRead, 6, async (r) => {
      if (ctx.signal.aborted || Date.now() - t0 > 70_000) return;
      pagesAttempted++;
      try {
        r.page = await readSearchPage(r.url, kind === "phone" ? value : primaryTerm, kind, ctx.signal);
        pageReads.push(r.page);
        // خفض: المقتطف بدا مطابقاً لكن الصفحة قُرئت فعلاً (محتوى نصي كافٍ) ولا يرد فيها الهدف ولا في رابطها → إيجابي كاذب
        // (لا يُطبَّق على صفحات الملفات الشخصية للمنصات التي تُرسم بجافاسكربت فلا يظهر نصها للقارئ)
        if (
          r.relevant &&
          r.verified_by === "snippet" &&
          r.page.ok &&
          !r.page.term_found &&
          r.page.kind !== "profile" &&
          (r.page.text_len ?? 0) > 1200 &&
          !termPattern(kind === "phone" ? value : primaryTerm, kind).test(decodeURIComponent(r.url)) &&
          !/(instagram|tiktok|facebook|snapchat|threads|x|twitter|linkedin)\.com\//i.test(r.url)
        ) {
          r.relevant = false;
          r.verified_by = undefined;
          rejectReasons["الصفحة قُرئت ولا تذكر الهدف"] = (rejectReasons["الصفحة قُرئت ولا تذكر الهدف"] ?? 0) + 1;
        }
        if (!r.relevant && r.page.term_found) {
          // تحقق ثانٍ بالصلة على نص الصفحة نفسه (يمنع قوائم توليد الأسماء والذكر العرضي)
          const rv = hitRelevance({ title: r.page.title ?? r.title, snippet: r.page.mentions.join(" "), url: r.url }, primaryTerm, kind);
          if (rv.ok) {
            r.relevant = true;
            r.verified_by = "page";
          }
        }
      } catch {
        /* تبقى بلا قراءة */
      }
    });

    // 5) الكيانات المرشّحة: من النتائج + من محتوى الصفحات المقروءة
    const verify = ctx.opts.verifyResults;
    const isHandleSeed = kind === "handle";
    const cands: Candidate[] = [];
    const items: TextItem[] = [];
    const BROKERS = /rocketreach|zoominfo|lusha|signalhire|apollo\.io|contactout/i;
    const nearTerm = (txt: string) => {
      const re = termPattern(kind === "phone" ? value : primaryTerm, kind);
      const flat = kind === "phone" ? toAsciiDigits(txt) : normAr(txt);
      const at = [...flat.matchAll(re)].map((m) => m.index ?? 0);
      return at.length ? at.slice(0, 4).map((i) => txt.slice(Math.max(0, i - 170), i + 230)).join(" \n ") : "";
    };
    let pageBranches = 0;
    for (const h of rows) {
      if (verify && !h.relevant) continue;
      const cls = classifyUrl(h.url);
      const xPost = isXPostUrl(h.url);
      const pg = h.page;
      const read = Boolean(h.relevant && pg?.ok && pg.term_found);
      const title = pg?.title || h.title;
      const exact = Boolean(cls && cls.handle.toLowerCase() === primaryTerm);
      // «torvalds vs gaearon» صفحة مقارنة: ليست عن الهدف وحده ولا روابطها له
      const titled = normAr(title ?? "").toLowerCase().includes(normAr(primaryTerm).toLowerCase()) && !/\b(?:vs\.?|versus)\b|مقارنة بين/i.test(title ?? "");
      const aboutTarget = exact || titled;
      // عنوان X العام («X») لا يثبت شيئاً، لكن الرابط المباشر + مقتطف يحمل الاسم يصبحان دليلاً منخفض الثقة قابل للمراجعة.
      const snippetProfileLead = directProfileSearchLead({
        url: h.url,
        title: h.title,
        snippet: h.snippet,
        target: primaryTerm,
        targetType: type,
        relevant: h.relevant,
        engines: h.found_by,
      });
      if (snippetProfileLead) cands.push(snippetProfileLead);
      if (xPost) {
        // لا نُرقّي /status/ إلى الملف الشخصي. المنشور دليل مستقل فقط، حتى لو احتوى المسار على معرّف.
        if (h.relevant) {
          cands.push({
            type: "url",
            value: h.url,
            label: "منشور X من نتائج البحث",
            relation: "منشور X يذكر الهدف في نتيجة البحث",
            confidence: read ? 62 : 54,
            origin: "search",
            terminal: true,
            data: { kind: "x_post", platform: "x", url: h.url, via: h.found_by.join("+"), evidence: { quote: (read ? pg?.mentions[0] : h.snippet || title || h.url)?.slice(0, 220), url: h.url, from: read ? "منشور X قُرئ من البحث" : "مقتطف نتيجة بحث" } },
          });
        }
      } else if (cls) {
        // البحث باسم: صاحب المنشور ليس الهدف لمجرد أن معلّقاً ذكر الاسم — يلزم أن يكون الاسم في عنوان الصفحة أو الحساب.
        // الاستثناء الوحيد هو snippetProfileLead أعلاه، وهو مرشّح مراجعة لا إثبات هوية.
        if (!snippetProfileLead && !(isHandleSeed && !exact) && !(ctx.entity.type === "name" && !exact && !titled)) {
          // عنوان نتيجة الملف الشخصي يحمل الاسم، ومقتطفها يحمل السيرة/العدّادات — كانا يضيعان
          const nm = exact ? (nameFromTitle(h.title ?? "", cls.handle) ?? nameFromTitle(pg?.title ?? "", cls.handle)) : undefined;
          cands.push({
            type: cls.type,
            value: cls.value,
            label: nm ? `${nm} (${cls.platform})` : cls.platform,
            relation: exact ? "حساب مطابق في نتائج البحث" : "حساب ظهر في سياق الهدف",
            confidence: exact ? (read ? 70 : 66) + (h.found_by.length > 1 ? 4 : 0) : 52,
            origin: exact ? "handle_match" : "search",
            data: { platform: cls.platform, url: cls.url, via: h.found_by.join("+"), ...(nm ? { name: nm } : {}), ...(h.snippet ? { search_snippet: h.snippet.slice(0, 400) } : {}), evidence: { quote: (/^\s*(?:just a moment|attention required|access denied|checking your browser)/i.test(h.snippet || title || "") ? cls.url : h.snippet || title || "").slice(0, 220), url: h.url, from: "نتيجة بحث" } },
          });
          if (nm && looksLikeRealName(nm) && !isGenericName(nm, cls.handle)) cands.push({ type: "name", value: nm.slice(0, 80), relation: `الاسم الظاهر لحساب ${cls.platform} في نتائج البحث`, confidence: 58, origin: "handle_match", data: { platform: cls.platform, evidence: { quote: title, url: h.url, from: "عنوان نتيجة بحث" } } });
        }
      } else {
        const hd = hostOf(h.url);
        const label = hd.replace(/^www\./, "").split(".")[0]?.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase() ?? "";
        // نطاق يحمل اسم الهدف نفسه (ksahack01.com) = موقعه المرجّح؛ غيره مجرد موقع ذكره
        if (hd && kind === "handle" && label.length >= 5 && label === primaryTerm.replace(/[^\p{L}\p{N}]/gu, "")) cands.push({ type: "domain", value: hd, relation: "نطاق بنفس معرّف الهدف في نتائج البحث", confidence: 66, origin: "handle_match", data: { url: h.url, evidence: { quote: title, url: h.url, from: "نتيجة بحث" } } });
        // صفحة قُرئت فعلاً وموضوعها الهدف = فرع يُحلَّل (كاتب، روابط، تواصل)
        const strong = read && !BROKERS.test(h.url) && (titled || pg!.term_count >= 3);
        if (strong && pageBranches < 5) {
          pageBranches++;
          cands.push({ type: "url", value: h.url, label: (title || hd).slice(0, 90), relation: titled ? "صفحة ويب موضوعها الهدف" : `صفحة ويب تذكر الهدف ${pg!.term_count} مرات`, confidence: titled ? 62 : 54, origin: "search", terminal: titled ? undefined : true, data: { kind: "search_page", host: hd, page_title: title, author: pg!.author, published: pg!.published, evidence: { quote: pg!.mentions[0]?.slice(0, 240), url: h.url, from: "صفحة مقروءة من البحث" } } });
        } else if (ctx.opts.searchLinksAsEntities && h.relevant) cands.push({ type: "url", value: h.url, label: h.title.slice(0, 90), relation: "نتيجة بحث مطابقة", confidence: 52, origin: "search", terminal: true, data: { evidence: { quote: h.snippet?.slice(0, 220), url: h.url, from: "نتيجة بحث" } } });
      }
      // التنقيب: مقتطف النتيجة + ما يحيط بكل ذكر داخل الصفحة المقروءة (لا الصفحة كلها: بريد الموقع ليس بريد الهدف)
      if (h.relevant && !BROKERS.test(h.url)) {
        const at = pg?.published;
        const snip = nearTerm(`${h.title} \n ${h.snippet ?? ""}`) || (exact ? `${h.title} \n ${h.snippet ?? ""}` : "");
        if (read && pg!.near_text) items.push({ text: pg!.near_text, kind: "search", url: h.url, at, path: "page.near" });
        if (snip && !(read && pg!.near_text?.includes(snip.slice(0, 60)))) items.push({ text: snip, kind: "search", url: h.url, at, path: "snippet" });
      }
      if (read) {
        const src = { url: h.url, page_title: pg!.title, via: "page_read" };
        for (const s of pg!.socials) {
          if (s.exact) cands.push({ type: s.type, value: s.value, label: s.platform, relation: "حساب بنفس المعرّف مرتبط من صفحة تذكر الهدف", confidence: 64, origin: "handle_match", data: { ...src, platform: s.platform, url: s.url, found_on: h.url, evidence: { quote: pg!.mentions[0]?.slice(0, 200), url: h.url, from: "رابط في صفحة تذكر الهدف" } } });
          // صفحة عنوانها الهدف وروابطها قليلة = صفحته الشخصية: حساباتها له؛ غير ذلك روابط الموقع نفسه
          else if (!cls && titled && pg!.socials.length <= 6 && !isSharedPlatformHost(hostOf(h.url)) && !hostOf(h.url).endsWith(hostOf(s.url).replace(/^www\./, "")) && !(kind === "text" && !(type === "name" ? (handleFitsName(s.value, value) ?? !isSiteBrand(h.url, s.value)) : !isSiteBrand(h.url, s.value)))) cands.push({ type: s.type, value: s.value, label: s.platform, relation: "حساب معلن في صفحة موضوعها الهدف", confidence: 54, origin: "search", data: { ...src, platform: s.platform, url: s.url, found_on: h.url, evidence: { quote: title, url: h.url, from: "رابط في صفحة موضوعها الهدف" } } });
        }
        if (aboutTarget && pg!.author && looksLikeRealName(pg!.author) && !isGenericName(pg!.author, primaryTerm) && (titled || exact)) cands.push({ type: "name", value: pg!.author.slice(0, 80), relation: `كاتب صفحة موضوعها الهدف (${hostOf(h.url)})`, confidence: 50, origin: "search", data: { evidence: { quote: `${pg!.author} — ${title}`.slice(0, 200), url: h.url, from: "صفحة مقروءة من البحث" } } });
        if (pg!.image && /^https?:/i.test(pg!.image) && aboutTarget && !/opengraph\.png|opengraph\.githubassets|s0\.wp\.com\/_si|blank\.(?:jpe?g|png|gif)|og-default|default[-_]?(?:og|share|image)|\/logo|favicon/i.test(pg!.image)) {
          cands.push({ type: "image", value: pg!.image, relation: "صورة صفحة موضوعها الهدف", confidence: exact ? 60 : 52, origin: "search", data: { kind: "search_page_image", source: h.url, host: hostOf(h.url) } });
        }
      }
    }
    const mined = mineItems(items, { handle: isHandleSeed ? primaryTerm : undefined, trusted: ctx.entity.depth === 0 || ctx.entity.data?.corroborated === true, tag: "بحث الويب" });
    const selfDigits = kind === "phone" ? value.replace(/\D/g, "").slice(-9) : "";
    for (const c of mined.candidates) {
      if (c.value.toLowerCase() === value.toLowerCase() || (selfDigits && c.type === "phone" && c.value.replace(/\D/g, "").endsWith(selfDigits))) continue;
      if (c.type === "location" || c.type === "domain") continue; // مدينة/نطاق في مقتطف بحث: لا يخص الهدف غالباً
      if (c.type === "email" && isPublisherMail(String((c.data?.evidence as { url?: string } | undefined)?.url ?? ""), c.value, value)) continue; // support@الموقع ليس بريد الهدف
      cands.push(c);
    }

    // 5ب) X: الحساب بنفس المعرّف (منشوراته مفهرسة) — نفس المعرّف فقط، لا يُعدّ دليلاً على الهوية ما لم يتقاطع
    if (rt?.profile && kind === "handle") {
      const pf = rt.profile;
      cands.push({
        type: "x_account",
        value: pf.screen_name,
        label: pf.name ? `${pf.name} (@${pf.screen_name})` : `@${pf.screen_name}`,
        relation: `حساب X بنفس المعرّف — ${pf.posts_indexed} منشوراً مفهرساً (Yahoo Realtime)`,
        confidence: 56,
        origin: "handle_match",
        corroborated: false,
        data: { name: pf.name, avatar: pf.avatar, x_user_id: pf.user_id, posts_indexed: pf.posts_indexed, last_post_at: pf.last_at, source: "yahoo_realtime" },
      });
      // ترقية 2026-12-21: الاسم الظاهر لحساب المفهرس كيان قابل للتشعّب (اسم ← بحث وتحقيقات)
      if (pf.name && looksLikeRealName(pf.name) && !isGenericName(pf.name, pf.screen_name)) {
        cands.push({ type: "name", value: pf.name.slice(0, 80), relation: "الاسم الظاهر في حساب X مفهرس (Yahoo Realtime)", confidence: 50, origin: "handle_match", corroborated: false, data: { source: "yahoo_realtime" } });
      }
    }
    // ترقية 2026-12-21: تعدين نصوص منشورات X العامة الواردة من فهرس Realtime (بريد/هاتف/حسابات مذكورة)
    if (rtPosts.length) {
      cands.push(...mineTextCandidates(rtPosts.map((p) => p.text).join("\n"), 46, "search", "نص منشورات X العامة للمصطلح", { platformType: "x_account", maxHandles: 8, skipUrls: true }));
    }

    // 6) الملخص المقروء + الإحصاءات
    const relevantRows = rows.filter((r) => r.relevant);
    const byEngine: Record<string, { total: number; relevant: number }> = {};
    for (const r of rows) {
      for (const e of r.found_by) {
        byEngine[e] ??= { total: 0, relevant: 0 };
        byEngine[e].total++;
        if (r.relevant) byEngine[e].relevant++;
      }
    }
    const pageReadCounts = countPageReads(pageReads);
    const pageCounts = { attempted: pagesAttempted, read: pageReadCounts.read, verified: pageReadCounts.verified };
    const pagesWithTerm = relevantRows.filter((r) => r.page?.ok && r.page.term_found);
    const insights: string[] = [];
    const okEngines = engineStats.filter((s) => s.status === "ok").map((s) => s.label);
    insights.push(`نُفّذ ${ran} استعلام دورك على ${engineStats.length} محرك (أجاب منها ${okEngines.length}: ${okEngines.join("، ") || "—"}) → ${hits.length} نتيجة فريدة.`);
    insights.push(`محاولات القراءة: ${pageCounts.attempted}؛ محتوى قُرئ فعلياً: ${pageCounts.read}؛ صفحات تحقّق فيها ذكر الهدف داخل المحتوى: ${pageCounts.verified}${rows.filter((r) => r.verified_by === "page").length ? ` (منها ${rows.filter((r) => r.verified_by === "page").length} أُكّدت بقراءة الصفحة رغم غيابه عن مقتطف المحرك)` : ""}.`);
    for (const r of pagesWithTerm.slice(0, 6)) {
      const p = r.page!;
      insights.push(`${p.site ?? hostOf(r.url)}${p.published ? ` (${p.published.slice(0, 10)})` : ""}: «${(p.mentions[0] ?? p.title ?? "").slice(0, 160)}»`);
    }
    const emailsFound = [...new Set(pagesWithTerm.flatMap((r) => r.page!.emails_near))];
    const phonesFound = [...new Set(pagesWithTerm.flatMap((r) => r.page!.phones_near))];
    const accountsFound = [...new Set(pagesWithTerm.flatMap((r) => r.page!.socials.filter((s) => s.exact).map((s) => `${s.platform}: ${s.value}`)))];
    if (emailsFound.length) insights.push(`بريد بجوار ذكر الهدف: ${emailsFound.slice(0, 5).join("، ")}`);
    if (phonesFound.length) insights.push(`هواتف بجوار ذكر الهدف: ${phonesFound.slice(0, 5).join("، ")}`);
    if (accountsFound.length) insights.push(`حسابات بنفس المعرّف مرتبطة من الصفحات: ${accountsFound.slice(0, 8).join("، ")}`);
    if (rt) {
      const own = rtPosts.filter((p) => p.relation === "by_target");
      const ment = rtPosts.filter((p) => p.relation === "mentions_target");
      const other = rtPosts.filter((p) => p.relation === "contains_term");
      if (rt.profile)
        insights.push(
          `X: حساب @${rt.profile.screen_name}${rt.profile.name ? ` «${rt.profile.name}»` : ""} — ${rt.profile.posts_indexed} منشوراً مفهرساً، جُلب ${own.length} منها (آخرها ${rt.profile.last_at?.slice(0, 10) ?? "—"}${rt.profile.first_at ? `، أقدم المجلوب ${rt.profile.first_at.slice(0, 10)}` : ""}). تطابق المعرّف وحده لا يثبت أنه الشخص نفسه.`,
        );
      if (ment.length) insights.push(`X: ${ment.length} منشوراً لآخرين يذكرون @${primaryTerm}.`);
      if (other.length) insights.push(`X: ${other.length} منشوراً يذكر «${rtTerm}» حرفياً.`);
      if (rt.interactions.length) insights.push(`أكثر الحسابات تفاعلاً على X: ${rt.interactions.slice(0, 6).map((x) => `@${x.handle} (${x.count})`).join("، ")}`);
      if (rt.hashtags.length) insights.push(`وسوم مستخدمة: ${rt.hashtags.slice(0, 8).map((h) => `#${h.tag}`).join(" ")}`);
      if (!rtPosts.length && rt.ok) insights.push(`X: لا منشورات عامة مفهرسة لـ«${rtTerm}» في Yahoo Realtime.`);
    }
    const blockedEngines = engineStats.filter((s) => s.status === "blocked").map((s) => s.label);
    if (blockedEngines.length) insights.push(`محركات محجوبة مؤقتاً في هذا التشغيل: ${blockedEngines.join("، ")}`);

    const compactPage = (p?: PageRead) =>
      p && {
        ok: p.ok,
        via: p.via,
        status: p.status,
        title: p.title,
        description: p.description,
        site: p.site,
        author: p.author,
        published: p.published,
        image: p.image,
        lang: p.lang,
        kind: p.kind,
        platform: p.platform,
        term_found: p.term_found,
        term_count: p.term_count,
        mentions: p.mentions,
        emails_near: p.emails_near,
        phones_near: p.phones_near,
        emails: p.emails,
        phones: p.phones,
        socials: p.socials.slice(0, 15),
        error: p.error,
      };
    const resultsOut = [...relevantRows, ...rows.filter((r) => !r.relevant && r.page)]
      .slice(0, 60)
      .map((r) => ({ title: r.page?.title || r.title, url: r.url, snippet: r.snippet, engine: r.engine, found_by: r.found_by, relevant: r.relevant, verified_by: r.verified_by, page: compactPage(r.page) }));
    // منشورات/صفحات تذكر الهدف كمحتوى (تظهر في «المحتوى» وفي التقرير مع صورها)
    const posts = [
      ...rtPosts.slice(0, 60).map((p) => ({
        title: `${p.name || p.by} (@${p.by}) — ${p.relation === "by_target" ? "منشور الحساب" : p.relation === "mentions_target" ? "يذكر الهدف" : "يذكر المصطلح"}`,
        text: p.text,
        url: p.url,
        at: p.at,
        media: p.media,
        by: `@${p.by}`,
        likes: p.likes,
        reposts: p.reposts,
        replies: p.replies,
        source: "web_search:x_realtime",
      })),
      ...pagesWithTerm.slice(0, 30).map((r) => ({ title: r.page!.title || r.title, text: r.page!.mentions[0] ?? r.snippet, url: r.url, at: r.page!.published ?? null, media: r.page!.image ? [r.page!.image] : [], by: r.page!.author || r.page!.site, source: `web_search:${r.found_by.join("+")}` })),
    ];

    const base = {
      text_intel: mined.intel,
      queries: qs.slice(0, nQueries).map((x) => x.q),
      engines: used,
      engine_stats: engineStats,
      total: hits.length,
      relevant: relevantRows.length,
      // ثلاثة عدادات منفصلة: لا تُعرَض محاولة HTTP فاشلة أو غلاف منصة كأنها «صفحة مقروءة».
      pages_attempted: pageCounts.attempted,
      pages_read: pageCounts.read,
      pages_verified: pageCounts.verified,
      // توافق مع النتائج القديمة/التقارير: الصفحات ذات الصلة التي تحقّق فيها الذكر.
      pages_with_term: pagesWithTerm.length,
      deferred_queries: deferredQueries,
      by_engine: byEngine,
      discarded_irrelevant: hits.length - relevantRows.length,
      discard_reasons: rejectReasons,
      insights,
      emails_found: emailsFound,
      phones_found: phonesFound,
      accounts_found: accountsFound,
      x_realtime: rt && {
        queries: rt.queries,
        profile: rt.profile ?? null,
        posts: rtPosts.slice(0, 80),
        interactions: rt.interactions,
        hashtags: rt.hashtags,
        error: rt.error,
      },
    };
    if (!relevantRows.length && !rtPosts.length) {
      return ok(
        { ...base, results: resultsOut, empty: true, empty_reason: `لا نتيجة تذكر «${qs[0].term}» حرفياً — فُحصت ${hits.length} نتيجة؛ محاولات القراءة ${pageCounts.attempted}، والمحتوى المقروء ${pageCounts.read}` },
        [],
        { engine: used.join("+") },
      );
    }
    return ok({ ...base, results: resultsOut, posts, ...(relevantRows.length ? {} : { web_empty_reason: `لا صفحة ويب تذكر «${qs[0].term}» حرفياً — النتائج من X فقط` }) }, dedupeCandidates(cands), { engine: used.join("+") });
  },
};

/* =============================== email_osint =============================== */

const FREE_PROVIDERS = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com", "ymail.com",
  "icloud.com", "me.com", "mac.com", "aol.com", "proton.me", "protonmail.com", "pm.me", "gmx.com", "gmx.net",
  "mail.com", "zoho.com", "yandex.com", "yandex.ru", "mail.ru", "qq.com", "163.com", "126.com", "tutanota.com",
  "tuta.io", "fastmail.com", "hey.com", "rocketmail.com", "outlook.sa", "hotmail.co.uk", "yahoo.co.uk", "naver.com",
]);
const DISPOSABLE = new Set([
  "mailinator.com", "guerrillamail.com", "10minutemail.com", "tempmail.com", "temp-mail.org", "yopmail.com",
  "trashmail.com", "sharklasers.com", "getnada.com", "dispostable.com", "maildrop.cc", "throwawaymail.com",
  "fakeinbox.com", "mailnesia.com", "moakt.com", "emailondeck.com", "tempail.com", "burnermail.io",
]);
const GENERIC_LOCAL = /^(info|admin|administrator|contact|support|sales|hello|hi|mail|office|webmaster|noreply|no-reply|postmaster|abuse|security|privacy|legal|press|media|hr|jobs|careers|marketing|team|help|billing|service|root|test|user)$/i;

const emailOsint: ModuleDef = {
  id: "email_osint",
  name: "تحليل البريد المتقدم (Gravatar · GitHub Commits · التسريبات · DNS/DMARC)",
  category: "email",
  accepts: ["email"],
  description:
    "يفحص البريد بعمق: سجلات MX/SPF/DMARC/BIMI، ملف Gravatar (MD5+SHA256)، مستخدمي GitHub والـ Commits المرتبطة بالبريد، التسريبات (HudsonRock/HIBP)، واشتقاق المعرّف والنطاق الخاص.",
  async run(ctx) {
    const email = ctx.entity.value.toLowerCase().trim();
    if (!isValidExtractedEmail(email)) return fail("صيغة البريد غير صالحة");
    const [local, domain] = email.split("@");
    const base = local.split("+")[0];
    const cands: Candidate[] = [];
    const data: Record<string, unknown> = {
      email,
      local,
      plus_tag: local.includes("+") ? local.split("+")[1] : null,
      domain,
      role_account: GENERIC_LOCAL.test(base),
      free_provider: FREE_PROVIDERS.has(domain),
      disposable: DISPOSABLE.has(domain),
    };

    const [mx, txt, dmarc, bimi] = await Promise.all([
      dns.resolveMx(domain).catch(() => []),
      dns.resolveTxt(domain).catch(() => [] as string[][]),
      dns.resolveTxt(`_dmarc.${domain}`).catch(() => [] as string[][]),
      dns.resolveTxt(`default._bimi.${domain}`).catch(() => [] as string[][]),
    ]);
    data.mx = mx.sort((a, b) => a.priority - b.priority).map((m) => m.exchange);
    data.deliverable_domain = mx.length > 0;
    data.spf = txt.map((t) => t.join("")).find((t) => t.startsWith("v=spf1")) ?? null;
    data.dmarc = dmarc.map((t) => t.join("")).find((t) => t.startsWith("v=DMARC1")) ?? null;
    data.bimi = bimi.map((t) => t.join("")).find((t) => t.startsWith("v=BIMI1")) ?? null;
    const mxs = (data.mx as string[]).join(" ").toLowerCase();
    data.provider = /google|gmail/.test(mxs)
      ? "Google Workspace / Gmail"
      : /outlook|protection\.outlook|hotmail/.test(mxs)
        ? "Microsoft 365 / Outlook"
        : /proton/.test(mxs)
          ? "Proton Mail"
          : /icloud|me\.com/.test(mxs)
            ? "Apple iCloud"
            : /fastmail|messagingengine/.test(mxs)
              ? "Fastmail"
              : /zoho/.test(mxs)
                ? "Zoho Mail"
                : /yandex/.test(mxs)
                  ? "Yandex"
                  : mxs
                    ? "مزوّد نطاق مخصّص"
                    : "غير معروف / بلا سجل MX";

    // Gravatar (MD5 + SHA256)
    const md5 = crypto.createHash("md5").update(email).digest("hex");
    const sha256 = crypto.createHash("sha256").update(email).digest("hex");
    data.gravatar_hashes = { md5, sha256 };
    try {
      const g = await getJson<{
        entry?: {
          displayName?: string;
          preferredUsername?: string;
          aboutMe?: string;
          currentLocation?: string;
          urls?: { value: string; title?: string }[];
          accounts?: { url?: string; shortname?: string; verified?: boolean }[];
          name?: { formatted?: string };
        }[];
      }>(`https://en.gravatar.com/${md5}.json`, { signal: ctx.signal, trusted: true, timeout: 9000 });
      const en = g.data?.entry?.[0];
      if (en) {
        const avatarUrl = `https://www.gravatar.com/avatar/${md5}?s=512&d=404`;
        data.gravatar = {
          found: true,
          displayName: en.displayName,
          username: en.preferredUsername,
          about: en.aboutMe,
          location: en.currentLocation,
          avatar: avatarUrl,
          urls: en.urls,
          accounts: en.accounts,
        };
        const nm = en.name?.formatted || en.displayName;
        const parsedNames = extractPersonNamesFromDisplay(nm, en.preferredUsername ?? base);
        (data.gravatar as Record<string, unknown>).extracted_names = parsedNames.names;
        (data.gravatar as Record<string, unknown>).kunyas = parsedNames.kunyas;
        (data.gravatar as Record<string, unknown>).roles = parsedNames.roles;
        for (const cleanNm of parsedNames.names) {
          cands.push({ type: "name", value: cleanNm, relation: "الاسم في Gravatar", confidence: 90, origin: "self", corroborated: true });
        }
        if (en.aboutMe) {
          cands.push(...textCandidates(en.aboutMe, 86, "self", "السيرة في Gravatar"));
        }
        if (en.currentLocation) {
          cands.push({ type: "location", value: en.currentLocation, relation: "الموقع في Gravatar", confidence: 82, origin: "self", corroborated: true });
        }
        cands.push({ type: "image", value: avatarUrl, label: "صورة Gravatar", relation: "صورة البريد في Gravatar", confidence: 90, origin: "self", corroborated: true, data: { kind: "avatar" } });
        if (en.preferredUsername && en.preferredUsername.length >= 3) {
          cands.push({ type: "username", value: en.preferredUsername, relation: "معرّف Gravatar", confidence: 86, origin: "self", corroborated: true });
        }
        for (const a of en.accounts ?? []) {
          if (a.url) {
            const c = urlToCandidate(a.url, 92, "self", `حساب موثّق في Gravatar (${a.shortname ?? "account"})`);
            if (c) cands.push({ ...c, corroborated: true });
          }
        }
        for (const u of en.urls ?? []) {
          const c = urlToCandidate(u.value, 84, "link", "رابط في ملف Gravatar");
          if (c) cands.push(c);
        }
      } else {
        data.gravatar = { found: false };
      }
    } catch {
      data.gravatar = { found: false, error: true };
    }

    // GitHub: البحث في الملفات الشخصية + البحث الشامل في رؤوس الـ Commits (يكشف الحساب حتى لو كان البريد مخفياً في الملف!)
    const hd = ghHeaders(ctx.keys);
    const [ghUsers, ghCommits] = await Promise.all([
      getJson<{ items?: { login: string }[] }>(`https://api.github.com/search/users?q=${encodeURIComponent(email)}+in:email`, {
        headers: hd,
        signal: ctx.signal,
        trusted: true,
        timeout: 9000,
      }).catch(() => null),
      getJson<{ items?: { author?: { login?: string }; commit?: { author?: { name?: string } }; repository?: { full_name?: string } }[] }>(
        `https://api.github.com/search/commits?q=${encodeURIComponent(`author-email:${email}`)}&per_page=10`,
        { headers: hd, signal: ctx.signal, trusted: true, timeout: 10000 },
      ).catch(() => null),
    ]);
    // البريد العام في الملف الشخصي = ربط مباشر. أما commits: نعتمد الحساب/الاسم المهيمن فقط
    // (البحث في author-email قد يعيد حسابات أخرى عبر forks/نسخ مستودعات أو بريد مُزوَّر في git config).
    const profileLogins = new Set<string>();
    for (const u of ghUsers?.data?.items ?? []) if (u.login) profileLogins.add(u.login);
    const loginCount = new Map<string, number>();
    const nameCount = new Map<string, number>();
    const items = ghCommits?.data?.items ?? [];
    for (const c of items) {
      if (c.author?.login) loginCount.set(c.author.login, (loginCount.get(c.author.login) ?? 0) + 1);
      const nm = c.commit?.author?.name;
      if (nm && looksLikeRealName(nm)) nameCount.set(nm, (nameCount.get(nm) ?? 0) + 1);
    }
    const dominant = (m: Map<string, number>) => {
      const arr = [...m.entries()].sort((a, b) => b[1] - a[1]);
      const tot = arr.reduce((n, [, c]) => n + c, 0);
      return arr.length && arr[0][1] >= 2 && arr[0][1] / tot >= 0.6 ? arr[0][0] : arr.length === 1 ? arr[0][0] : null;
    };
    const domLogin = dominant(loginCount);
    const domName = dominant(nameCount);
    const ghLogins = new Set<string>([...profileLogins, ...(domLogin ? [domLogin] : [])]);
    data.github_accounts = [...ghLogins];
    data.git_commit_logins = Object.fromEntries(loginCount);
    data.git_commit_author_names = Object.fromEntries(nameCount);
    for (const l of [...ghLogins].slice(0, 3)) {
      cands.push({ type: "github_account", value: l, relation: profileLogins.has(l) ? "البريد معلن في ملف GitHub" : "الحساب المهيمن في commits بهذا البريد", confidence: profileLogins.has(l) ? 96 : 88, origin: "self", corroborated: true });
    }
    // حسابات أقلية ظهرت في commits: بيانات فقط (لا كيانات) — تُعرض في النتيجة للمراجعة اليدوية
    data.git_minor_logins = [...loginCount.keys()].filter((l) => !ghLogins.has(l));
    if (domName) cands.push({ type: "name", value: domName, relation: "اسم المؤلف المهيمن في سجل Git لهذا البريد", confidence: 86, origin: "self", corroborated: true });

    // استخبارات برمجيات سرقة البيانات (HudsonRock Cavalier)
    try {
      const hr = await getJson<{
        message?: string;
        stealers?: { date_compromised?: string; computer_name?: string; operating_system?: string; ip?: string; top_logins?: string[] }[];
        total_corporate_services?: number;
        total_user_services?: number;
      }>(`https://cavalier.hudsonrock.com/api/json/v2/osint-tools/search-by-email?email=${encodeURIComponent(email)}`, {
        signal: ctx.signal,
        trusted: true,
        timeout: 12000,
      });
      if (hr.data) {
        data.infostealers = {
          compromised: (hr.data.stealers?.length ?? 0) > 0,
          count: hr.data.stealers?.length ?? 0,
          total_user_services: hr.data.total_user_services,
          total_corporate_services: hr.data.total_corporate_services,
          devices: (hr.data.stealers ?? []).slice(0, 5).map((s) => ({
            date: s.date_compromised,
            os: s.operating_system,
            computer: s.computer_name,
          })),
        };
      }
    } catch {
      data.infostealers = { error: "تعذّر الاستعلام" };
    }

    // HaveIBeenPwned (عند توفر المفتاح)
    if (ctx.keys.HIBP_KEY) {
      try {
        const r = await http(`https://haveibeenpwned.com/api/v3/breachedaccount/${encodeURIComponent(email)}?truncateResponse=false`, {
          headers: { "hibp-api-key": ctx.keys.HIBP_KEY, accept: "application/json" },
          trusted: true,
          signal: ctx.signal,
        });
        data.hibp =
          r.status === 404
            ? { breaches: [] }
            : {
                breaches: (JSON.parse(r.text) as { Name: string; BreachDate: string; DataClasses: string[] }[]).map((b) => ({
                  name: b.Name,
                  date: b.BreachDate,
                  data: b.DataClasses,
                })),
              };
      } catch {
        data.hibp = { error: "فشل HIBP" };
      }
    } else {
      data.hibp = { skipped: "أضف HIBP_KEY لتفعيل فحص تسريبات HIBP الكامل" };
    }

    // اشتقاق المعرّف والنطاق الخاص بذكاء
    if (!GENERIC_LOCAL.test(base) && base.length >= 4 && /[a-z]/i.test(base) && /^[a-z0-9._\-]+$/i.test(base)) {
      const ent = handleEntropy(base);
      cands.push({
        type: "username",
        value: base,
        relation: "الجزء المحلي من البريد",
        confidence: ent >= 65 ? 72 : 60,
        origin: "self",
      });
    }
    if (!FREE_PROVIDERS.has(domain) && !DISPOSABLE.has(domain) && mx.length) {
      cands.push({ type: "domain", value: domain, relation: "النطاق الخاص بالبريد", confidence: 76, origin: "link", corroborated: true });
    }

    return ok(data, dedupeCandidates(cands), { engine: "dns+gravatar+github-commits+hudsonrock" });
  },
};

/* =============================== phone_intel =============================== */

/** نوع الخط بالعربية (libphonenumber «max» — نسخة «min» لا تحمل بيانات النوع فكانت تعيد «غير محدد» دائماً) */
const LINE_TYPE_AR: Record<string, string> = {
  MOBILE: "جوال",
  FIXED_LINE: "أرضي",
  FIXED_LINE_OR_MOBILE: "أرضي أو جوال",
  TOLL_FREE: "مجاني",
  PREMIUM_RATE: "مدفوع بسعر مميز",
  SHARED_COST: "تكلفة مشتركة",
  VOIP: "VoIP (إنترنت)",
  PERSONAL_NUMBER: "رقم شخصي",
  PAGER: "بيجر",
  UAN: "رقم موحّد",
  VOICEMAIL: "بريد صوتي",
};

/** المشغّل الأصلي حسب البادئة الوطنية (قد يكون الرقم منقولاً بين المشغّلين) — دول عربية شائعة */
const CARRIER_PREFIX: Record<string, [string, string][]> = {
  EG: [["10", "Vodafone Egypt"], ["11", "Etisalat (e&) Egypt"], ["12", "Orange Egypt"], ["15", "WE (Telecom Egypt)"]],
  SA: [["50", "STC"], ["53", "STC"], ["55", "STC"], ["54", "Mobily"], ["56", "Mobily"], ["58", "Zain KSA"], ["59", "Zain KSA"], ["570", "Virgin Mobile KSA"], ["571", "Virgin Mobile KSA"], ["572", "Virgin Mobile KSA"], ["576", "Lebara KSA"], ["577", "Lebara KSA"], ["578", "Lebara KSA"]],
  YE: [["77", "Yemen Mobile"], ["73", "YOU (MTN سابقاً)"], ["71", "SabaFon"], ["70", "Y-Telecom"]],
  AE: [["50", "Etisalat (e&)"], ["54", "Etisalat (e&)"], ["56", "Etisalat (e&)"], ["52", "du"], ["55", "du"], ["58", "du"]],
  IQ: [["770", "Asiacell"], ["771", "Asiacell"], ["772", "Asiacell"], ["773", "Asiacell"], ["774", "Asiacell"], ["775", "Asiacell"], ["78", "Zain Iraq"], ["79", "Zain Iraq"], ["750", "Korek"], ["751", "Korek"], ["752", "Korek"], ["753", "Korek"], ["754", "Korek"]],
  JO: [["77", "Orange Jordan"], ["78", "Umniah"], ["79", "Zain Jordan"]],
  KW: [["5", "stc Kuwait"], ["6", "Ooredoo Kuwait"], ["9", "Zain Kuwait"]],
  DZ: [["5", "Ooredoo Algeria"], ["6", "Mobilis"], ["7", "Djezzy"]],
  MA: [["6", "جوال (Maroc Telecom/Orange/inwi)"], ["7", "جوال (Maroc Telecom/Orange/inwi)"]],
  TN: [["2", "Ooredoo Tunisie"], ["5", "Orange Tunisie"], ["9", "Tunisie Telecom"], ["4", "Tunisie Telecom"]],
  SY: [["93", "Syriatel"], ["98", "Syriatel"], ["99", "Syriatel"], ["94", "MTN Syria"], ["95", "MTN Syria"], ["96", "MTN Syria"]],
  LB: [["3", "Alfa/Touch"], ["70", "Alfa/Touch"], ["71", "Alfa/Touch"], ["76", "Alfa/Touch"], ["78", "Alfa/Touch"], ["79", "Alfa/Touch"], ["81", "Alfa/Touch"]],
  PS: [["59", "Jawwal"], ["56", "Ooredoo Palestine"]],
  OM: [["9", "Omantel"], ["7", "Ooredoo Oman/Vodafone"]],
  QA: [["3", "Ooredoo/Vodafone Qatar"], ["5", "Ooredoo/Vodafone Qatar"], ["6", "Ooredoo/Vodafone Qatar"], ["7", "Ooredoo/Vodafone Qatar"]],
  BH: [["3", "Batelco/Zain/stc Bahrain"]],
  SD: [["91", "Zain Sudan"], ["96", "Zain Sudan"], ["90", "Zain Sudan"], ["92", "MTN Sudan"], ["99", "MTN Sudan"], ["12", "Sudani"], ["11", "Sudani"]],
  LY: [["91", "Almadar"], ["92", "Libyana"], ["94", "Libyana"]],
};

function carrierFor(country: string | null, national: string): string | null {
  const list = country ? CARRIER_PREFIX[country] : undefined;
  if (!list) return null;
  const n = national.replace(/^0/, "");
  const hit = [...list].sort((a, b) => b[0].length - a[0].length).find(([p]) => n.startsWith(p));
  return hit ? hit[1] : null;
}

const phoneIntel: ModuleDef = {
  id: "phone_intel",
  name: "Phone Intelligence",
  category: "phone",
  accepts: ["phone"],
  description: "تحليل الرقم: الدولة، الصيغ الدولية والمحلية، نوع الخط، وروابط واتساب/تيليجرام/سيجنال للتحقق اليدوي.",
  async run(ctx) {
    const raw = ctx.entity.value;
    const pn = parsePhoneNumberFromString(raw.startsWith("+") ? raw : `+${raw.replace(/\D/g, "")}`);
    if (!pn || !pn.isValid()) return fail("رقم هاتف غير صالح دولياً", { input: raw });
    const digits = pn.number.replace("+", "");
    const country = pn.country ?? null;
    let countryName: string | null = null;
    try {
      if (country) countryName = new Intl.DisplayNames(["ar"], { type: "region" }).of(country) ?? null;
    } catch {
      /* ignore */
    }
    const cands: Candidate[] = [];
    if (countryName) cands.push({ type: "location", value: countryName, relation: "دولة الرقم الهاتفي", confidence: 72, origin: "self" });
    return ok(
      {
        input: raw,
        e164: pn.number,
        international: pn.formatInternational(),
        national: pn.formatNational(),
        country,
        country_name: countryName,
        calling_code: pn.countryCallingCode,
        type: pn.getType() ? (LINE_TYPE_AR[pn.getType()!] ?? pn.getType()) : "غير محدد",
        line_type_code: pn.getType() ?? null,
        original_carrier: carrierFor(country, String(pn.nationalNumber)),
        carrier_note: carrierFor(country, String(pn.nationalNumber)) ? "المشغّل الأصلي حسب البادئة — قد يكون الرقم منقولاً لمشغّل آخر" : undefined,
        local_format: pn.formatNational().replace(/\D/g, ""),
        valid: pn.isValid(),
        links: {
          whatsapp: `https://wa.me/${digits}`,
          telegram: `https://t.me/+${digits}`,
          signal: `https://signal.me/#p/+${digits}`,
          truecaller: `https://www.truecaller.com/search/${(country ?? "us").toLowerCase()}/${pn.nationalNumber}`,
          google: `https://www.google.com/search?q=%22${encodeURIComponent(pn.formatInternational())}%22+OR+%22${digits}%22`,
        },
        note: "التحقق من وجود الحساب على واتساب/تيليجرام يتم عبر الروابط المباشرة.",
      },
      cands,
      { engine: "libphonenumber" },
    );
  },
};

/* =============================== Wayback + CommonCrawl + URLScan =============================== */

interface CdxRow {
  timestamp: string;
  original: string;
  status: string;
  mime: string;
  digest: string;
}

const archiveSlots = limiter(3);
/**
 * ذاكرة مشتركة لطلبات الأرشيف داخل نسخة التشغيل: عدة وحدات (wayback/profile_history/archive_deep/archive_content/harvest)
 * تستعلم CDX نفسه وتقرأ اللقطات نفسها لنفس الهدف في اللحظة نفسها — بدون مشاركة يتضاعف الضغط على archive.org
 * فتتجاوز الوحدات مهلتها وتضيع نتائجها. نشارك الطلب الجاري (in-flight) ونحفظ الناجح 20 دقيقة.
 */
const archiveMemo = new Map<string, { at: number; p: Promise<HttpRes> }>();
const ARCHIVE_MEMO_TTL = 20 * 60_000;
/**
 * توحيد استعلامات CDX: كل وحدة تطلب صيغة مختلفة لنفس الرابط (فلترة/تجميع/حد مختلف) فيتضاعف الطلب 5–8 مرات.
 * نجلب استعلاماً واحداً عريضاً لكل رابط (كل الحقول، حتى 4000 لقطة) ونطبّق الفلترة والتجميع والحد محلياً
 * بنفس دلالات خادم CDX. أي معامل غير مدعوم أو نتيجة مقتطعة → الطلب الأصلي كما هو.
 */
const CDX_ALL_FIELDS = ["timestamp", "original", "statuscode", "mimetype", "digest", "length"];
const CDX_ALL_LIMIT = 4000;
const cdxBroadUrls = new Set<string>();
function cdxEmulatable(url: string): URLSearchParams | null {
  if (!url.startsWith("https://web.archive.org/cdx/search/cdx?") || cdxBroadUrls.has(url)) return null;
  const p = new URL(url).searchParams;
  const allowed = new Set(["url", "output", "fl", "limit", "collapse", "filter", "from", "to", "matchType"]);
  for (const k of p.keys()) if (!allowed.has(k)) return null;
  const u = p.get("url") ?? "";
  if (p.get("output") !== "json" || !u || u.includes("*") || (p.get("matchType") && p.get("matchType") !== "exact")) return null;
  if ((p.get("fl") ?? "").split(",").some((f) => f && !CDX_ALL_FIELDS.includes(f))) return null;
  return p;
}
async function cdxEmulate(url: string, p: URLSearchParams, o: HttpOpts & { retries?: number }): Promise<HttpRes | null> {
  const target = (p.get("url") ?? "").replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/+$/, "");
  const broad = `https://web.archive.org/cdx/search/cdx?${new URLSearchParams({ url: target, output: "json", fl: CDX_ALL_FIELDS.join(","), limit: String(CDX_ALL_LIMIT) })}`;
  cdxBroadUrls.add(broad);
  const r = await archiveHttp(broad, { ...o, timeout: Math.max(o.timeout ?? 25000, 30000), maxBytes: 8_000_000 });
  if (!r.ok) return r;
  let rows: string[][];
  try {
    rows = (JSON.parse(r.text || "[]") as string[][]).slice(1).filter((x) => Array.isArray(x) && x[0]);
  } catch {
    return null;
  }
  if (rows.length >= CDX_ALL_LIMIT) return null; // مقتطع — الاستعلام الأصلي أدق
  const idx = (f: string) => CDX_ALL_FIELDS.indexOf(f);
  // الفلاتر: field:regex أو !field:regex — مطابقة كاملة كما في خادم CDX
  for (const f of p.getAll("filter")) {
    const neg = f.startsWith("!");
    const [field, ...rest] = (neg ? f.slice(1) : f).split(":");
    const i = idx(field);
    if (i < 0) return null;
    let re: RegExp;
    try {
      re = new RegExp(`^(?:${rest.join(":")})$`);
    } catch {
      return null;
    }
    rows = rows.filter((x) => re.test(x[i] ?? "") !== neg);
  }
  const from = p.get("from");
  const to = p.get("to");
  if (from) rows = rows.filter((x) => x[0] >= from.padEnd(14, "0"));
  if (to) rows = rows.filter((x) => x[0] <= to.padEnd(14, "9"));
  // التجميع: تجاور فقط (نفس سلوك CDX) على الحقل كاملاً أو أول N حرفاً منه
  for (const c of p.getAll("collapse")) {
    const [field, nStr] = c.split(":");
    const i = idx(field);
    if (i < 0) return null;
    const n = nStr ? Number(nStr) : 0;
    const key = (x: string[]) => (n ? (x[i] ?? "").slice(0, n) : x[i] ?? "");
    rows = rows.filter((x, k) => k === 0 || key(x) !== key(rows[k - 1]));
  }
  const lim = Number(p.get("limit") ?? "0");
  if (lim > 0) rows = rows.slice(0, lim);
  else if (lim < 0) rows = rows.slice(lim);
  const fl = (p.get("fl") ?? "").split(",").filter(Boolean);
  const fields = fl.length ? fl : ["urlkey", ...CDX_ALL_FIELDS];
  if (!fl.length) return null;
  const out = [fields, ...rows.map((x) => fields.map((f) => x[idx(f)] ?? ""))];
  return { ...r, url, text: JSON.stringify(rows.length ? out : []) };
}

export async function archiveHttp(url: string, o: HttpOpts & { retries?: number }): Promise<HttpRes> {
  if ((o.method ?? "GET") !== "GET" || o.body) return archiveRaw(url, o);
  const em = cdxEmulatable(url);
  if (em) {
    const r = await cdxEmulate(url, em, o).catch((e: Error) => {
      if (o.signal?.aborted) throw new Error("انتهت مهلة انتظار أرشيف Wayback (timeout)");
      void e;
      return null;
    });
    if (r) return r;
  }
  const hit = archiveMemo.get(url);
  if (hit && Date.now() - hit.at < ARCHIVE_MEMO_TTL) {
    // طلب جارٍ لوحدة أخرى: ننتظره بإشارتنا نحن (إلغاؤنا لا يلغيه)
    const r = await (o.signal ? Promise.race([hit.p, new Promise<never>((_, rej) => o.signal!.addEventListener("abort", () => rej(new Error("انتهت مهلة انتظار أرشيف Wayback (timeout)")), { once: true }))]) : hit.p).catch(() => null);
    if (r) return r;
  }
  // الطلب المشترك لا يرتبط بإشارة وحدة واحدة — يكتمل ليستفيد منه الجميع (ضمن مهلته الخاصة)
  const shared = archiveRaw(url, { ...o, signal: undefined });
  archiveMemo.set(url, { at: Date.now(), p: shared });
  shared.then(
    (r) => {
      if (!r.ok && r.status !== 404) archiveMemo.delete(url);
    },
    () => archiveMemo.delete(url),
  );
  if (archiveMemo.size > 400) for (const [k, v] of archiveMemo) if (Date.now() - v.at > ARCHIVE_MEMO_TTL || archiveMemo.size > 300) archiveMemo.delete(k);
  return o.signal ? Promise.race([shared, new Promise<never>((_, rej) => o.signal!.addEventListener("abort", () => rej(new Error("انتهت مهلة انتظار أرشيف Wayback (timeout)")), { once: true }))]) : shared;
}

/** قاطع دائرة للأرشيف: ردّا 429/503 يكفيان لتأجيل المصدر 3 دقائق بدلاً من حرق كل مهلة التحقيق. */
const arcBrk = { fails: 0, until: 0 };
async function archiveRaw(url: string, o: HttpOpts & { retries?: number }): Promise<HttpRes> {
  return archiveSlots(async () => {
    for (let i = 0; i < (o.retries ?? 1); i++) {
      if (Date.now() < arcBrk.until) throw new Error("أرشيف Wayback مشغول مؤقتاً (قاطع الدائرة)");
      try {
        const r = await http(url, { ...o, trusted: true });
        if (r.status === 429 || r.status === 503) {
          if (++arcBrk.fails >= 6) {
            arcBrk.until = Date.now() + 30_000;
            arcBrk.fails = 2;
          }
          // نعيد الرد فوراً حتى يفعّل مسار fallback/التأجيل في الوحدة، لا تراجع طويل داخل كل طلب.
          return r;
        }
        arcBrk.fails = 0;
        return r;
      } catch (e) {
        if (o.signal?.aborted) throw e;
        if (i + 1 < (o.retries ?? 1)) await sleep(800 * (i + 1));
      }
    }
    throw new Error("أرشيف Wayback مشغول مؤقتاً");
  });
}

const cdxBrokerCache = new Map<string, { at: number; limit: number; rows: CdxRow[] }>();
const cdxInflight = new Map<string, Promise<CdxRow[]>>();
const CDX_TTL_MS = 20 * 60_000;

function applyClientCollapse(rows: CdxRow[], collapse?: string, limit?: number): CdxRow[] {
  let out = rows;
  if (collapse) {
    const seen = new Set<string>();
    const [field, prefixLen] = collapse.split(":");
    const n = prefixLen ? Number(prefixLen) : 0;
    out = rows.filter((r) => {
      const raw = field === "digest" ? r.digest : field === "timestamp" ? r.timestamp : field === "urlkey" || field === "original" ? r.original.toLowerCase() : r.timestamp;
      const k = n > 0 ? raw.slice(0, n) : raw;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }
  return limit != null && out.length > limit ? out.slice(0, limit) : out;
}

export async function cdx(
  url: string,
  opts: { limit?: number; collapse?: string; matchType?: string; filter?: string[]; signal?: AbortSignal; page?: number; timeout?: number; retries?: number } = {},
): Promise<CdxRow[]> {
  const normUrl = url.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  const filterKey = (opts.filter ?? []).slice().sort().join("|");
  const brokerKey = `${normUrl}|${opts.matchType ?? "exact"}|${opts.page ?? "nopage"}|${filterKey}`;
  const reqLimit = opts.page != null ? 999_999 : (opts.limit ?? 150);

  const cached = cdxBrokerCache.get(brokerKey);
  if (cached && Date.now() - cached.at < CDX_TTL_MS && cached.limit >= reqLimit) {
    return applyClientCollapse(cached.rows, opts.collapse, opts.page != null ? undefined : reqLimit);
  }

  const running = cdxInflight.get(brokerKey);
  if (running) {
    const base = await running;
    return applyClientCollapse(base, opts.collapse, opts.page != null ? undefined : reqLimit);
  }

  const fetchLimit = opts.page != null ? undefined : Math.max(reqLimit, 300);
  const job = (async (): Promise<CdxRow[]> => {
    const p = new URLSearchParams({
      url,
      output: "json",
      fl: "timestamp,original,statuscode,mimetype,digest",
    });
    if (opts.page != null) p.set("page", String(opts.page));
    else p.set("limit", String(fetchLimit ?? 300));
    if (opts.matchType) p.set("matchType", opts.matchType);
    for (const f of opts.filter ?? []) p.append("filter", f);
    const r = await archiveHttp(`https://web.archive.org/cdx/search/cdx?${p}`, {
      timeout: opts.timeout ?? 25000,
      maxBytes: opts.page != null ? 8_000_000 : 4_000_000,
      retries: opts.retries ?? 1,
    });
    if (!r.ok) {
      if (opts.page != null && r.status >= 500 && r.status !== 504 && !opts.signal?.aborted) {
        await sleep(2000);
        return cdx(url, { ...opts, page: undefined, limit: opts.limit ?? 1500, timeout: Math.max(opts.timeout ?? 25000, 40000) });
      }
      throw new Error(`Wayback HTTP ${r.status}`);
    }
    let arr: string[][] = [];
    try {
      arr = JSON.parse(r.text);
    } catch {
      return [];
    }
    const rows = arr.slice(1).filter((x) => x && x[0]).map((x) => ({ timestamp: x[0], original: x[1], status: x[2], mime: x[3], digest: x[4] }));
    if (cdxBrokerCache.size > 600) cdxBrokerCache.delete(cdxBrokerCache.keys().next().value as string);
    cdxBrokerCache.set(brokerKey, { at: Date.now(), limit: fetchLimit ?? 999_999, rows });
    return rows;
  })().finally(() => cdxInflight.delete(brokerKey));

  cdxInflight.set(brokerKey, job);
  const rows = await job;
  return applyClientCollapse(rows, opts.collapse, opts.page != null ? undefined : reqLimit);
}

let ccIndexApiCache: { at: number; api: string | null } | null = null;
async function latestCommonCrawlApi(signal?: AbortSignal): Promise<string | null> {
  if (ccIndexApiCache && Date.now() - ccIndexApiCache.at < 3600_000) return ccIndexApiCache.api;
  const r = await getJson<{ "cdx-api"?: string }[]>("https://index.commoncrawl.org/collinfo.json", {
    signal,
    trusted: true,
    timeout: 9000,
  }).catch(() => null);
  const api = r?.data?.[0]?.["cdx-api"] ?? null;
  ccIndexApiCache = { at: Date.now(), api };
  return api;
}

async function commonCrawlLookup(targetUrl: string, signal?: AbortSignal) {
  try {
    const api = await latestCommonCrawlApi(signal);
    if (!api) return [];
    const r = await http(`${api}?url=${encodeURIComponent(targetUrl)}*&output=json&limit=15`, {
      timeout: 12000,
      signal,
      trusted: true,
      maxBytes: 400_000,
    });
    if (!r.ok || !r.text) return [];
    return r.text
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        try {
          const j = JSON.parse(line) as { url?: string; timestamp?: string; status?: string; mime?: string };
          return { url: j.url ?? "", timestamp: j.timestamp ?? "", status: j.status ?? "" };
        } catch {
          return null;
        }
      })
      .filter(Boolean) as { url: string; timestamp: string; status: string }[];
  } catch {
    return [];
  }
}

async function urlscanHistory(target: string, isDomain: boolean, signal?: AbortSignal) {
  try {
    const q = isDomain ? `page.domain:${target}` : `page.url:"${target}"`;
    const r = await getJson<{
      results?: {
        task?: { time?: string; url?: string };
        page?: { url?: string; ip?: string; asnname?: string; server?: string; title?: string; status?: string };
        result?: string;
        screenshot?: string;
      }[];
    }>(`https://urlscan.io/api/v1/search/?q=${encodeURIComponent(q)}&size=15`, {
      signal,
      trusted: true,
      timeout: 11000,
    });
    return (r.data?.results ?? []).map((x) => ({
      at: x.task?.time ?? null,
      url: x.page?.url ?? x.task?.url ?? "",
      title: x.page?.title ?? "",
      ip: x.page?.ip ?? null,
      asn: x.page?.asnname ?? null,
      server: x.page?.server ?? null,
      screenshot: x.screenshot ?? null,
    }));
  } catch {
    return [];
  }
}

export const waybackLink = (ts: string, orig: string, mod = "") => `https://web.archive.org/web/${ts}${mod}/${orig}`;
const tsToIso = (ts: string) =>
  isoDate(`${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}T${ts.slice(8, 10)}:${ts.slice(10, 12)}:${ts.slice(12, 14)}Z`);

function archiveTargets(type: string, value: string): { url: string; matchType?: string }[] {
  if (type === "domain") return [{ url: value, matchType: "domain" }];
  if (type === "url") return [{ url: value.replace(/^https?:\/\//, "") }];
  if (type === "x_account") return [{ url: `twitter.com/${value}` }, { url: `x.com/${value}` }];
  if (type === "tiktok_account") return [{ url: `tiktok.com/@${value}` }];
  if (type === "github_account") return [{ url: `github.com/${value}` }];
  if (type === "username") return [{ url: `twitter.com/${value}` }, { url: `github.com/${value}` }];
  const u = profileUrlFor(type, value);
  return u ? [{ url: u.replace(/^https?:\/\//, "") }] : [];
}

const wayback: ModuleDef = {
  id: "wayback",
  name: "ذاكرة الويب متعددة المصادر (Wayback + CommonCrawl + URLScan)",
  category: "archive",
  accepts: ["domain", "url", "x_account", "tiktok_account", "username", "github_account"],
  collect: "archive",
  description: "يبحث في Wayback Machine وفهرس CommonCrawl وسجل URLScan.io لاسترجاع اللقطات التاريخية والصفحات المحذوفة حتى عند بطء أحد الأرشيفات.",
  async run(ctx) {
    if (ctx.entity.depth > 0 && ctx.entity.data?.origin === "handle_match" && ctx.entity.data?.corroborated === false && !ctx.entity.data?.manual_run && (ctx.entity.confidence ?? 0) < (ctx.opts.verifiedThreshold ?? 68) && ![...(ctx.seedHandles ?? [])].some((s) => s && String(ctx.entity.value ?? "").toLowerCase().includes(s.toLowerCase()))) {
      return ok({ skipped: "حساب غير مؤكّد الارتباط" }, [], { engine: "multi-archive" });
    }
    const targets = archiveTargets(ctx.entity.type, ctx.entity.value);
    if (!targets.length) return fail("لا هدف قابل للأرشفة");
    const per: { target: string; count: number; first?: string; last?: string }[] = [];
    const snaps: { url: string; at: string | null; archive: string; status: string }[] = [];
    const errors: string[] = [];

    // استعلامات CDX متوازية (أسرع بكثير من التسلسل)
    await pool(targets, 3, async (t) => {
      try {
        const rows = await cdx(t.url, {
          limit: 150,
          collapse: t.matchType ? "urlkey" : "digest",
          matchType: t.matchType,
          filter: ["statuscode:200", "mimetype:text/html"],
          signal: ctx.signal,
        });
        if (rows.length) {
          per.push({
            target: t.url,
            count: rows.length,
            first: tsToIso(rows[0].timestamp) ?? undefined,
            last: tsToIso(rows[rows.length - 1].timestamp) ?? undefined,
          });
          const pick = t.matchType ? rows.slice(0, 20) : [rows[0], rows[Math.floor(rows.length / 2)], rows[rows.length - 1]];
          for (const r of pick) snaps.push({ url: r.original, at: tsToIso(r.timestamp), archive: waybackLink(r.timestamp, r.original), status: r.status });
        } else {
          per.push({ target: t.url, count: 0 });
        }
      } catch (e) {
        errors.push(`${t.url}: ${e instanceof Error ? e.message : "فشل"}`);
      }
    });

    // المصادر الرديفة المستقلة: CommonCrawl + URLScan.io
    const [ccRows, urlscanRows] = await Promise.all([
      commonCrawlLookup(targets[0].url, ctx.signal),
      urlscanHistory(targets[0].url, ctx.entity.type === "domain", ctx.signal),
    ]);

    if (!snaps.length && !ccRows.length && !urlscanRows.length && errors.length === targets.length) {
      return ok({ targets, errors, unavailable: true, outcome: "unavailable", unavailable_reason: "مصادر الأرشيف البعيدة غير متاحة مؤقتاً؛ أُجّلت بدلاً من إعادة المحاولات" }, [], { engine: "wayback+commoncrawl+urlscan" });
    }

    const cands: Candidate[] = snaps.slice(0, 6).map((s) => ({
      type: "url",
      value: s.archive,
      label: `لقطة ${s.at?.slice(0, 10) ?? ""}`,
      relation: "لقطة أرشيف Wayback",
      confidence: 58,
      origin: "archive" as const,
      terminal: true,
      data: { original: s.url, at: s.at },
    }));

    return ok(
      {
        targets: per,
        snapshots: snaps,
        commoncrawl_hits: ccRows,
        urlscan_history: urlscanRows,
        errors,
      },
      cands,
      { engine: "wayback+commoncrawl+urlscan" },
    );
  },
};

async function fetchSnapshot(ts: string, orig: string, signal: AbortSignal) {
  const url = waybackLink(ts, orig, "id_");
  const r = await archiveHttp(url, { timeout: 22000, signal, maxBytes: 1_200_000 });
  if (!r.ok) return null;
  const pg = parsePage(r.text, orig);
  // صفحات التطبيقات (X/TikTok/Instagram/Snapchat…) نصّها في حالة التطبيق المضمّنة لا في HTML → نقرأها بالقارئ المتخصص
  let content: ReturnType<typeof extractContent> | null = null;
  try {
    content = extractContent(r.text, orig);
  } catch {
    content = null;
  }
  if (content) {
    const prof = content.profile;
    const parts = [
      prof ? [prof.name, prof.username ? `@${prof.username}` : "", prof.bio, prof.followers != null ? `${prof.followers} Followers` : "", prof.following != null ? `${prof.following} Following` : "", prof.posts != null ? `${prof.posts} Posts` : "", prof.external_url].filter(Boolean).join(" · ") : "",
      ...content.posts.slice(0, 40).map((p) => `${p.at ? `[${p.at.slice(0, 10)}] ` : ""}${p.text}`),
    ].filter(Boolean);
    if ((pg.text ?? "").trim().length < 120 && (parts.length || content.main_text)) pg.text = [parts.join("\n"), content.main_text].filter(Boolean).join("\n").slice(0, 20000);
    if (!pg.description && prof?.bio) pg.description = prof.bio;
    if (!pg.ogImage && prof?.avatar) pg.ogImage = prof.avatar;
    const mediaSrc = content.media.map((m) => m.src).filter((u) => /^https?:/.test(u));
    pg.images = [...new Set([...(pg.images ?? []), ...mediaSrc])].map((u) => (/web\.archive\.org/.test(u) ? u : `https://web.archive.org/web/${ts}im_/${u}`));
  }
  return { pg, html: r.text, url: waybackLink(ts, orig), content };
}

function xTitleName(t: string): string {
  return t
    .replace(/\s*\(@[^)]*\).*$/, "")
    .replace(/\s*[/|]\s*(Twitter|X)\s*$/i, "")
    .replace(/^\s*(Twitter|X)\s*[/|\-]\s*/i, "")
    .trim();
}

const xArchive: ModuleDef = {
  id: "x_archive",
  name: "أرشيف X بالمعرّف (كشف المحذوف والمعلّق)",
  category: "x",
  accepts: ["x_account", "username"],
  collect: "archive",
  description: "يبحث عن المعرّف في أرشيفات X/Twitter لمعرفة تاريخه واسمه وسيرته القديمة وما إذا كان محذوفاً أو معلّقاً.",
  async run(ctx) {
    if (ctx.entity.depth > 0 && ctx.entity.data?.origin === "handle_match" && ctx.entity.data?.corroborated === false && !ctx.entity.data?.manual_run && (ctx.entity.confidence ?? 0) < (ctx.opts.verifiedThreshold ?? 68) && ![...(ctx.seedHandles ?? [])].some((s) => s && String(ctx.entity.value ?? "").toLowerCase().includes(s.toLowerCase()))) {
      return ok({ skipped: "حساب غير مؤكّد الارتباط" }, [], { engine: "wayback-cdx" });
    }
    const h = ctx.entity.value.replace(/^@/, "");
    const rows: CdxRow[] = [];
    const errors: string[] = [];
    for (const d of ["twitter.com", "x.com"]) {
      try {
        rows.push(...(await cdx(`${d}/${h}`, { limit: 120, collapse: "digest", filter: ["statuscode:200"], signal: ctx.signal })));
      } catch (e) {
        errors.push(`${d}: ${e instanceof Error ? e.message : "فشل"}`);
      }
    }
    rows.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    const live = ctx.entity.type === "x_account" ? await fxUser(h, ctx.signal).catch(() => null) : null;
    if (!rows.length) {
      return errors.length === 2
        ? ok({ handle: h, unavailable: true, outcome: "unavailable", unavailable_reason: "أرشيف Wayback غير متاح مؤقتاً؛ أُجّل فحص ملف X بدلاً من إعادة الطلبات", errors }, [], { engine: "wayback-cdx" })
        : ok({ handle: h, snapshots: 0, live: !!live, empty: true, empty_reason: live ? "الحساب حي بلا لقطات أرشيفية" : "لا لقطات أرشيفية ولا حساب حي قابل للتحقق" }, [], { engine: "wayback-cdx" });
    }
    const first = rows[0];
    const last = rows[rows.length - 1];
    const [fs, ls] = await Promise.all([
      fetchSnapshot(first.timestamp, first.original, ctx.signal).catch(() => null),
      last === first ? Promise.resolve(null) : fetchSnapshot(last.timestamp, last.original, ctx.signal).catch(() => null),
    ]);
    const describe = (s: typeof fs, ts: string) =>
      s
        ? {
            at: tsToIso(ts),
            archive: s.url,
            name: xTitleName(s.pg.ogTitle || s.pg.title),
            bio: isBoilerplate(s.pg.description) ? "" : s.pg.description,
            followers: (s.pg.description + " " + s.pg.text.slice(0, 1500)).match(/([\d.,KMB]+)\s*Followers/i)?.[1] ?? null,
            avatar: s.pg.ogImage || null,
          }
        : null;
    const oldest = describe(fs, first.timestamp);
    const newest = describe(ls ?? fs, last.timestamp);
    const verdict = live
      ? "الحساب حيّ حالياً"
      : ctx.entity.type === "x_account"
        ? "الحساب غير متاح حالياً لكن له أرشيف — محذوف/معلّق/غيّر معرّفه على الأرجح"
        : "لا يمكن التحقق من الحالة الحالية";

    const cands: Candidate[] = [];
    for (const s of [oldest, newest]) {
      if (s?.name && looksLikeRealName(s.name) && !isGenericName(s.name, h)) {
        cands.push({ type: "name", value: s.name, relation: "اسم في لقطة أرشيف X", confidence: 64, origin: "archive", data: { archive: s.archive } });
      }
      if (s?.bio) cands.push(...textCandidates(s.bio, 58, "archive", "سيرة X مؤرشفة"));
      if (s?.avatar && /^https?:/.test(s.avatar) && !/default_profile/i.test(s.avatar)) {
        cands.push({ type: "image", value: s.avatar, label: "صورة مؤرشفة", relation: "صورة من الأرشيف", confidence: 62, origin: "archive", terminal: true, data: { kind: "avatar", archived: true, source: s.archive } });
      }
    }
    return ok(
      {
        handle: h,
        snapshots: rows.length,
        first_seen: tsToIso(first.timestamp),
        last_seen: tsToIso(last.timestamp),
        live: !!live,
        verdict,
        oldest,
        newest,
        sample: rows
          .filter((_, i) => i % Math.max(1, Math.floor(rows.length / 12)) === 0)
          .slice(0, 12)
          .map((r) => ({ at: tsToIso(r.timestamp), url: waybackLink(r.timestamp, r.original) })),
      },
      dedupeCandidates(cands),
      { engine: "wayback-cdx" },
    );
  },
};

const xDeleted: ModuleDef = {
  id: "x_deleted",
  name: "Tweet Recovery (استرجاع التغريدات المحذوفة)",
  category: "x",
  accepts: ["x_account"],
  collect: "archive",
  description: "يستخرج التغريدات المؤرشفة في Wayback ويتحقق من حذفها حياً ويعيد نصّها المؤرشف.",
  async run(ctx) {
    if (ctx.entity.depth > 0 && ctx.entity.data?.origin === "handle_match" && ctx.entity.data?.corroborated === false && !ctx.entity.data?.manual_run && (ctx.entity.confidence ?? 0) < (ctx.opts.verifiedThreshold ?? 68) && ![...(ctx.seedHandles ?? [])].some((s) => s && String(ctx.entity.value ?? "").toLowerCase().includes(s.toLowerCase()))) {
      return ok({ skipped: "حساب غير مؤكّد الارتباط" }, [], { engine: "wayback-cdx" });
    }
    const { harvestArchivedTweets, tweetLiveStatus } = await import("./modules-sm-deep");
    const h = ctx.entity.value.replace(/^@/, "");
    const budget = Math.min(70_000, (ctx.opts.moduleTimeoutSec - 10) * 1000);
    const hv = await harvestArchivedTweets(h, ctx, budget - 15_000);
    if (!hv.cdx_total && hv.errors.some((e) => e.startsWith("CDX") && /مشغول|HTTP 5|timeout|مهلة/i.test(e)) && !Object.values(hv.by_host).some((v) => v > 0)) {
      return ok({ handle: h, unavailable: true, outcome: "unavailable", unavailable_reason: "أرشيف Wayback مشغول مؤقتاً؛ أُجّل استرجاع التغريدات", errors: hv.errors }, [], { engine: "wayback-json" });
    }
    if (!hv.cdx_total) return ok({ handle: h, archived_tweets: 0, errors: hv.errors, empty: true, empty_reason: "لا تغريدات مؤرشفة لهذا المعرّف" }, [], { engine: "wayback-json" });
    const own = hv.tweets.filter((t) => !t.author || t.author.toLowerCase() === h.toLowerCase()).slice(0, ctx.opts.deepArchive ? 80 : 50);
    const st = await pool(own, 5, (t) => tweetLiveStatus(t.id, ctx.signal));
    own.forEach((t, i) => {
      t.status = st[i].status;
      t.status_note = st[i].note;
    });
    const deleted = own.filter((o) => o.status === "deleted");
    const cands: Candidate[] = [];
    for (const d of deleted.slice(0, 12)) {
      cands.push({
        type: "url",
        value: d.snapshot,
        label: "تغريدة محذوفة",
        relation: "تغريدة مؤرشفة محذوفة",
        confidence: 64,
        origin: "archive",
        terminal: true,
        data: { tweet_id: d.id, text: d.text.slice(0, 600), at: d.at },
      });
      if (d.text) cands.push(...textCandidates(d.text, 56, "archive", "نص تغريدة محذوفة"));
    }
    const counts = own.reduce<Record<string, number>>((m, t) => ((m[t.status ?? "unknown"] = (m[t.status ?? "unknown"] ?? 0) + 1), m), {});
    return ok(
      {
        handle: h,
        archived_tweets: hv.cdx_total,
        checked: own.length,
        deleted: deleted.length,
        status_counts: counts,
        insights: [
          `فُحصت ${own.length} تغريدة مؤرشفة (نصّها مقروء من الأرشيف) مقابل حالتها الحية الآن عبر syndication.`,
          `محذوفة: ${counts.deleted ?? 0} · ما زالت منشورة: ${counts.live ?? 0} · حساب محمي: ${counts.protected ?? 0} · معلّق: ${counts.suspended ?? 0} · غير معروف: ${counts.unknown ?? 0}.`,
        ],
        tweets: own.map((t) => ({
          id: t.id,
          text: t.text,
          at: t.at,
          likes: t.likes,
          replies: t.replies,
          reposts: t.reposts,
          media: t.media,
          url: `https://x.com/${h}/status/${t.id}`,
          snapshot: t.snapshot,
          archived_at: t.archived_at,
          source: t.status === "deleted" ? `🗑 محذوفة — ${t.status_note ?? ""}` : t.status === "live" ? "✅ منشورة" : t.status_note ?? "؟",
        })),
        errors: hv.errors,
      },
      dedupeCandidates(cands),
      { engine: "wayback-json+syndication" },
    );
  },
};

const archiveHarvest: ModuleDef = {
  id: "archive_harvest",
  name: "استخراج محتوى الأرشيف (نصوص + وسائط)",
  category: "archive",
  accepts: ["x_account", "tiktok_account", "url"],
  collect: "archive",
  description: "جلب صفحات الأرشيف فعلياً واستخراج النصوص والوسائط والروابط المؤرشفة.",
  async run(ctx) {
    if (ctx.entity.depth > 0 && ctx.entity.data?.origin === "handle_match" && ctx.entity.data?.corroborated === false && !ctx.entity.data?.manual_run && (ctx.entity.confidence ?? 0) < (ctx.opts.verifiedThreshold ?? 68) && ![...(ctx.seedHandles ?? [])].some((s) => s && String(ctx.entity.value ?? "").toLowerCase().includes(s.toLowerCase()))) {
      return ok({ skipped: "حساب غير مؤكّد الارتباط" }, [], { engine: "wayback" });
    }
    // ضمن مهلة الوحدة (90ث على Vercel) مع هامش للحفظ — تجاوزها يُضيّع كل ما جُمع
    const deadline = Date.now() + Math.max(20_000, Math.min(100_000, (ctx.opts.moduleTimeoutSec - 15) * 1000));
    const targets = archiveTargets(ctx.entity.type, ctx.entity.value).slice(0, 2);
    const rows: CdxRow[] = [];
    const errors: string[] = [];
    await pool(targets, 2, async (t) => {
      try {
        rows.push(...(await cdx(t.url, { limit: 200, collapse: "digest", filter: ["statuscode:200", "mimetype:text/html"], signal: ctx.signal })));
      } catch (e) {
        errors.push(`${t.url}: ${e instanceof Error ? e.message : "فشل"}`);
      }
    });
    if (!rows.length) {
      return errors.length === targets.length
        ? ok({ snapshots: 0, errors, unavailable: true, outcome: "unavailable", unavailable_reason: "أرشيف Wayback غير متاح مؤقتاً؛ أُجّل استخراج المحتوى" }, [], { engine: "wayback" })
        : ok({ snapshots: 0, empty: true, empty_reason: "لا لقطات مؤرشفة" }, [], { engine: "wayback" });
    }
    rows.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    // عيّنة موزّعة على كامل الخط الزمني (الأقدم + الأحدث + نقاط وسيطة)
    const n = ctx.opts.deepArchive ? 8 : 4;
    const pickIdx = new Set<number>([0, rows.length - 1, Math.floor(rows.length / 2)]);
    for (let i = 0; i < n; i++) pickIdx.add(Math.floor((i * (rows.length - 1)) / Math.max(1, n - 1)));
    const pick = [...pickIdx].map((i) => rows[i]).filter(Boolean);
    const pages = await pool(pick, 3, async (r) => {
      if (Date.now() > deadline) return null;
      const s = await fetchSnapshot(r.timestamp, r.original, ctx.signal).catch(() => null);
      if (!s) return null;
      const imgs = s.pg.images
        .filter((i) => /pbs\.twimg|twimg|tiktokcdn|cdninstagram|githubusercontent|gravatar|fbcdn|ytimg|yt3\.ggpht/i.test(i) || s.pg.images.length < 6)
        .slice(0, 10);
      const crypto = extractCryptoAddresses(s.pg.text);
      return {
        at: tsToIso(r.timestamp),
        archive: s.url,
        title: s.pg.title,
        description: isBoilerplate(s.pg.description) ? "" : s.pg.description,
        text: s.pg.text,
        image: s.pg.ogImage,
        images: imgs,
        emails: s.pg.emails,
        phones: s.pg.phones,
        crypto: crypto.map((c) => c.address),
        socials: s.pg.socials.map((x) => `${x.platform}:${x.value}`),
        socialsRaw: s.pg.socials,
        profile: s.content?.profile ?? null,
        posts: (s.content?.posts ?? []).slice(0, 30).map((p) => ({ ...p, media: p.media?.map((u) => (/^https?:/.test(u) ? `https://web.archive.org/web/${r.timestamp}im_/${u}` : u)), snapshot: s.url, archived_at: tsToIso(r.timestamp) })),
        sources: s.content?.state_sources ?? [],
      };
    });
    const good = pages.filter(Boolean) as NonNullable<(typeof pages)[number]>[];
    good.sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));
    const cands: Candidate[] = [];
    for (const p of good) {
      for (const e of p.emails) cands.push({ type: "email", value: e, relation: "بريد في صفحة مؤرشفة", confidence: 58, origin: "archive" });
      for (const ph of p.phones) cands.push({ type: "phone", value: ph, relation: "هاتف في صفحة مؤرشفة", confidence: 54, origin: "archive" });
      for (const w of p.crypto) cands.push({ type: "crypto", value: w, relation: "محفظة في صفحة مؤرشفة", confidence: 58, origin: "archive", terminal: true });
      for (const sc of p.socialsRaw) {
        cands.push({ type: sc.type, value: sc.value, label: sc.platform, relation: "حساب في صفحة مؤرشفة", confidence: 56, origin: "archive", data: { platform: sc.platform, url: sc.url } });
      }
      if (ctx.opts.scope.collect.media) {
        for (const i of [p.image, ...p.images].filter(Boolean).slice(0, 5)) {
          cands.push({ type: "image", value: i as string, label: "صورة مؤرشفة", relation: "وسائط من الأرشيف", confidence: 58, origin: "archive", terminal: true, data: { kind: "media", archived: true, source: p.archive } });
        }
      }
    }
    // مقارنة الأقدم بالأحدث: ما أُضيف وما أُزيل من الهوية عبر الزمن
    let diff: Record<string, unknown> | null = null;
    if (good.length >= 2) {
      const first = good[0];
      const last = good[good.length - 1];
      const setOf = (arr: string[]) => new Set(arr.map((x) => x.toLowerCase()));
      const emailsAdded = last.emails.filter((e) => !setOf(first.emails).has(e.toLowerCase()));
      const emailsRemoved = first.emails.filter((e) => !setOf(last.emails).has(e.toLowerCase()));
      const phonesAdded = last.phones.filter((p) => !setOf(first.phones).has(p.toLowerCase()));
      const accountsAdded = last.socialsRaw.filter((s) => !first.socialsRaw.some((x) => x.value.toLowerCase() === s.value.toLowerCase()));
      diff = {
        from: first.at,
        to: last.at,
        emails_added: emailsAdded,
        emails_removed: emailsRemoved,
        phones_added: phonesAdded,
        accounts_added: accountsAdded.map((s) => `${s.platform}:${s.value}`),
        text_chars_from: first.text.length,
        text_chars_to: last.text.length,
      };
      for (const e of emailsAdded.slice(0, 4)) cands.push({ type: "email", value: e, relation: "بريد أُضيف لاحقاً في الأرشيف", confidence: 60, origin: "archive" });
      for (const s of accountsAdded.slice(0, 6)) {
        cands.push({ type: s.type, value: s.value, label: s.platform, relation: "حساب أُضيف لاحقاً في الأرشيف", confidence: 60, origin: "archive", data: { platform: s.platform, url: s.url } });
      }
    }
    return ok(
      {
        snapshots_total: rows.length,
        harvested: good.length,
        pages: good.map((g) => ({ ...g, posts: undefined, text: g.text.slice(0, 3000) })),
        posts: (() => {
          const seen = new Set<string>();
          return good
            .flatMap((g) => g.posts)
            .filter((p) => {
              const k = p.id || p.url || p.text.slice(0, 80);
              if (!k || seen.has(k)) return false;
              seen.add(k);
              return true;
            })
            .slice(0, 80);
        })(),
        profile_history: good.filter((g) => g.profile).map((g) => ({ date: (g.at ?? "").slice(0, 10), name: g.profile?.name, bio: g.profile?.bio, followers: g.profile?.followers, following: g.profile?.following, posts: g.profile?.posts, snapshot: g.archive, archive: "wayback" })),
        diff,
      },
      dedupeCandidates(cands),
      { engine: "wayback" },
    );
  },
};

/* =============================== page_scrape =============================== */

const pageScrape: ModuleDef = {
  id: "page_scrape",
  name: "قارئ المواقع والصفحات (تمييز المواقع الشخصية عن المؤسسية)",
  category: "web",
  accepts: ["url", "domain"],
  collect: "contacts",
  description:
    "يفحص الموقع أو الصفحة وصفحات (اتصل بنا / من نحن) ويستخرج البيانات المنظمة وحسابات التواصل والبريد والهاتف، مع منع خلط موظفي المؤسسات الكبرى بالتحقيقات الفردية.",
  async run(ctx) {
    const { type, value } = ctx.entity;
    const start = type === "domain" ? `https://${value}` : /^https?:/i.test(value) ? value : null;
    if (!start) return fail("لا رابط");
    let first = await http(start, { timeout: 14000, signal: ctx.signal, maxBytes: 1_200_000 }).catch((e: Error) => e);
    if (first instanceof Error && type === "domain") {
      first = await http(`http://${value}`, { timeout: 10000, signal: ctx.signal }).catch((e: Error) => e);
    }
    if (first instanceof Error) return fail(first.message || "تعذّر فتح الصفحة");
    if (!first.ok && first.status !== 403) return fail(`HTTP ${first.status}`, { url: start, status: first.status });

    const pg = parsePage(first.text, first.url);
    const sub: { url: string; ok: boolean }[] = [];
    if (type === "domain" && ctx.opts.deepArchive) {
      const origin = new URL(first.url).origin;
      const paths = pg.links.filter((l) => l.startsWith(origin) && /\/(contact|about|team|author|bio|impressum)(\/|$|\?)/i.test(l)).slice(0, 3);
      for (const l of paths) {
        const r = await http(l, { timeout: 10000, signal: ctx.signal, maxBytes: 800_000 }).catch(() => null);
        if (r?.ok) {
          const p2 = parsePage(r.text, l);
          pg.emails = [...new Set([...pg.emails, ...p2.emails])].slice(0, 25);
          pg.phones = [...new Set([...pg.phones, ...p2.phones])].slice(0, 10);
          const seen = new Set(pg.socials.map((s) => `${s.type}:${s.value.toLowerCase()}`));
          for (const s of p2.socials) if (!seen.has(`${s.type}:${s.value.toLowerCase()}`)) pg.socials.push(s);
        }
        sub.push({ url: l, ok: !!r?.ok });
      }
    }

    const ld = pg.jsonld.find((j) => /Person|Organization|LocalBusiness|Corporation|ProfilePage/i.test(String((j as { "@type"?: unknown })["@type"])));
    const ldType = String((ld as { "@type"?: unknown })?.["@type"] ?? "");
    const isOrgSite =
      /Organization|Corporation|LocalBusiness|GovernmentOrganization/i.test(ldType) ||
      pg.emails.length >= 4 ||
      /\.(gov|edu|mil|ac\.[a-z]{2})$/i.test(hostOf(first.url));

    // إذا كان التحقيق عن شخص (وليس عن شركة/نطاق)، والموقع تابع لمؤسسة كبرى (مثل جهة عمل أو جامعة)،
    // لا نضخ عشرات إيميلات الموظفين والملحقيات الإعلامية كأنها إيميلات شخصية للهدف!
    const personalInvestigation = !ctx.anchor.isOrgSeed && ctx.entity.depth > 0;
    const cands: Candidate[] = [];

    const orgName = safeStr((ld as { name?: unknown })?.name) || pg.siteName || cleanProfileTitle(pg.ogTitle || pg.title);
    if (orgName && orgName.length < 80 && !isGenericName(orgName) && (!personalInvestigation || !isOrgSite)) {
      if (looksLikeRealName(orgName) || ctx.anchor.isOrgSeed) {
        cands.push({ type: "name", value: orgName, relation: "الاسم المعلن في الموقع", confidence: 76, origin: "link" });
      }
    }

    const addr = (ld as { address?: { addressLocality?: string; addressCountry?: string; streetAddress?: string } | string })?.address;
    if (addr && (!personalInvestigation || !isOrgSite)) {
      const a = typeof addr === "string" ? addr : [addr.streetAddress, addr.addressLocality, addr.addressCountry].filter(Boolean).join("، ");
      if (a) cands.push({ type: "location", value: a.slice(0, 160), relation: "العنوان في البيانات المنظّمة", confidence: 72, origin: "link" });
    }

    for (const e of pg.emails) {
      const localPart = e.split("@")[0].toLowerCase();
      const matchesTarget = [...ctx.anchor.handles].some((h) => h.length >= 3 && localPart.includes(h));
      if (personalInvestigation && isOrgSite && !matchesTarget) {
        // نصنّفه كبنية مؤسسية منخفضة الصلة فلا يظهر كبريد شخصي للهدف في الوضع الصارم/المتوازن
        cands.push({ type: "email", value: e, relation: "بريد مؤسسي في الموقع", confidence: 36, origin: "infra" });
      } else {
        cands.push({ type: "email", value: e, relation: "بريد معلن في الموقع", confidence: matchesTarget ? 88 : 76, origin: "link", corroborated: matchesTarget });
      }
    }

    if (!personalInvestigation || !isOrgSite) {
      for (const p of pg.phones) cands.push({ type: "phone", value: p, relation: "هاتف معلن في الموقع", confidence: 72, origin: "link" });
    }
    // تجميع الروابط الاجتماعية حسب المنصة: إن احتوت الصفحة على عدة حسابات لنفس المنصة (مثل ذكر مشاريع/شركات أخرى في بورتفوليو)،
    // لا نعتبرها حساباً شخصياً للمالك إلا إذا طابقت rel="me" أو معرّف الهدف نفسه!
    const countByPlatform = new Map<string, number>();
    for (const s of pg.socials) countByPlatform.set(s.platform, (countByPlatform.get(s.platform) ?? 0) + 1);

    for (const s of pg.socials) {
      const sClean = s.value.replace(/^https?:\/\/[^/]+\/(?:u\/|user\/|@|~)?/i, "").replace(/\/+$/, "").toLowerCase();
      const matchesAnchor = ctx.anchor.handles.has(sClean);
      const crowdedPlatform = (countByPlatform.get(s.platform) ?? 0) > 2;
      if (crowdedPlatform && !s.relMe && !matchesAnchor) {
        cands.push({
          type: s.type,
          value: s.value,
          label: s.platform,
          relation: "حساب مذكور في الصفحة (مشروع/جهة أخرى)",
          confidence: 38,
          origin: "search",
          corroborated: false,
          data: { platform: s.platform, url: s.url },
        });
        continue;
      }
      cands.push({
        type: s.type,
        value: s.value,
        label: s.platform,
        relation: s.relMe ? "حساب موثّق بـ rel=me في الموقع" : "حساب اجتماعي في الموقع",
        confidence: s.relMe || matchesAnchor ? 90 : isOrgSite && personalInvestigation ? 50 : 78,
        origin: isOrgSite && personalInvestigation && !s.relMe ? "infra" : "link",
        corroborated: Boolean(s.relMe || matchesAnchor),
        data: { platform: s.platform, url: s.url },
      });
    }

    return ok(
      {
        url: first.url,
        status: first.status,
        site_classification: isOrgSite ? "موقع مؤسسي/تنظيمي" : "موقع شخصي/فردي",
        title: pg.title,
        description: pg.description,
        name: orgName,
        lang: pg.lang,
        emails: pg.emails,
        phones: pg.phones,
        socials: pg.socials,
        external_domains: [...new Set(pg.links.map(hostOf).filter((d) => d && d !== hostOf(first.url)))].slice(0, 40),
        subpages: sub,
      },
      dedupeCandidates(cands),
      { engine: "http" },
    );
  },
};

/* =============================== image_osint (EXIF + SHA256 + 64-bit dHash Visual Matching) =============================== */

export function reverseSearchLinks(url: string) {
  const e = encodeURIComponent(url);
  return {
    google_lens: `https://lens.google.com/uploadbyurl?url=${e}`,
    yandex: `https://yandex.com/images/search?rpt=imageview&url=${e}`,
    bing: `https://www.bing.com/images/search?view=detailv2&iss=sbi&q=imgurl:${e}`,
    tineye: `https://tineye.com/search?url=${e}`,
    baidu: `https://graph.baidu.com/details?isfromtusoupc=1&tn=pc&carousel=0&image=${e}`,
  };
}

const imageOsint: ModuleDef = {
  id: "image_osint",
  name: "تحليل الصورة المتقدم (EXIF/GPS · البصمة الإدراكية dHash · المطابقة البصرية)",
  category: "media",
  accepts: ["image"],
  collect: "media",
  description:
    "يفحص الصورة بعمق: الأبعاد، بصمة الملف SHA-256، البصمة البصرية الإدراكية (64-bit dHash/aHash) لمطابقة الصور المضغوطة عبر المنصات، بيانات EXIF/GPS، والبحث العكسي.",
  async run(ctx) {
    const url = ctx.entity.value;
    const links = reverseSearchLinks(url);
    let r;
    try {
      r = await http(url, { timeout: 20000, signal: ctx.signal, maxBytes: 8_000_000, headers: { accept: "image/*,*/*;q=0.8" } });
    } catch (e) {
      return ok({ url, reachable: false, error: e instanceof Error ? e.message : "فشل", reverse_search: links }, [], { engine: "http" });
    }
    if (!r.ok || !r.bytes?.length) {
      const av = await getJson<{ archived_snapshots?: { closest?: { url?: string; timestamp?: string } } }>(
        `https://archive.org/wayback/available?url=${encodeURIComponent(url)}`,
        { signal: ctx.signal, trusted: true, timeout: 10000 },
      ).catch(() => null);
      return ok({ url, reachable: false, status: r.status, archive: av?.data?.archived_snapshots?.closest ?? null, reverse_search: links }, [], { engine: "http" });
    }

    const bytes = r.bytes;
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    const fp = await computeImageFingerprints(bytes);

    let exif: Record<string, unknown> | null = null;
    try {
      exif = (await exifr.parse(Buffer.from(bytes), { tiff: true, exif: true, gps: true, xmp: false, icc: false })) ?? null;
    } catch {
      exif = null;
    }

    const cands: Candidate[] = [];
    const flat: Record<string, unknown> = {};
    if (exif) {
      for (const k of [
        "Make",
        "Model",
        "LensModel",
        "Software",
        "DateTimeOriginal",
        "CreateDate",
        "ModifyDate",
        "Artist",
        "Copyright",
        "ImageDescription",
        "ExposureTime",
        "FNumber",
        "ISO",
        "FocalLength",
        "Orientation",
      ]) {
        if (exif[k] != null) flat[k] = exif[k] instanceof Date ? (exif[k] as Date).toISOString() : exif[k];
      }
      const lat = exif.latitude as number | undefined;
      const lon = exif.longitude as number | undefined;
      if (typeof lat === "number" && typeof lon === "number") {
        flat.GPS = { lat, lon, map: `https://www.google.com/maps?q=${lat},${lon}` };
        cands.push({ type: "location", value: `${lat.toFixed(6)}, ${lon.toFixed(6)}`, relation: "إحداثيات GPS من EXIF", confidence: 92, origin: "self", corroborated: true, data: { lat, lon } });
      }
      const artist = safeStr(exif.Artist);
      if (artist && looksLikeRealName(artist)) cands.push({ type: "name", value: artist, relation: "المصوّر في بيانات EXIF", confidence: 70, origin: "self" });
    }

    // مطابقة البصمة البصرية مع بقية الصور في التحقيق
    const myPrint = fp && !fp.uniform ? await imagePrint(bytes) : null;
    const visualMatches: { entityId: number; url: string; distance: number; similarity: string }[] = [];
    if (fp && !fp.uniform) {
      const prevResults = await ctx.resultsOf("image_osint");
      for (const pr of prevResults) {
        if (pr.entityId === ctx.entity.id) continue;
        const pd = pr.data as { url?: string; dhash?: string; sha256?: string };
        if (!pd?.url || pd.url === url) continue;
        if (pd.sha256 === sha256) {
          visualMatches.push({ entityId: pr.entityId, url: pd.url, distance: 0, similarity: "100% (تطابق بايت حرفي)" });
        } else if (pd.dhash) {
          const dist = dHashDistance(fp.dhash, pd.dhash);
          const pct = dist <= 9 ? await confirmSame(myPrint, pd.url, ctx.signal) : null;
          if (pct != null) visualMatches.push({ entityId: pr.entityId, url: pd.url, distance: dist, similarity: `${pct}% (الصورة نفسها)` });
        }
      }
    }

    // حسابات أخرى في التحقيق تستخدم الصورة نفسها ← رابط تأكيد بينها (كان يُعرض كرقم فقط ولا يتفرّع)
    const sameImageAccounts: { type: string; value: string; platform: string; distance: number }[] = [];
    if (fp && !fp.uniform) {
      const trusted = ctx.entity.depth === 0 || ctx.entity.data?.corroborated === true;
      const all = await ctx.allEntities();
      const mineCanon = canonicalImageUrl(url);
      const platformOf = (e: { type: string; value: string; data: Record<string, unknown> }) => String(e.data?.platform ?? classifyUrl(e.value)?.platform ?? e.type);
      const owners = new Set(all.filter((e) => typeof e.data?.avatar === "string" && canonicalImageUrl(String(e.data.avatar)) === mineCanon).map(platformOf));
      for (const e of all) {
        if (!(e.type === "account" || e.type.endsWith("_account") || e.type === "youtube_channel")) continue;
        const dh = typeof e.data?.avatarDhash === "string" ? (e.data.avatarDhash as string) : null;
        if (!dh || (typeof e.data?.avatar === "string" && canonicalImageUrl(String(e.data.avatar)) === mineCanon)) continue;
        const dist = dHashDistance(fp.dhash, dh);
        // نفس المنصة = غالباً الصورة الافتراضية لها
        if (dist > 6 || owners.has(platformOf(e))) continue;
        const pct = await confirmSame(myPrint, String(e.data?.avatar ?? ""), ctx.signal);
        if (pct == null) continue;
        sameImageAccounts.push({ type: e.type, value: e.value, platform: platformOf(e), distance: dist });
        cands.push({ type: e.type, value: e.value, relation: `يستخدم الصورة الشخصية نفسها (${pct}%)`, confidence: 84, origin: "link", corroborated: trusted || undefined, data: { image_match: { similarity: pct, distance: dist, source_image: url }, ...(trusted ? { corroboration_reasons: [`الصورة الشخصية مطابقة بصرياً لصورة حساب مؤكّد (${pct}%)`] } : {}) } });
      }
    }

    const mime = r.headers.get("content-type") ?? "";
    return ok(
      {
        url,
        reachable: true,
        status: r.status,
        mime,
        bytes: bytes.length,
        dimensions: fp?.width ? `${fp.width}×${fp.height}` : null,
        width: fp?.width,
        height: fp?.height,
        format: fp?.format,
        sha256,
        dhash: fp && !fp.uniform ? fp.dhash : null,
        ahash: fp && !fp.uniform ? fp.ahash : null,
        visual_matches_in_investigation: visualMatches,
        accounts_with_same_image: sameImageAccounts,
        last_modified: r.headers.get("last-modified"),
        exif: flat,
        has_exif: Object.keys(flat).length > 0,
        host: hostOf(url),
        reverse_search: links,
        note: Object.keys(flat).length ? undefined : "لا بيانات EXIF (أغلب الشبكات الاجتماعية تجرّد EXIF تلقائياً؛ استُخرجت البصمة البصرية dHash للمطابقة)",
      },
      cands,
      {
        engine: "sharp-dhash+exifr",
        entityPatch: fp && !fp.uniform ? { dhash: fp.dhash, sha256, dimensions: `${fp.width}×${fp.height}` } : { sha256 },
      },
    );
  },
};

export const WEB_MODULES: ModuleDef[] = [webSearch, emailOsint, phoneIntel, wayback, xArchive, xDeleted, archiveHarvest, pageScrape, imageOsint];
export { enumerateUsername, stripTags };
export type { ModuleCtx };

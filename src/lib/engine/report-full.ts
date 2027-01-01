// التقرير الرسمي الكامل القابل للطباعة — كل البيانات والتفاصيل والوسائط (لا ملخص مختصر)
// مقدَّم من: فريق ابونواف — قسم الاستخبارات مفتوحة المصدر OSINT — ant.gav.ac · بأداة NEXUS OSINT
// HTML مستقل بالكامل: الشعارات مضمّنة data URI، والصور تُضمَّن base64 (حتى سقف) لتبقى بعد انتهاء روابط المنصات.
import { TYPE_LABELS } from "@/lib/detect";
import { fmtDuration, fmtTs } from "@/lib/format";
import { isMediaEnt } from "@/lib/metrics";
import { isVerifiedEntity, resolveOptions, type InvOptions } from "@/lib/types";
import { ABUNAWAF_LOGO_DATA_URI, NEXUS_LOGO_SVG, TEAM_DEPT, TEAM_NAME, TEAM_SITE, TOOL_NAME, TOOL_TAGLINE } from "@/lib/brand-assets";
import type { ConnectionItem } from "@/lib/intel-types";
import { loadConnections } from "./connections";
import { MODULE_MAP } from "./registry";
import { buildPir, buildWatermark, loadInvBundle } from "./report";
import { buildSummary } from "./summary";
import { loadMediaMap, mediaSrc, resizedMedia, warmMedia } from "./media-cache";
import { categoryOf, FULL_REPORT_SPEC, IMAGE_WIDTH, REPORT_MODES, type ReportSectionId, type ReportSpec } from "@/lib/report-spec";

type Obj = Record<string, unknown>;

const esc = (x: unknown) =>
  String(x ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
const isUrl = (s: unknown): s is string => typeof s === "string" && /^https?:\/\/\S+$/i.test(s);
const IMG_RE = /\.(jpe?g|png|webp|gif|heic|avif)(\?|$)|cdninstagram|fbcdn|scontent|tiktokcdn|pbs\.twimg|sc-cdn|snapchat.*\/(?:image|preview)|ytimg|ggpht|avatars\.githubusercontent|googleusercontent/i;
/** أقصى أعمدة في جدول بيانات — يمنع أن تخرج الجداول عن عرض الصفحة وتُقصّ */
const MAX_TABLE_COLS = 6;
const link = (u: string, label?: string) => `<a href="${esc(u)}" target="_blank" rel="noreferrer">${esc(label ?? (u.length > 90 ? `${u.slice(0, 88)}…` : u))}</a>`;
/** روابط طويلة في خلايا الجداول: النص المعروض يُقصّ (الرابط الكامل يبقى في href) فلا يمدّ العمود ويُقصّ الجدول */
const cellLink = (u: string, label?: string, max = 52) => `<a href="${esc(u)}" target="_blank" rel="noreferrer">${esc(label ?? (u.length > max ? `${u.slice(0, max - 2)}…` : u))}</a>`;
const typeL = (t: string) => TYPE_LABELS[t] ?? t;
const modL = (m: string) => MODULE_MAP.get(m)?.name ?? m;

/* ------------------------------ عرض البيانات التفصيلية ------------------------------ */

const LABELS: Record<string, string> = {
  platform: "المنصة",
  name: "الاسم",
  displayName: "الاسم الظاهر",
  bio: "السيرة",
  followers: "المتابعون",
  following: "يتابع",
  posts: "المنشورات",
  created: "تاريخ الإنشاء",
  lastActive: "آخر نشاط",
  url: "الرابط",
  avatar: "الصورة",
  location: "الموقع",
  email: "البريد",
  phone: "الهاتف",
  carrier: "المشغّل",
  country: "الدولة",
  verified: "موثّق",
  private: "خاص",
  text: "النص",
  title: "العنوان",
  at: "التاريخ",
  date: "التاريخ",
  source: "المصدر",
  note: "ملاحظة",
};
const lab = (k: string) => (LABELS[k] ? `${LABELS[k]} <span class="k">${esc(k)}</span>` : `<span class="k">${esc(k)}</span>`);

function prim(v: unknown): string {
  if (v == null || v === "") return '<span class="mut">—</span>';
  if (typeof v === "boolean") return v ? "نعم" : "لا";
  if (typeof v === "number") return v.toLocaleString("en");
  const s = String(v);
  if (/^https?:\/\/\S+$/i.test(s)) return `<span class="brl">${link(s)}</span>`;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) return `<span dir="rtl">${esc(fmtTs(s))} <span class="mut brl" dir="ltr">${esc(s)}</span></span>`;
  return esc(s.length > 3000 ? `${s.slice(0, 3000)}… (+${s.length - 3000} حرف)` : s).replace(/\n/g, "<br>");
}

/** يعرض أي بنية بيانات كجداول/بطاقات حقول مقروءة (بدل JSON الخام) — لا يحذف حقولاً ولا يخرج عن عرض الصفحة */
function renderData(v: unknown, depth = 0, budget = { n: 0 }, inCell = false): string {
  if (budget.n > 4000) return '<span class="mut">… (اقتُطع لطول البيانات — النسخة الكاملة في تصدير JSON)</span>';
  budget.n++;
  if (v == null || typeof v !== "object") return prim(v);
  const scalarCell = (x: unknown) => (isUrl(x) ? cellLink(x) : prim(x));
  if (Array.isArray(v)) {
    if (!v.length) return '<span class="mut">[]</span>';
    if (v.every((x) => x == null || typeof x !== "object")) {
      const arr = v.slice(0, 300).map((x) => prim(x));
      return arr.join(" · ") + (v.length > 300 ? ` <span class="mut">… +${v.length - 300}</span>` : "");
    }
    const objs = v.filter((x) => x && typeof x === "object" && !Array.isArray(x)) as Obj[];
    if (objs.length === v.length && depth < 3) {
      const keys: string[] = [];
      for (const o of objs.slice(0, 60)) for (const k of Object.keys(o)) if (!keys.includes(k)) keys.push(k);
      const rows = objs.slice(0, 400);
      const rest = objs.length > 400 ? `<div class="mut">… +${objs.length - 400} صف</div>` : "";
      const cellHtml = (o: Obj, k: string) => (o[k] != null && typeof o[k] === "object" ? renderData(o[k], depth + 2, budget, true) : scalarCell(o[k]));
      // قليل الحقول ⇒ جدول مضغوط (مقروء أفقياً)
      if (keys.length <= MAX_TABLE_COLS && !inCell) {
        return `<table class="dt"><thead><tr><th>#</th>${keys.map((k) => `<th>${esc(LABELS[k] ?? k)}</th>`).join("")}</tr></thead><tbody>${rows
          .map((o, i) => `<tr><td class="mut">${i + 1}</td>${keys.map((k) => `<td>${cellHtml(o, k)}</td>`).join("")}</tr>`)
          .join("")}</tbody></table>${rest}`;
      }
      // حقول كثيرة (أو داخل خلية) ⇒ بطاقة سجل لكل عنصر: كل الحقول تظهر كاملة بلا أعمدة مضغوطة أو مقصوصة
      return `<div class="recs">${rows
        .map(
          (o, i) =>
            `<div class="rec"><div class="recno">${i + 1}</div><table class="kv">${keys
              .filter((k) => o[k] !== undefined && !(Array.isArray(o[k]) && !(o[k] as unknown[]).length) && o[k] !== "")
              .map((k) => `<tr><th>${esc(LABELS[k] ?? k)}</th><td dir="auto">${cellHtml(o, k)}</td></tr>`)
              .join("")}</table></div>`,
        )
        .join("")}${rest}</div>`;
    }
    return v
      .slice(0, 100)
      .map((x) => renderData(x, depth + 1, budget, inCell))
      .join("<hr class=thin>");
  }
  const entries = Object.entries(v as Obj).filter(([, x]) => x !== undefined && !(Array.isArray(x) && !x.length) && x !== "");
  if (!entries.length) return '<span class="mut">{}</span>';
  if (depth > 4) return `<code>${esc(JSON.stringify(v).slice(0, 1500))}</code>`;
  // داخل خلية جدول: أسطر مفتاح/قيمة مضغوطة (لا جداول متداخلة تضغط الأعمدة)
  if (inCell) return `<div class="mini">${entries.map(([k, x]) => `<div><span class="k">${esc(LABELS[k] ?? k)}:</span> ${isUrl(x) ? cellLink(x) : renderData(x, depth + 1, budget, true)}</div>`).join("")}</div>`;
  // قيم مفردة متعددة (تواريخ، معرّفات، روابط…) ⇒ جدول أفقي مضغوط
  if (entries.length >= 3 && entries.every(([, x]) => x == null || typeof x !== "object")) {
    return `<table class="dt widevals"><thead><tr>${entries.map(([k]) => `<th>${esc(LABELS[k] ?? k)}</th>`).join("")}</tr></thead><tbody><tr>${entries
      .map(([, x]) => `<td dir="auto">${isUrl(x) ? cellLink(x, undefined, 40) : prim(x)}</td>`)
      .join("")}</tr></tbody></table>`;
  }
  const isObj = (x: unknown) => Boolean(x) && typeof x === "object";
  const kvOf = (es: [string, unknown][]) => `<table class="kv">${es.map(([k, x]) => `<tr><th>${lab(k)}</th><td>${isUrl(x) ? cellLink(x) : renderData(x, depth + 1, budget)}</td></tr>`).join("")}</table>`;
  // حقول مركّبة (قوائم/كائنات) ⇒ أقسام بعنوان بارز تحت جدول القيم المفردة المضغوط (بلا أعمدة مضغوطة أو فارغة)
  if (entries.some(([, x]) => isObj(x))) {
    const flat = entries.filter(([, x]) => !isObj(x));
    const rich = entries.filter(([, x]) => isObj(x));
    return `${flat.length ? kvOf(flat) : ""}<div class="blocks">${rich
      .map(([k, x]) => `<div class="blk"><div class="blabel">${lab(k)}</div><div class="bval">${isUrl(x) ? cellLink(x) : renderData(x, depth + 1, budget)}</div></div>`)
      .join("")}</div>`;
  }
  return kvOf(entries);
}

/* ------------------------------ المحتوى (منشورات/فيديوهات/قصص…) ------------------------------ */

const LISTS: { key: string; path?: string[]; title: string }[] = [
  { key: "videos", title: "الفيديوهات" },
  { key: "tweets", title: "التغريدات" },
  { key: "latest_messages", title: "الرسائل/المنشورات" },
  { key: "posts", title: "المنشورات" },
  { key: "spotlight", title: "Spotlight" },
  { key: "snaps", path: ["story", "snaps"], title: "القصة الحالية" },
  { key: "stories", title: "القصص" },
  { key: "highlights", title: "المختارات" },
  { key: "comments", title: "التعليقات" },
  { key: "replies", title: "الردود" },
  { key: "lenses", title: "العدسات" },
  { key: "media", title: "الوسائط" },
];
const firstOf = (o: Obj, keys: string[]) => {
  for (const k of keys) {
    const v = o[k];
    if (v != null && v !== "" && !(Array.isArray(v) && !v.length)) return v;
  }
  return undefined;
};
interface ContentItem {
  text: string;
  at: string;
  url: string;
  img: string;
  by: string;
  stats: string;
  kind: string;
  tags: string[];
  snapshot: string;
}
function toItem(it: Obj): ContentItem | null {
  const s = (x: unknown) => (x == null ? "" : String(x));
  const text = s(firstOf(it, ["text", "desc", "description", "full_text", "body", "title", "replyText", "name", "ai_title"]));
  const at0 = s(firstOf(it, ["at", "date", "created_at", "created", "published", "timestamp"]));
  const mediaArr = Array.isArray(it.media) ? (it.media as unknown[]).map(String).filter((x) => isUrl(x)) : [];
  const url = s(firstOf(it, ["url", "link", "permalink", "video"]) ?? (typeof it.media === "string" ? it.media : ""));
  const img = s(firstOf(it, ["cover", "thumbnail", "preview", "photo", "image", "media_url", "thumbnailUrl"])) || mediaArr[0] || (it.kind === "image" ? url : "");
  const stats = ["plays", "views", "likes", "reposts", "shares", "replies", "comments", "score", "quotes"]
    .filter((k) => typeof it[k] === "number" || (typeof it[k] === "string" && /^\d+$/.test(it[k] as string)))
    .map((k) => `${k}: ${Number(it[k]).toLocaleString("en")}`)
    .join(" · ");
  const tags = (Array.isArray(it.hashtags) ? it.hashtags : []).map(String).slice(0, 15);
  if (!text && !url && !img) return null;
  return { text, at: at0.startsWith("1970") ? "" : at0, url, img: isUrl(img) ? img : "", by: s(firstOf(it, ["by", "author", "forwardedFrom"])), stats, kind: s(it.kind), tags, snapshot: s(it.snapshot) };
}

/* ------------------------------ تضمين الصور ------------------------------ */

/**
 * تضمين داخل الخادم (وضع inline — للسكربتات/التصدير غير التفاعلي): من ذاكرة الوسائط، وما لم يُحفظ يُجلب ضمن ميزانية.
 * العرض والطباعة والحفظ من المتصفح لا تستخدمه: الصور هناك روابط موقّعة تُحمَّل بالتوازي (لا مهلة ولا حجم ضخم لطلب واحد).
 */
async function embedFromCache(invId: number, urls: string[], cap: number, budgetMs: number): Promise<Map<string, string>> {
  const list = urls.slice(0, cap);
  await warmMedia(invId, list, budgetMs).catch(() => null);
  const blobs = await loadMediaMap(invId, list);
  const out = new Map<string, string>();
  for (const [u, b] of blobs) {
    const small = await resizedMedia(b, 640);
    out.set(u, `data:${small.contentType};base64,${small.bytes.toString("base64")}`);
  }
  return out;
}

/** محتوى نتائج الوحدات (منشورات/تغريدات/فيديوهات…) بصيغة موحّدة */
function collectContent(b: NonNullable<Awaited<ReturnType<typeof loadInvBundle>>>) {
  const byId = new Map(b.ents.map((e) => [e.id, e]));
  const content: { ent: (typeof b.ents)[number] | undefined; module: string; title: string; items: ContentItem[] }[] = [];
  let contentCount = 0;
  for (const r of b.res) {
    if (!r.ok || !r.data || typeof r.data !== "object") continue;
    const d = r.data as Obj;
    for (const l of LISTS) {
      let v: unknown = d;
      for (const p of l.path ?? [l.key]) v = v && typeof v === "object" ? (v as Obj)[p] : undefined;
      if (!Array.isArray(v)) continue;
      const items = (v.filter((x) => x && typeof x === "object") as Obj[]).map(toItem).filter((x): x is ContentItem => Boolean(x));
      if (!items.length || contentCount > 3000) continue;
      contentCount += items.length;
      content.push({ ent: byId.get(r.entityId), module: r.module, title: l.title, items });
    }
  }
  return { content, contentCount };
}

/** مضيفات أرشيفية روابطها دائمة (لا تنتهي) */
const PERMANENT_MEDIA = /^https?:\/\/([a-z0-9-]+\.)*(archive\.org|arquivo\.pt|archive\.ph|archive\.today|archive\.is|wikimedia\.org|wikipedia\.org)\//i;

/** كل وسائط التقرير: صور الكيانات + صور المحتوى + الصور الشخصية (بلا تكرار) */
function collectMediaUrls(b: NonNullable<Awaited<ReturnType<typeof loadInvBundle>>>, content: ReturnType<typeof collectContent>["content"]): string[] {
  const D = (e: (typeof b.ents)[number]) => (e.data ?? {}) as Obj;
  const live = b.ents.filter((e) => !e.ignored);
  const nonConn = live.filter((e) => D(e).origin !== "friend");
  const mediaEnts = live.filter((e) => isMediaEnt({ ...e, data: D(e) }));
  return [...new Set([...mediaEnts.map((e) => e.value), ...content.flatMap((c) => c.items.map((i) => i.img).filter(Boolean)), ...nonConn.map((e) => D(e).avatar).filter(isUrl)])].filter((u) => isUrl(u));
}

/** روابط وسائط التحقيق كما يعرضها التقرير — لتسخين الذاكرة عند الاكتمال/قبل التصدير */
export async function reportMediaUrls(id: number): Promise<string[]> {
  const b = await loadInvBundle(id);
  if (!b) return [];
  return collectMediaUrls(b, collectContent(b).content);
}

/** يحفظ وسائط التحقيق في الذاكرة (بالتوازي، ضمن ميزانية) */
export async function warmReportMedia(id: number, budgetMs: number) {
  // الروابط المؤقتة (CDN موقّعة) أولاً — هي التي قد تختفي؛ روابط الأرشيف دائمة
  const urls = (await reportMediaUrls(id)).sort((a, b) => Number(PERMANENT_MEDIA.test(a)) - Number(PERMANENT_MEDIA.test(b)));
  return warmMedia(id, urls, budgetMs);
}

/* ------------------------------ التقرير ------------------------------ */

type ReportOpts = { embedMedia?: boolean; maxEmbed?: number; mode?: "linked" | "inline" | "original" | "pdf"; inlineBudgetMs?: number; spec?: ReportSpec };

export async function buildFormalReport(id: number, o: ReportOpts = {}): Promise<string | null> {
  return (await buildReportCore(id, o))?.html ?? null;
}

/** رابط داخلي للصورة في وضع PDF — يعترضه المولّد ويخدمه من ذاكرة الوسائط (صورة مكرّرة = طلب واحد) */
export const PDF_MEDIA_PREFIX = "https://nx-media.invalid/m/";

/** تقرير PDF مخصّص: HTML + قائمة الصور المستخدمة فعلاً في الأقسام المختارة */
export async function buildReportForPdf(id: number, spec: ReportSpec) {
  return buildReportCore(id, { mode: "pdf", spec });
}

export interface ReportParts {
  /** قبل المحتوى: <!doctype…<div class="content"> */
  open: string;
  /** بعد المحتوى */
  close: string;
  cover: string;
  /** الفهرس مع أرقام الصفحات (تُحسب بعد طباعة الأقسام) */
  toc: (pages?: number[]) => string;
  sections: { title: string; html: string }[];
  sign: string;
}

async function buildReportCore(id: number, o: ReportOpts): Promise<{ html: string; media: string[]; ref: string; sections: number; parts: ReportParts } | null> {
  const b0 = await loadInvBundle(id);
  if (!b0) return null;
  const spec = o.spec ?? FULL_REPORT_SPEC;
  const on = (k: ReportSectionId) => spec.sections.includes(k);
  // تصفية البيانات حسب التخصيص (البذور تبقى دائماً)
  const optsPre = resolveOptions(b0.inv.options as Partial<InvOptions>);
  const cats = new Set(spec.categories);
  const keepEnt = (e: (typeof b0.ents)[number]) => {
    if (e.depth === 0) return true;
    if (!cats.has(categoryOf(e.type))) return false;
    if (spec.confidence === "all") return true;
    const d = (e.data ?? {}) as Obj;
    if (spec.confidence === "verified") return isVerifiedEntity({ depth: e.depth, confidence: e.confidence, data: d }, optsPre.verifiedThreshold);
    return Number(d.relevance ?? e.confidence ?? 0) >= spec.minConfidence;
  };
  const ents0 = b0.ents.filter((e) => keepEnt(e) && (spec.includeIgnored || !e.ignored));
  const keptIds = new Set(ents0.map((e) => e.id));
  const b = o.spec
    ? { ...b0, ents: ents0, res: b0.res.filter((r) => keptIds.has(r.entityId)), eds: b0.eds.filter((x) => keptIds.has(x.source) && keptIds.has(x.target)) }
    : b0;
  const catOn = (c: Parameters<typeof cats.has>[0]) => cats.has(c);
  const [s, conn0] = await Promise.all([buildSummary(id), loadConnections(id)]);
  const conn = o.spec ? { ...conn0, rows: conn0.rows.filter((r) => r.parents.some((p) => keptIds.has(p.id))) } : conn0;
  const w = buildWatermark(b);
  const pir = buildPir(b);
  const opts = resolveOptions(b.inv.options as Partial<InvOptions>);
  const T = opts.verifiedThreshold;
  const live = b.ents.filter((e) => !e.ignored);
  const nonConn = live.filter((e) => (e.data as Obj)?.origin !== "friend");
  const byId = new Map(b.ents.map((e) => [e.id, e]));
  const D = (e: (typeof b.ents)[number]) => (e.data ?? {}) as Obj;
  const verified = (e: (typeof b.ents)[number]) => isVerifiedEntity({ depth: e.depth, confidence: e.confidence, data: D(e) }, T);
  const relOf = (e: (typeof b.ents)[number]) => Number(D(e).relevance ?? e.confidence ?? 0);
  const seeds = b.ents.filter((e) => e.depth === 0);
  const now = new Date();
  const ref = `NX-${id}-${now.toISOString().slice(0, 10).replace(/-/g, "")}`;

  // المحتوى من نتائج الوحدات
  const { content: content0, contentCount } = collectContent(b);
  const content = spec.maxItemsPerList ? content0.map((c) => ({ ...c, items: c.items.slice(0, spec.maxItemsPerList) })) : content0;

  // الوسائط: صور الكيانات + صور المحتوى (بلا تكرار)
  const mediaAll = collectMediaUrls(b, content);
  const mediaUrls = spec.maxMedia ? mediaAll.slice(0, spec.maxMedia) : mediaAll;
  const mediaEnts = live.filter((e) => isMediaEnt({ ...e, data: D(e) }));
  // linked (الافتراضي): كل صورة رابط موقّع لنقطة الوسائط (ذاكرة + جلب عند الحاجة) تُحمَّل بالتوازي في المتصفح
  // inline: تضمين base64 داخل الخادم من الذاكرة · original: روابط المصدر كما هي
  const mode = o.mode ?? (o.embedMedia === false ? "original" : "linked");
  const embed = mode === "inline" ? await embedFromCache(id, mediaUrls, o.maxEmbed ?? 300, o.inlineBudgetMs ?? 60_000) : new Map<string, string>();
  const pdfIdx = new Map<string, number>();
  const pdfW = IMAGE_WIDTH[spec.images];
  const img = (u: string, cls = "thumb") =>
    mode === "pdf"
      ? pdfW
        ? `<img class="${cls}" src="${PDF_MEDIA_PREFIX}${pdfIdx.get(u) ?? (pdfIdx.set(u, pdfIdx.size), pdfIdx.size - 1)}" alt="">`
        : ""
      : embed.has(u)
      ? `<img class="${cls}" src="${esc(embed.get(u))}" alt="">`
      : mode === "linked"
        ? // بلا loading=lazy: الصور الكسولة لا تُحمَّل قبل التمرير فتخرج فارغة في الطباعة/PDF.
          // روابط الأرشيف دائمة ⇒ يحمّلها المتصفح مباشرة (لا ضغط على الخادم ولا دفقات على archive.org من عنوانه)،
          // وعند فشلها يتحوّل للنسخة المحفوظة. روابط CDN (تنتهي صلاحيتها/تمنع الربط) ⇒ من ذاكرة الوسائط.
          PERMANENT_MEDIA.test(u)
          ? `<img class="${cls}" src="${esc(u)}" data-m="1" data-p="${esc(mediaSrc(id, u, 640))}" data-o="${esc(u)}" referrerpolicy="no-referrer" decoding="async" alt="" onerror="nxErr(this)">`
          : `<img class="${cls}" src="${esc(mediaSrc(id, u, 640))}" data-m="1" data-p="${esc(mediaSrc(id, u, 640))}" data-o="${esc(u)}" decoding="async" alt="" onerror="nxErr(this)">`
        : `<img class="${cls}" src="${esc(u)}" referrerpolicy="no-referrer" alt="" onerror="this.style.display='none'">`;

  /* ---------- الأقسام ---------- */
  const sections: { key: ReportSectionId; id: string; title: string; html: string }[] = [];
  const add = (key: ReportSectionId, title: string, html: string) => {
    if (on(key)) sections.push({ key, id: `s${sections.length + 1}`, title, html });
  };

  // 1) الملخص التنفيذي
  const vCount = nonConn.filter((e) => e.depth > 0 && verified(e)).length;
  const uCount = nonConn.filter((e) => e.depth > 0 && !verified(e)).length;
  const confirmedAccts = s?.platforms.filter((p) => p.corroborated) ?? [];
  add("summary", 
    "الملخص التنفيذي",
    `<p>أُجري هذا التحقيق آلياً بأداة <b>${TOOL_NAME}</b> على ${seeds.length} هدف (بذرة)، اعتماداً على مصادر عامة مفتوحة فقط دون أي اختراق أو بيانات دخول. يعرض التقرير <b>كل</b> ما جُمع: البيانات المثبتة (ثقة ≥ ${T}%) وغير المثبتة، والحسابات، والمحتوى، والوسائط، وقوائم المتابعين، ونتائج كل وحدة، والعلاقات، والسجل الكامل.</p>
    <div class="kpis">${[
      ["الكيانات", nonConn.length],
      [`مثبتة ≥${T}%`, vCount],
      ["غير مثبتة", uCount],
      ["حسابات مثبتة", confirmedAccts.length],
      ["عناصر محتوى", contentCount],
      ["وسائط", mediaUrls.length],
      ["متابِعون/متابَعون", conn.rows.length],
      ["تشغيلات وحدات", b.res.length],
    ]
      .map(([l, v]) => `<div class="kpi"><b>${Number(v).toLocaleString("en")}</b><span>${l}</span></div>`)
      .join("")}</div>
    <h3>أبرز النتائج</h3><ul>${[
      ...(catOn("names") ? (s?.target.names ?? []) : []).slice(0, 6).map((n) => `🪪 اسم: <b>${esc(n.value)}</b> (ثقة ${n.relevance}%)`),
      ...(catOn("phones") ? (s?.target.phones ?? []) : []).slice(0, 6).map((n) => `☎ هاتف: <b dir="ltr">${esc(n.value)}</b> (${n.relevance}%)`),
      ...(catOn("emails") ? (s?.target.emails ?? []) : []).slice(0, 6).map((n) => `✉ بريد: <b dir="ltr">${esc(n.value)}</b> (${n.relevance}%)`),
      ...(catOn("locations") ? (s?.target.locations ?? []) : []).slice(0, 6).map((n) => `📍 موقع: <b>${esc(n.value)}</b> (${n.relevance}%)`),
      ...(catOn("accounts") ? confirmedAccts : []).slice(0, 15).map((p) => `✓ ${esc(p.platform)}: <b dir="ltr">${esc(p.handle)}</b>${p.name ? ` — ${esc(p.name)}` : ""}${p.followers != null ? ` · ${p.followers.toLocaleString("en")} متابِع` : ""}${p.following != null ? ` · يتابع ${p.following.toLocaleString("en")}` : ""}`),
    ]
      .map((x) => `<li>${x}</li>`)
      .join("") || "<li>لا نتائج مثبتة بعد.</li>"}</ul>
    <div class="note">حالة التحقيق: <b>${w.status === "final" ? "نهائي" : `غير مكتمل — ${w.completion_pct}%`}</b> · الجودة: ${esc(pir.kpis.quality.label)} · نسبة التشغيلات المنتجة ${pir.kpis.moduleSuccessRate}% · المدة ${esc(fmtDuration(pir.kpis.totalMs))}</div>`,
  );

  // ملاحظات المحلل وتوصياته (إضافة من واجهة التخصيص)
  if (spec.notes.trim())
    add(
      "notes",
      "ملاحظات المحلل وتوصياته",
      spec.notes
        .trim()
        .split(/\n{2,}/)
        .map((para) => `<p class="anote">${esc(para).replace(/\n/g, "<br>")}</p>`)
        .join(""),
    );

  // 1ب) ملف السيرة التحليلية والسرد الاستخباراتي (نمط السِّيَر — v5.0)
  if (s?.biographicalDossier) {
    const bio = s.biographicalDossier;
    add(
      "biography",
      "ملف السيرة الاستخباراتية والسرد التحليلي (نمط السِّيَر)",
      `<div class="note"><b>الخلاصة السيرية:</b> ${esc(bio.headlineAr)}${bio.activeSpanYears ? ` · <b>الامتداد الزمني النشط:</b> ~${bio.activeSpanYears} سنة` : ""}</div>
      <div class="bio-chapters">${bio.chapters
        .map(
          (ch, idx) => `<div class="bio-ch">
            <h3><span class="badge ok">${idx + 1}</span> ${esc(ch.title)}</h3>
            <p class="bio-sum">${esc(ch.summaryAr)}</p>
            ${ch.bullets.length ? `<ul>${ch.bullets.map((bl) => `<li>${esc(bl)}</li>`).join("")}</ul>` : ""}
          </div>`,
        )
        .join("")}</div>`,
    );
  }

  // 1ج) السرد الزمني الشامل لحياة وأحداث الهدف الرقمية (نمط التسلسل الزمني الشامل — v5.0)
  if (s?.masterChronology?.length) {
    const orderedChrono =
      spec.chronologicalOrder === "desc"
        ? [...s.masterChronology].sort((a, b2) => b2.ts - a.ts)
        : [...s.masterChronology].sort((a, b2) => a.ts - b2.ts);
    const byYm = new Map<string, typeof orderedChrono>();
    for (const ev of orderedChrono) {
      const list = byYm.get(ev.yearMonth) ?? [];
      list.push(ev);
      byYm.set(ev.yearMonth, list);
    }
    const catCls: Record<string, string> = {
      account_created: "ok",
      breach: "bad",
      archive: "warn",
      git_commit: "tech",
      reply: "reply",
      post: "post",
      domain_infra: "tech",
      media_exif: "warn",
    };
    add(
      "chronology",
      `التسلسل الزمني الشامل لحياة وأحداث الهدف (${orderedChrono.length} حدثاً · ${spec.chronologicalOrder === "desc" ? "من الأحدث للأقدم" : "من النشأة للأحدث"})`,
      `<p class="mut">يجمع هذا السرد الزمني الموحّد كافة محطات الهدف المؤرّخة في خط واحد: تأسيس الحسابات، تسجيل النطاقات، اللقطات الأرشيفية، التسريبات وInfostealers، الالتزامات البرمجية، وكل منشور أو ردّ أو تعليق بنصّه الكامل وسياقه.</p>
      <div class="chrono-wrap">${[...byYm.entries()]
        .map(
          ([ym, evs]) => `<div class="chrono-era"><div class="era-hd">🗓 المرحلة الزمنية: <b dir="ltr">${esc(ym)}</b> <span>(${evs.length} حدث)</span></div>
          <div class="chrono-list">${evs
            .map((ev) => {
              const txtShown = spec.fullTextPosts ? ev.fullText : ev.fullText.slice(0, 420) + (ev.fullText.length > 420 ? "…" : "");
              return `<div class="chrono-item c-${catCls[ev.category] ?? "post"}">
                <div class="chrono-head">
                  <span class="chrono-dt" dir="ltr">${esc(ev.day)} · ${esc(ev.timeUtc)} UTC</span>
                  <span class="cbadge ${catCls[ev.category] ?? "post"}">${esc(ev.badgeAr)}</span>
                  <b>${esc(ev.platform)}</b>
                  <span dir="ltr" class="mono">${esc(ev.actor)}</span>
                  ${ev.url && isUrl(ev.url) ? `<span class="ms-auto">${link(ev.url, "المصدر الأصلي ↗")}</span>` : ""}
                </div>
                <div class="chrono-title">${esc(ev.title)}</div>
                ${
                  spec.includeDiscourseAnalysis && (ev.targetHandle || ev.whyAr)
                    ? `<div class="disc-ctx">
                        ${ev.targetHandle ? `<div><b>على من رد/تفاعل:</b> <code dir="ltr">@${esc(ev.targetHandle)}</code>${ev.parentText ? ` — <span class="mut">نص الطرف الآخر: «${esc(ev.parentText.slice(0, 260))}${ev.parentText.length > 260 ? "…" : ""}»</span>` : ""}</div>` : ""}
                        ${ev.whyAr ? `<div><b>لماذا / سياق الحدث:</b> ${esc(ev.whyAr)}</div>` : ""}
                      </div>`
                    : ""
                }
                <div class="chrono-body" dir="auto">${esc(txtShown).replace(/\n/g, "<br>")}</div>
                ${
                  spec.highlightClues && ev.cluesSummary.length
                    ? `<div class="clue-row">${ev.cluesSummary.map((cl) => `<span class="clue-pill">${esc(cl)}</span>`).join("")}</div>`
                    : ""
                }
              </div>`;
            })
            .join("")}</div></div>`,
        )
        .join("")}</div>`,
    );
  }

  // 1د) استخبارات البريد الإلكتروني والمنصات المسجّلة والتسريبات (v5.0)
  if ((s?.emailIntel?.length ?? 0) > 0 || (s?.breachIntel?.length ?? 0) > 0 || (s?.extractedIntel?.gitAuthors?.length ?? 0) > 0) {
    const emHtml = s?.emailIntel?.length
      ? `<h3>المنصات والخدمات المسجّل بها البريد الإلكتروني (${s.emailIntel.length})</h3>
        ${s.emailIntel
          .map(
            (em) => `<div class="rec"><div class="ch"><b dir="ltr">${esc(em.email)}</b> <span class="mut">(${esc(em.provider ?? "مزوّد غير محدد")} · فُحصت ${em.checkedSites} خدمة · مسجّل في <b>${em.registeredSites.length}</b> منصة)</span></div>
            ${
              em.registeredSites.length
                ? `<table class="dt"><thead><tr><th>#</th><th>المنصة</th><th>التصنيف</th><th>المعرّف / الاسم</th><th>ملاحظة / الرابط</th></tr></thead><tbody>${em.registeredSites
                    .map(
                      (rs, idx) =>
                        `<tr><td>${idx + 1}</td><td><b>${esc(rs.site)}</b></td><td>${esc(rs.category ?? "—")}</td><td dir="ltr">${esc([rs.username ? `@${rs.username}` : "", rs.displayName ?? ""].filter(Boolean).join(" · ") || "—")}</td><td>${rs.url && isUrl(rs.url) ? link(rs.url, "فتح الملف ↗") : ""} ${esc(rs.note ?? "")}</td></tr>`,
                    )
                    .join("")}</tbody></table>`
                : `<p class="mut sm">لم تُكتشف منصات مسجّلة مباشرة لهذا البريد.</p>`
            }</div>`,
          )
          .join("")}`
      : "";
    const brHtml = s?.breachIntel?.length
      ? `<h3>التسريبات وقواعد البيانات المخترقة وبرمجيات سرقة البيانات (${s.breachIntel.length})</h3>
        ${s.breachIntel
          .map(
            (br) => `<div class="card ${br.infostealerCompromised ? "warn" : "ok"}" style="margin-bottom:8px">
              <div><b dir="ltr">${esc(br.target)}</b> — ${br.infostealerCompromised ? `<span class="cbadge bad">🚨 إصابة مؤكّدة ببرمجية سارقة Infostealer (${br.totalUserServices} خدمة متأثرة)</span>` : `<span class="cbadge warn">تسريب قواعد بيانات</span>`}</div>
              <table class="kv">
                ${br.stealerSamples.map((sm) => `<tr><th>تفاصيل الإصابة</th><td>تاريخ الإصابة: <b dir="ltr">${esc(sm.date ?? "—")}</b>${sm.os ? ` · نظام التشغيل: ${esc(sm.os)}` : ""}${sm.ip ? ` · IP: <code dir="ltr">${esc(sm.ip)}</code>` : ""}${sm.topPasswords?.length ? ` · كلمات مرور مقنّعة: <code dir="ltr">${esc(sm.topPasswords.join(", "))}</code>` : ""}</td></tr>`).join("")}
                ${br.leakcheckCount > 0 ? `<tr><th>سجلات LeakCheck</th><td><b>${br.leakcheckCount}</b> سجل · الحقول المكشوفة: ${esc(br.leakcheckFields.join("، ") || "—")} · المصادر: ${esc(br.leakcheckSources.map((x) => `${x.name ?? ""}${x.date ? ` (${x.date})` : ""}`).join("، "))}</td></tr>` : ""}
                ${br.xonBreaches.length ? `<tr><th>قواعد البيانات المسرّبة</th><td>${br.xonBreaches.map((x) => `<b>${esc(x.name)}</b>${x.date ? ` (${esc(x.date)})` : ""}`).join(" · ")}</td></tr>` : ""}
              </table>
            </div>`,
          )
          .join("")}`
      : "";
    const gitHtml = s?.extractedIntel?.gitAuthors?.length
      ? `<h3>البريد والأسماء الحقيقية المستخرجة من التزامات البرمجة (Git .patch)</h3>
        <table class="dt"><thead><tr><th>#</th><th>حساب GitHub</th><th>الاسم في Git</th><th>البريد الإلكتروني</th><th>عدد الالتزامات</th></tr></thead><tbody>${s.extractedIntel.gitAuthors
          .map((g, idx) => `<tr><td>${idx + 1}</td><td dir="ltr">@${esc(g.user)}</td><td>${esc(g.name || "—")}</td><td dir="ltr"><b>${esc(g.email)}</b></td><td>${g.commits}</td></tr>`)
          .join("")}</tbody></table>`
      : "";
    add("email_breach", "استخبارات البريد والمنصات المسجّلة والتسريبات الأمنية", `${emHtml}${brHtml}${gitHtml}`);
  }

  // 1هـ) تحليل الخطاب والنصوص الكاملة والردود (ماذا قال · متى · على من رد · لماذا · ماذا ذكر — v5.0)
  if (s?.discourseIntel?.utterances.length) {
    const di = s.discourseIntel;
    const listU = spec.maxItemsPerList ? di.utterances.slice(0, Math.max(20, spec.maxItemsPerList * 2)) : di.utterances;
    add(
      "discourse",
      `تحليل الخطاب والنصوص الكاملة والردود (${di.stats.totalTexts} نصاً · ${di.stats.fullChars.toLocaleString("en")} حرف)`,
      `<p class="mut">تفكيك جنائي شامل لكل نص ومنشور وردّ وتعليق ومقال خاص بالهدف دون اقتطاع، يجيب عن الأسئلة الخمسة: <b>ماذا قال؟</b> · <b>متى؟</b> · <b>على من رد أو اقتبس؟</b> · <b>لماذا؟</b> · <b>وهل ذكر عنواناً أو موقعاً أو رقماً أو وسيلة تواصل؟</b></p>
      <div class="kpis">
        <div class="kpi"><b>${di.stats.totalTexts}</b><span>إجمالي النصوص المحلّلة</span></div>
        <div class="kpi"><b>${di.stats.fullChars.toLocaleString("en")}</b><span>إجمالي الأحرف الكاملة</span></div>
        <div class="kpi"><b>${di.stats.repliesCount + di.stats.quotesCount}</b><span>ردود وتعليقات واقتباسات</span></div>
        <div class="kpi"><b>${di.stats.withAddressesCount + di.stats.withNumbersCount}</b><span>نصوص تحوي عناوين/أرقام</span></div>
      </div>
      ${
        di.stats.allExtractedAddresses.length || di.stats.allExtractedNumbers.length || di.stats.topRepliedHandles.length
          ? `<table class="kv">
              ${di.stats.topRepliedHandles.length ? `<tr><th>أكثر من ردّ عليهم أو حاورهم</th><td>${di.stats.topRepliedHandles.map((r) => `<code dir="ltr">@${esc(r.handle)}</code> (${esc(r.platform)} · ${r.count}×)`).join(" · ")}</td></tr>` : ""}
              ${di.stats.topIntents.length ? `<tr><th>توزيع مقاصد الخطاب</th><td>${di.stats.topIntents.map((i) => `${esc(i.intentAr)} (<b>${i.count}</b>)`).join(" · ")}</td></tr>` : ""}
              ${di.stats.deviceClients.length ? `<tr><th>الأجهزة والتطبيقات المستخدمة</th><td>${di.stats.deviceClients.map((d) => `<code>${esc(d.client)}</code> (${d.count}×)`).join(" · ")}</td></tr>` : ""}
              ${di.stats.allExtractedAddresses.length ? `<tr><th>📍 كل العناوين والمواقع المذكورة نصاً</th><td>${di.stats.allExtractedAddresses.map((a) => `<span class="clue-pill addr">${esc(a)}</span>`).join(" ")}</td></tr>` : ""}
              ${di.stats.allExtractedNumbers.length ? `<tr><th>🔢 كل الأرقام والهواتف والمبالغ المذكورة</th><td>${di.stats.allExtractedNumbers.map((n) => `<span class="clue-pill num">${esc(n)}</span>`).join(" ")}</td></tr>` : ""}
            </table>`
          : ""
      }
      <h3>السجل التفصيلي الكامل للمنشورات والردود (${listU.length})</h3>
      <div class="utt-list">${listU
        .map((u, idx) => {
          const txtShown = spec.fullTextPosts ? u.fullText : u.fullText.slice(0, 450) + (u.fullText.length > 450 ? "…" : "");
          return `<div class="utt-card">
            <div class="utt-hd">
              <span class="utt-no">#${idx + 1}</span>
              <span class="cbadge ${u.interaction.kind === "reply" || u.interaction.kind === "comment" ? "reply" : u.interaction.kind === "quote" ? "warn" : "post"}">${esc(u.interaction.kindAr)}</span>
              <b>${esc(u.platform)}</b>
              <code dir="ltr">@${esc(u.handle)}</code>
              ${u.when.iso ? `<span class="mut" dir="ltr">🕒 ${esc(u.when.iso.slice(0, 16).replace("T", " "))} UTC${u.when.dayOfWeekAr ? ` (${esc(u.when.dayOfWeekAr)} · ${esc(u.when.timeBucketAr ?? "")})` : ""}</span>` : ""}
              ${u.deviceClient ? `<span class="mut">📱 ${esc(u.deviceClient)}</span>` : ""}
              ${u.url && isUrl(u.url) ? `<span class="ms-auto">${link(u.url, "الرابط الأصلي ↗")}</span>` : ""}
            </div>
            ${
              spec.includeDiscourseAnalysis
                ? `<table class="kv utt-meta">
                    ${
                      u.interaction.targetHandle
                        ? `<tr><th>على من رد / تفاعل؟</th><td><b dir="ltr">@${esc(u.interaction.targetHandle)}</b>${u.interaction.targetName ? ` (${esc(u.interaction.targetName)})` : ""}${u.interaction.parentUrl && isUrl(u.interaction.parentUrl) ? ` · ${link(u.interaction.parentUrl, "منشور الطرف الآخر ↗")}` : ""}${u.interaction.parentText ? `<div class="parent-quote">«${esc(u.interaction.parentText)}»</div>` : ""}</td></tr>`
                        : u.interaction.mentionedHandles.length
                          ? `<tr><th>حسابات أشار إليها (@)</th><td dir="ltr">${u.interaction.mentionedHandles.map((m) => `<code>@${esc(m)}</code>`).join(" ")}</td></tr>`
                          : ""
                    }
                    <tr><th>لماذا؟ (السياق والقصد)</th><td><b>${esc(u.why.intentAr)}</b> (${esc(u.why.sentimentAr)}) — ${esc(u.why.reasonAr)}</td></tr>
                    ${u.when.mentionedDates.length ? `<tr><th>إشارات زمنية داخل النص</th><td>${u.when.mentionedDates.map((d) => `<span class="clue-pill">${esc(d)}</span>`).join(" ")}</td></tr>` : ""}
                  </table>`
                : ""
            }
            <div class="utt-text" dir="auto">${esc(txtShown).replace(/\n/g, "<br>")}</div>
            ${u.altTexts.length ? `<div class="mut sm">🖼 وصف الصورة المرفقة (Alt): ${esc(u.altTexts.join(" | "))}</div>` : ""}
            ${
              spec.highlightClues && u.clues.totalCount > 0
                ? `<div class="clue-row">
                    ${u.clues.addresses.map((a) => `<span class="clue-pill addr">📍 ${esc(a.kindAr)}: ${esc(a.value)}</span>`).join("")}
                    ${u.clues.numbers.map((n) => `<span class="clue-pill num">🔢 ${esc(n.label)}: ${esc(n.value)}</span>`).join("")}
                    ${u.clues.contacts.map((c) => `<span class="clue-pill">🔗 ${esc(c.label ?? c.kind)}: ${esc(c.value)}</span>`).join("")}
                    ${u.clues.disclosures.map((d) => `<span class="clue-pill ok">🪪 ${esc(d.label)}: ${esc(d.value)}</span>`).join("")}
                  </div>`
                : ""
            }
          </div>`;
        })
        .join("")}</div>`,
    );
  }

  // 2) النطاق والمنهجية
  add("scope", 
    "نطاق التحقيق والمنهجية",
    `<table class="kv">
      <tr><th>الأهداف (البذور)</th><td>${seeds.map((e) => `<div><b dir="ltr">${esc(e.value)}</b> <span class="mut">(${esc(typeL(e.type))})</span></div>`).join("") || esc(b.inv.seed)}</td></tr>
      <tr><th>تاريخ الإنشاء</th><td>${esc(fmtTs(b.inv.createdAt))}</td></tr>
      <tr><th>تاريخ الانتهاء</th><td>${esc(b.inv.finishedAt ? fmtTs(b.inv.finishedAt) : "—")}</td></tr>
      <tr><th>المالك</th><td>${esc(b.inv.owner)}</td></tr>
      <tr><th>العمق / حد الكيانات</th><td>${opts.maxDepth} / ${opts.maxEntities}</td></tr>
      <tr><th>التركيز / حد الصلة الأدنى</th><td>${esc(opts.scope.focus)} / ${opts.scope.minRelevance}%</td></tr>
      <tr><th>حد الإثبات «بيانات مثبتة»</th><td><b>${T}%</b> — ما يبلغه فأعلى مثبت، وما دونه غير مثبت</td></tr>
      <tr><th>الوحدات المستخدمة</th><td>${[...new Set(b.res.map((r) => r.module))].map((m) => esc(modL(m))).join(" · ") || "—"}</td></tr>
      <tr><th>بصمة الإعدادات</th><td><code>${esc(w.config_fingerprint)}</code></td></tr>
    </table>
    <p class="mut">المنهجية: جمع آلي من مصادر عامة (صفحات الملفات الشخصية، واجهات عامة، أرشيفات الويب، محركات البحث)، ثم ربط متقاطع (روابط متبادلة، تطابق صور dHash، بريد/هاتف، مفاتيح)، ثم تقدير ثقة لكل عنصر. لا يُعدّ وجود حساب بنفس الاسم دليلاً ما لم تتوافر قرائن.</p>`,
  );

  // 3) البيانات المثبتة
  const attrRows = nonConn.filter((e) => verified(e) && !["image", "url"].includes(e.type) && !(e.type.endsWith("_account") || e.type === "account"));
  add("verified", 
    `البيانات المثبتة (ثقة ≥ ${T}%)`,
    attrRows.length
      ? `<table class="dt"><thead><tr><th>#</th><th>النوع</th><th>القيمة</th><th>الثقة</th><th>المصدر</th><th>سبب الثقة</th></tr></thead><tbody>${attrRows
          .sort((a, b2) => relOf(b2) - relOf(a))
          .map((e, i) => `<tr><td>${i + 1}</td><td>${esc(typeL(e.type))}</td><td dir="ltr"><b>${prim(e.value)}</b></td><td>${relOf(e)}%</td><td>${esc(modL(e.sourceModule))}</td><td class="sm">${esc(String(D(e).relevance_reason ?? (e.depth === 0 ? "هدف التحقيق" : "")))}</td></tr>`)
          .join("")}</tbody></table>`
      : "<p class=mut>لا سمات مثبتة غير الحسابات.</p>",
  );

  // 4) الحسابات (مثبتة ثم غير مثبتة) ببطاقات تفصيلية
  const accts = nonConn.filter((e) => e.type.endsWith("_account") || e.type === "account" || e.type === "youtube_channel");
  const acctCard = (e: (typeof b.ents)[number]) => {
    const d = D(e);
    const av = isUrl(d.avatar) ? img(d.avatar as string, "avatar") : "";
    const pc = conn.perAccount.get(e.id);
    const fields: [string, unknown][] = [
      ["المنصة", d.platform ?? typeL(e.type)],
      ["المعرّف", e.value],
      ["الاسم الظاهر", d.displayName],
      ["الرابط", d.url],
      ["المتابعون (معلن)", d.followers],
      ["يتابع (معلن)", d.following],
      ["المنشورات", d.posts],
      ["تاريخ الإنشاء", d.created],
      ["آخر نشاط", d.lastActive],
      ["السيرة", d.bio],
      ["قرائن التأكيد", Array.isArray(d.corroboration_reasons) ? (d.corroboration_reasons as string[]).join(" + ") : undefined],
      ["تحذير", d.collision_warning],
      ["قوائم مسرودة", pc ? `${pc.followers} متابِع · ${pc.following + pc.connection} متابَع` : undefined],
    ];
    return `<div class="card ${verified(e) ? "ok" : "warn"}"><div class="ch">${av}<div><b dir="ltr">${esc(e.value)}</b><div>${verified(e) ? `<span class="badge ok">✓ مثبت ${relOf(e)}%</span>` : `<span class="badge warn">غير مثبت ${relOf(e)}%</span>`} <span class="mut">#${e.id} · عمق ${e.depth} · ${esc(modL(e.sourceModule))}</span></div></div></div>
      <table class="kv">${fields
        .filter(([, v]) => v != null && v !== "")
        .map(([k, v]) => `<tr><th>${k}</th><td>${prim(v)}</td></tr>`)
        .join("")}</table></div>`;
  };
  const vAcc = accts.filter(verified).sort((a, b2) => relOf(b2) - relOf(a));
  const uAcc = accts.filter((e) => !verified(e)).sort((a, b2) => relOf(b2) - relOf(a));
  add("accounts", `الحسابات المثبتة (${vAcc.length})`, vAcc.length ? `<div class="cards">${vAcc.map(acctCard).join("")}</div>` : "<p class=mut>لا حسابات مثبتة.</p>");

  // 5) غير المثبت
  const unv = nonConn.filter((e) => !verified(e) && !accts.includes(e) && e.type !== "image");
  add("unverified", 
    `البيانات والحسابات غير المثبتة (دون ${T}%)`,
    `<p class="mut">عناصر ظهرت أثناء التحقيق لكن ثقتها دون حد الإثبات — قد تخص أشخاصاً آخرين أو تحتاج تحققاً إضافياً.</p>
    ${uAcc.length ? `<h3>حسابات غير مثبتة (${uAcc.length})</h3><div class="cards">${uAcc.map(acctCard).join("")}</div>` : ""}
    ${unv.length ? `<h3>بيانات غير مثبتة (${unv.length})</h3><table class="dt"><thead><tr><th>#</th><th>النوع</th><th>القيمة</th><th>الثقة</th><th>المصدر</th><th>السبب</th></tr></thead><tbody>${unv
      .sort((a, b2) => relOf(b2) - relOf(a))
      .map((e, i) => `<tr><td>${i + 1}</td><td>${esc(typeL(e.type))}</td><td dir="ltr">${prim(e.value)}</td><td>${relOf(e)}%</td><td>${esc(modL(e.sourceModule))}</td><td class="sm">${esc(String(D(e).relevance_reason ?? ""))}</td></tr>`)
      .join("")}</tbody></table>` : ""}
    ${!uAcc.length && !unv.length ? "<p class=mut>لا عناصر غير مثبتة.</p>" : ""}`,
  );

  // 6) السِّيَر
  const bios = accts.filter((e) => typeof D(e).bio === "string" && String(D(e).bio).trim());
  if (bios.length)
    add("bios", 
      "السِّيَر الذاتية (Bio) لكل حساب",
      `<table class="dt"><thead><tr><th>الحساب</th><th>السيرة</th><th>الحالة</th></tr></thead><tbody>${bios.map((e) => `<tr><td dir="ltr">${esc(String(D(e).platform ?? typeL(e.type)))}: ${esc(e.value)}</td><td>${prim(D(e).bio)}</td><td>${verified(e) ? "مثبت" : "غير مثبت"}</td></tr>`).join("")}</tbody></table>`,
    );

  // 7) المتابعون والمتابَعون — جداول لكل حساب
  const groups = new Map<number, ConnectionItem[]>();
  for (const r of conn.rows) for (const p of r.parents) groups.set(p.id, [...(groups.get(p.id) ?? []), r]);
  const KIND: Record<string, string> = { follower: "متابِع", following: "يتابعه", connection: "صلة" };
  add("connections", 
    "المتابِعون والمتابَعون",
    `<p class="mut">قوائم المتابعين/المتابَعين كما تتيحها المنصات علناً. تُعرض كجداول (لا تدخل في خريطة العلاقات). المنصات التي تشترط تسجيل الدخول (إنستغرام/تيك توك/سناب شات) تظهر أعدادها المعلنة فقط في بطاقات الحسابات.</p>
    <table class="dt"><thead><tr><th>الحساب</th><th>متابِعون معلن</th><th>يتابع معلن</th><th>متابِعون مسرودون</th><th>متابَعون مسرودون</th></tr></thead><tbody>${accts
      .filter((e) => D(e).followers != null || D(e).following != null || conn.perAccount.has(e.id))
      .map((e) => {
        const pc = conn.perAccount.get(e.id);
        return `<tr><td dir="ltr">${esc(String(D(e).platform ?? typeL(e.type)))}: ${esc(e.value)}</td><td>${prim(D(e).followers)}</td><td>${prim(D(e).following)}</td><td>${pc?.followers ?? 0}</td><td>${(pc?.following ?? 0) + (pc?.connection ?? 0)}</td></tr>`;
      })
      .join("")}</tbody></table>
    ${[...groups.entries()]
      .map(([pid, rows]) => {
        const p = byId.get(pid);
        return `<h3 dir="auto">${esc(String((p && D(p).platform) ?? ""))} <span dir="ltr">${esc(p?.value ?? String(pid))}</span> — ${rows.length} صف</h3>
        <table class="dt"><thead><tr><th>#</th><th>اسم المستخدم</th><th>اسم الحساب</th><th>المنصة</th><th>العلاقة</th><th>مشترك مع</th></tr></thead><tbody>${rows
          .slice(0, spec.maxConnRows || 100000)
          .map((r, i) => `<tr><td>${i + 1}</td><td dir="ltr">${r.url ? link(r.url, r.value) : esc(r.value)}</td><td>${esc(r.name || "—")}</td><td>${esc(r.source)}</td><td>${KIND[r.kind]}</td><td class="sm">${r.parents.length > 1 ? esc(r.parents.filter((x) => x.id !== pid).map((x) => `${x.platform}:${x.handle}`).join("، ")) : "—"}</td></tr>`)
          .join("")}</tbody></table>`;
      })
      .join("") || "<p class=mut>لم تُجمع قوائم اسمية للمتابعين/المتابَعين.</p>"}`,
  );

  // 8) المحتوى
  add("content", 
    `المحتوى المستخرج (${contentCount})`,
    content.length
      ? content
          .map(
            (c) => `<h3>${esc(c.title)} — <span dir="ltr">${esc(c.ent?.value ?? "")}</span> <span class="mut">(${esc(modL(c.module))} · ${c.items.length})</span></h3>
        ${
          c.items.every((it) => it.img && !it.text && !it.tags.length)
            ? // قائمة وسائط بلا نصوص ⇒ شبكة مضغوطة (بدل بطاقة كاملة لكل صورة)
              `<div class="gallery g4">${c.items.map((it, k) => `<figure>${img(it.img as string, "gimg")}<figcaption>${k + 1}.${it.at ? ` ${esc(fmtTs(it.at, { seconds: false }))}` : ""}${it.kind ? ` · ${esc(it.kind)}` : ""}${it.url && isUrl(it.url) ? ` · ${link(it.url, "المصدر")}` : ` · ${link(it.img as string, "المصدر")}`}</figcaption></figure>`).join("")}</div>`
            : `<div class="feed">${c.items
          .map(
            (it) => `<div class="post">${it.img ? img(it.img) : ""}<div class="pb">
          <div class="meta">${it.at ? `<span>${esc(fmtTs(it.at))}</span>` : ""}${it.by ? `<span>${esc(it.by)}</span>` : ""}${it.kind ? `<span>${esc(it.kind)}</span>` : ""}${it.stats ? `<span>${esc(it.stats)}</span>` : ""}${it.url && isUrl(it.url) ? `<span>${link(it.url, "الرابط ↗")}</span>` : ""}${it.snapshot && isUrl(it.snapshot) ? `<span>${link(it.snapshot, "لقطة أرشيف")}</span>` : ""}</div>
          ${it.text ? `<div class="tx">${prim(it.text)}</div>` : ""}${it.tags.length ? `<div class="mut">${esc(it.tags.map((t) => (t.startsWith("#") ? t : `#${t}`)).join(" "))}</div>` : ""}</div></div>`,
          )
          .join("")}</div>`
        }`,
          )
          .join("")
      : "<p class=mut>لم يُستخرج محتوى منشورات.</p>",
  );

  // 8أ) التحليل العميق للحسابات والأرشيف: الخلاصات + التفاعل + التوزيعات (TikTok/X/الأرشيف)
  const deepMods = new Set(["tiktok_deep", "x_archive_tweets", "x_deleted", "archive_content", "archive_harvest", "tiktok_social", "x_osint", "x_engagement"]);
  const deepRes = b.res.filter((r) => r.ok && deepMods.has(r.module) && r.data && typeof r.data === "object" && (Array.isArray((r.data as Obj).insights) || (r.data as Obj).engagement || Array.isArray((r.data as Obj).locations)));
  if (deepRes.length) {
    const engL: Record<string, string> = { videos_measured: "فيديوهات مقاسة", tweets_measured: "تغريدات مقاسة", avg_views: "متوسط المشاهدات", median_views: "وسيط المشاهدات", avg_likes: "متوسط الإعجابات", avg_comments: "متوسط التعليقات", avg_interactions: "متوسط التفاعلات", engagement_rate_by_views: "التفاعل/المشاهدات %", median_engagement_rate: "وسيط التفاعل %", engagement_rate_by_followers: "التفاعل/المتابعين %", views_to_followers: "المشاهدات ÷ المتابعين", replies_share: "نسبة الردود %", total_views: "إجمالي المشاهدات" };
    const tbl = (rows: Obj[], label: (x: Obj) => string, title: string) => (rows.length ? `<h4>${title}</h4><p class="sm">${rows.slice(0, 15).map((x) => `${esc(label(x))} (<b>${esc(String(x.count))}</b>)`).join(" · ")}</p>` : "");
    add("deep", 
      `التحليل العميق للحسابات والأرشيف (${deepRes.length})`,
      deepRes
        .map((r) => {
          const d = r.data as Obj;
          const ent = byId.get(r.entityId);
          const ins = ((Array.isArray(d.insights) ? d.insights : []) as unknown[]).filter((x): x is string => typeof x === "string");
          const eng = d.engagement && typeof d.engagement === "object" ? (d.engagement as Obj) : null;
          const sig = d.account_signals && typeof d.account_signals === "object" ? Object.entries(d.account_signals as Obj).filter(([, v]) => v != null && v !== "") : [];
          return `<h3>${esc(r.module)} — ${esc(ent ? `${typeL(ent.type)}: ` : "")}<span dir="ltr">${esc(ent?.value ?? "")}</span></h3>
        ${ins.length ? `<ul>${ins.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}
        ${sig.length ? `<table class="kv">${sig.map(([k, v]) => `<tr><th>${esc(k)}</th><td dir="auto">${esc(Array.isArray(v) ? v.join("، ") : String(v))}</td></tr>`).join("")}</table>` : ""}
        ${eng ? `<h4>معدلات التفاعل</h4><table class="kv">${Object.entries(eng).filter(([k, v]) => v != null && engL[k]).map(([k, v]) => `<tr><th>${esc(engL[k])}</th><td>${esc(typeof v === "number" ? v.toLocaleString("en") : String(v))}</td></tr>`).join("")}</table>` : ""}
        ${tbl((d.locations as Obj[]) ?? [], (x) => `${x.country} (${x.code})`, "دول النشر (locationCreated)")}
        ${tbl((d.pois as Obj[]) ?? [], (x) => String(x.place), "مواقع موسومة")}
        ${tbl((d.places as Obj[]) ?? [], (x) => String(x.place), "أماكن موسومة")}
        ${tbl((d.commenters as Obj[]) ?? [], (x) => `@${x.handle}`, "أكثر المعلّقين")}
        ${tbl((d.mentioned_accounts as Obj[]) ?? [], (x) => `@${x.handle}`, "الحسابات المُشار إليها")}
        ${tbl((d.reply_partners as Obj[]) ?? [], (x) => `@${x.handle}`, "أكثر من يرد عليهم")}
        ${tbl((d.shared_domains as Obj[]) ?? [], (x) => String(x.domain), "النطاقات المشاركة")}
        ${tbl((d.hashtags as Obj[]) ?? [], (x) => `#${x.tag}`, "الوسوم")}
        ${tbl((d.content_labels as Obj[]) ?? [], (x) => String(x.label), "تصنيف المحتوى")}
        ${(() => {
          const act = d.activity as Obj | undefined;
          return act && act.count ? `<p class="sm">نمط النشاط: ${esc(String(act.count))} طابع زمني · من ${esc(String(act.first ?? "").slice(0, 10))} إلى ${esc(String(act.last ?? "").slice(0, 10))} · الذروة ${esc(((act.peak_hours as string[]) ?? []).join("، "))}${act.timezone_estimate ? ` · ${esc(String(act.timezone_estimate))}` : ""}</p>` : "";
        })()}`;
        })
        .join(""),
    );
  }

  // 8أ-2) ما استُخرج من النصوص (منشورات/سير/صفحات/بحث) مع المقطع الذي ورد فيه
  {
    type F = { type: string; value: string; how: string; quote: string; url?: string; at?: string; times: number; accepted: boolean; from: string; related_as?: string };
    const agg = new Map<string, F & { sources: Set<string> }>();
    const facts = new Map<string, { label: string; value: string; quote?: string; src: string }>();
    for (const r of b.res) {
      const ti = r.ok && r.data && typeof r.data === "object" ? ((r.data as Obj).text_intel as { findings?: F[]; facts?: { kind: string; label: string; value: string; quote?: string }[] } | undefined) : undefined;
      if (!ti) continue;
      const src = byId.get(r.entityId)?.value ?? r.module;
      for (const f of ti.findings ?? []) {
        if (!f.accepted) continue;
        const k = `${f.type}:${f.value.toLowerCase()}`;
        const ex = agg.get(k);
        if (ex) ex.sources.add(src);
        else agg.set(k, { ...f, sources: new Set([src]) });
      }
      for (const f of ti.facts ?? []) facts.set(`${f.kind}:${f.value}`, { label: f.label, value: f.value, quote: f.quote, src });
    }
    const rows = [...agg.values()].sort((x, y) => y.sources.size - x.sources.size || y.times - x.times).slice(0, 150);
    if (rows.length || facts.size)
      add("deep",
        `مستخرج من نصوص المنشورات والسير والصفحات (${rows.length})`,
        `${facts.size ? `<table class="kv">${[...facts.values()].slice(0, 30).map((f) => `<tr><th>${esc(f.label)}</th><td dir="auto">${esc(f.value)}<div class="mut sm">${esc(String(f.quote ?? "").slice(0, 160))}</div></td></tr>`).join("")}</table>` : ""}
        ${rows.length ? `<table class="dt"><thead><tr><th>#</th><th>النوع</th><th>القيمة</th><th>كيف عُرف</th><th>المقطع الذي ورد فيه</th><th>المصدر</th></tr></thead><tbody>${rows.map((f, i) => `<tr><td>${i + 1}</td><td class="sm">${esc(typeL(f.type))}${f.related_as ? `<div class="mut sm">شخص مرتبط: ${esc(f.related_as)}</div>` : ""}</td><td dir="ltr">${esc(f.value)}</td><td class="sm">${esc(f.how)}</td><td class="sm" dir="auto">${esc(String(f.quote ?? "").slice(0, 260))}</td><td class="sm">${f.url ? link(f.url, [...f.sources][0]) : esc([...f.sources].join("، ").slice(0, 120))}${f.at ? `<div class="mut">${esc(f.at.slice(0, 10))}</div>` : ""}</td></tr>`).join("")}</tbody></table>` : ""}`,
      );
  }

  // 8أ-3) البحث بالصورة نفسها: الحسابات والصفحات التي تحملها
  const rev = b.res.filter((r) => r.module === "image_reverse" && r.ok && r.data && typeof r.data === "object" && (((r.data as Obj).matches as Obj[]) ?? []).length);
  if (rev.length)
    add("search",
      `البحث بالصورة نفسها على الويب (${rev.length})`,
      rev
        .map((r) => {
          const d = r.data as Obj;
          const ins = (Array.isArray(d.insights) ? d.insights : []) as string[];
          return `<h3><span dir="ltr">${link(String(d.url), String(d.url).slice(0, 90))}</span></h3>
        ${ins.length ? `<ul>${ins.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}
        <table class="dt"><thead><tr><th>#</th><th>التطابق</th><th>الحساب أو الموقع</th><th>الصفحة</th><th>الكاتب والتاريخ</th><th>النص المجاور للصورة</th><th>بيانات تواصل في الصفحة</th></tr></thead><tbody>${((d.matches as Obj[]) ?? [])
            .slice(0, 25)
            .map((h, i) => {
              const p = (h.page ?? {}) as Obj;
              const ac = h.account as Obj | undefined;
              return `<tr><td>${i + 1}</td><td>${esc(String(h.similarity ?? ""))}%</td><td class="sm">${esc(ac ? `${ac.is_post ? "منشور " : ""}${ac.platform}: ${ac.handle}` : String(h.domain))}</td><td class="sm">${link(String(h.url), String(p.title || h.title || h.url).slice(0, 90))}</td><td class="sm">${esc(String(p.author ?? "—"))}<div class="mut">${esc(String(p.published ?? "").slice(0, 10))}</div></td><td class="sm" dir="auto">${esc(String(p.caption || p.alt || "—").slice(0, 260))}</td><td class="sm" dir="ltr">${esc([...((p.emails as string[]) ?? []), ...((p.phones as string[]) ?? [])].slice(0, 6).join(" · ") || "—")}</td></tr>`;
            })
            .join("")}</tbody></table>
        ${d.ocr_text ? `<p class="sm"><b>النص داخل الصورة:</b> <span dir="auto">${esc(String(d.ocr_text).slice(0, 700))}</span></p>` : ""}`;
        })
        .join(""),
    );

  // 8ب) البحث المتقدم في محركات البحث: المحركات + ما قُرئ من صفحات النتائج
  const ws = b.res.filter((r) => r.module === "web_search" && r.ok && r.data && typeof r.data === "object" && Array.isArray((r.data as Obj).results));
  if (ws.length) {
    add("search", 
      `البحث المتقدم في محركات البحث (${ws.length})`,
      ws
        .map((r) => {
          const d = r.data as Obj;
          const ent = byId.get(r.entityId);
          const stats = (Array.isArray(d.engine_stats) ? d.engine_stats : []) as Obj[];
          const rows = ((d.results as Obj[]) ?? []).filter((x) => x.relevant);
          const ins = (Array.isArray(d.insights) ? d.insights : []) as string[];
          return `<h3>${esc(ent ? `${typeL(ent.type)}: ` : "")}<span dir="ltr">${esc(ent?.value ?? "")}</span></h3>
        <p class="mut">الاستعلامات: <span dir="ltr">${esc(((d.queries as string[]) ?? []).join(" · "))}</span></p>
        ${stats.length ? `<p class="sm">${stats.map((x) => `${esc(x.label)}: <b>${esc(x.status === "ok" ? `${x.total} نتيجة` : x.status === "blocked" ? "محجوب" : x.status === "empty" ? "بلا نتائج" : "خطأ")}</b>`).join(" · ")}</p>` : ""}
        ${ins.length ? `<ul>${ins.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}
        ${
          rows.length
            ? `<table class="dt"><thead><tr><th>#</th><th>الصفحة</th><th>المحركات</th><th>التحقق</th><th>التاريخ</th><th>مقطع الذكر / المقتطف</th><th>مستخرج بجوار الذكر</th></tr></thead><tbody>${rows
                .map((x, i) => {
                  const pg = (x.page ?? {}) as Obj;
                  const ment = ((pg.mentions as string[]) ?? [])[0] ?? String(x.snippet ?? "");
                  const extra = [...((pg.emails_near as string[]) ?? []), ...((pg.phones_near as string[]) ?? []), ...(((pg.socials as Obj[]) ?? []).filter((so) => so.exact).map((so) => `${so.platform}: ${so.value}`))].join("، ");
                  return `<tr><td>${i + 1}</td><td>${link(String(x.url), String(x.title || x.url).slice(0, 90))}<div class="mut sm" dir="ltr">${esc(String(x.url).slice(0, 80))}</div></td><td class="sm">${esc(((x.found_by as string[]) ?? [x.engine]).join("+"))}</td><td class="sm">${x.verified_by === "page" ? "أُكّد بقراءة الصفحة" : "مطابق في المقتطف"}${pg.ok ? ` · قُرئت (${pg.term_count ?? 0}×)` : ""}</td><td class="sm">${esc(pg.published ? String(pg.published).slice(0, 10) : "—")}</td><td class="sm">${esc(ment.slice(0, 420))}</td><td class="sm" dir="ltr">${esc(extra || "—")}</td></tr>`;
                })
                .join("")}</tbody></table>`
            : `<p class="mut">${esc(String(d.empty_reason ?? d.web_empty_reason ?? "لا صفحات ويب مطابقة."))}</p>`
        }
        ${(() => {
          const xr = d.x_realtime as Obj | null | undefined;
          const xp = (xr && Array.isArray(xr.posts) ? xr.posts : []) as Obj[];
          if (!xr || !xp.length) return "";
          const pf = xr.profile as Obj | null;
          const inter = (Array.isArray(xr.interactions) ? xr.interactions : []) as Obj[];
          const relL: Record<string, string> = { by_target: "منشور الحساب", mentions_target: "يذكر الهدف", contains_term: "يذكر المصطلح" };
          return `<h4>منشورات X العامة (Yahoo Realtime) — ${xp.length}</h4>
          ${pf ? `<table class="kv"><tr><th>الحساب</th><td>${link(String(pf.url), `${esc(String(pf.name || ""))} @${esc(String(pf.screen_name))}`)}</td></tr><tr><th>المعرّف الرقمي</th><td dir="ltr">${esc(String(pf.user_id))}</td></tr><tr><th>منشورات مفهرسة</th><td>${esc(String(pf.posts_indexed))} (آخر نشاط ${esc(String(pf.last_at ?? "").slice(0, 10) || "—")})</td></tr><tr><th>تنبيه</th><td>تطابق المعرّف وحده لا يثبت أنه الشخص نفسه.</td></tr></table>` : ""}
          ${inter.length ? `<p class="sm">الحسابات المتفاعلة: ${inter.slice(0, 15).map((i) => `<span dir="ltr">@${esc(String(i.handle))}</span> (${esc(String(i.count))}× ${esc(((i.kinds as string[]) ?? []).join("/"))})`).join("، ")}</p>` : ""}
          <table class="dt"><thead><tr><th>#</th><th>التاريخ</th><th>النوع</th><th>الكاتب</th><th>النص</th><th>التفاعل</th><th>وسائط</th></tr></thead><tbody>${xp
            .slice(0, 60)
            .map((x, i) => `<tr><td>${i + 1}</td><td class="sm">${esc(String(x.at ?? "").slice(0, 16).replace("T", " "))}</td><td class="sm">${esc(relL[String(x.relation)] ?? "")}</td><td class="sm">${esc(String(x.name ?? ""))}<div dir="ltr">${link(String(x.url), `@${String(x.by)}`)}</div></td><td class="sm" dir="auto">${esc(String(x.text ?? "").slice(0, 500))}</td><td class="sm">♥${esc(String(x.likes ?? 0))} 🔁${esc(String(x.reposts ?? 0))} 💬${esc(String(x.replies ?? 0))}</td><td class="sm">${((x.media as string[]) ?? []).map((m, k) => link(m, `صورة ${k + 1}`)).join(" ")}</td></tr>`)
            .join("")}</tbody></table>`;
        })()}`;
        })
        .join(""),
    );
  }

  // 9) الوسائط
  add("media", 
    `معرض الوسائط (${mediaUrls.length})`,
    mediaUrls.length
      ? `<p class="mut">${
          mode === "pdf"
            ? pdfW
              ? `${mediaUrls.length} وسيط${mediaAll.length > mediaUrls.length ? ` (من أصل ${mediaAll.length})` : ""} — الصور مضمّنة داخل ملف PDF، ولكل صورة رابط مصدرها.`
              : "الصور مستبعدة بحسب التخصيص — تُذكر روابطها فقط."
            : `${embed.size} صورة مضمّنة داخل الملف نفسه (تبقى بعد انتهاء روابط المنصات)${mediaUrls.length > embed.size ? `، والباقي (${mediaUrls.length - embed.size}) بروابطها الأصلية` : ""}.`
        }</p>
      <div class="gallery">${mediaUrls
        .map((u, i) => {
          const e = mediaEnts.find((x) => x.value === u);
          return `<figure>${img(u, "gimg")}<figcaption>${i + 1}. ${e ? esc((e.label ?? "").slice(0, 70) || modL(e.sourceModule)) : "من المحتوى/الصور الشخصية"} · ${link(u, "المصدر")}</figcaption></figure>`;
        })
        .join("")}</div>`
      : "<p class=mut>لا وسائط.</p>",
  );

  // 10) الأرشيف + الأسماء المستعارة
  if (s?.archive.length)
    add("archive", 
      "ذاكرة الملفات الشخصية في أرشيف الويب",
      s.archive
        .map(
          (a) => `<h3 dir="ltr">${esc(a.platform)}:${esc(a.handle)} — ${a.snapshots} لقطة (${esc(a.first?.slice(0, 10) ?? "?")} → ${esc(a.last?.slice(0, 10) ?? "?")})</h3>
      <table class="kv"><tr><th>أسماء سابقة</th><td>${esc(a.names.join("، ") || "—")}</td></tr><tr><th>معرّفات سابقة</th><td>${esc(a.handles.join("، ") || "—")}</td></tr><tr><th>سِيَر سابقة</th><td>${a.bios.map((x) => prim(x)).join("<hr class=thin>") || "—"}</td></tr></table>
      ${a.timeline.length ? `<table class="dt"><thead><tr><th>التاريخ</th><th>الأرشيف</th><th>الاسم</th><th>المتابعون</th><th>يتابع</th><th>المنشورات</th><th>السيرة</th></tr></thead><tbody>${a.timeline.map((t) => `<tr><td>${esc(t.at?.slice(0, 10) ?? "")}</td><td>${esc(t.archive)}</td><td>${esc(t.name)}</td><td>${prim(t.followers)}</td><td>${prim(t.following)}</td><td>${prim(t.posts)}</td><td class="sm">${esc(t.bio.slice(0, 200))}</td></tr>`).join("")}</tbody></table>` : ""}`,
        )
        .join(""),
    );
  if (s?.aliases.length)
    add("aliases", 
      "الأسماء المستعارة والمعرّفات",
      `<table class="dt"><thead><tr><th>المعرّف</th><th>النوع</th><th>المنصة</th><th>الحالة</th><th>المصدر</th></tr></thead><tbody>${s.aliases.map((a) => `<tr><td dir="ltr">${esc(a.value)}</td><td>${esc(a.kind)}</td><td>${esc(a.platform ?? "—")}</td><td>${a.corroborated ? "مثبت" : "غير مثبت"}</td><td>${esc(a.source)}</td></tr>`).join("")}</tbody></table>`,
    );

  // 11) الروابط والنطاقات
  const webEnts = nonConn.filter((e) => ["url", "domain", "ip"].includes(e.type));
  if (webEnts.length)
    add("web", 
      `الروابط والنطاقات وعناوين IP (${webEnts.length})`,
      `<table class="dt"><thead><tr><th>#</th><th>النوع</th><th>القيمة</th><th>الثقة</th><th>المصدر</th></tr></thead><tbody>${webEnts.map((e, i) => `<tr><td>${i + 1}</td><td>${esc(typeL(e.type))}</td><td dir="ltr">${prim(e.value)}</td><td>${relOf(e)}%</td><td>${esc(modL(e.sourceModule))}</td></tr>`).join("")}</tbody></table>`,
    );

  // 12) الجودة والمراجعة
  add("quality", 
    "الجودة ومراجعة ما بعد التشغيل",
    `<table class="kv"><tr><th>الزمن الكلي</th><td>${esc(fmtDuration(pir.kpis.totalMs))}</td></tr><tr><th>نسبة التشغيلات المنتجة</th><td>${pir.kpis.moduleSuccessRate}%</td></tr><tr><th>الجودة</th><td>${esc(pir.kpis.quality.label)} (عالية ${pir.kpis.quality.high} · متوسطة ${pir.kpis.quality.medium} · ضعيفة ${pir.kpis.quality.low})</td></tr><tr><th>نسبة المثبت</th><td>${pir.kpis.confirmedRatio}% (حد ${T}%)</td></tr><tr><th>المستبعد</th><td>دون العتبة ${pir.excluded.below_threshold} · اقتراحات منصة ${pir.excluded.platform_suggestions} · أهملها المحلل ${pir.excluded.ignored_by_analyst} · سقف العمق ${pir.excluded.depth_limit}</td></tr></table>
    <h3>ما كان منتجاً</h3><ul>${pir.worked.map((x) => `<li>${esc(x.name)} — ${x.productive}/${x.runs} منتج · ${x.successRate}%</li>`).join("") || "<li>—</li>"}</ul>
    <h3>مصادر غير متاحة/محجوبة/فاشلة</h3><ul>${pir.failed.map((x) => `<li>${esc(x.name)} — ${esc(x.status)} · محجوب ${x.blocked} · غير متاح ${x.unavailable} · فاشل ${x.failed}</li>`).join("") || "<li>—</li>"}</ul>
    <h3>الدروس المستفادة</h3><ul>${pir.lessons.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>
    ${s?.limits.length ? `<h3>حدود وملاحظات منهجية</h3><ul>${s.limits.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>` : ""}`,
  );

  // ملحق أ: سجل كل الكيانات
  add("app_entities", 
    `ملحق (أ): سجل جميع الكيانات (${b.ents.length})`,
    `<table class="dt"><thead><tr><th>#</th><th>النوع</th><th>القيمة</th><th>الثقة</th><th>الإثبات</th><th>العمق</th><th>الحالة</th><th>المصدر</th><th>أُنشئ</th></tr></thead><tbody>${b.ents
      .map((e) => `<tr${e.ignored ? ' class="ign"' : ""}><td>${e.id}</td><td>${esc(typeL(e.type))}</td><td dir="ltr" class="sm">${prim(e.value)}</td><td>${relOf(e)}%</td><td>${D(e).origin === "friend" ? "صلة" : verified(e) ? "مثبت" : "غير مثبت"}</td><td>${e.depth}</td><td>${esc(e.ignored ? "مُهمل" : e.status)}</td><td class="sm">${esc(e.sourceModule)}</td><td class="sm">${esc(fmtTs(e.createdAt, { seconds: false }))}</td></tr>`)
      .join("")}</tbody></table>`,
  );

  // ملحق ب: نتائج الوحدات التفصيلية لكل كيان
  const resBy = new Map<number, typeof b.res>();
  for (const r of b.res) resBy.set(r.entityId, [...(resBy.get(r.entityId) ?? []), r]);
  const budget = { n: 0 };
  add("app_results", 
    `ملحق (ب): النتائج التفصيلية لكل وحدة (${b.res.length})`,
    [...resBy.entries()]
      .sort((a, c) => (byId.get(a[0])?.depth ?? 9) - (byId.get(c[0])?.depth ?? 9) || a[0] - c[0])
      .map(([eid, rs]) => {
        const e = byId.get(eid);
        return `<div class="ent"><h3>${esc(e ? typeL(e.type) : "كيان")}: <span dir="ltr">${esc(e?.value ?? String(eid))}</span> <span class="mut">#${eid}</span></h3>${rs
          .map(
            (r) => `<div class="res ${r.ok ? "" : "bad"}"><div class="rh">${r.ok ? "✓" : "✗"} <b>${esc(modL(r.module))}</b> <span class="mut">${esc(r.module)} · ${r.durationMs ?? 0}ms · ${esc(fmtTs(r.createdAt, { seconds: false }))}</span></div>
          ${r.error ? `<div class="err">${esc(r.error)}</div>` : ""}${r.data && Object.keys(r.data as Obj).length ? renderData(r.data, 0, budget) : ""}</div>`,
          )
          .join("")}</div>`;
      })
      .join("") || "<p class=mut>لا نتائج.</p>",
  );

  // ملحق ج: العلاقات
  add("app_edges", 
    `ملحق (ج): العلاقات بين الكيانات (${b.eds.length})`,
    `<table class="dt"><thead><tr><th>#</th><th>من</th><th>العلاقة</th><th>إلى</th><th>الوحدة</th></tr></thead><tbody>${b.eds
      .map((x, i) => `<tr><td>${i + 1}</td><td dir="ltr" class="sm">${esc(byId.get(x.source)?.value ?? x.source)}</td><td>${esc(x.relation)}</td><td dir="ltr" class="sm">${esc(byId.get(x.target)?.value ?? x.target)}</td><td class="sm">${esc(x.module)}</td></tr>`)
      .join("")}</tbody></table>`,
  );

  // ملحق (و): السير الزمني المفهرس — كل ما جرى مرتّباً بالزمن تصاعدياً، مفهرساً برقم/تاريخ/نوع
  {
    type TLEv = { at: number; day: string; time: string; kind: string; source: string; title: string; detail: string };
    const evs: TLEv[] = [];
    const dayOf = (d: Date) => d.toISOString().slice(0, 10);
    const push = (at: string | Date | null | undefined, kind: string, source: string, title: string, detail = "") => {
      const d = at ? new Date(at) : null;
      if (!d || Number.isNaN(d.getTime())) return;
      evs.push({ at: d.getTime(), day: dayOf(d), time: d.toISOString().slice(11, 19), kind, source, title, detail });
    };
    // 1) الدورة الحياتية للتحقيق — مع تفكيك أحداث الوحدات والتشعب إلى نوع/مصدر مقروءين
    const TL_KIND: Record<string, [string, string]> = {
      created: ["إنشاء التحقيق", "system"], started: ["بدء التشغيل", "system"], done: ["اكتمال التحقيق", "system"],
      paused: ["إيقاف مؤقت", "system"], resumed: ["استئناف", "system"], stopped: ["إيقاف نهائي", "system"],
      rerun: ["إعادة تشغيل", "system"], options: ["تعديل إعدادات", "system"], error: ["خطأ", "system"],
      retention: ["سياسة الحفظ", "system"], branch: ["تشعب/محورة", "pivot"],
      branch_skip: ["تشعب مؤجَّل", "pivot"],
    };
    for (const t of (b.inv.timeline ?? []) as { at: string; event: string; detail?: string }[]) {
      const m = /^(mod_ok|mod_err):(.+)$/.exec(t.event);
      if (m) push(t.at, m[1] === "mod_ok" ? "تنفيذ وحدة ✓" : "فشل وحدة ✕", m[2], m[2], t.detail ?? "");
      else {
        const [k, src] = TL_KIND[t.event] ?? [t.event, "system"];
        push(t.at, k, src, t.event, t.detail ?? "");
      }
    }
    // 2) اكتشاف الكيانات (تكوينها الزمني)
    for (const e of b.ents)
      push((e as { createdAt?: Date }).createdAt, "اكتشاف كيان", e.sourceModule ?? "—", `${e.type}: ${e.value}`, `عمق ${e.depth} · ثقة ${Math.round(Number((e.data as Obj)?.relevance ?? e.confidence ?? 0))}%${e.label ? ` · ${e.label}` : ""}`);
    // 3) تنفيذ الوحدات (لكل نتيجة: زمن + وحدة + كيان + حصيلة)
    const entById = new Map(b.ents.map((e) => [e.id, e]));
    for (const r of b.res as { entityId: number; module: string; ok: number; durationMs: number; createdAt?: Date; data?: Obj }[]) {
      const e = entById.get(r.entityId);
      const d = (r.data ?? {}) as Obj;
      const n = Array.isArray(d.candidates) ? (d.candidates as unknown[]).length : typeof d.found === "number" ? d.found : typeof d.count === "number" ? d.count : "";
      push(r.createdAt, r.ok ? "تنفيذ وحدة ✓" : "فشل وحدة ✕", r.module, `${e?.type ?? "?"}: ${e?.value ?? r.entityId}`, `${r.durationMs}ms${n !== "" ? ` · ${n} نتيجة` : ""}`);
    }
    // 4) الارتباطات (حواف جديدة = محاورات)
    for (const ed of b.eds) push((ed as { createdAt?: Date }).createdAt, "ارتباط/محورة", ed.module ?? "—", `${byId.get(ed.source)?.value ?? ed.source} → ${byId.get(ed.target)?.value ?? ed.target}`, String(ed.relation ?? ""));
    evs.sort((a, b) => a.at - b.at);
    // فهرسة يومية + جدول كامل
    const byDay = new Map<string, TLEv[]>();
    for (const ev of evs) (byDay.get(ev.day) ?? byDay.set(ev.day, []).get(ev.day)!).push(ev);
    const t0 = evs[0]?.at ?? 0;
    const idxDays = Array.from(byDay.keys());
    const dayIndexRows = idxDays
      .map((day, i) => {
        const list = byDay.get(day)!;
        const kinds = [...new Set(list.map((x) => x.kind))].join("، ");
        return `<tr><td>${i + 1}</td><td dir="ltr">${esc(day)}</td><td>${list.length}</td><td class="sm">${esc(kinds)}</td><td class="sm">${esc(list[0]?.title ?? "")}</td></tr>`;
      })
      .join("");
    const fullRows = evs
      .map((ev, i) => `<tr><td>${i + 1}</td><td dir="ltr" class="sm">${esc(ev.day)}<br>${esc(ev.time)}</td><td dir="ltr" class="sm">+${esc(fmtDuration(ev.at - t0))}</td><td class="sm">${esc(ev.kind)}</td><td class="sm mono">${esc(ev.source)}</td><td class="sm">${esc(ev.title)}</td><td class="sm">${esc(ev.detail.slice(0, 160))}</td></tr>`)
      .join("");
    add(
      "timeline_index",
      `السير الزمني المفهرس (${evs.length} حدثاً · ${idxDays.length} يوماً)`,
      `<div class="mut sm">كل نشاط مسجَّل في التحقيق — إنشاء الكيانات، تنفيذ الوحدات، الارتباطات، وأحداث الدورة — مرتَّب تصاعدياً بالزمن ومفهرس باليوم.</div>
      <h3>فهرس الأيام</h3>
      <table class="dt"><thead><tr><th>#</th><th>اليوم</th><th>الأحداث</th><th>الأنواع</th><th>أول حدث</th></tr></thead><tbody>${dayIndexRows || '<tr><td colspan="5">—</td></tr>'}</tbody></table>
      <h3>السير التفصيلي (بالترتيب الزمني)</h3>
      <table class="dt"><thead><tr><th>#</th><th>التاريخ/الساعة</th><th>منذ البداية</th><th>النوع</th><th>المصدر</th><th>الحدث</th><th>التفصيل</th></tr></thead><tbody>${fullRows || '<tr><td colspan="7">—</td></tr>'}</tbody></table>`,
    );
  }

  // ملحق د: الخط الزمني والسجل الكامل
  const tl = (b.inv.timeline ?? []) as { at: string; event: string; detail?: string }[];
  add("app_log", 
    `ملحق (د): الخط الزمني وسجل التشغيل الكامل (${b.lg.length})`,
    `<h3>الخط الزمني</h3><ul>${tl.map((t) => `<li>${esc(fmtTs(t.at))} — ${esc(t.event)}${t.detail ? `: ${esc(t.detail)}` : ""}</li>`).join("") || "<li>—</li>"}</ul>
    <h3>السجل</h3><div class="log">${b.lg
      .slice(-(spec.logLines || 100000))
      .map((l) => `<div class="${esc(l.level)}"><span>${esc(fmtTs(l.createdAt))}</span> [${esc(l.level)}]${l.unit ? ` {${esc(l.unit)}}` : ""} ${esc(l.message)}</div>`)
      .join("")}</div>`,
  );

  /* ---------- إعادة ترتيب الأقسام وفق نمط التقرير المختار (v5.0) ---------- */
  const modePriority: Partial<Record<ReportSpec["reportMode"], ReportSectionId[]>> = {
    chronological: ["chronology", "summary", "notes", "discourse", "verified", "accounts", "email_breach", "media", "archive"],
    biographical: ["biography", "notes", "verified", "accounts", "bios", "email_breach", "discourse", "chronology", "connections", "media"],
    discourse: ["discourse", "summary", "notes", "content", "verified", "bios", "accounts"],
    executive: ["summary", "biography", "notes", "verified", "accounts", "email_breach", "discourse", "media"],
  };
  const prio = modePriority[spec.reportMode];
  if (prio) {
    sections.sort((a, b2) => {
      const ia = prio.indexOf(a.key);
      const ib = prio.indexOf(b2.key);
      if (ia >= 0 && ib >= 0) return ia - ib;
      if (ia >= 0) return -1;
      if (ib >= 0) return 1;
      return 0;
    });
    sections.forEach((secItem, idx) => {
      secItem.id = `s${idx + 1}`;
    });
  }
  const modeMeta = REPORT_MODES.find((m) => m.id === spec.reportMode) ?? REPORT_MODES[0];

  /* ---------- التجميع ---------- */
  const logoTeam = `<img src="${ABUNAWAF_LOGO_DATA_URI}" alt="${TEAM_NAME}">`;
  const logoTool = NEXUS_LOGO_SVG.replace("<svg ", '<svg class="nx" ').replace(/id="nxg"/g, 'id="nxg1"').replace(/url\(#nxg\)/g, "url(#nxg1)");
  const logoToolSm = NEXUS_LOGO_SVG.replace("<svg ", '<svg class="nxs" ').replace(/id="nxg"/g, 'id="nxg2"').replace(/url\(#nxg\)/g, "url(#nxg2)");
  const statusTxt = w.status === "final" ? "نهائي" : `غير مكتمل (${w.completion_pct}%)`;
  const cover = `<section class="cover">
    <div class="brandrow"><div class="team">${logoTeam}<div><div class="tn">${TEAM_NAME}</div><div class="td">${TEAM_DEPT}</div><div class="ts" dir="ltr">${TEAM_SITE}</div></div></div>
    <div class="tool">${logoTool}<div><div class="tn" dir="ltr">${TOOL_NAME}</div><div class="td">${TOOL_TAGLINE}</div></div></div></div>
    <div class="ctitle">${spec.classification ? `<div class="cls">${esc(spec.classification)}</div>` : ""}<h1>${esc(spec.title || "تقرير استخباراتي من المصادر المفتوحة")}</h1><div class="sub">${esc(modeMeta.icon)} ${esc(modeMeta.label)} — تحقيق رقم ${id}</div></div>
    <table class="meta">
      <tr><th>الرقم المرجعي</th><td dir="ltr">${ref}</td></tr>
      <tr><th>نمط هيكلة التقرير</th><td><b>${esc(modeMeta.icon)} ${esc(modeMeta.label)}</b> — <span class="mut">${esc(modeMeta.desc)}</span></td></tr>
      <tr><th>الأهداف</th><td dir="ltr">${seeds.map((e) => esc(e.value)).join("<br>") || esc(b.inv.seed)}</td></tr>
      ${spec.recipient ? `<tr><th>مقدَّم إلى</th><td>${esc(spec.recipient)}</td></tr>` : ""}
      <tr><th>مقدَّم من</th><td>${TEAM_NAME} — ${TEAM_DEPT} — <span dir="ltr">${TEAM_SITE}</span></td></tr>
      <tr><th>أداة التحقيق</th><td><span dir="ltr">${TOOL_NAME}</span></td></tr>
      <tr><th>تاريخ الإصدار</th><td>${esc(fmtTs(now))} <span class="mut" dir="ltr">(${esc(now.toISOString())})</span></td></tr>
      <tr><th>حالة التحقيق</th><td>${statusTxt}</td></tr>
      <tr><th>حد الإثبات</th><td>${T}%</td></tr>
      <tr><th>المحلل / المالك</th><td>${esc(spec.analyst || b.inv.owner)}</td></tr>
    </table>
    <div class="disc">هذا التقرير مبني حصراً على معلومات متاحة علناً، ويُقدَّم لأغراض التحقيق المشروع. درجات الثقة تقديرية آلية؛ ويجب التحقق المستقل قبل أي إجراء.</div>
  </section>`;
  const tocOf = (pages?: number[]) =>
    `<section class="toc"><h2>فهرس المحتويات</h2><ol class="${pages ? "pg" : ""}">${sections.map((x, i) => `<li><a href="#${x.id}">${esc(x.title)}</a>${pages ? `<span class="dots"></span><b>${pages[i] ?? ""}</b>` : ""}</li>`).join("")}</ol></section>`;
  const toc = tocOf();
  const secHtml = sections.map((x, i) => `<section class="sec" id="${x.id}"><h2><span class="num">${i + 1}</span>${esc(x.title)}</h2>${x.html}</section>`);
  const body = secHtml.join("");
  const sign = `<section class="sec sign"><h2>الاعتماد</h2><table class="meta"><tr><th>أُعدّ بواسطة</th><td>منصة ${TOOL_NAME} (آلياً) لصالح ${TEAM_NAME} — ${TEAM_DEPT}</td></tr><tr><th>المحلل</th><td class="line">${esc(spec.analyst)}</td></tr><tr><th>المراجع</th><td class="line">${esc(spec.reviewer)}</td></tr><tr><th>التوقيع والتاريخ</th><td class="line"></td></tr></table>
    <div class="end">— نهاية التقرير — ${ref} —</div></section>`;
  const runHead = `<div class="rh1">${logoTeam.replace("<img ", '<img class="sm" ')}<span>${TEAM_NAME} · ${TEAM_DEPT} · <span dir="ltr">${TEAM_SITE}</span></span><span class="cl">${esc(spec.classification)}</span><span class="tl" dir="ltr">${TOOL_NAME}</span>${logoToolSm}</div>`;
  const runFoot = `<div class="rf1"><span dir="ltr">${ref}</span><span>تحقيق #${id} · ${statusTxt}</span><span>صدر ${esc(fmtTs(now, { seconds: false }))}</span><span dir="ltr">${TEAM_SITE}</span></div>`;

  const html = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${ref} — تقرير ${TOOL_NAME} — ${TEAM_NAME}</title>
<style>
@page{size:${spec.paper}${spec.landscape ? " landscape" : ""};margin:12mm 11mm 12mm}
@page{@bottom-center{content:"صفحة " counter(page) " من " counter(pages);font:9px ${mode === "pdf" ? '"Noto Sans Arabic"' : "Tahoma"};color:#64748b}}
*{box-sizing:border-box}
body{font-family:${mode === "pdf" ? '"Noto Sans Arabic","Noto Sans","Noto Sans Symbols 2","Noto Emoji",sans-serif' : '"Noto Naskh Arabic","Segoe UI",Tahoma,Arial,sans-serif'};color:#0f172a;margin:0;background:#e2e8f0;line-height:1.65;font-size:12.5px}
.wrap{max-width:1000px;margin:0 auto;background:#fff;box-shadow:0 0 18px rgba(0,0,0,.15)}
table.page{width:100%;max-width:100%;table-layout:fixed;border-collapse:collapse}table.page>thead td,table.page>tfoot td{padding:0}table.page>tbody>tr>td{width:100%;max-width:100%;overflow-wrap:anywhere}
.rh1{display:flex;align-items:center;gap:8px;border-bottom:2px solid #0e7490;padding:6px 14px;font-size:10px;color:#334155}
.rh1 img.sm{height:26px}.rh1 .cl{margin-inline-start:auto;color:#b91c1c;font-weight:bold}.rh1 .tl{font-weight:900;color:#0e7490;letter-spacing:.5px}.nxs{height:24px;width:24px}
.rf1{display:flex;justify-content:space-between;gap:8px;border-top:1px solid #cbd5e1;padding:5px 14px;font-size:9.5px;color:#64748b}
.content{padding:6px 22px 14px;max-width:100%;overflow-wrap:anywhere}
.cover{min-height:255mm;display:flex;flex-direction:column;gap:16px;padding:14px 0;page-break-after:always}
.brandrow{display:flex;justify-content:space-between;align-items:center;gap:12px;border-bottom:3px double #0e7490;padding-bottom:12px}
.team,.tool{display:flex;align-items:center;gap:10px}.team img{height:96px}.nx{height:84px;width:84px}
.tn{font-size:20px;font-weight:900;color:#0b3b5c}.td{font-size:12px;color:#0e7490;font-weight:bold}.ts{font-size:12px;color:#334155;font-family:monospace}
.ctitle{text-align:center;margin:28px 0 10px}.ctitle h1{font-size:30px;margin:8px 0;color:#0b3b5c}.ctitle .sub{font-size:15px;color:#475569}
.cls{display:inline-block;border:2px solid #b91c1c;color:#b91c1c;padding:2px 14px;font-weight:900;letter-spacing:1px;border-radius:4px}
table.meta{width:100%;border-collapse:collapse;font-size:13px}table.meta th{width:28%;background:#f1f5f9;text-align:right;padding:7px 10px;border:1px solid #cbd5e1;color:#0b3b5c}table.meta td{padding:7px 10px;border:1px solid #cbd5e1}
td.line{height:34px}
.disc{margin-top:auto;font-size:11px;color:#475569;border-top:1px solid #cbd5e1;padding-top:8px}
.toc{page-break-after:always}.toc ol{columns:2;font-size:13px}.toc a{color:#0b3b5c;text-decoration:none}
h2{font-size:18px;color:#0b3b5c;border-bottom:2px solid #0e7490;padding-bottom:4px;margin:18px 0 10px;page-break-after:avoid}
h2 .num{display:inline-block;min-width:28px;height:28px;line-height:28px;text-align:center;background:#0e7490;color:#fff;border-radius:6px;margin-inline-end:8px;font-size:14px}
h3{font-size:14px;color:#0e7490;margin:14px 0 6px;page-break-after:avoid}
.sec{page-break-before:always}.sec:first-of-type{page-break-before:auto}
.kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:10px 0}.kpi{border:1px solid #cbd5e1;border-radius:8px;padding:8px;text-align:center;background:#f8fafc}.kpi b{display:block;font-size:20px;color:#0e7490}.kpi span{font-size:11px;color:#475569}
.note{background:#ecfeff;border-inline-start:4px solid #0e7490;padding:6px 10px;margin:8px 0}
table.dt{width:100%;max-width:100%;table-layout:auto;border-collapse:collapse;font-size:11px;margin:6px 0;page-break-inside:auto}table.dt th{background:#0b3b5c;color:#fff;padding:4px 5px;text-align:right;font-weight:bold;word-break:break-word}table.dt td{border:1px solid #e2e8f0;padding:3px 5px;vertical-align:top;word-break:break-word;overflow-wrap:anywhere;white-space:normal}table.dt tr:nth-child(even) td{background:#f8fafc}table.dt thead{display:table-header-group}table.dt tr{page-break-inside:avoid}table.dt.widevals th{white-space:normal;max-width:120px}table.dt.widevals td{font-size:10px}table.dt.many{table-layout:fixed;font-size:9.5px}table.dt.many th{font-size:8.5px;padding:3px 3px}table.dt.many td{padding:2px 3px;word-break:break-all}.brl{word-break:break-all;overflow-wrap:anywhere}table.kv td,table.dt td{overflow-wrap:anywhere}
.blocks{display:flex;flex-direction:column;gap:6px;margin:4px 0}.blk{border:1px solid #e2e8f0;border-radius:6px;overflow:hidden}.blabel{background:#f1f5f9;color:#0b3b5c;font-weight:bold;padding:2px 8px;font-size:10.5px;border-bottom:1px solid #e2e8f0}.bval{padding:3px 8px}
.recs{display:flex;flex-direction:column;gap:5px;margin:4px 0}.rec{position:relative;border:1px solid #e2e8f0;border-radius:6px;padding:4px 6px;padding-inline-start:26px;page-break-inside:avoid;background:#fff}.rec .recno{position:absolute;inset-inline-start:6px;top:5px;font-size:9px;color:#94a3b8;font-weight:bold}.rec table.kv{margin:0}.mini .k{color:#0b3b5c;font-weight:bold;font-size:10px}.mini>div{padding:1px 0;border-bottom:1px dotted #e2e8f0}.mini>div:last-child{border-bottom:0}
table:not(.dt):not(.kv):not(.meta):not(.page){width:100%;max-width:100%;border-collapse:collapse;font-size:11px;margin:6px 0}table:not(.dt):not(.kv):not(.meta):not(.page) th{background:#0b3b5c;color:#fff;padding:4px 5px;text-align:right}table:not(.dt):not(.kv):not(.meta):not(.page) td{border:1px solid #e2e8f0;padding:3px 5px;vertical-align:top;word-break:break-word;overflow-wrap:anywhere}table:not(.dt):not(.kv):not(.meta):not(.page) thead{display:table-header-group}
table.kv{width:100%;max-width:100%;table-layout:auto;border-collapse:collapse;font-size:11.5px;margin:4px 0}table.kv>tbody>tr>th,table.kv>tr>th{width:22%;background:#f1f5f9;text-align:right;padding:3px 6px;border:1px solid #e2e8f0;vertical-align:top;font-weight:bold;color:#0b3b5c}table.kv td{padding:3px 6px;border:1px solid #e2e8f0;word-break:break-word}
.k{font-family:monospace;font-size:9.5px;color:#94a3b8;font-weight:normal}
.mut{color:#64748b}.sm{font-size:10px}code{background:#f1f5f9;padding:0 4px;border-radius:3px;direction:ltr;unicode-bidi:embed;font-size:10.5px}
.cards{display:grid;grid-template-columns:1fr 1fr;gap:8px}.card{border:1px solid #cbd5e1;border-radius:8px;padding:8px;page-break-inside:avoid}.card.ok{border-top:4px solid #059669}.card.warn{border-top:4px solid #d97706}
.ch{display:flex;gap:8px;align-items:center;margin-bottom:4px}.avatar{width:54px;height:54px;border-radius:50%;object-fit:cover;border:1px solid #cbd5e1}
.badge{display:inline-block;padding:0 6px;border-radius:4px;font-size:10px;font-weight:bold}.badge.ok{background:#d1fae5;color:#065f46}.badge.warn{background:#fef3c7;color:#92400e}
.feed{display:flex;flex-direction:column;gap:6px}.post{display:flex;gap:8px;border:1px solid #e2e8f0;border-radius:6px;padding:6px;page-break-inside:avoid}.thumb{width:110px;height:110px;object-fit:cover;border-radius:4px;flex-shrink:0;border:1px solid #e2e8f0}.pb{min-width:0;flex:1}.meta{display:flex;flex-wrap:wrap;gap:8px;font-size:10px;color:#64748b}.tx{white-space:normal;word-break:break-word}
.gallery{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}figure{margin:0;border:1px solid #e2e8f0;border-radius:6px;padding:4px;page-break-inside:avoid;text-align:center}.gimg{width:100%;max-height:260px;object-fit:contain;background:#f8fafc}figcaption{font-size:9.5px;color:#475569;word-break:break-all}
.gallery.g4{grid-template-columns:repeat(4,1fr)}.gallery.g4 .gimg{max-height:150px}
.ent{margin-bottom:10px}.res{border:1px solid #e2e8f0;border-radius:6px;padding:6px;margin:4px 0}.res.bad{border-color:#fecaca;background:#fff7f7}.rh{font-size:11.5px;margin-bottom:3px}.err{color:#b91c1c;font-size:11px}
hr.thin{border:0;border-top:1px dashed #cbd5e1;margin:3px 0}
.log{font-family:monospace;font-size:9.5px;direction:ltr;text-align:left;white-space:pre-wrap;word-break:break-word}.log .warn{color:#b45309}.log .error{color:#b91c1c}.log span{color:#64748b}
tr.ign td{opacity:.5;text-decoration:line-through}
.anote{background:#f8fafc;border-inline-start:4px solid #0b3b5c;padding:8px 12px;margin:6px 0;white-space:normal}
.ms-auto{margin-inline-start:auto}
.bio-chapters{display:flex;flex-direction:column;gap:10px;margin-top:8px}
.bio-ch{border:1px solid #cbd5e1;border-inline-start:4px solid #0e7490;border-radius:8px;padding:10px 14px;background:#f8fafc;page-break-inside:avoid}
.bio-ch h3{margin-top:0;color:#0b3b5c}.bio-sum{margin:4px 0 8px;color:#1e293b;font-weight:500}
.chrono-wrap{display:flex;flex-direction:column;gap:12px;margin-top:8px}
.chrono-era{border-inline-start:3px solid #0e7490;padding-inline-start:12px}
.era-hd{font-size:13px;font-weight:bold;color:#0b3b5c;background:#ecfeff;padding:4px 10px;border-radius:6px;margin-bottom:8px;display:inline-block}
.chrono-list{display:flex;flex-direction:column;gap:8px}
.chrono-item{border:1px solid #cbd5e1;border-radius:8px;padding:8px 10px;background:#fff;page-break-inside:avoid}
.chrono-item.c-ok{border-inline-start:4px solid #059669}.chrono-item.c-bad{border-inline-start:4px solid #dc2626;background:#fffafa}.chrono-item.c-reply{border-inline-start:4px solid #7c3aed}.chrono-item.c-tech{border-inline-start:4px solid #0284c7}.chrono-item.c-warn{border-inline-start:4px solid #d97706}
.chrono-head,.utt-hd{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:10.5px;border-bottom:1px solid #f1f5f9;padding-bottom:4px;margin-bottom:5px}
.chrono-dt{font-family:monospace;font-weight:bold;color:#0b3b5c;background:#f1f5f9;padding:1px 6px;border-radius:4px}
.chrono-title{font-weight:bold;color:#0f172a;margin-bottom:4px;font-size:12px}
.chrono-body,.utt-text{background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:6px 9px;white-space:normal;word-break:break-word;line-height:1.7;font-size:11.5px;margin:4px 0}
.disc-ctx{background:#f5f3ff;border-inline-start:3px solid #7c3aed;padding:4px 8px;border-radius:4px;font-size:10.5px;margin:4px 0}
.cbadge{display:inline-block;padding:1px 7px;border-radius:4px;font-size:9.5px;font-weight:bold}
.cbadge.ok{background:#d1fae5;color:#065f46}.cbadge.bad{background:#fee2e2;color:#991b1b}.cbadge.warn{background:#fef3c7;color:#92400e}.cbadge.reply{background:#ede9fe;color:#5b21b6}.cbadge.tech{background:#e0f2fe;color:#075985}.cbadge.post{background:#f1f5f9;color:#334155}
.utt-list{display:flex;flex-direction:column;gap:9px;margin-top:8px}
.utt-card{border:1px solid #cbd5e1;border-radius:8px;padding:8px 10px;background:#fff;page-break-inside:avoid}
.utt-no{font-family:monospace;font-weight:bold;color:#0e7490}
.utt-meta th{width:18%}
.parent-quote{margin-top:3px;padding:4px 8px;background:#f1f5f9;border-inline-start:3px solid #94a3b8;color:#475569;font-size:10.5px;border-radius:4px}
.clue-row{display:flex;flex-wrap:wrap;gap:4px;margin-top:5px}
.clue-pill{display:inline-block;padding:1px 7px;border-radius:999px;font-size:9.5px;background:#f1f5f9;border:1px solid #cbd5e1;color:#1e293b}
.clue-pill.addr{background:#ecfdf5;border-color:#6ee7b7;color:#065f46;font-weight:bold}
.clue-pill.num{background:#eff6ff;border-color:#93c5fd;color:#1e40af;font-weight:bold}
.clue-pill.ok{background:#fefce8;border-color:#fde047;color:#854d0e}
${mode === "pdf" ? `body{background:#fff}.wrap{box-shadow:none;max-width:none}.content{padding:4px 2px}a{color:#0e4f73;text-decoration:none}.cover{min-height:${spec.paper === "A3" ? "330mm" : "226mm"};page-break-after:auto}.toc{page-break-after:auto}${spec.landscape ? ".cover{min-height:0;gap:6px;padding:4px 0}.ctitle{margin:6px 0}.ctitle h1{font-size:22px;margin:4px 0}table.meta{font-size:11px}table.meta th,table.meta td{padding:2px 8px}.team img{height:60px}.nx{height:52px;width:52px}.brandrow{padding-bottom:6px}.disc{margin-top:6px}" : ""}` : ""}
.toc ol.pg{columns:1}.toc ol.pg li{display:flex;align-items:baseline;gap:6px;padding:2px 0}.toc ol.pg .dots{flex:1;border-bottom:1px dotted #94a3b8}
.end{text-align:center;margin-top:24px;color:#475569;font-weight:bold}
.toolbar{position:sticky;top:0;z-index:5;background:#0b3b5c;color:#fff;padding:8px 14px;display:flex;gap:10px;align-items:center;font-size:12px}.toolbar button{background:#22d3ee;border:0;border-radius:6px;padding:5px 12px;font-weight:bold;cursor:pointer}
.stamp{position:fixed;top:45%;left:12%;font-size:96px;color:rgba(217,119,6,.07);transform:rotate(-25deg);pointer-events:none;font-weight:900;z-index:0}
@media print{body{background:#fff}.wrap{box-shadow:none;max-width:none}.toolbar{display:none}a{color:#0f172a;text-decoration:none}.content{padding:4px 2px}}
</style></head><body>
${mode === "pdf" ? "" : `<div class="toolbar"><button id="nxPrint" onclick="print()">🖨 طباعة / حفظ PDF</button>${mode === "linked" ? '<button id="nxSave">⬇ حفظ نسخة مستقلة (الصور مضمّنة)</button>' : ""}<b id="nxSt"></b><span>${ref} · ${sections.length} قسماً · ${b.ents.length} كيان · ${b.res.length} نتيجة · ${mediaUrls.length} وسيط</span></div>`}
${mode === "linked" ? `<script>${toolbarScript(`nexus-${id}-official-report.html`)}</script>` : ""}
${w.status === "partial" ? '<div class="stamp">غير مكتمل</div>' : ""}
<div class="wrap"><table class="page"><thead><tr><td>${runHead}</td></tr></thead><tfoot><tr><td>${runFoot}</td></tr></tfoot><tbody><tr><td><div class="content">
${on("cover") ? cover : ""}${on("toc") && sections.length > 1 ? toc : ""}${body}${on("sign") ? sign : ""}
</div></td></tr></tbody></table></div></body></html>`;
  const OPEN_MARK = '<div class="content">\n';
  const cut = html.indexOf(OPEN_MARK) + OPEN_MARK.length;
  const parts: ReportParts = {
    open: html.slice(0, cut),
    close: "\n</div></td></tr></tbody></table></div></body></html>",
    cover: on("cover") ? cover : "",
    toc: (pages) => (on("toc") && sections.length > 1 ? tocOf(pages) : ""),
    sections: sections.map((x, i) => ({ title: `${i + 1}. ${x.title}`, html: secHtml[i] })),
    sign: on("sign") ? sign : "",
  };
  // وضع PDF: الصور المستخدمة فعلاً في الأقسام المختارة فقط (بالترتيب)
  const media: string[] = [];
  if (mode === "pdf") {
    const byIdx = [...pdfIdx.entries()].sort((x, y) => x[1] - y[1]).map(([u]) => u);
    const used = new Set([...html.matchAll(/nx-media\.invalid\/m\/(\d+)/g)].map((m) => Number(m[1])));
    for (const i of used) media[i] = byIdx[i];
  }
  return { html, media, ref, sections: sections.length, parts };
}

/**
 * أدوات التقرير في المتصفح:
 * - الطباعة/PDF تنتظر اكتمال تحميل كل الصور ثم تفتح نافذة الطباعة (?print=1 تلقائياً).
 * - «حفظ نسخة مستقلة» يضمّن كل صورة base64 داخل المتصفح (من الذاكرة المؤقتة للصفحة) ثم ينزّل ملف HTML واحداً
 *   يعمل دون اتصال — لا يمرّ ملف ضخم عبر الخادم إطلاقاً (?autodownload=1 تلقائياً).
 */
function toolbarScript(filename: string): string {
  return `window.nxErr=function(i){var p=i.getAttribute('data-p');if(p&&i.getAttribute('src')!==p&&!i._t){i._t=1;i.src=p;}else{i.style.display='none';i.setAttribute('data-x','1');}};
(function(){
var st=document.getElementById('nxSt');
function imgs(){return Array.prototype.slice.call(document.querySelectorAll('img[data-m]'));}
function waitImgs(ms){return new Promise(function(res){var t0=Date.now();(function tick(){var a=imgs(),d=a.filter(function(i){return i.complete;}).length;st.textContent=' تحميل الصور '+d+'/'+a.length+' ';if(d>=a.length||Date.now()-t0>ms){st.textContent='';res();}else setTimeout(tick,400);})();});}
var memo={};
function toData(i){var u=i.getAttribute('data-p')||i.src;if(!memo[u])memo[u]=fetch(u,{credentials:'same-origin'}).then(function(r){if(!r.ok)throw 0;return r.blob();}).then(function(b){if(!/^image\\//.test(b.type))throw 0;return new Promise(function(ok,ko){var f=new FileReader();f.onload=function(){ok(f.result);};f.onerror=ko;f.readAsDataURL(b);});}).catch(function(){return null;});return memo[u].then(function(d){if(d){i.src=d;i.style.display='';}});}
var busy=false;
function save(){if(busy)return;busy=true;var a=imgs(),n=0,tot=a.length;
var arc=a.filter(function(i){return i.getAttribute('src')===i.getAttribute('data-o');}),own=a.filter(function(i){return arc.indexOf(i)<0;});
function run(q,c){function w(){var i=q.shift();if(!i)return Promise.resolve();var p=/^data:/.test(i.getAttribute('src')||'')?Promise.resolve():toData(i);return p.then(function(){n++;st.textContent=' تضمين الصور '+Math.min(n,tot)+'/'+tot+' ';return w();});}var ws=[];for(var k=0;k<c;k++)ws.push(w());return Promise.all(ws);}
function left(){return a.filter(function(i){return !/^data:/.test(i.getAttribute('src')||'');});}
// صور الذاكرة بالتوازي، وصور الأرشيف بتمهّل (حدّ معدّل archive.org)، ثم تمريرة إعادة لما تعذّر
var ws=[run(own.slice(),6),run(arc.slice(),2)];
return Promise.all(ws).then(function(){var r=left();if(!r.length)return;memo={};n=tot-r.length;st.textContent=' إعادة محاولة '+r.length+' صورة… ';return new Promise(function(ok){setTimeout(ok,6000);}).then(function(){return run(r,2);});}).then(function(){var doc=document.documentElement.cloneNode(true);
Array.prototype.forEach.call(doc.querySelectorAll('.toolbar,script'),function(e){e.parentNode.removeChild(e);});
Array.prototype.forEach.call(doc.querySelectorAll('img[data-m]'),function(e){if(!/^data:/.test(e.getAttribute('src')||'')){e.setAttribute('src',e.getAttribute('data-o')||'');e.setAttribute('referrerpolicy','no-referrer');e.setAttribute('onerror',"this.style.display='none'");}else e.removeAttribute('onerror');['data-m','data-p','data-x'].forEach(function(k){e.removeAttribute(k);});});
var blob=new Blob(['<!doctype html>\\n'+doc.outerHTML],{type:'text/html;charset=utf-8'});var l=document.createElement('a');l.href=URL.createObjectURL(blob);l.download=${JSON.stringify(filename)};document.body.appendChild(l);l.click();setTimeout(function(){URL.revokeObjectURL(l.href);},120000);var miss=left().length;st.textContent=' ✓ حُفظت النسخة المستقلة ('+Math.round(blob.size/1048576*10)/10+'MB'+(miss?' · '+miss+' صورة بقيت برابطها الأصلي':'')+') ';busy=false;});}
var pb=document.getElementById('nxPrint');pb.onclick=function(){waitImgs(120000).then(function(){window.print();});};
var sb=document.getElementById('nxSave');if(sb)sb.onclick=save;
var p=new URLSearchParams(location.search);
if(p.get('print')==='1')window.addEventListener('load',function(){waitImgs(120000).then(function(){window.print();});});
if(p.get('autodownload')==='1'||p.get('download')==='1')window.addEventListener('load',save);
})();`;
}

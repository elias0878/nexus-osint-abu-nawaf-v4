/**
 * قارئ المحتوى الاحترافي (الجولة 6):
 *  - web_content: يقرأ صفحة/موقع/ملف شخصي حيّ ويستخرج المنشورات والوسائط والمستندات (مع بياناتها الوصفية)
 *    والخلاصات (RSS/Atom/JSON Feed) والمتتبعات والإحداثيات — مع بديل القارئ r.jina.ai (JSON) للصفحات المحجوبة/الجافاسكربتية.
 *    (الكتالوج: trafilatura/newspaper في المنطق، Unfurl، metagoofil/exiftool للمستندات، changedetection للفروقات)
 *  - archive_content: يقرأ محتوى لقطات الأرشيف نفسها (وليس قائمة الروابط فقط) من Wayback (id_) و arquivo.pt
 *    ويُظهر المنشورات المؤرشفة (حتى منشورات إنستغرام القديمة عبر _sharedData) وتاريخ الملف الشخصي والفروقات بين اللقطات،
 *    مع فهرس ghostarchive. (الكتالوج: waybackpack / waybackpy / waymore / ArchiveBox)
 */
import {
  extractContent,
  parseFeed,
  countText,
  documentMeta,
  isDocumentUrl,
  textDiff,
  type ContentInfo,
  type PostItem,
  type DocMeta,
  type PlatformProfile,
} from "./extract";
import { decodeEntities } from "@/lib/format";
import {
  profileUrlFor,
  textCandidates,
  mineTextCandidates,
  dedupeCandidates,
  activityProfile,
  isDirectlyLinked,
  isSiteBrand,
  urlToCandidate,
} from "./helpers";
import { archiveHttp } from "./modules-web";
import {
  fail,
  ok,
  type Candidate,
  type ModuleCtx,
  type ModuleDef,
} from "./types";
import {
  http,
  LOGIN_WALL_RE,
  pool,
  hostOf,
  looksLikeRealName,
  isGenericName,
  UA,
  sleep,
  waybackSnapshot,
  extractEmails,
  extractPhones,
} from "./util";
import { mineTextEntities } from "@/lib/detect";

const SOCIAL_TYPES = [
  "instagram_account",
  "tiktok_account",
  "x_account",
  "facebook_account",
  "youtube_channel",
  "telegram_account",
  "github_account",
  "bluesky_account",
  "mastodon_account",
  "account",
];

const BROWSER_HEADERS: Record<string, string> = {
  "user-agent": UA,
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "accept-language": "ar,en;q=0.8",
};

function targetUrl(type: string, value: string): string | null {
  if (type === "domain")
    return `https://${value.replace(/^https?:\/\//, "").replace(/\/.*$/, "")}/`;
  if (type === "url")
    return /^https?:/i.test(value) ? value : `https://${value}`;
  if (type === "telegram_account")
    return `https://t.me/s/${value.replace(/^@/, "")}`;
  return profileUrlFor(type, value);
}

/** صفحة تسجيل دخول/تحقق بدلاً من المحتوى؟ */
function isWall(finalUrl: string, html: string): boolean {
  if (/\/(accounts\/login|login|signin|checkpoint|challenge)\b/i.test(finalUrl))
    return true;
  const head = html.slice(0, 4000);
  return (
    /<title>[^<]*(Just a moment|Attention Required|Log in|Sign in|تسجيل الدخول)[^<]*<\/title>/i.test(
      head,
    ) || /cf-browser-verification|challenge-platform/i.test(head)
  );
}

/** بديل القارئ r.jina.ai بصيغة JSON (يعرض الجافاسكربت ويعيد النص والصور) — يرفض صفحات الدخول */
async function jinaJson(
  url: string,
  signal: AbortSignal,
): Promise<{
  title: string;
  description: string;
  content: string;
  images: string[];
  published: string | null;
  finalUrl: string;
} | null> {
  try {
    const r = await http(`https://r.jina.ai/${url}`, {
      timeout: 25000,
      signal,
      trusted: true,
      maxBytes: 2_000_000,
      headers: {
        accept: "application/json",
        "x-with-images-summary": "true",
        "x-return-format": "markdown",
      },
    });
    if (!r.ok) return null;
    const j = JSON.parse(r.text) as {
      data?: {
        title?: string;
        description?: string;
        content?: string;
        images?: Record<string, string>;
        publishedTime?: string;
        url?: string;
        finalUrl?: string;
      };
    };
    const d = j.data;
    if (!d?.content) return null;
    const fin = d.finalUrl || d.url || url;
    if (
      /\/(accounts\/login|login|signin)\b/i.test(fin) ||
      LOGIN_WALL_RE.test(d.content.slice(0, 1500))
    )
      return null;
    return {
      title: d.title ?? "",
      description: d.description ?? "",
      content: d.content.slice(0, 60000),
      images: Object.values(d.images ?? {})
        .filter((x) => /^https?:/.test(x))
        .slice(0, 40),
      published: d.publishedTime ?? null,
      finalUrl: fin,
    };
  } catch {
    return null;
  }
}

/** تحويل ناتج القارئ (Markdown) إلى ContentInfo مبسّط */
function contentFromReader(
  url: string,
  j: NonNullable<Awaited<ReturnType<typeof jinaJson>>>,
): ContentInfo {
  const mdLinks = [...new Set([...j.content.matchAll(/\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g)].map((m) => m[1]))].slice(0, 60);
  const text = j.content
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[#*_>`]+/g, " ")
    .replace(/[ \t]+/g, " ")
    .trim();
  const headings = [...j.content.matchAll(/^#{1,3}\s+(.+)$/gm)]
    .map((m) => m[1].trim())
    .slice(0, 30);
  return {
    url: j.finalUrl || url,
    title: j.title,
    description: j.description,
    site_name: hostOf(url),
    canonical: j.finalUrl || url,
    lang: "",
    byline: "",
    published: j.published,
    modified: null,
    main_text: text.slice(0, 20000),
    word_count: text.split(/\s+/).filter(Boolean).length,
    headings,
    posts: [],
    profile: null,
    media: j.images.map((src) => ({ kind: "image" as const, src })),
    embeds: [],
    documents: [
      ...new Set(
        [...j.content.matchAll(/\((https?:\/\/[^)\s]+)\)/g)]
          .map((m) => m[1])
          .filter(isDocumentUrl),
      ),
    ]
      .slice(0, 20)
      .map((u) => ({
        url: u,
        ext: (u.match(/\.([a-z0-9]{2,5})(?:[?#]|$)/i)?.[1] ?? "").toLowerCase(),
      })),
    feeds: [],
    trackers: [],
    verifications: mdLinks.map((u) => ({ kind: "markdown_link", id: u })),
    generator: "",
    geo: [],
    hashtags: [...new Set(text.match(/#[\p{L}\p{N}_]{2,40}/gu) ?? [])].slice(
      0,
      30,
    ),
    mentions: [
      ...new Set(text.match(/(?<![\w.])@[A-Za-z0-9_.]{2,30}/g) ?? []),
    ].slice(0, 30),
    state_sources: ["reader:r.jina.ai"],
    thin: text.length < 200,
  };
}

/** استخراج الروابط الاجتماعية ووسائل التواصل (<a href>، wa.me، mailto، tel، JSON-LD sameAs) من HTML الموقع الخاص بالهدف */
function extractHtmlOutlinks(html: string, baseUrl: string, ownSite: boolean): { cands: Candidate[]; subpages: string[] } {
  const cands: Candidate[] = [];
  const subpages: string[] = [];
  if (!html) return { cands, subpages };
  const baseHost = hostOf(baseUrl);
  const conf = ownSite ? 78 : 56;
  const SHARE_INTENT_RE = /\/(?:sharer(?:\.php)?|intent\/(?:tweet|follow)|share(?:\?|$|\/)|pin\/create|submit\?url=)/i;

  const pushHref = (rawHref: string, anchorText = "") => {
    const href = decodeEntities(rawHref).trim();
    if (!href || href.startsWith("#") || /^javascript:/i.test(href)) return;
    if (/^mailto:/i.test(href)) {
      const em = href.replace(/^mailto:/i, "").split("?")[0].trim().toLowerCase();
      for (const valid of extractEmails(em)) {
        cands.push({ type: "email", value: valid, relation: "بريد معلن في الموقع (mailto)", confidence: ownSite ? 84 : 62, origin: "link", corroborated: ownSite });
      }
      return;
    }
    if (/^tel:/i.test(href)) {
      for (const ph of extractPhones(href.replace(/^tel:/i, ""))) {
        cands.push({ type: "phone", value: ph, relation: "هاتف معلن في الموقع (tel)", confidence: ownSite ? 84 : 62, origin: "link", corroborated: ownSite });
      }
      return;
    }
    let abs = "";
    try {
      abs = new URL(href, baseUrl).toString();
    } catch {
      return;
    }
    if (!/^https?:\/\//i.test(abs) || SHARE_INTENT_RE.test(abs)) return;
    // روابط واتساب wa.me / api.whatsapp.com/send?phone=
    const waMatch = abs.match(/(?:wa\.me\/|whatsapp\.com\/send\/?\?(?:[^#]*&)?phone=)\+?(\d{8,15})/i);
    if (waMatch) {
      for (const ph of extractPhones(`+${waMatch[1]}`)) {
        cands.push({ type: "phone", value: ph, label: "WhatsApp", relation: "رقم واتساب معلن في الموقع", confidence: ownSite ? 86 : 64, origin: "link", corroborated: ownSite, data: { whatsapp_url: abs } });
      }
      return;
    }
    const h = hostOf(abs);
    if (h === baseHost) {
      if (ownSite && /\/(contact|about|accounts|links|social|bio|connect|team|services|pages\/contact)/i.test(abs) && abs !== baseUrl && subpages.length < 3 && !subpages.includes(abs)) {
        subpages.push(abs);
      }
      return;
    }
    const cand = urlToCandidate(abs, conf, "link", anchorText ? `رابط معلن في الموقع (${anchorText.slice(0, 32)})` : "رابط معلن في الموقع");
    if (cand) {
      cands.push({
        ...cand,
        corroborated: ownSite && cand.type !== "domain" && cand.type !== "url" ? true : cand.corroborated,
      });
    }
  };

  for (const m of html.matchAll(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]{0,240}?)<\/a>/gi)) {
    const rawHref = m[1] ?? m[2] ?? m[3] ?? "";
    const txt = (m[4] ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    pushHref(rawHref, txt);
  }
  // JSON-LD sameAs
  for (const m of html.matchAll(/"sameAs"\s*:\s*(\[[\s\S]{0,2000}?\]|"https?:\/\/[^"]+")/gi)) {
    for (const u of m[1].matchAll(/https?:\/\/[^"'\s,\]]+/gi)) pushHref(u[0], "sameAs");
  }
  return { cands, subpages };
}

/** مرشحات منجم الكيانات العالمي (2026-12-21) — تعدين أي نص (صفحة/مستند) إلى كيانات مصنّفة */
function minedCandidates(text: string, relation: string, confidence: number): Candidate[] {
  return mineTextEntities(text).map((m) => ({
    type: m.type,
    value: m.value,
    relation,
    confidence,
    origin: "link" as const,
  }));
}

async function fetchDoc(
  url: string,
  signal: AbortSignal,
): Promise<
  (DocMeta & { url: string; bytes: number }) | { url: string; error: string }
> {
  try {
    const r = await http(url, {
      timeout: 20000,
      signal,
      maxBytes: 6_000_000,
      headers: { "user-agent": UA },
    });
    if (!r.ok || !r.bytes) return { url, error: `HTTP ${r.status}` };
    const m = documentMeta(r.bytes, url, r.headers.get("content-type") ?? "");
    if (!m) return { url, error: "صيغة غير مدعومة أو ملف تالف" };
    return { ...m, url, bytes: r.bytes.length };
  } catch (e) {
    return { url, error: e instanceof Error ? e.message : "فشل التنزيل" };
  }
}

function postKey(p: PostItem): string {
  return (p.id || p.url || p.text.slice(0, 80)).toLowerCase();
}

/** مرشّحات مشتركة من محتوى صفحة (حيّة أو مؤرشفة) */
function contentCandidates(
  ctx: ModuleCtx,
  c: ContentInfo,
  origin: "link" | "archive",
  base: number,
  tag: string,
): Candidate[] {
  const out: Candidate[] = [];
  const own = ctx.entity.type !== "domain" && ctx.entity.type !== "url";
  // نص الملف الشخصي (السيرة) من الحالة المضمّنة: بريد/هاتف/روابط معلنة
  if (c.profile?.bio)
    for (const x of textCandidates(
      c.profile.bio,
      base,
      origin,
      `${tag}: السيرة`,
    ))
      out.push(x);
  if (c.profile?.external_url)
    for (const x of textCandidates(
      c.profile.external_url,
      base,
      origin,
      `${tag}: الرابط الخارجي`,
    ))
      out.push(x);
  if (
    c.profile?.name &&
    looksLikeRealName(c.profile.name) &&
    !isGenericName(c.profile.name)
  ) {
    out.push({
      type: "name",
      value: c.profile.name.slice(0, 80),
      relation: `${tag}: الاسم في الملف`,
      confidence: origin === "archive" ? 62 : 72,
      origin,
    });
  }
  for (const g of c.geo.slice(0, 3)) {
    out.push({
      type: "location",
      value: `${g.lat.toFixed(5)},${g.lon.toFixed(5)}`,
      relation: `${tag}: إحداثيات (${g.source})`,
      confidence: own ? 60 : 50,
      origin,
      terminal: true,
      data: { lat: g.lat, lon: g.lon },
    });
  }
  for (const p of c.posts.slice(0, 40)) {
    if (p.location)
      out.push({
        type: "location",
        value: p.location.slice(0, 120),
        relation: `${tag}: موقع موسوم في منشور ${p.at?.slice(0, 10) ?? ""}`,
        confidence: own ? 58 : 44,
        origin,
        terminal: true,
      });
    // ترقية 2026-12-21: تعدين نص كل منشور (بريد/هاتف/حسابات مذكورة/روابط) — كانت النصوص تُخزَّن دون أن يُتفرّع منها
    if (p.text && p.text.length >= 12) {
      out.push(
        ...mineTextCandidates(
          p.text.slice(0, 2000),
          Math.max(38, base - (own ? 8 : 16)),
          origin,
          `${tag}: نص منشور${p.at ? ` ${p.at.slice(0, 10)}` : ""}`,
          { platformType: "username", maxHandles: 6, skipUrls: true },
        ),
      );
    }
  }
  if (ctx.opts.scope.collect.media) {
    const imgs = [
      ...c.posts.flatMap((p) => p.media ?? []),
      ...c.media
        .filter((m) => m.kind === "image" && (m.width ?? 999) >= 200)
        .map((m) => m.src),
    ];
    for (const src of [...new Set(imgs)].slice(0, 6)) {
      out.push({
        type: "image",
        value: src,
        label: `${tag}: وسائط`,
        relation: `${tag}: صورة منشورة`,
        confidence: own ? 60 : 44,
        origin: "media",
        terminal: true,
        data: { kind: "media" },
      });
    }
  }
  return out;
}

/* =============================== web_content =============================== */

const webContent: ModuleDef = {
  id: "web_content",
  name: "قارئ المحتوى (منشورات · وسائط · مستندات · خلاصات)",
  category: "web",
  accepts: ["url", "domain", "facebook_account"],
  description:
    "يقرأ الصفحة أو الملف الشخصي فعلياً: النص الرئيسي والمنشورات (من البيانات المضمّنة JSON-LD/_sharedData/NEXT_DATA أو بنية الصفحة) والوسائط والفيديو والمستندات المرتبطة مع بياناتها الوصفية (المؤلف/الأداة/التواريخ) وخلاصات RSS/Atom ومعرّفات التتبع (GA/GTM/Pixel) والإحداثيات — مع قارئ بديل للصفحات المحجوبة.",
  async run(ctx) {
    const { type, value } = ctx.entity;
    const url = targetUrl(type, value);
    if (!url) return fail("لا رابط قابل للقراءة");
    const tried: Record<string, string> = {};

    // 1) مستند مباشر (PDF/DOCX/XLSX/PPTX/ODT…) → بيانات وصفية + مقتطف نص
    if (type === "url" && isDocumentUrl(url)) {
      const d = await fetchDoc(url, ctx.signal);
      if ("error" in d) return fail(d.error, { url });
      const cands: Candidate[] = [];
      for (const who of [d.author, d.last_modified_by]) {
        if (who && looksLikeRealName(who))
          cands.push({
            type: "name",
            value: who.slice(0, 80),
            relation: "مؤلف المستند (بيانات وصفية)",
            confidence: 64,
            origin: "link",
          });
      }
      for (const e of d.emails ?? [])
        cands.push({
          type: "email",
          value: e,
          relation: "بريد داخل المستند",
          confidence: 60,
          origin: "link",
        });
      // تعدين عميق للمستند (2026-12-21): كل روابط/هواتف/IP/محافظ/معرّفات داخل نص الملف
      for (const u of d.urls ?? [])
        cands.push({ type: "url", value: u, relation: "رابط داخل المستند", confidence: 58, origin: "link" });
      cands.push(...minedCandidates(`${d.text_excerpt ?? ""}\n${(d.urls ?? []).join("\n")}`, "استُخرج من نص المستند", 58));
      return ok(
        { url, kind: "document", document: d },
        dedupeCandidates(cands),
        { engine: "document-metadata" },
      );
    }

    // 2) جلب حيّ بمتصفح مُحاكى
    let c: ContentInfo | null = null;
    let rawHtml = "";
    let engine = "http";
    const live = await http(url, {
      timeout: 16000,
      signal: ctx.signal,
      maxBytes: 2_500_000,
      headers: BROWSER_HEADERS,
    }).catch((e: Error) => e);
    if (!(live instanceof Error) && live.ok && !isWall(live.url, live.text)) {
      rawHtml = live.text;
      c = extractContent(live.text, live.url);
      tried.live = `HTTP ${live.status}`;
    } else {
      tried.live =
        live instanceof Error
          ? live.message
          : isWall(live.url, live.text)
            ? `جدار دخول/تحقق (${live.status})`
            : `HTTP ${live.status}`;
    }

    // 3) القارئ البديل عند الحجب أو الصفحة الهيكلية الفارغة
    if (!c || (c.thin && !c.posts.length && !c.profile)) {
      const j = await jinaJson(url, ctx.signal);
      if (j) {
        const rc = contentFromReader(url, j);
        if (!c || rc.word_count > c.word_count) {
          c = c
            ? {
                ...c,
                ...rc,
                posts: c.posts,
                profile: c.profile,
                trackers: c.trackers,
                feeds: c.feeds,
                media: [...c.media, ...rc.media],
              }
            : rc;
          engine = "reader";
        }
        tried.reader = "ok";
      } else tried.reader = "لا محتوى (أو صفحة دخول)";
    }

    // 3.5) نسخة Wayback الأرشيفية (id_) — أخير حلول القراءة للصفحات المحجوبة (2026-12-21):
    // المباشر ← القارئ ← نسخة الأرشيف — يرفع نسبة نجاح القراءة ويقلل أخطاء «تعذّرت قراءة الصفحة».
    if (!c || (c.thin && !c.posts.length && !c.profile)) {
      const wb = await waybackSnapshot(url, ctx.signal);
      if (wb) {
        if (!rawHtml) rawHtml = wb;
        const wc = extractContent(wb, `https://web.archive.org/web/2/${url}`);
        if (!c || wc.word_count > c.word_count) {
          c = c
            ? {
                ...c,
                ...wc,
                posts: c.posts.length ? c.posts : wc.posts,
                profile: c.profile ?? wc.profile,
                trackers: c.trackers,
                feeds: c.feeds,
                media: [...c.media, ...wc.media],
              }
            : wc;
          engine = "wayback";
        }
        tried.wayback = `ok (${wc.word_count} كلمة)`;
      } else tried.wayback = "لا نسخة مؤرشفة";
    }
    if (!c) return fail(`تعذّرت قراءة الصفحة — ${tried.live}`, { url, tried });

    // 4) الخلاصة (RSS/Atom/JSON Feed) — أحدث المنشورات بتواريخها
    let feed: { url: string; title: string; items: PostItem[] } | null = null;
    const feedUrl =
      c.feeds[0] ?? (type === "domain" ? new URL("/feed", url).href : null);
    if (feedUrl) {
      const fr = await http(feedUrl, {
        timeout: 10000,
        signal: ctx.signal,
        maxBytes: 1_500_000,
        headers: BROWSER_HEADERS,
      }).catch(() => null);
      if (fr?.ok && /^\s*(<\?xml|<rss|<feed|\{)/i.test(fr.text)) {
        const pf = parseFeed(fr.text, feedUrl);
        if (pf.items.length)
          feed = {
            url: feedUrl,
            title: pf.title,
            items: pf.items.slice(0, 30),
          };
      }
    }

    // 4.5) ترقية v5.0: استخبارات WordPress REST API العامة (WordPress.com + المواقع المستضافة ذاتياً /wp-json/wp/v2)
    // تكشف النصوص الكاملة للمقالات، حسابات الكتّاب ومعرّفاتهم الحقيقية (slug)، وصور Gravatar، والتعليقات والردود!
    type WpIntel = {
      api_type: "wordpress.com" | "wp-json";
      users: { id?: number; slug?: string; name?: string; description?: string; url?: string; avatar?: string }[];
      comments: { id?: number; author_name?: string; author_url?: string; date?: string; post?: number; parent?: number; text: string }[];
      posts_fetched: number;
    };
    let wpIntel: WpIntel | null = null;
    try {
      const uObj = new URL(c.url || url);
      const host = uObj.hostname.toLowerCase();
      const isCorporateVendorHost =
        !host.endsWith(".wordpress.com") &&
        /(?:^|\.)(?:automattic\.com|wordpress\.(?:com|org)|wp\.com|w\.org|cloudflare\.com|w3\.org|creativecommons\.org|schema\.org|github\.blog|mozilla\.org|google\.com|apple\.com|microsoft\.com)$/i.test(host);
      const stripHtml = (s: string) =>
        s
          .replace(/<br\s*\/?>/gi, "\n")
          .replace(/<\/p>/gi, "\n\n")
          .replace(/<[^>]+>/g, " ")
          .replace(/[ \t]+/g, " ")
          .replace(/\n{3,}/g, "\n\n")
          .trim();
      if (isCorporateVendorHost) {
        c.posts = [];
      } else if (host.endsWith(".wordpress.com") && !/^(?:www|en|ar|public-api|developer|vip|support|learn)\.wordpress\.com$/.test(host)) {
        const wpCom = await http(`https://public-api.wordpress.com/rest/v1.1/sites/${encodeURIComponent(host)}/posts/?number=20`, {
          timeout: 9000,
          signal: ctx.signal,
          maxBytes: 2_000_000,
        }).catch(() => null);
        if (wpCom?.ok && wpCom.text.trim().startsWith("{")) {
          const parsed = JSON.parse(wpCom.text) as {
            posts?: {
              ID?: number;
              URL?: string;
              date?: string;
              title?: string;
              content?: string;
              author?: { login?: string; name?: string; URL?: string; avatar_URL?: string };
              featured_image?: string;
            }[];
          };
          const wpUsers = new Map<string, { slug?: string; name?: string; url?: string; avatar?: string }>();
          for (const wp of parsed.posts ?? []) {
            const fullTxt = stripHtml(wp.content ?? "");
            if (fullTxt || wp.title) {
              c.posts.push({
                id: wp.ID ? String(wp.ID) : undefined,
                url: wp.URL,
                title: stripHtml(wp.title ?? ""),
                text: fullTxt.slice(0, 10_000),
                at: wp.date ?? null,
                author: wp.author?.name || wp.author?.login,
                media: wp.featured_image ? [wp.featured_image] : undefined,
                source: "wordpress.com-api",
              });
            }
            if (wp.author?.login) {
              wpUsers.set(wp.author.login, {
                slug: wp.author.login,
                name: wp.author.name,
                url: wp.author.URL,
                avatar: wp.author.avatar_URL,
              });
            }
          }
          if (parsed.posts?.length) {
            wpIntel = { api_type: "wordpress.com", users: [...wpUsers.values()], comments: [], posts_fetched: parsed.posts.length };
          }
        }
      } else if (/wp-content|wp-includes|wordpress|wp-json/i.test(rawHtml || c.generator)) {
        const originBase = uObj.origin;
        const [wpPostsRes, wpUsersRes, wpCommentsRes] = await Promise.all([
          http(`${originBase}/wp-json/wp/v2/posts?per_page=15`, { timeout: 8500, signal: ctx.signal, maxBytes: 2_000_000 }).catch(() => null),
          http(`${originBase}/wp-json/wp/v2/users?per_page=10`, { timeout: 7500, signal: ctx.signal, maxBytes: 500_000 }).catch(() => null),
          http(`${originBase}/wp-json/wp/v2/comments?per_page=15`, { timeout: 7500, signal: ctx.signal, maxBytes: 700_000 }).catch(() => null),
        ]);
        const users: WpIntel["users"] = [];
        const comments: WpIntel["comments"] = [];
        let postsFetched = 0;
        if (wpUsersRes?.ok && wpUsersRes.text.trim().startsWith("[")) {
          for (const wu of JSON.parse(wpUsersRes.text) as Record<string, unknown>[]) {
            const avs = (wu.avatar_urls ?? {}) as Record<string, string>;
            users.push({
              id: typeof wu.id === "number" ? wu.id : undefined,
              slug: typeof wu.slug === "string" ? wu.slug : undefined,
              name: typeof wu.name === "string" ? wu.name : undefined,
              description: typeof wu.description === "string" ? wu.description.slice(0, 1000) : undefined,
              url: typeof wu.url === "string" ? wu.url : undefined,
              avatar: avs["96"] || avs["48"],
            });
          }
        }
        if (wpPostsRes?.ok && wpPostsRes.text.trim().startsWith("[")) {
          const arr = JSON.parse(wpPostsRes.text) as Record<string, unknown>[];
          postsFetched = arr.length;
          for (const wp of arr) {
            const title = stripHtml(String((wp.title as { rendered?: string })?.rendered ?? ""));
            const content = stripHtml(String((wp.content as { rendered?: string })?.rendered ?? ""));
            const authorUser = users.find((u) => u.id === wp.author);
            c.posts.push({
              id: wp.id ? String(wp.id) : undefined,
              url: typeof wp.link === "string" ? wp.link : undefined,
              title,
              text: content.slice(0, 10_000),
              at: typeof wp.date_gmt === "string" ? `${wp.date_gmt}Z` : typeof wp.date === "string" ? wp.date : null,
              author: authorUser?.name || authorUser?.slug,
              source: "wp-json",
            });
          }
        }
        if (wpCommentsRes?.ok && wpCommentsRes.text.trim().startsWith("[")) {
          for (const cm of JSON.parse(wpCommentsRes.text) as Record<string, unknown>[]) {
            comments.push({
              id: typeof cm.id === "number" ? cm.id : undefined,
              author_name: typeof cm.author_name === "string" ? cm.author_name : undefined,
              author_url: typeof cm.author_url === "string" ? cm.author_url : undefined,
              date: typeof cm.date_gmt === "string" ? `${cm.date_gmt}Z` : typeof cm.date === "string" ? cm.date : undefined,
              post: typeof cm.post === "number" ? cm.post : undefined,
              parent: typeof cm.parent === "number" ? cm.parent : undefined,
              text: stripHtml(String((cm.content as { rendered?: string })?.rendered ?? "")).slice(0, 4000),
            });
          }
        }
        if (users.length || postsFetched || comments.length) {
          wpIntel = { api_type: "wp-json", users, comments, posts_fetched: postsFetched };
        }
      }
    } catch {
      /* ignore JSON/URL errors */
    }

    // 4.6) استخراج التعليقات البرمجية المخفية في HTML (<!-- ... -->) التي قد تحوي أسماء مطورين أو مسارات أو ملاحظات
    const htmlDeveloperComments = rawHtml
      ? [...rawHtml.matchAll(/<!--([\s\S]{8,600}?)-->/g)]
          .map((m) => m[1].replace(/\s+/g, " ").trim())
          .filter((t) => !/^\[if |^google|^cloudflare|^wp-|^yoast|^elementor|^end /i.test(t) && /[A-Za-z\u0600-\u06FF]{4,}/.test(t))
          .slice(0, 12)
      : [];

    // 5) البيانات الوصفية لأول 3 مستندات مرتبطة (metagoofil)
    const docs = c.documents.length
      ? await pool(c.documents.slice(0, 3), 3, (d) =>
          fetchDoc(d.url, ctx.signal),
        )
      : [];

    // دمج المنشورات من الصفحة + الخلاصة دون تكرار
    const seen = new Set<string>();
    const posts: PostItem[] = [];
    // عناصر الخلاصة أولاً (تحمل الرابط الدائم) ثم منشورات الصفحة؛ التكرار يُكشف بالرابط أو بالعنوان+اليوم
    for (const p of [...(feed?.items ?? []), ...c.posts]) {
      const k1 = postKey(p);
      const k2 = `${(p.title || p.text).slice(0, 60).toLowerCase()}|${(p.at ?? "").slice(0, 10)}`;
      if (seen.has(k1) || seen.has(k2)) continue;
      seen.add(k1);
      seen.add(k2);
      posts.push(p);
    }
    posts.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));

    const cands = contentCandidates(
      ctx,
      { ...c, posts },
      "link",
      70,
      "قارئ المحتوى",
    );
    // استخراج روابط الحسابات والهواتف والبريد من وسوم <a href> للموقع الرسمي للهدف + صفحات التواصل الفرعية
    const ownSite = isDirectlyLinked(ctx.entity);
    if (rawHtml) {
      const outlinks = extractHtmlOutlinks(rawHtml, live instanceof Error ? url : live.url || url, ownSite);
      for (const oc of outlinks.cands) {
        if (!ownSite && isSiteBrand(url, String(oc.value))) continue;
        cands.push(oc);
      }
      if (ownSite && outlinks.subpages.length) {
        await pool(outlinks.subpages.slice(0, 2), 2, async (sp) => {
          const sr = await http(sp, { timeout: 9000, signal: ctx.signal, maxBytes: 800_000, headers: BROWSER_HEADERS }).catch(() => null);
          if (!sr?.ok || !sr.text) return;
          const subOut = extractHtmlOutlinks(sr.text, sr.url || sp, true);
          cands.push(...subOut.cands);
          cands.push(...textCandidates(sr.text.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<[^>]+>/gi, " "), 74, "link", `صفحة فرعية (${new URL(sp).pathname})`));
        });
      }
    }
    // روابط Markdown التي استخرجها القارئ البديل
    for (const vObj of c.verifications ?? []) {
      const vUrl = typeof vObj === "string" ? vObj : vObj.id;
      if (!/^https?:\/\//i.test(vUrl)) continue;
      const vc = urlToCandidate(vUrl, ownSite ? 74 : 52, "link", "رابط معلن في الصفحة");
      if (vc && (ownSite || !isSiteBrand(url, String(vc.value)))) {
        cands.push({ ...vc, corroborated: ownSite && vc.type !== "domain" && vc.type !== "url" ? true : vc.corroborated });
      }
    }
    // تعدين عميق لنص الصفحة (2026-12-21): IP/محافظ/معرّفات/هواتف إضافية يفوّتها التحليل البنيوي
    cands.push(...minedCandidates(`${c.main_text}\n${c.headings.join("\n")}`, "استُخرج من نص الصفحة", 52));
    for (const d of docs) {
      if ("error" in d) continue;
      for (const who of [d.author, d.last_modified_by]) {
        if (who && looksLikeRealName(who))
          cands.push({
            type: "name",
            value: who.slice(0, 80),
            relation: "مؤلف مستند منشور في الموقع",
            confidence: 50,
            origin: "link",
            data: { doc: d.url },
          });
      }
      // تعدين كل مستند مرتبط (2026-12-21): روابط + كيانات من نص الملف
      for (const u of d.urls ?? [])
        cands.push({ type: "url", value: u, relation: "رابط داخل مستند مرتبط", confidence: 56, origin: "link", data: { doc: d.url } });
      for (const m of minedCandidates(d.text_excerpt ?? "", "استُخرج من نص مستند مرتبط", 56))
        cands.push({ ...m, data: { doc: d.url } });
    }
    if (ownSite && wpIntel?.users.length) {
      for (const wu of wpIntel.users.slice(0, 3)) {
        if (wu.slug && wu.slug.length >= 4 && !/^(admin|user|editor|author|wordpress)$/i.test(wu.slug)) {
          cands.push({ type: "username", value: wu.slug, relation: "معرّف الكاتب في WordPress API", confidence: 80, origin: "self", corroborated: true });
        }
        if (wu.name && looksLikeRealName(wu.name)) {
          cands.push({ type: "name", value: wu.name, relation: "اسم الكاتب في WordPress API", confidence: 82, origin: "self", corroborated: true });
        }
      }
    }
    const dates = posts.map((p) => p.at).filter(Boolean);

    return ok(
      {
        url: c.url,
        engine,
        tried,
        title: c.title,
        description: c.description,
        site_name: c.site_name,
        lang: c.lang,
        byline: c.byline,
        published: c.published,
        modified: c.modified,
        generator: c.generator,
        word_count: c.word_count,
        headings: c.headings.slice(0, 25),
        main_text: c.main_text.slice(0, 15_000),
        profile: c.profile,
        posts: posts
          .slice(0, 40)
          .map((p) => ({ ...p, text: p.text.slice(0, 8000) })),
        posts_count: posts.length,
        wordpress_intel: wpIntel,
        html_developer_comments: htmlDeveloperComments.length ? htmlDeveloperComments : undefined,
        media: c.media.slice(0, 40).map((m) => ({
          kind: m.kind,
          url: m.src,
          thumbnail: m.poster,
          text: m.alt,
        })),
        embeds: c.embeds.slice(0, 20),
        documents: docs.length ? docs : c.documents.slice(0, 20),
        feed: feed
          ? { url: feed.url, title: feed.title, items: feed.items.length }
          : null,
        feeds: c.feeds,
        trackers: c.trackers,
        verifications: c.verifications,
        geo: c.geo,
        hashtags: c.hashtags.slice(0, 30),
        mentions: c.mentions.slice(0, 30),
        state_sources: c.state_sources,
        activity: dates.length >= 3 ? activityProfile(dates) : undefined,
      },
      dedupeCandidates(cands),
      { engine: `content:${engine}` },
    );
  },
};

/* =============================== archive_content =============================== */

interface Snap {
  ts: string;
  url: string;
  archive: "wayback" | "arquivo";
  raw: string;
  view: string;
}

const tsIso = (ts: string) =>
  `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}T${ts.slice(8, 10) || "00"}:${ts.slice(10, 12) || "00"}:${ts.slice(12, 14) || "00"}Z`;

async function waybackSnaps(
  target: string,
  signal: AbortSignal,
): Promise<Snap[]> {
  // آخر 120 لقطة مختلفة المحتوى + أقدم 12 لقطة (لتحديد أول ظهور فعلي وقراءة أقدم نسخة)
  const q = (limit: string) => {
    const p = new URLSearchParams({
      url: target,
      output: "json",
      fl: "timestamp,original,statuscode,mimetype,digest",
      limit,
      collapse: "digest",
    });
    p.append("filter", "statuscode:200");
    p.append("filter", "mimetype:text/html");
    return archiveHttp(`https://web.archive.org/cdx/search/cdx?${p}`, {
      timeout: 22000,
      signal,
      maxBytes: 2_000_000,
      retries: 1,
    }).then((r) => {
      if (!r.ok) throw new Error(`Wayback CDX HTTP ${r.status}`);
      return (JSON.parse(r.text || "[]") as string[][]).slice(1);
    });
  };
  const [late, early] = await Promise.all([
    q("-120"),
    q("12").catch(() => [] as string[][]),
  ]);
  const byTs = new Map<string, string[]>();
  for (const x of [...early, ...late]) byTs.set(x[0], x);
  const rows = [...byTs.values()].sort((a, b) => a[0].localeCompare(b[0]));
  return rows.map((x) => ({
    ts: x[0],
    url: x[1],
    archive: "wayback" as const,
    raw: `https://web.archive.org/web/${x[0]}id_/${x[1]}`,
    view: `https://web.archive.org/web/${x[0]}/${x[1]}`,
  }));
}

async function arquivoSnaps(
  target: string,
  signal: AbortSignal,
): Promise<Snap[]> {
  const full = /^https?:/.test(target) ? target : `https://${target}`;
  const r = await http(`https://arquivo.pt/wayback/timemap/json/${full}`, {
    timeout: 15000,
    signal,
    trusted: true,
    maxBytes: 1_500_000,
  });
  if (!r.ok) return [];
  const out: Snap[] = [];
  const digests = new Set<string>();
  for (const line of r.text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line) as {
        timestamp?: string;
        url?: string;
        status?: string;
        mime?: string;
        digest?: string;
      };
      if (
        j.status !== "200" ||
        !j.timestamp ||
        !j.url ||
        !/html/.test(j.mime ?? "html")
      )
        continue;
      if (j.digest && digests.has(j.digest)) continue;
      if (j.digest) digests.add(j.digest);
      out.push({
        ts: j.timestamp,
        url: j.url,
        archive: "arquivo",
        raw: `https://arquivo.pt/wayback/${j.timestamp}id_/${j.url}`,
        view: `https://arquivo.pt/wayback/${j.timestamp}/${j.url}`,
      });
    } catch {
      /* سطر تالف */
    }
  }
  return out;
}

async function ghostSearch(
  target: string,
  signal: AbortSignal,
): Promise<{ url: string; archived: string; link: string }[]> {
  const r = await http(
    `https://ghostarchive.org/search?term=${encodeURIComponent(target.replace(/^https?:\/\//, ""))}`,
    { timeout: 12000, signal, trusted: true, headers: BROWSER_HEADERS },
  ).catch(() => null);
  if (!r?.ok) return [];
  const out: { url: string; archived: string; link: string }[] = [];
  for (const row of r.text.split(/<tr/i).slice(1)) {
    const link = row.match(/href="(\/archive\/[A-Za-z0-9]+)"/)?.[1];
    const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) =>
      m[1].replace(/<[^>]+>/g, "").trim(),
    );
    const u = cells.find((x) => /^https?:\/\//.test(x)) ?? "";
    const d =
      cells.find(
        (x) =>
          /\d{4}-\d{2}-\d{2}|\b\d{1,2}\s+\w{3,}\s+\d{4}\b/.test(x) &&
          !/^https?:/.test(x),
      ) ?? "";
    if (link && u)
      out.push({
        url: u,
        archived: d,
        link: `https://ghostarchive.org${link}`,
      });
  }
  return out.slice(0, 30);
}

/** ملف شخصي من وصف الصفحة («268M Followers, 195 Following, 32K Posts - See Instagram photos and videos from X (@h)») — لقطات جدار الدخول */
function profileFromMeta(c: ContentInfo, url: string): PlatformProfile | null {
  const d = `${c.description} ${c.title}`;
  const m = d.match(
    /([\d.,]+[KMB]?)\s+Followers?,\s*([\d.,]+[KMB]?)\s+Following,\s*([\d.,]+[KMB]?)\s+(?:Posts|Videos|Tweets)/i,
  );
  const nm =
    d.match(/from\s+(.+?)\s+\(@([A-Za-z0-9_.]+)\)/) ??
    c.title.match(/^(.+?)\s+\(@([A-Za-z0-9_.]+)\)/);
  if (!m && !nm) return null;
  return {
    platform: hostOf(url)
      .replace(/^www\./, "")
      .split(".")[0],
    username: nm?.[2],
    name: nm?.[1]?.trim(),
    followers: m ? countText(m[1]) : undefined,
    following: m ? countText(m[2]) : undefined,
    posts: m ? countText(m[3]) : undefined,
    bio: c.description
      .match(/on (?:Instagram|TikTok|X|Twitter):\s*["“](.+)["”]\s*$/)?.[1]
      ?.slice(0, 400),
  };
}

/** اختيار لقطات موزّعة زمنياً: الأقدم + الأحدث + نقاط متباعدة بينهما */
function spread<T>(arr: T[], n: number): T[] {
  if (arr.length <= n) return arr;
  const out: T[] = [];
  for (let i = 0; i < n; i++)
    out.push(arr[Math.round((i * (arr.length - 1)) / (n - 1))]);
  return [...new Set(out)];
}

const archiveContent: ModuleDef = {
  id: "archive_content",
  name: "قارئ محتوى الأرشيف (لقطات Wayback و arquivo.pt وفروقاتها)",
  category: "archive",
  accepts: ["url", "domain", ...SOCIAL_TYPES],
  collect: "archive",
  description:
    "يفتح لقطات الأرشيف نفسها (النسخة الخام id_) ويستخرج منها المنشورات والوسائط والملف الشخصي كما كان في كل تاريخ، ويبني تاريخ تغيّر الاسم/السيرة/المتابعين والفروقات النصية بين اللقطات، مع فهرس ghostarchive — يغطي المنشورات المحذوفة لاحقاً.",
  async run(ctx) {
    const { type, value } = ctx.entity;
    const dataUrl =
      typeof ctx.entity.data?.url === "string"
        ? (ctx.entity.data.url as string)
        : null;
    const url =
      targetUrl(type, value) ??
      (type === "account" && dataUrl && /^https?:/.test(dataUrl)
        ? dataUrl
        : null);
    if (!url) return fail("لا هدف قابل للأرشفة");
    const target = url
      .replace(/^https?:\/\/(www\.)?/, "")
      .replace(/^t\.me\/s\//, "t.me/");
    const errors: string[] = [];
    const deadline =
      Date.now() + Math.min(70000, (ctx.opts.moduleTimeoutSec - 10) * 1000);

    // بدائل الهدف في الأرشيف: X محفوظ تاريخياً تحت twitter.com، وقناة تيليجرام برسائلها تحت t.me/s/
    const hnd = target.replace(/^[^/]+\//, "").replace(/^s\//, "").replace(/[/?#].*$/, "");
    const alts = /^(x|twitter|mobile\.twitter)\.com\//i.test(target)
      ? [`twitter.com/${hnd}`, `x.com/${hnd}`]
      : /^t\.me\//i.test(target)
        ? [`t.me/s/${hnd}`, `t.me/${hnd}`]
        : [target];
    const cdxUntil = Date.now() + Math.max(10000, Math.min(45000, (ctx.opts.moduleTimeoutSec - 35) * 1000));
    const wbAll = async () => {
      const out: Snap[] = [];
      for (const t of alts) {
        if (cdxUntil - Date.now() < 5000) break;
        // البديل الثاني فقط إن لم يكفِ الأول (t.me/<h> صفحة تواصل بلا رسائل؛ x.com أحدث وأفقر من twitter.com)
        if (out.length >= 3) break;
        const r = await waybackSnaps(t, AbortSignal.any([ctx.signal, AbortSignal.timeout(cdxUntil - Date.now())])).catch((e: Error) => (errors.push(`Wayback ${t}: ${e.message}`), [] as Snap[]));
        out.push(...r);
      }
      // لقطات t.me/s أولاً (فيها الرسائل) عند التساوي
      return out;
    };
    const [wb, aq, gh] = await Promise.all([
      wbAll(),
      arquivoSnaps(
        url.replace(/^https?:\/\/t\.me\/s\//, "https://t.me/"),
        ctx.signal,
      ).catch(
        (e: Error) => (errors.push(`arquivo.pt: ${e.message}`), [] as Snap[]),
      ),
      ghostSearch(target, ctx.signal).catch(() => []),
    ]);
    const all = [...wb, ...aq].sort((a, b) => a.ts.localeCompare(b.ts));
    // مهلة/انشغال Wayback ≠ «لا لقطات»: نؤجّل المصدر بدل إعادة تشغيل ثقيلة في الدفعة نفسها.
    if (!all.length && !gh.length && errors.some((e) => e.startsWith("Wayback") && /timeout|مهلة|مشغول|HTTP 5/i.test(e)))
      return ok({ target, snapshots_total: 0, ghostarchive: [], errors, unavailable: true, outcome: "unavailable", unavailable_reason: "أرشيف Wayback مشغول مؤقتاً؛ أُجّل قارئ محتوى الأرشيف" }, [], { engine: "archive-content" });
    if (!all.length && !gh.length) {
      return ok(
        {
          target,
          snapshots_total: 0,
          ghostarchive: [],
          errors,
          empty: true,
          empty_reason: "لا توجد لقطات محفوظة لهذا الهدف في Wayback أو arquivo.pt أو ghostarchive.",
        },
        [],
        { engine: "archive-content" },
      );
    }

    // أفضل 6 لقطات موزّعة زمنياً (تُفضّل أرشيفاً مختلفاً عند تساوي التاريخ)
    // تُفضَّل اللقطات الأغنى: t.me/s (الرسائل) وtwitter.com قبل 2020 (HTML بالتغريدات)
    const rich = all.filter((x) => /t\.me\/s\//i.test(x.url) || (/twitter\.com\//i.test(x.url) && x.ts < "20200601"));
    const picked = (rich.length >= 3 ? [...spread(rich, 5), ...spread(all.filter((x) => !rich.includes(x)), 2)] : spread(all, 6)).sort((a, b) => b.ts.localeCompare(a.ts));
    const read: { snap: Snap; c: ContentInfo | null; error?: string }[] = [];
    await pool(picked, 3, async (s) => {
      if (Date.now() > deadline - 8000)
        return read.push({
          snap: s,
          c: null,
          error: "تجاوز الميزانية الزمنية",
        });
      try {
        const r =
          s.archive === "wayback"
            ? await archiveHttp(s.raw, {
                timeout: 20000,
                // لا تتجاوز القراءة (بما فيها انتظار الطابور) ميزانية الوحدة — ما قُرئ يُعاد بدل ضياع الكل بالمهلة
                signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(Math.max(3000, deadline - 4000 - Date.now()))]),
                maxBytes: 2_500_000,
                retries: 1,
              })
            : await http(s.raw, {
                timeout: 15000,
                signal: ctx.signal,
                trusted: true,
                maxBytes: 2_500_000,
              });
        if (!r.ok || !r.text)
          return read.push({ snap: s, c: null, error: `HTTP ${r.status}` });
        if (isWall(s.url, r.text))
          return read.push({ snap: s, c: null, error: "لقطة لصفحة دخول" });
        const c = extractContent(r.text, s.url);
        if (!c.profile) c.profile = profileFromMeta(c, s.url);
        // روابط الوسائط الأصلية في اللقطات القديمة ميتة غالباً → نقدّمها عبر نسخة الأرشيف (im_)
        const wrap = (u: string) =>
          /^https?:/.test(u)
            ? s.archive === "wayback"
              ? `https://web.archive.org/web/${s.ts}im_/${u}`
              : `https://arquivo.pt/wayback/${s.ts}im_/${u}`
            : u;
        c.media = c.media.map((m) => ({
          ...m,
          src: wrap(m.src),
          poster: m.poster ? wrap(m.poster) : m.poster,
        }));
        c.posts = c.posts.map((p) => ({
          ...p,
          media: p.media?.map(wrap),
          video: p.video ? wrap(p.video) : p.video,
        }));
        read.push({ snap: s, c });
      } catch (e) {
        read.push({
          snap: s,
          c: null,
          error: e instanceof Error ? e.message : "فشل",
        });
      }
      await sleep(200);
    });
    read.sort((a, b) => a.snap.ts.localeCompare(b.snap.ts));
    const good = read.filter((x) => x.c) as { snap: Snap; c: ContentInfo }[];

    // المنشورات المؤرشفة (مع مصدر كل منشور ولقطته)
    const seen = new Set<string>();
    const posts: (PostItem & {
      archived_at: string;
      snapshot: string;
      archive: string;
    })[] = [];
    for (const { snap, c } of [...good].reverse()) {
      for (const p of c.posts) {
        const k = postKey(p);
        if (seen.has(k)) continue;
        seen.add(k);
        posts.push({
          ...p,
          text: p.text.slice(0, 1200),
          archived_at: tsIso(snap.ts),
          snapshot: snap.view,
          archive: snap.archive,
        });
      }
    }
    posts.sort((a, b) =>
      (b.at ?? b.archived_at).localeCompare(a.at ?? a.archived_at),
    );

    // تاريخ الملف الشخصي عبر اللقطات + التغييرات
    const history = good
      .filter((x) => x.c.profile)
      .map(({ snap, c }) => ({
        date: tsIso(snap.ts).slice(0, 10),
        archive: snap.archive,
        name: c.profile?.name,
        bio: c.profile?.bio?.slice(0, 400),
        followers: c.profile?.followers,
        following: c.profile?.following,
        posts: c.profile?.posts,
        external_url: c.profile?.external_url,
        snapshot: snap.view,
      }));
    const changes: {
      date: string;
      field: string;
      from: unknown;
      to: unknown;
    }[] = [];
    for (let i = 1; i < history.length; i++) {
      for (const f of ["name", "bio", "external_url"] as const) {
        const a = history[i - 1][f];
        const b = history[i][f];
        if (a && b && a !== b)
          changes.push({ date: history[i].date, field: f, from: a, to: b });
      }
    }
    // فرق نصي بين أقدم وأحدث لقطة مقروءة (waybackpack diff)
    const diff =
      good.length >= 2
        ? {
            from: tsIso(good[0].snap.ts).slice(0, 10),
            to: tsIso(good[good.length - 1].snap.ts).slice(0, 10),
            ...textDiff(
              good[0].c.main_text,
              good[good.length - 1].c.main_text,
              15,
            ),
          }
        : null;

    const cands: Candidate[] = [];
    for (const { snap, c } of good) {
      for (const x of contentCandidates(
        ctx,
        c,
        "archive",
        58,
        `أرشيف ${snap.ts.slice(0, 4)}`,
      ))
        cands.push({ ...x, data: { ...(x.data ?? {}), snapshot: snap.view } });
    }
    // الأسماء القديمة المختلفة عن الحالية = اسم سابق محتمل
    const byYear = new Map<string, number>();
    for (const s of all)
      byYear.set(s.ts.slice(0, 4), (byYear.get(s.ts.slice(0, 4)) ?? 0) + 1);
    const latestProfile: PlatformProfile | null = good.length
      ? good[good.length - 1].c.profile
      : null;

    let imgN = 0;
    const capped = dedupeCandidates(cands).filter(
      (x) => x.type !== "image" || ++imgN <= 8,
    );
    return ok(
      {
        target,
        snapshots_total: all.length,
        by_archive: {
          wayback: wb.length,
          arquivo: aq.length,
          ghostarchive: gh.length,
        },
        first_seen: all[0] ? tsIso(all[0].ts) : null,
        last_seen: all.length ? tsIso(all[all.length - 1].ts) : null,
        per_year: Object.fromEntries([...byYear.entries()].sort()),
        snapshots_read: read.map(({ snap, c, error }) => ({
          at: tsIso(snap.ts),
          archive: snap.archive,
          url: snap.view,
          ok: Boolean(c),
          error,
          title: c?.title,
          words: c?.word_count,
          posts: c?.posts.length,
          media: c?.media.length,
          sources: c?.state_sources,
        })),
        posts: posts.slice(0, 60),
        posts_count: posts.length,
        media: [...new Set(good.flatMap(({ c }) => c.media.map((m) => m.src)))]
          .slice(0, 40)
          .map((u) => ({ kind: "image", url: u })),
        profile_history: history,
        profile_history_changes: changes,
        latest_archived_profile: latestProfile,
        text_diff: diff,
        documents: [
          ...new Map(
            good.flatMap(({ c }) => c.documents).map((d) => [d.url, d]),
          ).values(),
        ].slice(0, 20),
        trackers: [
          ...new Map(
            good
              .flatMap(({ c }) => c.trackers)
              .map((t) => [`${t.kind}:${t.id}`, t]),
          ).values(),
        ],
        ghostarchive: gh,
        errors,
      },
      capped.slice(0, 40),
      { engine: "archive-content" },
    );
  },
};

export const CONTENT_MODULES: ModuleDef[] = [webContent, archiveContent];

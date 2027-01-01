import { decodeEntities } from "@/lib/format";
import { classifyUrl, entityUrl, isXPostUrl } from "@/lib/detect";
import { mineText } from "./text-miner";
import type { AnchorProfile, Candidate, Origin } from "./types";
import {
  dHashDistance,
  extractCryptoAddresses,
  extractEmails,
  extractHandles,
  extractPhones,
  extractUrls,
  hostOf,
  normAr,
} from "./util";

const SHORTENERS = /^(t\.co|bit\.ly|goo\.gl|tinyurl\.com|ow\.ly|buff\.ly|lnkd\.in|is\.gd|v\.gd|cutt\.ly|cutt\.us|rb\.gy|shorturl\.at|rebrand\.ly|tiny\.cc|bl\.ink|t\.ly|s\.id|dub\.sh|amzn\.to|youtu\.be\.link|vm\.tiktok\.com|vt\.tiktok\.com|fb\.me|on\.fb\.me|spoti\.fi|surl\.li|bitly\.ws|shorter\.me|n9\.cl|u\.to|clck\.ru|qrco\.de|maps\.app\.goo\.gl)$/i;
export function isShortener(url: string): boolean {
  return SHORTENERS.test(hostOf(url)) && /^https?:\/\/[^/]+\/\S+/i.test(url);
}

const NOISE_DOMAINS =
  /^(google\.[a-z.]+|bing\.com|duckduckgo\.com|yahoo\.com|baidu\.com|yandex\.[a-z.]+|facebook\.com|fb\.com|fbcdn\.net|twitter\.com|x\.com|twimg\.com|youtube\.com|youtu\.be|ytimg\.com|ggpht\.com|instagram\.com|cdninstagram\.com|threads\.net|tiktok\.com|tiktokcdn\.com|github\.com|githubusercontent\.com|githubassets\.com|t\.me|telegram\.org|whatsapp\.com|wa\.me|signal\.me|w3\.org|schema\.org|ogp\.me|apple\.com|icloud\.com|microsoft\.com|live\.com|office\.com|play\.google\.com|docs\.google\.com|drive\.google\.com|forms\.gle|wikipedia\.org|wikimedia\.org|wikidata\.org|archive\.org|web\.archive\.org|cloudflare\.com|cdnjs\.cloudflare\.com|gstatic\.com|googleapis\.com|pinimg\.com|amazonaws\.com|cloudfront\.net|fastly\.net|jsdelivr\.net|unpkg\.com|gravatar\.com|wp\.com|wordpress\.org|creativecommons\.org|mozilla\.org|apache\.org|opensource\.org|mit\.edu|spdx\.org)$/i;

/** منصات مشتركة لا تمثّل نطاقاً خاصاً بالهدف، بل يُحتفظ برابط المستخدم الكامل داخلها */
const SHARED_PLATFORM_ROOTS = [
  "github.io",
  "gitlab.io",
  "tangled.org",
  "tangled.sh",
  "pages.dev",
  "vercel.app",
  "arcada.app",
  "lovable.app",
  "bolt.host",
  "netlify.app",
  "web.app",
  "firebaseapp.com",
  "herokuapp.com",
  "onrender.com",
  "railway.app",
  "fly.dev",
  "workers.dev",
  "replit.app",
  "glitch.me",
  "substack.com",
  "medium.com",
  "wordpress.com",
  "blogspot.com",
  "tumblr.com",
  "ghost.io",
  "hashnode.dev",
  "notion.site",
  "Notion.so".toLowerCase(),
  "carrd.co",
  "linktr.ee",
  "beacons.ai",
  "bento.me",
  "bio.link",
  "solo.to",
  "lnk.bio",
  "campsite.bio",
  "taplink.cc",
  "allmylinks.com",
  "about.me",
  "patreon.com",
  "ko-fi.com",
  "buymeacoffee.com",
  "gumroad.com",
  "itch.io",
  "bandcamp.com",
  "soundcloud.com",
  "spotify.com",
  "vimeo.com",
  "twitch.tv",
  "discord.gg",
  "discord.com",
  "reddit.com",
  "linkedin.com",
  "pinterest.com",
  "flickr.com",
  "behance.net",
  "dribbble.com",
  "deviantart.com",
  "artstation.com",
  "unsplash.com",
  "500px.com",
  "steamcommunity.com",
  "chess.com",
  "lichess.org",
  "roblox.com",
  "npmjs.com",
  "pypi.org",
  "crates.io",
  "rubygems.org",
  "hub.docker.com",
  "huggingface.co",
  "kaggle.com",
  "gitlab.com",
  "bitbucket.org",
  "codeberg.org",
  "sourceforge.net",
  "launchpad.net",
  "dev.to",
  "stackoverflow.com",
  "stackexchange.com",
  "news.ycombinator.com",
  "keybase.io",
  "orcid.org",
  "researchgate.net",
  "academia.edu",
  "goodreads.com",
  "letterboxd.com",
  "last.fm",
  "paypal.me",
  "cash.app",
  "venmo.com",
  "opensea.io",
  "duolingo.com",
  "gravatar.com",
  "speedrun.com",
  "namemc.com",
];

export function isSharedPlatformHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^www\./, "");
  return SHARED_PLATFORM_ROOTS.some((r) => h === r || h.endsWith(`.${r}`));
}

/** يحوّل رابطاً إلى مرشّح: حساب منصّة، أو رابط شخصي على منصة مشتركة، أو نطاق خاص بالهدف */
export function urlToCandidate(
  url: string,
  confidence: number,
  origin: Origin,
  relation = "link",
  data: Record<string, unknown> = {},
): Candidate | null {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  // منشور X ليس ملف الحساب: نحتفظ به كرابط دليل مستقل ولا نُشغّل وحدات الملف على صاحبه تلقائياً.
  if (isXPostUrl(url)) {
    return {
      type: "url",
      value: url,
      label: "منشور X",
      relation,
      confidence,
      origin,
      corroborated: origin === "self",
      terminal: true,
      data: { ...data, platform: "x", kind: "x_post", post_url: url },
    };
  }
  const c = classifyUrl(url);
  if (c) {
    return {
      type: c.type,
      value: c.value,
      label: c.platform,
      relation,
      confidence,
      origin,
      corroborated: origin === "self",
      data: { ...data, platform: c.platform, url: c.url, linkHub: c.linkHub || undefined },
    };
  }
  const h = hostOf(url);
  if (!h) return null;
  // نطاقات داخلية أو محلية أو أصول/CDN ليست لها علاقة بالهدف (مثل localhost أو static.cdn...)
  if (!h.includes(".") || /(^|\.)(localhost|local|internal|localdomain|example|test|invalid)$/.test(h)) return null;
  if (/^(static|cdn|assets|fonts|ajax|img|images)\d*\./.test(h)) return null;
  if (SHORTENERS.test(h)) return null;
  if (NOISE_DOMAINS.test(h)) return null;

  // إن كان الرابط على استضافة/منصة مشتركة (مثل user.github.io أو buymeacoffee.com/user) نحتفظ بالرابط الكامل ولا نحوله إلى نطاق عام
  // منصة غير معروفة لكن مسارها ملف مستخدم صريح (‎/@x ‏· ‎/danabra.mov ‏· ‎/did:plc:…) ← رابط الملف لا نطاق المنصة
  const profilePath = /^https?:\/\/[^/]+\/(?:@[\w.-]{2,40}|did:plc:[a-z0-9]{20,}|[a-z0-9-]{2,30}\.(?:bsky\.social|[a-z]{2,12}))\/?(?:[?#].*)?$/i.test(url) && !/\.(?:html?|php|aspx?|jsp|pdf|xml|txt|json|png|jpe?g|gif|webp|svg|js|css|zip|mp[34])\/?(?:[?#].*)?$/i.test(url);
  if (isSharedPlatformHost(h) || profilePath) {
    try {
      const u = new URL(url);
      const isUserSubdomain = SHARED_PLATFORM_ROOTS.some((r) => h !== r && h.endsWith(`.${r}`));
      const cleanPath = u.pathname.replace(/\/+$/, "");
      if (isUserSubdomain || (cleanPath && cleanPath.length > 1 && cleanPath.split("/").length <= 3)) {
        return {
          type: "url",
          value: url,
          label: h,
          relation,
          confidence: Math.max(45, confidence - 4),
          origin,
          corroborated: origin === "self",
          data: { ...data, sharedPlatform: true },
        };
      }
    } catch {
      /* ignore */
    }
    return null;
  }

  return {
    type: "domain",
    value: h,
    relation,
    confidence,
    origin,
    corroborated: origin === "self",
    data: { ...data, url },
  };
}

/**
 * نتائج X المباشرة قد تحمل عنواناً عاماً مثل «X»، بينما يحمل المقتطف الاسم/المعرف.
 * هذه ليست مصادقة على الهوية: هي فقط مرشّح ملف قابل للمراجعة مع الدليل الذي أعاده محرك البحث.
 */
export function directProfileSearchLead(input: {
  url: string;
  title?: string;
  snippet?: string;
  target: string;
  targetType: string;
  relevant: boolean;
  engines?: string[];
}): Candidate | null {
  if (!input.relevant || input.targetType !== "name") return null;
  const cls = classifyUrl(input.url);
  if (!cls || cls.platform !== "x" || isXPostUrl(input.url)) return null;
  const title = (input.title ?? "").replace(/\s+/g, " ").trim();
  // عنوان X العام لا يحمل اسماً يمكن الوثوق به؛ لا نستخدم هذا المسار للعناوين الوصفية العادية.
  if (!/^(?:x|twitter|x\s*[|/\-·]\s*twitter|twitter\s*[|/\-·]\s*x)$/i.test(title)) return null;
  const target = normAr(input.target).toLowerCase().trim();
  const snippet = normAr(input.snippet ?? "").toLowerCase();
  if (target.length < 3 || !snippet.includes(target)) return null;
  const quote = (input.snippet ?? "").replace(/\s+/g, " ").trim().slice(0, 220);
  if (!quote) return null;
  return {
    type: cls.type,
    value: cls.value,
    label: `${cls.platform} — مرشّح من مقتطف البحث`,
    relation: "ملف X مباشر يدعمه مقتطف بحث يحمل اسم الهدف — يحتاج تحققاً مستقلاً",
    confidence: 54,
    origin: "search",
    corroborated: false,
    data: {
      platform: cls.platform,
      url: cls.url,
      via: (input.engines ?? []).join("+"),
      review_required: true,
      snippet_supported: true,
      evidence: { quote, url: input.url, from: "مقتطف نتيجة بحث لملف X" },
    },
  };
}

/** مرشّحون من نص سيرة/وصف يخص الهدف نفسه (مربوط بمنجم النصوص المتقدم لالتقاط النطاقات العارية والروابط المكسورة والحسابات المسمّاة) */
export function textCandidates(text: string, base: number, origin: Origin, relation = "bio"): Candidate[] {
  const out: Candidate[] = [];
  if (!text) return out;
  const corr = origin === "self";
  for (const e of extractEmails(text)) {
    out.push({ type: "email", value: e, relation, confidence: base, origin, corroborated: corr });
  }
  for (const p of extractPhones(text)) {
    out.push({ type: "phone", value: p, relation, confidence: base - 4, origin, corroborated: corr });
  }
  for (const w of extractCryptoAddresses(text)) {
    out.push({
      type: "crypto",
      value: w.address,
      label: w.type.toUpperCase(),
      relation: `${relation} (محفظة ${w.type.toUpperCase()})`,
      confidence: base - 2,
      origin,
      corroborated: corr,
    });
  }
  for (const u of extractUrls(text)) {
    const c = urlToCandidate(u, base - 4, origin, relation);
    if (c) out.push(c);
  }
  // دمج مخرجات منجم النصوص المتقدم (النطاقات بلا مخطط مثل (ant.xo.je)، و https/ant.gav.ac، و wa.me، والحسابات المسمّاة)
  const mined = mineText(text, { kind: origin === "self" || origin === "link" ? "bio" : "own_post" });
  const seen = new Set(out.map((c) => `${c.type}:${String(c.value).toLowerCase()}`));
  for (const f of mined.findings) {
    if (f.credit || f.relatedAs) continue;
    if (f.type === "location" || f.type === "name") continue; // الأسماء والمواقع لها مسارات تحققها المستقلة
    if (f.data?.mention && !f.own) continue;
    const k = `${f.type}:${String(f.value).toLowerCase()}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({
      type: f.type,
      value: f.value,
      label: f.label,
      relation: `${relation} (${f.how})`,
      confidence: Math.max(48, Math.min(base, Math.round((base * f.certainty) / 94))),
      origin,
      corroborated: corr && (f.own || f.certainty >= 88),
      data: f.data,
    });
  }
  return out;
}

export function mentionCandidates(text: string, platformType: string, conf: number, relation = "mention"): Candidate[] {
  return extractHandles(text).map((h) => ({
    type: platformType,
    value: h,
    relation,
    confidence: conf,
    origin: "engage" as Origin,
  }));
}

/**
 * منجم النصوص الموحّد (ترقية 2026-12-21): يُخرج من أي نص مُلتقط
 * (منشور · تعليق · وصف فيديو · سيرة · رسالة قناة) كل ما يُستطاع التفرّع منه بذكاء:
 * بريد · هاتف · روابط/نطاقات · محافظ · حسابات @مذكورة — بلا أي طلب شبكة إضافي.
 * يستخدمه كل وحدات المحتوى/Socoal لتحويل النصوص إلى كيانات تتفرّع تلقائياً.
 */
export function mineTextCandidates(
  text: string,
  base: number,
  origin: Origin,
  relation: string,
  opts: { platformType?: string; maxHandles?: number; skipUrls?: boolean } = {},
): Candidate[] {
  if (!text) return [];
  const out = textCandidates(text, base, origin, relation);
  if (opts.skipUrls) {
    for (let i = out.length - 1; i >= 0; i--) {
      if (out[i].type === "url" || out[i].type === "domain") out.splice(i, 1);
    }
  }
  if (opts.platformType) {
    const seen = new Set(out.map((c) => `${c.type}:${String(c.value).toLowerCase()}`));
    const conf = Math.max(34, base - 16);
    for (const m of mentionCandidates(text, opts.platformType, conf, `${relation} — حساب مذكور`).slice(0, opts.maxHandles ?? 15)) {
      const k = `${m.type}:${String(m.value).toLowerCase()}`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push(m);
      }
    }
  }
  return out;
}

export function dedupeCandidates(list: Candidate[]): Candidate[] {
  const m = new Map<string, Candidate>();
  for (const c of list) {
    const k = `${c.type}:${String(c.value).toLowerCase()}`;
    const ex = m.get(k);
    if (!ex || ex.confidence < c.confidence || (c.corroborated && !ex.corroborated)) {
      m.set(k, { ...ex, ...c, confidence: Math.max(ex?.confidence ?? 0, c.confidence), corroborated: Boolean(ex?.corroborated || c.corroborated) });
    }
  }
  return [...m.values()];
}

export function fullAvatar(u?: string | null): string | undefined {
  if (!u) return undefined;
  if (/default_profile_images/i.test(u)) return undefined;
  return u.replace(/_(?:normal|bigger|mini|200x200|400x400)(\.\w+)$/, "$1");
}

export function profileUrlFor(type: string, value: string): string | null {
  return entityUrl(type, value);
}

/** P-20: إزالة الوسوم + فكّ كل كيانات HTML (المسمّاة والرقمية: &middot; &#x27; …) */
export function stripTags(s: string): string {
  return decodeEntities(s.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * P-19: قائمة منع «اقتراحات المنصة» — حسابات المشاهير التي تحقنها المنصات (Instagram/TikTok/X)
 * في كتل «مقترح لك/قد يعجبك» فتُلتقط خطأً كجهات اتصال. لا تُقبل آلياً إلا إن أكّدتها وحدة صراحةً.
 */
export const PLATFORM_SUGGESTION_DENY = new Set([
  "jennierubyjane", "lalalalisa_m", "selenagomez", "daddyyankee", "rauwalejandro", "livbedumb", "cristiano", "leomessi", "kyliejenner",
  "therock", "arianagrande", "kimkardashian", "beyonce", "khloekardashian", "justinbieber", "kendalljenner", "natgeo", "taylorswift",
  "virat.kohli", "jlo", "nickiminaj", "kourtneykardash", "mileycyrus", "neymarjr", "katyperry", "zendaya", "iamcardib", "kevinhart4real",
  "badgalriri", "ddlovato", "billieeilish", "champagnepapi", "badbunnypr", "sooyaaa__", "roses_are_rosie", "bts.bighitofficial",
  "blackpinkofficial", "elonmusk", "barackobama", "nasa", "instagram", "tiktok", "youtube", "x", "twitter", "facebook", "meta", "google",
  "mrbeast", "khaby.lame", "charlidamelio", "addisonre", "bellapoarch", "zachking", "willsmith", "dualipa", "shakira", "karolg",
]);

export function isPlatformSuggestionDenied(type: string, value: string): boolean {
  if (!(type === "username" || type === "account" || type.endsWith("_account"))) return false;
  const h = value
    .toLowerCase()
    .replace(/^https?:\/\/[^/]+\//, "")
    .replace(/^@/, "")
    .replace(/[/?#].*$/, "");
  return PLATFORM_SUGGESTION_DENY.has(h);
}

const squashId = (x: string) => normAr(x).toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/**
 * حساب وصلنا إليه من رابط/سمة أعلنها الهدف. ما جاء من نتيجة بحث أو تطابق صورة أو إشارة عابرة يحتاج دليلاً مستقلاً
 * (كان كل ما ليس «تطابق معرّف» يُعدّ مؤكّداً، فتصير نتائج البحث عن كلمة عامة حسابات للهدف)
 */
export function isDirectlyLinked(e: { depth: number; data?: Record<string, unknown> | null }): boolean {
  if (e.depth === 0 || e.data?.corroborated === true) return true;
  const o = e.data?.origin;
  return !(o === "handle_match" || o === "search" || o === "engage" || o === "infra" || o === "friend" || o === "media" || o === "archive" || e.data?.image_match);
}

const NOT_DECLARING_MODULES = new Set(["image_reverse", "image_osint", "web_search", "ddg_search", "name_pivot", "username_enum", "wmn_enum", "pivot", "web_content", "dev_packages"]);
/** هل العلاقة إعلان من صاحب الحساب نفسه (سيرة/حقل روابط/ملف) لا ذكر عابر أو اكتشاف بالبحث؟ */
export function declaresIdentity(module: string | null | undefined, relation: string | null | undefined, targetOrigin: string | undefined): boolean {
  if (!["self", "link", "archive"].includes(targetOrigin ?? "")) return false;
  if (NOT_DECLARING_MODULES.has(String(module ?? ""))) return false;
  return !/تفاعل|تعليق|علّق|معلّق|إشارة|صديق|متابِع|متابَع|مشروع|منظمة|جهة أخرى|شخص مرتبط|منشور|اقتراح|مشهور|مذكور|صاحب صفحة/.test(String(relation ?? ""));
}

/** حساب الموقع الناشر نفسه: @eggheadio في egghead.io، ‏@PodRocketpod في podrocket.logrocket.com، ‏@reactpodcast في changelog.com/reactpodcast */
export function isSiteBrand(pageUrl: string, account: string): boolean {
  const h = squashId(account.replace(/^https?:\/\/[^/]+\//, ""));
  if (h.length < 4) return false;
  let labels: string[] = [];
  try {
    const u = new URL(pageUrl);
    labels = [...u.hostname.replace(/^www\./, "").split(".").slice(0, -1), u.pathname.split("/").filter(Boolean)[0] ?? ""].map(squashId);
    if (h === squashId(u.hostname.replace(/^www\./, ""))) return true;
  } catch {
    return false;
  }
  return labels.some((l) => l.length >= 4 && (h.includes(l) || l.includes(h)));
}

/** بريد الموقع الناشر (support@egghead.io في egghead.io) لا بريد الهدف — إلا إن كان النطاق يحمل اسم الهدف نفسه */
export function isPublisherMail(pageUrl: string, email: string, target: string): boolean {
  const host = hostOf(pageUrl).replace(/^www\./, "");
  const [local, dom] = email.toLowerCase().split("@");
  if (!host || !dom || !(host === dom || host.endsWith(`.${dom}`) || dom.endsWith(`.${host}`))) return false;
  const label = squashId(dom.split(".")[0]);
  const t = squashId(target.split("@")[0]);
  if (t.length >= 4 && (label.includes(t) || t.includes(label) || squashId(local).includes(t))) return false;
  return /^(?:info|support|help|contact|admin|editor|editors|press|news|sales|hello|hi|team|office|security|abuse|privacy|legal|webmaster|noreply|no-reply|marketing|ads|jobs|careers|feedback|service|mail)\d*$/.test(local);
}

/** هل يشبه المعرّف اسم الشخص (dan_abramov2 ← Dan Abramov)؟ للأسماء اللاتينية فقط؛ null = لا يُحسم */
export function handleFitsName(handle: string, name: string): boolean | null {
  const toks = name.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").split(/[^\p{L}]+/u).filter((t) => t.length >= 3);
  if (!toks.length || !/^[a-z\s.'-]+$/i.test(name.normalize("NFD").replace(/\p{M}/gu, ""))) return null;
  if (/^UC[\w-]{22}$/.test(handle)) return null;
  const h = squashId(handle.replace(/^https?:\/\/[^/]+\//, ""));
  return toks.some((t, i) => (t.length >= 4 || i > 0) && h.includes(t));
}

/** هل يذكر النص أياً من معرّفات الهدف أو أسمائه المؤكّدة (بتجاهل الفواصل: ksa.hack01 = ksa_hack01)؟ */
export function mentionsAnchor(anchor: { handles: Set<string>; names: Set<string> }, ...texts: unknown[]): boolean {
  const text = texts.filter((x) => typeof x === "string").join(" ");
  const hay = squashId(text);
  if (!hay) return false;
  for (const h of anchor.handles) {
    const q = squashId(h);
    if (q.length >= 5 ? hay.includes(q) : q.length >= 3 && new RegExp(`(?<![\\p{L}\\p{N}])${q}(?![\\p{L}\\p{N}])`, "iu").test(text)) return true;
  }
  for (const n of anchor.names) {
    const q = squashId(n);
    if (q.length >= 7 && /\s/.test(n.trim()) && hay.includes(q)) return true;
  }
  return false;
}

/** في صفحة ملف على منصة، روابط حسابات أخرى على المنصة نفسها هي متابَعون/مشاريع/قوائم لا حسابات أخرى لصاحبها */
export function isSamePlatformPeer(pageUrl: string, social: { platform: string; value: string; relMe?: boolean }): boolean {
  if (social.relMe) return false;
  const page = classifyUrl(pageUrl);
  const host = hostOf(pageUrl);
  const plat = page?.platform ?? (/(^|\.)gist\.github\.com$/.test(host) ? "github" : "");
  if (!plat || plat !== social.platform) return false;
  const hv = squashId(social.value.replace(/^https?:\/\/[^/]+\//, ""));
  return !squashId(pageUrl).includes(hv);
}

/**
 * صفحة ملف على منصة (leakix.net/u/x · poe.com/profile/x) تعرض في إطارها حسابات المنصة نفسها وبريدها:
 * «leak_ix» و«poe_platform» و«sec@leakix.net» تخص الموقع لا صاحب الملف. الموقع الشخصي (بلا اسم الهدف في المسار) لا تشمله القاعدة.
 */
export function isHostOwned(parent: { type: string; value: string }, cand: { type: string; value: string }): boolean {
  if (parent.type !== "account" && parent.type !== "url") return false;
  let host = "";
  let segs: string[] = [];
  try {
    const u = new URL(parent.value);
    host = u.hostname.replace(/^www\./, "").toLowerCase();
    segs = u.pathname.split("/").filter(Boolean);
  } catch {
    return false;
  }
  if (parent.type === "url" && !/\/(?:u|user|users|profile|profiles|member|members|author|people|in|@[^/]+)\b/i.test(`/${segs.join("/")}`)) return false;
  if (!segs.length) return false;
  const parts = host.split(".");
  const sld = (parts.length > 2 && parts[parts.length - 2].length <= 3 ? parts[parts.length - 3] : parts[parts.length - 2]) ?? "";
  if (sld.length < 3) return false;
  const sq = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const owner = sq(segs[segs.length - 1]);
  const own = sq(sld);
  if (owner.includes(own)) return false; // معرّف الهدف نفسه يحوي اسم الموقع
  if (cand.type === "email") {
    const [local, dom] = cand.value.toLowerCase().split("@");
    return Boolean(dom && (dom === host || host.endsWith(`.${dom}`) || dom.endsWith(`.${host}`)) && sq(local) !== owner);
  }
  if (cand.type === "domain") return cand.value.toLowerCase().replace(/^www\./, "") === host;
  if (!(cand.type === "username" || cand.type === "account" || cand.type.endsWith("_account") || cand.type === "youtube_channel" || cand.type === "url")) return false;
  let h = cand.value;
  if (/^https?:/i.test(h)) {
    try {
      const u = new URL(h);
      const p = u.pathname.split("/").filter(Boolean);
      if (cand.type === "url" && (p.length > 2 || !/linkedin|facebook|instagram|twitter|x\.com|youtube|t\.me|discord|threads|reddit|github|tiktok/i.test(u.hostname))) return false;
      h = p[p.length - 1] ?? "";
    } catch {
      return false;
    }
  } else if (h.includes("@") && !h.startsWith("@")) h = h.split("@")[0];
  const x = sq(h);
  return x === own || (x.startsWith(own) && /^(?:platform|app|apps|hq|official|com|io|net|org|team|support|help|inc|social|dev|status|news|global|ai|media|community)$/.test(x.slice(own.length))) || (x.endsWith(own) && /^(?:the|get|use|join|team|official|ask|hey|we|we_are|weare)$/.test(x.slice(0, -own.length)));
}

/** P-19: وسم مرشّح بأنه «اقتراح منصة» إن طابق قائمة المنع — يُسقطه المُشغّل ويُعدّه في الإحصاءات */
export function markSuggested<T extends { type: string; value: string; data?: Record<string, unknown> }>(c: T): T {
  if (!isPlatformSuggestionDenied(c.type, c.value)) return c;
  return { ...c, data: { ...(c.data ?? {}), suggested_by_platform: true } };
}

export function daysSince(dateStr?: string | null): number | null {
  if (!dateStr) return null;
  const t = Date.parse(dateStr);
  if (Number.isNaN(t)) return null;
  return Math.max(0, Math.round((Date.now() - t) / 86400000));
}

export function isoDate(d?: string | number | null): string | null {
  if (d == null || d === "") return null;
  const t = typeof d === "number" ? (d < 1e12 ? d * 1000 : d) : Date.parse(d);
  if (Number.isNaN(t)) return null;
  return new Date(t).toISOString();
}

/* ----------------------------- التحقق المتقاطع مع الهوية المرجعية (Anchor Corroboration) ----------------------------- */

const normStr = (s: string) => normAr(s).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
export function bioRareTokens(bio: string): string[] {
  const stop = new Set([
    "the", "and", "for", "with", "from", "that", "this", "have", "are", "was", "not", "you", "your", "all", "can", "out", "about", "more", "my", "me", "in", "on", "at", "to", "of", "is", "it",
    "software", "engineer", "developer", "student", "founder", "creator", "building", "working", "love", "life", "world", "official", "account", "follow", "views", "own",
    "في", "من", "الي", "علي", "عن", "مع", "هذا", "هذه", "الذي", "التي", "انا", "نحن", "هو", "هي", "كان", "لا", "ما", "كل", "بين", "حتي", "عند", "غير", "بعض", "ذلك", "هنا", "هناك",
    "حساب", "رسمي", "للتواصل", "تابع", "متابعه", "قناه", "صفحه", "شخصي", "مهندس", "مطور", "موسس", "صانع", "محتوي", "مرحبا",
  ]);
  return normStr(bio)
    .split(" ")
    .filter((w) => w.length >= 4 && !stop.has(w) && !/^\d+$/.test(w));
}

export interface CorroborationSignal {
  corroborated: boolean;
  boost: number;
  reasons: string[];
  conflict?: boolean;
}

/**
 * يقارن بيانات حساب مكتشف بتشابه المعرّف مع البصمة المرجعية المؤكّدة للهدف:
 * - إن تطابق مفتاح SSH أو البريد أو نطاق خاص أو رابط متبادل أو بصمة الصورة الشخصية أو الاسم الكامل → يؤكَّد الحساب!
 * - إن كان للحساب اسم بشري مختلف تماماً عن الاسم المؤكّد للهدف ولا يوجد أي خيط مشترك → يُوسَم كتضارب محتمل (تشابه أسماء).
 */
export function corroborateAgainstAnchor(
  anchor: AnchorProfile,
  probe: {
    displayName?: string | null;
    bio?: string | null;
    emails?: string[];
    links?: string[];
    avatarDhash?: string | null;
    sshFingerprints?: string[];
  },
): CorroborationSignal {
  const reasons: string[] = [];
  let boost = 0;

  // 1. تطابق بصمة مفتاح SSH (حتمي رياضياً)
  for (const fp of probe.sshFingerprints ?? []) {
    if (anchor.sshFingerprints.has(fp)) {
      reasons.push("نفس مفتاح التشفير SSH (تطابق قاطع)");
      boost += 38;
      break;
    }
  }

  // 2. تطابق بريد إلكتروني مؤكّد
  for (const em of probe.emails ?? []) {
    if (anchor.emails.has(em.toLowerCase())) {
      reasons.push(`نفس البريد المؤكّد (${em})`);
      boost += 34;
      break;
    }
  }

  // 3. رابط خارجي يشير إلى نطاق الهدف أو أحد معرّفاته المؤكدة
  for (const rawLink of probe.links ?? []) {
    const h = hostOf(rawLink);
    if (h && anchor.domains.has(h)) {
      reasons.push(`يشير إلى نطاق الهدف (${h})`);
      boost += 30;
      break;
    }
    const cls = classifyUrl(rawLink);
    if (cls && anchor.handles.has(cls.handle.toLowerCase())) {
      reasons.push(`يرتبط بحساب الهدف (${cls.platform}:${cls.handle})`);
      boost += 28;
      break;
    }
  }

  // 4. البصمة البصرية الإدراكية للصورة الشخصية (dHash)
  if (probe.avatarDhash && anchor.avatarDhashes.size > 0) {
    let minD = 64;
    for (const ah of anchor.avatarDhashes) {
      const d = dHashDistance(probe.avatarDhash, ah);
      if (d < minD) minD = d;
    }
    if (minD <= 6) {
      reasons.push(`نفس الصورة الشخصية بصرياً (dHash Δ=${minD})`);
      boost += 30;
    } else if (minD <= 9) {
      reasons.push(`صورة شخصية متشابهة جداً (dHash Δ=${minD})`);
      boost += 18;
    }
  }

  // 5. تطابق الاسم الظاهر الكامل
  let nameMatched = false;
  let nameConflict = false;
  if (probe.displayName) {
    const pn = normStr(probe.displayName);
    if (pn.length >= 4 && anchor.names.size > 0) {
      for (const an of anchor.names) {
        if (an === pn) {
          reasons.push(`نفس الاسم الظاهر (${probe.displayName})`);
          boost += 24;
          nameMatched = true;
          break;
        }
        const aWords = new Set(an.split(" ").filter((w) => w.length >= 3));
        const pWords = pn.split(" ").filter((w) => w.length >= 3);
        const common = pWords.filter((w) => aWords.has(w));
        if (common.length >= 2 || (common.length === 1 && aWords.size === 1 && pWords.length === 1)) {
          reasons.push(`تقاطع في الاسم (${common.join(" ")})`);
          boost += 14;
          nameMatched = true;
          break;
        }
      }
      // إن كان للهدف اسم حقيقي معروف من كلمتين+ وللحساب المفحوص اسم حقيقي مختلف كلياً بلا أي كلمة مشتركة
      if (!nameMatched && pn.split(" ").length >= 2 && [...anchor.names].some((an) => an.split(" ").length >= 2)) {
        nameConflict = true;
      }
    }
  }

  // 6. تقاطع الكلمات المميزة في السيرة الذاتية
  if (probe.bio && anchor.bioTokens.size >= 3) {
    const toks = bioRareTokens(probe.bio);
    const shared = [...new Set(toks.filter((t) => anchor.bioTokens.has(t)))];
    if (shared.length >= 2) {
      reasons.push(`تقاطع مميز في السيرة (${shared.slice(0, 3).join("، ")})`);
      boost += 16;
    }
  }

  const corroborated = boost >= 22;
  return {
    corroborated,
    boost: Math.min(38, boost),
    reasons,
    conflict: !corroborated && nameConflict,
  };
}

/* ============================ فلتر الضجيج المركزي (يُطبَّق في admit لكل الوحدات) ============================ */

/** أصول واجهات المنصات (شعارات/أيقونات/مؤشرات تحميل/أوسمة/بكسلات تتبّع) — ليست أدلة عن الهدف */
/** خدمات واجهة تُحقن في كل موقع (لافتة الكوكيز، التحليلات، شبكات التوزيع) */
const INFRA_DOMAIN_RE = /(?:^|\.)(?:cdn-cookieyes|cookieyes|cookielaw|onetrust|cookiebot|usercentrics|gstatic|googletagmanager|google-analytics|googleapis|doubleclick|cloudflareinsights|jsdelivr|unpkg|cdnjs|bootstrapcdn|fontawesome|hotjar|recaptcha|hcaptcha|gravatar|wp)\.(?:com|net|org|io)$/i;
const ASSET_IMAGE_RE =
  /default_open_graph|(githubassets\.com|assets-cdn\.github\.com|github\.com\/images\/|static\.licdn\.com|media\.licdn\.com\/dms\/image\/.*company-logo|linkedin\.com\/(img|scds)\/|static\d*\.linkedin\.com|abs\.twimg\.com|abs-0\.twimg\.com|ton\.twimg\.com\/(tfw|tweetdeck)|ttv-static-metadata|static-cdn\.jtvnw\.net\/(ttv-static|ttv-boxart|jtv_user_pictures\/[^/]*-profile_banner-)|static\.xx\.fbcdn\.net\/rsrc\.php|fbstatic|instagram\.com\/static\/|static\.cdninstagram\.com\/rsrc|ssl\.gstatic\.com|www\.gstatic\.com|youtube\.com\/img\/|yt3\.ggpht\.com\/[^/]*=s\d{1,2}-|s\.ytimg\.com\/yts\/img|redditstatic\.com|pastebin\.com\/(i|themes)\/|cdn\.sstatic\.net|wikimedia\.org\/static|\/(spinners?|sprites?|emoji|emojis|icons?|favicons?|badges?|achievements|logos?|flags|placeholders?)\/|(^|[\/_\-.])(favicon|sprite|spinner|loader|loading|logo|placeholder|default[-_]?avatar|blank|spacer|pixel|tracker|1x1|transparent)([\/_\-.]|$)|\/tracker\.gif|\.svg(\?|$)|\.ico(\?|$))/i;

/** روابط لا تمثّل محتوى (جدران دخول/صفحات تسجيل/روابط فحص ومشاركة/محركات أرشفة كواجهة) */
const NOISE_URL_RE =
  /(linkedin\.com\/(authwall|login|signup|checkpoint|uas\/)|\/login(\.php)?([?#/]|$)|\/signin([?#/]|$)|\/signup([?#/]|$)|accounts\.google\.com|facebook\.com\/(login|sharer|dialog|plugins|recover|checkpoint)|twitter\.com\/(intent|share|login|i\/flow)|x\.com\/(intent|share|login|i\/flow)|archive\.org\/wayback\/available|web\.archive\.org\/(save|cdx)\/|\/oauth2?\/|[?&](redirect_uri|return_to|next|continue)=|\/(privacy|terms|tos|cookies?|legal|help|support|about\/legal)([?#/]|$))/i;

export function isNoiseValue(type: string, value: string): string | null {
  const v = value.trim();
  if (type === "image" && ASSET_IMAGE_RE.test(v)) return "أصل واجهة منصة (شعار/أيقونة/تتبّع)";
  if ((type === "url" || type === "account") && NOISE_URL_RE.test(v)) return "رابط دخول/مشاركة/فحص — لا محتوى";
  if (type === "domain" && INFRA_DOMAIN_RE.test(v)) return "خدمة واجهة مضمّنة في الموقع لا نطاق للهدف";
  if (type === "account" && /archive\.org\/wayback\//i.test(v)) return "رابط فحص أرشيف وليس حساباً";
  return null;
}

/**
 * تحليل نمط النشاط من طوابع زمنية (منشورات/قصص/تعليقات): أول/آخر نشاط، توزيع الساعات (UTC) وأيام الأسبوع،
 * ساعات الذروة، وتقدير تقريبي للمنطقة الزمنية (بافتراض أن فترة الخمول الأطول ≈ النوم 02:00–07:00 محلياً).
 */
export function activityProfile(dates: (string | number | Date | null | undefined)[]) {
  const ts = dates
    .map((d) => {
      if (d instanceof Date) return d;
      if (d == null || d === "") return null;
      if (typeof d === "number") return new Date(d < 1e12 ? d * 1000 : d);
      if (/^\d+$/.test(d)) {
        const n = Number(d);
        return new Date(n < 1e12 ? n * 1000 : n);
      }
      return new Date(d);
    })
    .filter((d): d is Date => Boolean(d) && !Number.isNaN((d as Date).getTime()) && (d as Date).getFullYear() > 2005)
    .sort((a, b) => a.getTime() - b.getTime());
  if (!ts.length) return null;
  const byHour = Array(24).fill(0) as number[];
  const byDay = Array(7).fill(0) as number[];
  for (const d of ts) {
    byHour[d.getUTCHours()]++;
    byDay[d.getUTCDay()]++;
  }
  const days = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
  const peak = byHour.map((n, h) => ({ h, n })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n).slice(0, 3).map((x) => `${String(x.h).padStart(2, "0")}:00 UTC`);
  let tz: string | null = null;
  if (ts.length >= 8) {
    // أطول نافذة خمول متصلة بطول 5 ساعات
    let best = 0;
    let bestSum = Infinity;
    for (let s = 0; s < 24; s++) {
      let sum = 0;
      for (let k = 0; k < 5; k++) sum += byHour[(s + k) % 24];
      if (sum < bestSum) {
        bestSum = sum;
        best = s;
      }
    }
    let off = 2 - best;
    if (off > 12) off -= 24;
    if (off < -12) off += 24;
    tz = `UTC${off >= 0 ? "+" : ""}${off} تقريباً (نافذة الخمول ${String(best).padStart(2, "0")}:00–${String((best + 5) % 24).padStart(2, "0")}:00 UTC)`;
  }
  const spanDays = Math.max(1, Math.round((ts[ts.length - 1].getTime() - ts[0].getTime()) / 86400000));
  return {
    count: ts.length,
    first: ts[0].toISOString(),
    last: ts[ts.length - 1].toISOString(),
    span_days: spanDays,
    per_week: +((ts.length / spanDays) * 7).toFixed(2),
    by_hour_utc: byHour,
    by_weekday: Object.fromEntries(days.map((d, i) => [d, byDay[i]])),
    peak_hours: peak,
    timezone_estimate: tz,
    note: ts.length < 8 ? "عيّنة صغيرة — تقدير المنطقة الزمنية يحتاج 8 طوابع زمنية على الأقل" : undefined,
  };
}

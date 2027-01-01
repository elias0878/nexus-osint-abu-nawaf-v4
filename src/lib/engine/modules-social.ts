import { classifyUrl, entityUrl } from "@/lib/detect";
import { PLATFORMS, type InlineProfile, type Platform } from "./platforms";
import {
  corroborateAgainstAnchor,
  activityProfile,
  dedupeCandidates,
  fullAvatar,
  isoDate,
  mentionCandidates,
  mineTextCandidates,
  profileUrlFor,
  isPlatformSuggestionDenied,
  textCandidates,
  urlToCandidate,
  isSamePlatformPeer,
} from "./helpers";
import { fail, ok, type AnchorProfile, type Candidate, type ModuleCtx, type ModuleDef, type ModuleOutput } from "./types";
import {
  cleanProfileTitle,
  extractEmails,
  extractPersonNamesFromDisplay,
  fetchAvatarDhash,
  getJson,
  getKeys,
  handleEntropy,
  hostOf,
  http,
  isBoilerplate,
  isGenericName,
  looksLikeRealName,
  parsePage,
  parseSshKeys,
  pool,
  readerFetch,
  safeStr,
} from "./util";
import { multiSearch, xRealtimeSearch } from "./search-engines";
import { mineText } from "./text-miner";
import { analyzeUtterance, decodeSnowflakeIso } from "./discourse-intel";

/* ----------------------------- بوابة حماية الهوية من تشابه المعرّفات ----------------------------- */

async function gateHandleCollision(
  ctx: ModuleCtx,
  probe: {
    displayName?: string | null;
    bio?: string | null;
    avatarUrl?: string | null;
    emails?: string[];
    links?: string[];
    sshFingerprints?: string[];
  },
): Promise<{ allowIdentityPivot: boolean; corroborated: boolean; patch: Record<string, unknown>; boost: number }> {
  // P-28: لا ثقة ذاتية تلقائية لتطابق المعرّفات على منصات أخرى (origin === "handle_match") قبل إثبات الارتباط بالمرساة
  const _ev = String(ctx.entity.value ?? "").toLowerCase();
  const _seedHit = [...(ctx.seedHandles ?? [])].some((s) => s && _ev.includes(s.toLowerCase()));
  const isUnverifiedMatch = !(ctx.entity.depth === 0 || ctx.entity.data?.corroborated === true || (_seedHit && ctx.entity.data?.origin !== "handle_match"));
  const avatarDhash = probe.avatarUrl ? await fetchAvatarDhash(probe.avatarUrl, ctx.signal) : null;
  if (!isUnverifiedMatch) {
    return {
      allowIdentityPivot: true,
      corroborated: true,
      boost: 0,
      patch: { corroborated: true, ...(avatarDhash ? { avatarDhash } : {}) },
    };
  }
  const corr = corroborateAgainstAnchor(ctx.anchor, {
    displayName: probe.displayName,
    bio: probe.bio,
    emails: probe.emails,
    links: probe.links,
    avatarDhash,
    sshFingerprints: probe.sshFingerprints,
  });
  if (corr.corroborated) {
    return {
      allowIdentityPivot: true,
      corroborated: true,
      boost: corr.boost,
      patch: {
        corroborated: true,
        corroboration_reasons: corr.reasons,
        collision_warning: null,
        ...(avatarDhash ? { avatarDhash } : {}),
      },
    };
  }
  // تضارب نظام الكتابة: اسم ياباني/كوري/صيني/روسي… بينما أسماء الهدف المؤكّدة عربية/لاتينية (أو العكس) = شخص آخر غالباً
  const scriptOf = (s: string) =>
    /[\u3040-\u30ff\u4e00-\u9fff]/.test(s) ? "cjk" : /[\uac00-\ud7af]/.test(s) ? "korean" : /[\u0400-\u04ff]/.test(s) ? "cyrillic" : /[\u0e00-\u0e7f]/.test(s) ? "thai" : /[\u0590-\u05ff]/.test(s) ? "hebrew" : /[\u0600-\u06ff]/.test(s) ? "arabic" : /[a-z]/i.test(s) ? "latin" : "";
  const anchorNames = [...(ctx.anchor.names ?? [])].map(String);
  const probeScript = probe.displayName ? scriptOf(probe.displayName) : "";
  const anchorScripts = new Set(anchorNames.map(scriptOf).filter(Boolean));
  if (probeScript && anchorScripts.size && !anchorScripts.has(probeScript) && !["latin", "arabic"].includes(probeScript)) {
    corr.conflict = true;
  }
  const entropy = Number(ctx.entity.data?.handle_entropy ?? handleEntropy(ctx.entity.value));
  // إن لم يتأكد الحساب وكان هناك تضارب صريح بالاسم أو المعرّف شائعاً جداً → نمنع تلويث هوية الهدف بأسماء ومواقع الغرباء!
  const allow = !corr.conflict && entropy >= 76;
  return {
    allowIdentityPivot: allow,
    corroborated: false,
    boost: corr.conflict ? -14 : 0,
    patch: {
      corroborated: false,
      collision_warning: corr.conflict
        ? `تنبيه تشابه معرّفات: الاسم الظاهر (${probe.displayName}) يختلف عن الاسم المؤكّد للهدف بلا قرائن مشتركة`
        : "تشابه في اسم المستخدم فقط — لم يُؤكَّد ارتباطه بالهدف بعد",
      ...(avatarDhash ? { avatarDhash } : {}),
    },
  };
}

/* =============================== username_enum =============================== */

interface Control {
  at: number;
  status: number;
  normTitle: string;
  len: number;
  present: boolean;
  error: boolean;
}
const controlCache = new Map<string, Control>();

function rndName() {
  return `zq${Math.random().toString(36).slice(2, 9)}${Math.floor(Math.random() * 90 + 10)}`;
}

function normalizeProbeText(text: string, u: string): string {
  if (!u) return text;
  const esc = u.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(esc, "gi"), "__TARGET__");
}

function titleOf(t: string, u: string) {
  const raw = (t.match(/<title[^>]*>([^<]{0,200})/i)?.[1] ?? "").replace(/\s+/g, " ").trim();
  return normalizeProbeText(raw, u).toLowerCase();
}

function compileUserRegex(re: RegExp | undefined, u: string): RegExp | null {
  if (!re) return null;
  const esc = u.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(re.source.replace(/\{u\}/g, esc), re.flags);
}

async function probePlatform(p: Platform, u: string, signal: AbortSignal) {
  const url = p.url.replace(/\{u\}/g, encodeURIComponent(u));
  const r = await http(url, {
    timeout: 9500,
    signal,
    method: p.method ?? "GET",
    body: p.body ? p.body(u) : undefined,
    maxBytes: 450_000,
    headers: {
      accept: p.parse ? "application/json,text/html;q=0.9,*/*;q=0.8" : "text/html,application/json;q=0.9",
      ...(p.headers ?? {}),
    },
  });
  return { status: r.status, text: r.text, normTitle: titleOf(r.text, u), len: r.text.length, finalUrl: r.url };
}

async function getControl(p: Platform, signal: AbortSignal): Promise<Control> {
  const c = controlCache.get(p.name);
  if (c && Date.now() - c.at < 3600_000) return c;
  const fake = rndName().slice(0, 12);
  let res: Control;
  try {
    const r = await probePlatform(p, fake, signal);
    const pres = compileUserRegex(p.present, fake);
    res = { at: Date.now(), status: r.status, normTitle: r.normTitle, len: r.len, present: pres ? pres.test(r.text) : false, error: false };
  } catch {
    res = { at: Date.now(), status: 0, normTitle: "", len: 0, present: false, error: true };
  }
  controlCache.set(p.name, res);
  return res;
}

export interface EnumHit {
  platform: string;
  category: string;
  url: string;
  type: string;
  handle: string;
  verifiedMethod: "api" | "html";
  corroborated: boolean;
  corroborationReasons?: string[];
  displayName?: string;
  bio?: string;
  avatar?: string;
  location?: string;
  website?: string;
  email?: string;
  followers?: number;
  posts?: number;
  created?: string;
  extraLinks?: string[];
}

export async function enumerateUsername(u: string, signal: AbortSignal, anchor?: AnchorProfile, onlyPlatforms?: string[]) {
  const list = PLATFORMS.filter((p) => (!p.re || p.re.test(u)) && (!onlyPlatforms || onlyPlatforms.includes(p.name)));
  const hits: EnumHit[] = [];
  const skipped: string[] = [];
  const errors: string[] = [];
  let checked = 0;

  await pool(list, 12, async (p) => {
    if (signal.aborted) return;
    try {
      // المسار الأول: محلل API مخصص موثوق (لا يحتاج طلب تحكّم عشوائي)
      if (p.parse) {
        const r = await probePlatform(p, u, signal);
        checked++;
        const parsed: InlineProfile | null = p.parse(r.text, r.status, u);
        if (!parsed) {
          errors.push(`${p.name}:${r.status}`);
          return;
        }
        if (!parsed.exists) return;
        const handle = parsed.canonicalHandle ?? (p.type === "bluesky_account" ? `${u}.bsky.social`.toLowerCase() : u);
        const type = p.type ?? "account";
        const url =
          parsed.profileUrl ||
          (p.profileUrl ? p.profileUrl.replace(/\{u\}/g, encodeURIComponent(u)) : entityUrl(type, handle) || p.url.replace(/\{u\}/g, encodeURIComponent(u)));
        const links = [...(parsed.extraLinks ?? []), ...(parsed.website ? [parsed.website] : [])];
        const corr = anchor
          ? corroborateAgainstAnchor(anchor, {
              displayName: parsed.displayName,
              bio: parsed.bio,
              emails: parsed.email ? [parsed.email] : undefined,
              links,
            })
          : { corroborated: false, reasons: [] };
        hits.push({
          platform: p.name,
          category: p.cat,
          url,
          type,
          handle,
          verifiedMethod: "api",
          corroborated: corr.corroborated,
          corroborationReasons: corr.reasons.length ? corr.reasons : undefined,
          displayName: (() => {
            // «石川眞貴 on Duolingo» → «石川眞貴»: لاحقة اسم المنصة ليست جزءاً من الاسم
            const dn = (parsed.displayName ?? "").replace(new RegExp(`\\s*(?:\\bon\\b|[|\\-–—·•:])\\s*${p.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i"), "").replace(/['’]s\s+profile$/i, "").trim();
            return dn && !isGenericName(dn, u) ? dn : undefined;
          })(),
          bio: parsed.bio && !isBoilerplate(parsed.bio) ? parsed.bio.slice(0, 350) : undefined,
          avatar: parsed.avatar,
          location: parsed.location,
          website: parsed.website,
          email: parsed.email,
          followers: parsed.followers,
          posts: parsed.posts,
          created: parsed.created,
          extraLinks: parsed.extraLinks,
        });
        return;
      }

      // المسار الثاني: فحص HTML بنيوي مع تطبيع الاسم ومقارنة التحكّم العشوائي
      const ctl = await getControl(p, signal);
      if (ctl.error) {
        skipped.push(p.name);
        return;
      }
      const r = await probePlatform(p, u, signal);
      checked++;
      if (r.status === 429 || r.status === 999 || r.status >= 500 || r.status === 403 || r.status === 401) {
        errors.push(`${p.name}:${r.status}`);
        return;
      }
      if (r.status !== 200) return;
      // إن أعاد الموقع التوجيه لصفحة تسجيل الدخول أو الرئيسية
      if (/\/(login|signin|auth|404|error)(\/|\?|$)/i.test(r.finalUrl)) return;
      if (p.missing && p.missing.test(r.text)) return;

      const pres = compileUserRegex(p.present, u);
      if (pres) {
        if (ctl.present) {
          skipped.push(p.name);
          return;
        }
        if (!pres.test(r.text)) return;
      }
      // كشف صفحات Soft-404 التي تضع اسم المستخدم المطلوب في العنوان فقط
      if (ctl.status === 200 && (ctl.normTitle === r.normTitle || Math.abs(ctl.len - r.len) < Math.max(250, r.len * 0.05))) {
        skipped.push(p.name);
        return;
      }
      const type = p.type ?? "account";
      const url = (p.profileUrl ?? p.url).replace(/\{u\}/g, encodeURIComponent(u));
      hits.push({
        platform: p.name,
        category: p.cat,
        url,
        type,
        handle: u,
        verifiedMethod: "html",
        corroborated: false,
      });
    } catch (e) {
      if (!signal.aborted) errors.push(`${p.name}:${e instanceof Error ? e.message.slice(0, 30) : "err"}`);
    }
  });
  return { hits, skipped, errors, total: list.length, checked };
}

const usernameEnum: ModuleDef = {
  id: "username_enum",
  name: "مسح اسم المستخدم (واجهات API الموثّقة + كشف التفرّد)",
  category: "username",
  accepts: ["username"],
  description:
    "فحص دقيق عبر واجهات JSON/XML الرسمية لأكثر من 55 منصة رئيسية مع استخراج فوري للاسم والبايو والصورة والروابط، وحساب تفرّد المعرّف (Entropy) لفصل الحسابات المؤكّدة عن تشابه الأسماء.",
  async run(ctx) {
    const u = ctx.entity.value.replace(/^@/, "");
    const entropy = handleEntropy(u);
    // P-02: مستوى التركيز المُطبَّق فعلياً يُسجَّل من إعدادات التحقيق نفسها (لا قيمة افتراضية منفصلة)
    ctx.log("info", `username_enum: بدء مسح المنصات الموثّقة (تركيز ${ctx.opts.scope.focus}≥${ctx.opts.scope.minRelevance}) · تفرّد المعرّف ${entropy}`);
    const res = await enumerateUsername(u, ctx.signal, ctx.anchor);
    const cands: Candidate[] = [];

    // قاعدة الثقة: المعرّف النادر يأخذ ثقة أعلى، والحساب المؤكّد بأدلة متقاطعة يأخذ ثقة عالية ومباشرة (self)
    const baseConf = entropy >= 75 ? 74 : entropy >= 58 ? 64 : 52;

    for (const h of res.hits) {
      const isCorr = h.corroborated;
      const apiVerified = h.verifiedMethod === "api";
      // وجود مؤكد عبر API دليل قوي بحد ذاته: ثقة ≥78 حتى يعبر عتبة الوضع الصارم (62) ويترشّح للتحليل الكامل
      const conf = isCorr ? 90 : apiVerified ? Math.max(baseConf + 3, 78) : baseConf - 3;
      cands.push({
        type: h.type,
        value: h.type === "account" ? h.url : h.handle,
        label: h.platform,
        relation: isCorr ? `حساب مؤكّد (${h.corroborationReasons?.[0] ?? "تقاطع هوية"})` : apiVerified ? `وجود حساب مؤكد عبر API في ${h.platform}` : "تطابق اسم مستخدم",
        confidence: conf,
        origin: isCorr ? "self" : "handle_match",
        corroborated: isCorr,
        data: {
          platform: h.platform,
          category: h.category,
          url: h.url,
          verified_method: h.verifiedMethod,
          handle_entropy: entropy,
          corroborated: isCorr,
          // علم الوجود المؤكّد: يسمح بالتوسّع والتحليل حتى لو كان المعرّف منخفض التفرّد (مرشّح قوي — لا هوية مؤكّدة)
          existence_checked: isCorr || apiVerified,
          corroboration_reasons: h.corroborationReasons,
          displayName: h.displayName,
          // نصوص منصات جاهزة تُحقن فيها كلمة الهدف («Join 85ql on Roblox…» / «Learn languages by playing…»)
          // ليست وصفاً للحساب — تُرفض حتى لا تُعرض كبيانات الهدف.
          bio: h.bio && !isBoilerplate(h.bio) ? h.bio : undefined,
          avatar: h.avatar,
          location: h.location,
          followers: h.followers,
          posts: h.posts,
          created: h.created,
        },
      });
      // الاسم الظاهر المعلن في المنصة ككيان name — أسماء حقيقية تُبحث وتتفرّع (مثل «Настя З» في Duolingo)
      if (h.displayName && looksLikeRealName(h.displayName) && h.displayName.toLowerCase() !== h.handle?.toLowerCase()) {
        cands.push({ type: "name", value: h.displayName.slice(0, 80), relation: `الاسم الظاهر في ${h.platform}`, confidence: isCorr ? 84 : 62, origin: isCorr ? "self" : "handle_match", corroborated: isCorr, data: { platform: h.platform, handle: h.handle, url: h.url } });
      }
      // نطاق المنصة نفسها (duolingo.com من صفحة ملف Duolingo) ليس أصلاً للهدف — يُرفض في حلقة
      // الروابط أدناه حتى لا يتفرّع منه بحث يغرّق التحقيق بروابط الشركة (35+ رابط في اختبار 2026-12-21)
      const profHost = hostOf(h.url)?.replace(/^www\./, "").toLowerCase() ?? "";
      const sameHostDomain = (c: { type?: string; value?: string } | null | undefined): boolean => {
        if (!c || c.type !== "domain" || !profHost) return false;
        const a = String(c.value ?? "").replace(/^www\./, "").toLowerCase();
        return !!a && (a === profHost || profHost.endsWith(`.${a}`) || a.endsWith(`.${profHost}`));
      };
      // صفحة الملف نفسها كيان url قابل للقراءة والتعدين (web_content) — تفرّع أعمق من الإصابة المؤكّدة
      // (كيان url صريح — لا نطاق عام: نطاقات المنصات الكبرى تُنتج فروعاً مؤسسية ضجّة)
      if ((isCorr || apiVerified) && h.url && h.type === "account") {
        cands.push({
          type: "url",
          value: h.url,
          label: `صفحة ملف ${h.platform}`,
          relation: `صفحة ملف ${h.platform} (وجود مؤكد)`,
          confidence: isCorr ? 88 : 74,
          origin: isCorr ? "self" : "handle_match",
          corroborated: isCorr,
          data: { platform: h.platform, category: h.category, existence_checked: true, kind: "profile_page", source_hit: h.url },
        });
      }
      // إن كان الحساب مؤكّداً من لحظة المسح (مثلاً عبر براهين Keybase أو روابط HuggingFace/Dev.to/Linktree)، نُشعّب روابطه وبريده فوراً!
      if (isCorr || entropy >= 78) {
        if (h.email) {
          cands.push({ type: "email", value: h.email, relation: `بريد معلن في ${h.platform}`, confidence: isCorr ? 92 : 76, origin: "self", corroborated: isCorr });
        }
        for (const lk of [...(h.extraLinks ?? []), ...(h.website ? [h.website] : [])]) {
          const full = /^https?:/i.test(lk) ? lk : `https://${lk}`;
          const c = urlToCandidate(full, isCorr ? 90 : 74, "link", `رابط موثّق في ${h.platform}`);
          if (c && !sameHostDomain(c)) cands.push(c);
        }
      }
    }

    return ok(
      {
        username: u,
        handle_entropy: entropy,
        uniqueness_band: entropy >= 72 ? "مرتفع التفرّد (احتمال تصادم منخفض)" : entropy >= 52 ? "متوسط التفرّد" : "شائع جداً (يتطلب أدلة متقاطعة للتأكيد)",
        platforms_checked: res.checked,
        platforms_total: res.total,
        found: res.hits.length,
        corroborated_count: res.hits.filter((x) => x.corroborated).length,
        hits: res.hits.map((x) => ({ ...x, bio: x.bio && !isBoilerplate(x.bio) ? x.bio : undefined })),
        skipped_unreliable: res.skipped,
        errors: res.errors.slice(0, 20),
      },
      dedupeCandidates(cands),
      { engine: "api+structural-probe" },
    );
  },
};

/* =============================== X / Twitter =============================== */

interface FxUser {
  screen_name: string;
  name: string;
  description?: string;
  location?: string;
  followers?: number;
  following?: number;
  likes?: number;
  tweets?: number;
  media_count?: number;
  joined?: string;
  avatar_url?: string;
  banner_url?: string;
  id?: string;
  protected?: boolean;
  verification?: { verified?: boolean; type?: string };
  website?: { url?: string; display_url?: string } | null;
  birthday?: { day?: number; month?: number; year?: number };
}

const fxCache = new Map<string, { at: number; p: Promise<unknown> }>();
async function cached<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T> {
  const c = fxCache.get(key);
  if (c && Date.now() - c.at < ttl) return c.p as Promise<T>;
  const p = fn();
  fxCache.set(key, { at: Date.now(), p });
  if (fxCache.size > 400) fxCache.delete(fxCache.keys().next().value as string);
  try {
    const v = await p;
    if (v == null || (Array.isArray(v) && v.length === 0)) fxCache.delete(key);
    return v;
  } catch (e) {
    fxCache.delete(key);
    throw e;
  }
}

/* ---- بديل X الرسمي العام: syndication timeline-profile (يعمل حين يتعثّر fxtwitter أو يحجب خوادم السحابة) ---- */
interface SynTweet {
  id_str: string;
  full_text?: string;
  text?: string;
  note_tweet?: { note_tweet_results?: { result?: { text?: string } } };
  created_at: string;
  favorite_count?: number;
  reply_count?: number;
  retweet_count?: number;
  quote_count?: number;
  lang?: string;
  source?: string;
  permalink?: string;
  in_reply_to_screen_name?: string | null;
  in_reply_to_status_id_str?: string | null;
  quoted_status?: {
    id_str?: string;
    full_text?: string;
    text?: string;
    created_at?: string;
    user?: { screen_name?: string; name?: string };
  };
  user: { screen_name: string; name?: string; description?: string; location?: string; followers_count?: number; friends_count?: number; favourites_count?: number; statuses_count?: number; media_count?: number; created_at?: string; profile_image_url_https?: string; profile_banner_url?: string; id_str?: string; protected?: boolean; verified?: boolean; is_blue_verified?: boolean; entities?: { url?: { urls?: { expanded_url?: string; display_url?: string }[] } } };
  entities?: { media?: { media_url_https: string; type: string; ext_alt_text?: string }[] };
  extended_entities?: { media?: { media_url_https: string; type: string; ext_alt_text?: string; video_info?: { variants?: { url: string; content_type?: string }[] } }[] };
}

function cleanSourceClient(src?: string | null): string | null {
  if (!src) return null;
  const plain = src.replace(/<[^>]+>/g, "").trim();
  return plain || null;
}

async function syndicationProfile(handle: string, signal?: AbortSignal): Promise<{ user: FxUser | null; statuses: FxStatus[]; reachable: boolean }> {
  return cached(`syn:${handle.toLowerCase()}`, 300_000, async () => {
    const r = await http(`https://syndication.twitter.com/srv/timeline-profile/screen-name/${encodeURIComponent(handle)}`, {
      timeout: 12000,
      signal,
      trusted: true,
      maxBytes: 3_000_000,
      headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36" },
    }).catch(() => null);
    if (!r?.ok) return { user: null, statuses: [], reachable: false };
    const m = r.text.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
    if (!m) return { user: null, statuses: [], reachable: true };
    let entries: { content?: { tweet?: SynTweet } }[] = [];
    try {
      entries = JSON.parse(m[1])?.props?.pageProps?.timeline?.entries ?? [];
    } catch {
      return { user: null, statuses: [], reachable: true };
    }
    const tweets = entries.map((e) => e.content?.tweet).filter((t): t is SynTweet => Boolean(t?.id_str));
    const own = tweets.find((t) => t.user?.screen_name?.toLowerCase() === handle.toLowerCase());
    const su = own?.user;
    const user: FxUser | null = su
      ? {
          screen_name: su.screen_name,
          name: su.name ?? su.screen_name,
          description: su.description,
          location: su.location,
          followers: su.followers_count,
          following: su.friends_count,
          likes: su.favourites_count,
          tweets: su.statuses_count,
          media_count: su.media_count,
          joined: su.created_at || decodeSnowflakeIso(su.id_str) || undefined,
          avatar_url: su.profile_image_url_https?.replace("_normal", ""),
          banner_url: su.profile_banner_url,
          id: su.id_str,
          protected: su.protected,
          verification: { verified: Boolean(su.verified || su.is_blue_verified) },
          website: su.entities?.url?.urls?.[0]?.expanded_url ? { url: su.entities.url.urls[0].expanded_url, display_url: su.entities.url.urls[0].display_url } : null,
        }
      : null;
    const statuses: FxStatus[] = tweets.map((t) => {
      const media = t.extended_entities?.media ?? t.entities?.media ?? [];
      const fullTxt = t.note_tweet?.note_tweet_results?.result?.text ?? t.full_text ?? t.text ?? "";
      return {
        id: t.id_str,
        url: `https://x.com/${t.user.screen_name}/status/${t.id_str}`,
        text: fullTxt,
        created_at: t.created_at,
        created_timestamp: Math.floor(new Date(t.created_at).getTime() / 1000),
        likes: t.favorite_count,
        replies: t.reply_count,
        reposts: t.retweet_count,
        quotes: t.quote_count,
        lang: t.lang ?? null,
        source: cleanSourceClient(t.source),
        replying_to: t.in_reply_to_screen_name ? { screen_name: t.in_reply_to_screen_name } : null,
        replying_to_status: t.in_reply_to_status_id_str ?? null,
        quote: t.quoted_status
          ? {
              url: t.quoted_status.id_str && t.quoted_status.user?.screen_name ? `https://x.com/${t.quoted_status.user.screen_name}/status/${t.quoted_status.id_str}` : undefined,
              author: { screen_name: t.quoted_status.user?.screen_name, name: t.quoted_status.user?.name },
              text: t.quoted_status.full_text ?? t.quoted_status.text,
            }
          : undefined,
        author: { screen_name: t.user.screen_name, name: t.user.name },
        media: { all: media.map((x) => ({ type: x.type === "photo" ? "photo" : "video", url: x.media_url_https, thumbnail_url: x.media_url_https, altText: x.ext_alt_text })) },
      };
    });
    return { user, statuses, reachable: true };
  });
}

/** API X الرسمي (v2) — يُستخدم فقط عند ضبط المفتاح الاختياري X_BEARER_TOKEN (الأدق والأثبت ضد انهيار المرآت) */
async function xApiUser(handle: string, signal?: AbortSignal): Promise<FxUser | null> {
  const tok = (await getKeys()).X_BEARER_TOKEN;
  if (!tok) return null;
  const r = await http(
    `https://api.twitter.com/2/users/by/username/${encodeURIComponent(handle)}?user.fields=created_at,description,location,protected,public_metrics,url,verified,verified_type,profile_image_url,entities`,
    { timeout: 12000, signal, trusted: true, headers: { authorization: `Bearer ${tok}` } },
  ).catch(() => null);
  if (!r?.ok) return null;
  let data: Record<string, unknown> | undefined;
  try {
    data = (JSON.parse(r.text || "{}") as { data?: Record<string, unknown> }).data;
  } catch {
    return null;
  }
  if (!data) return null;
  const pm = (data.public_metrics ?? {}) as Record<string, number>;
  const ent = (data.entities ?? {}) as { url?: { urls?: { expanded_url?: string }[] } };
  return {
    id: String(data.id ?? ""),
    screen_name: String(data.username ?? handle),
    name: String(data.name ?? ""),
    description: typeof data.description === "string" ? data.description : "",
    location: typeof data.location === "string" ? data.location : "",
    followers: pm.followers_count ?? 0,
    following: pm.following_count ?? 0,
    tweets: pm.tweet_count ?? 0,
    likes: pm.like_count ?? 0,
    media_count: pm.media_count ?? 0,
    joined: typeof data.created_at === "string" ? data.created_at : "",
    protected: Boolean(data.protected),
    verification: { verified: Boolean(data.verified), type: typeof data.verified_type === "string" ? data.verified_type : undefined },
    website: ent.url?.urls?.[0]?.expanded_url ? { url: ent.url.urls[0].expanded_url } : null,
    avatar_url: typeof data.profile_image_url === "string" ? data.profile_image_url.replace(/_normal\./, "_400x400.") : undefined,
    banner_url: undefined,
  };
}

/** حالة الحساب ثلاثية: موجود (user) · غير موجود/موقوف مؤكّد (missing) · تعذّر التحقق مؤقتاً (لا هذا ولا ذاك) */
const fxPosCache = new Map<string, { at: number; user: FxUser }>();
export async function fxUserEx(handle: string, signal?: AbortSignal): Promise<{ user: FxUser | null; missing: boolean }> {
  const cleanH = handle.trim().replace(/^@/, "");
  const cKey = cleanH.toLowerCase();
  const hit = fxPosCache.get(cKey);
  if (hit && Date.now() - hit.at < 300_000) return { user: hit.user, missing: false };

  // (0) API X الرسمي إن وُجد مفتاح — قبل المرايا العامة
  const official = await xApiUser(cleanH, signal).catch(() => null);
  if (official) {
    fxPosCache.set(cKey, { at: Date.now(), user: official });
    return { user: official, missing: false };
  }
  let fx404 = false;
  for (let i = 0; i < 3; i++) {
    const r = await getJson<{ code?: number; user?: FxUser }>(`https://api.fxtwitter.com/${encodeURIComponent(cleanH)}`, {
      timeout: 12000,
      signal,
      trusted: true,
      noCache: i > 0,
      cacheTtlMs: i > 0 ? 0 : undefined,
    }).catch(() => null);
    if (r?.data?.user) {
      fxPosCache.set(cKey, { at: Date.now(), user: r.data.user });
      return { user: r.data.user, missing: false };
    }
    if (r && r.status === 404 && i >= 1) {
      fx404 = true;
      break;
    }
    await new Promise((res) => setTimeout(res, 500 + i * 350));
  }
  const syn = await syndicationProfile(cleanH, signal);
  if (syn.user) {
    fxPosCache.set(cKey, { at: Date.now(), user: syn.user });
    return { user: syn.user, missing: false };
  }
  return { user: null, missing: fx404 && syn.reachable };
}

export async function fxUser(handle: string, signal?: AbortSignal): Promise<FxUser | null> {
  return (await fxUserEx(handle, signal)).user;
}

interface FxStatus {
  id: string;
  url: string;
  text: string;
  raw_text?: { text?: string };
  created_at: string;
  created_timestamp?: number;
  likes?: number;
  replies?: number;
  reposts?: number;
  quotes?: number;
  views?: number | null;
  lang?: string | null;
  source?: string | null;
  replying_to?: { screen_name?: string; post?: string } | string | null;
  replying_to_status?: string | null;
  parent_tweet?: {
    id: string;
    url: string;
    author: string;
    author_name?: string;
    text: string;
    created_at?: string;
  } | null;
  author: { screen_name: string; name?: string };
  media?: { all?: { type: string; url: string; thumbnail_url?: string; altText?: string }[]; photos?: { url: string; altText?: string }[] };
  quote?: { url?: string; author?: { screen_name?: string; name?: string }; text?: string; created_at?: string };
  reposted_by?: unknown;
}

export async function fxStatuses(handle: string, pages: number, signal?: AbortSignal): Promise<FxStatus[]> {
  const cleanH = handle.trim().replace(/^@/, "");
  return cached(`fxs:${cleanH.toLowerCase()}:${pages}`, 300_000, async () => {
    const byId = new Map<string, FxStatus>();
    const addStatus = (s: FxStatus | null | undefined) => {
      if (!s?.id) return;
      const fullTxt = s.raw_text?.text && s.raw_text.text.length > (s.text?.length ?? 0) ? s.raw_text.text : s.text;
      const prev = byId.get(s.id);
      if (!prev || (fullTxt?.length ?? 0) > (prev.text?.length ?? 0)) {
        byId.set(s.id, { ...prev, ...s, text: fullTxt ?? "" });
      }
    };

    // 1) بالتوازي: syndication الرسمي (عبر بصمة TLS) + واجهة fxtwitter للخط الزمني
    const [synRes, fxFirst] = await Promise.all([
      syndicationProfile(cleanH, signal).catch(() => ({ user: null, statuses: [] as FxStatus[], reachable: false })),
      getJson<{ results?: FxStatus[]; cursor?: { bottom?: string } }>(
        `https://api.fxtwitter.com/2/profile/${encodeURIComponent(cleanH)}/statuses`,
        { timeout: 10000, signal, trusted: true },
      ).catch(() => null),
    ]);
    for (const s of synRes.statuses) addStatus(s);
    if (fxFirst?.data?.results?.length) {
      for (const s of fxFirst.data.results) addStatus(s);
      let cursor = fxFirst.data.cursor?.bottom ?? "";
      for (let i = 1; i < pages && cursor; i++) {
        const r = await getJson<{ results?: FxStatus[]; cursor?: { bottom?: string } }>(
          `https://api.fxtwitter.com/2/profile/${encodeURIComponent(cleanH)}/statuses?cursor=${encodeURIComponent(cursor)}`,
          { timeout: 12000, signal, trusted: true },
        ).catch(() => null);
        if (!r?.data?.results?.length) break;
        for (const s of r.data.results) addStatus(s);
        cursor = r.data.cursor?.bottom ?? "";
      }
    }

    // 2) عند تقييد الخط الزمني (500/فارغ): استرجاع التغريدات من Yahoo Realtime وفهارس الويب ثم قراءة كل تغريدة عبر api.fxtwitter.com/status
    if (!byId.size && !signal?.aborted) {
      const [rt, srch] = await Promise.all([
        xRealtimeSearch(cleanH, "handle", signal).catch(() => null),
        multiSearch(`site:x.com/${cleanH}/status OR site:twitter.com/${cleanH}/status`, {
          pages: 1,
          keys: {},
          useLocal: false,
          signal: signal ?? AbortSignal.timeout(10000),
          term: cleanH,
          withMwmbl: false,
        }).catch(() => ({ hits: [] })),
      ]);
      for (const p of rt?.posts ?? []) {
        const tid = p.url?.match(/status\/(\d{10,22})/)?.[1] ?? p.id;
        if (tid && p.by?.toLowerCase() === cleanH.toLowerCase()) {
          addStatus({
            id: tid,
            url: p.url || `https://x.com/${cleanH}/status/${tid}`,
            text: p.text ?? "",
            created_at: p.at ?? decodeSnowflakeIso(tid) ?? "",
            likes: p.likes,
            replies: p.replies,
            reposts: p.reposts,
            author: { screen_name: cleanH, name: p.name },
            media: p.media?.length ? { all: p.media.map((u) => ({ type: "photo", url: u })) } : undefined,
          });
        }
      }
      const statusIds = new Set<string>();
      for (const h of srch.hits ?? []) {
        const m = h.url.match(/(?:x|twitter)\.com\/([^/?#]+)\/status\/(\d{10,22})/i);
        if (m && m[1].toLowerCase() === cleanH.toLowerCase() && !byId.has(m[2])) statusIds.add(m[2]);
      }
      await pool([...statusIds].slice(0, 14), 4, async (tid) => {
        const st = await getJson<{ tweet?: FxStatus }>(`https://api.fxtwitter.com/${encodeURIComponent(cleanH)}/status/${tid}`, {
          timeout: 9000,
          signal,
          trusted: true,
        }).catch(() => null);
        if (st?.data?.tweet) addStatus(st.data.tweet);
      });
    }

    // 3) ترطيب سياق الردود (Parent Tweet Hydration): جلب المنشور الأصلي الذي ردّ عليه الهدف لمعرفة «على من رد ولماذا وماذا قال الطرف الآخر»
    if (!signal?.aborted) {
      const needParent = [...byId.values()]
        .filter((s) => {
          const pid = s.replying_to_status || (typeof s.replying_to === "object" ? s.replying_to?.post : undefined);
          return Boolean(pid && !s.parent_tweet);
        })
        .slice(0, 10);
      await pool(needParent, 4, async (s) => {
        const pid = s.replying_to_status || (typeof s.replying_to === "object" ? s.replying_to?.post : undefined);
        if (!pid) return;
        const pRes = await getJson<{ tweet?: FxStatus }>(`https://api.fxtwitter.com/i/status/${encodeURIComponent(pid)}`, {
          timeout: 7500,
          signal,
          trusted: true,
        }).catch(() => null);
        const pt = pRes?.data?.tweet;
        if (pt?.id) {
          s.parent_tweet = {
            id: pt.id,
            url: pt.url || `https://x.com/${pt.author?.screen_name ?? "i"}/status/${pt.id}`,
            author: pt.author?.screen_name ?? (typeof s.replying_to === "string" ? s.replying_to : s.replying_to?.screen_name ?? ""),
            author_name: pt.author?.name,
            text: (pt.raw_text?.text ?? pt.text ?? "").slice(0, 4000),
            created_at: pt.created_at,
          };
        }
      });
    }

    return [...byId.values()];
  });
}

const xProfile: ModuleDef = {
  id: "x_profile",
  name: "بيانات حساب X (معرف دائم · أرقام · تاريخ انضمام · روابط)",
  category: "social",
  accepts: ["x_account"],
  description: "يقرأ ملف X عبر fxtwitter ويعيد المعرّف الرقمي الدائم (Snowflake ID) والمتابعين والتغريدات وتاريخ الانضمام والموقع والروابط والصورة.",
  async run(ctx) {
    const h = ctx.entity.value;
    const { user: u, missing } = await fxUserEx(h, ctx.signal);
    if (!u) {
      if (missing) {
        // «غير متاح علناً» ليس «لا نتائج»: نُسجّله غير متاح مع مسار تحقق يدوي، بلا إعادة محاولة عقيمة.
        return ok(
          {
            handle: h,
            exists: null,
            unavailable: true,
            outcome: "unavailable",
            unavailable_reason: "الحساب غير متاح علناً عبر الخدمات العامة (محمي/موقوف/محجوب عن الخادم) — لا يعني بالضرورة عدم الوجود",
            manual_check: `https://x.com/${h}`,
          },
          [],
          { engine: "fxtwitter" },
        );
      }
      return ok({ handle: h, unavailable: true, outcome: "unavailable", unavailable_reason: "تعذّر الوصول إلى خدمات X العامة في هذه الدفعة؛ أُجّل بدلاً من إعادة المحاولة المكلفة", manual_check: `https://x.com/${h}` }, [], { engine: "fxtwitter" });
    }

    const av = fullAvatar(u.avatar_url);
    const bioUrls = [...(u.description?.match(/https?:\/\/[^\s]+/g) ?? []), ...(u.website?.url ? [u.website.url] : [])];
    const gate = await gateHandleCollision(ctx, {
      displayName: u.name,
      bio: u.description,
      avatarUrl: av,
      emails: extractEmails(u.description ?? ""),
      links: bioUrls,
    });

    const cands: Candidate[] = [];
    const parsedDisplay = extractPersonNamesFromDisplay(u.name, h);
    const parsedBioNames = extractPersonNamesFromDisplay(u.description, h);
    const bioMined = mineText(u.description ?? "", { kind: "bio", platformType: "x_account" });
    if (gate.allowIdentityPivot) {
      for (const cleanNm of parsedDisplay.names) {
        cands.push({ type: "name", value: cleanNm, relation: "الاسم الظاهر في X", confidence: gate.corroborated ? 90 : 68, origin: "self", corroborated: gate.corroborated });
      }
      for (const kn of parsedBioNames.kunyas) {
        if (!parsedDisplay.names.some((x) => x.toLowerCase() === kn.toLowerCase())) {
          cands.push({ type: "name", value: kn, relation: "الكنية/اللقب في سيرة X", confidence: gate.corroborated ? 84 : 64, origin: "self", corroborated: gate.corroborated });
        }
      }
      for (const f of bioMined.findings) {
        if (f.type === "name" && f.own && looksLikeRealName(f.value)) {
          cands.push({ type: "name", value: f.value, relation: `الاسم المعلن في سيرة X (${f.how})`, confidence: gate.corroborated ? 86 : 66, origin: "self", corroborated: gate.corroborated });
        }
      }
      if (u.location && u.location.length >= 2 && u.location.length <= 60) {
        cands.push({ type: "location", value: u.location.trim(), relation: "الموقع المعلن في X", confidence: gate.corroborated ? 84 : 64, origin: "self", corroborated: gate.corroborated });
      }
      if (av) cands.push({ type: "image", value: av, label: `صورة @${u.screen_name}`, relation: "صورة الحساب", confidence: 90, origin: "self", corroborated: gate.corroborated, data: { kind: "avatar", dhash: gate.patch.avatarDhash } });
      if (u.banner_url) cands.push({ type: "image", value: u.banner_url, label: `غلاف @${u.screen_name}`, relation: "غلاف الحساب", confidence: 84, origin: "self", data: { kind: "banner" } });
      if (u.website?.url) {
        const c = urlToCandidate(u.website.url, gate.corroborated ? 90 : 68, gate.corroborated ? "self" : "link", "الموقع المعلن في X");
        if (c) cands.push(c);
      }
      cands.push(...textCandidates(u.description ?? "", gate.corroborated ? 86 : 68, gate.corroborated ? "self" : "link", "السيرة الذاتية في X"));
      if (ctx.opts.expandMentions) cands.push(...mentionCandidates(u.description ?? "", "x_account", 48, "ذُكر في السيرة").slice(0, ctx.opts.maxMentions));
    }

    const allKunyas = [...new Set([...parsedDisplay.kunyas, ...parsedBioNames.kunyas, ...bioMined.facts.filter((f) => f.kind === "kunya").map((f) => f.value)])];
    const allRoles = [...new Set([...parsedDisplay.roles, ...bioMined.facts.filter((f) => f.kind === "job").map((f) => f.value)])];
    const joined = isoDate(u.joined) || decodeSnowflakeIso(u.id);
    return ok(
      {
        exists: true,
        permanent_user_id: u.id,
        handle: u.screen_name,
        name: u.name,
        extracted_names: parsedDisplay.names,
        kunyas: allKunyas,
        roles: allRoles,
        bio_facts: bioMined.facts,
        bio: u.description,
        location: u.location,
        followers: u.followers,
        following: u.following,
        tweets: u.tweets,
        likes: u.likes,
        media_count: u.media_count,
        joined,
        protected: u.protected,
        verified: u.verification?.verified,
        verification_type: u.verification?.type,
        website: u.website?.url,
        avatar: av,
        banner: u.banner_url,
        birthday: u.birthday,
        corroborated: gate.corroborated,
      },
      dedupeCandidates(cands),
      {
        engine: "fxtwitter",
        entityPatch: {
          platform: "x",
          displayName: u.name,
          extractedNames: parsedDisplay.names,
          kunyas: allKunyas,
          roles: allRoles,
          bio: u.description,
          avatar: av,
          location: u.location?.trim(),
          followers: u.followers,
          following: u.following,
          posts: u.tweets,
          created: joined,
          url: `https://x.com/${u.screen_name}`,
          userId: u.id,
          label: u.name && u.name !== h ? `${u.name} (@${u.screen_name})` : undefined,
          ...gate.patch,
        },
      },
    );
  },
};

function hoursHistogram(list: FxStatus[]) {
  const h = new Array(24).fill(0);
  for (const s of list) {
    const t = s.created_timestamp ? s.created_timestamp * 1000 : Date.parse(s.created_at);
    if (!Number.isNaN(t)) h[new Date(t).getUTCHours()]++;
  }
  return h as number[];
}

function ownStatuses(h: string, list: FxStatus[]) {
  return list.filter((s) => s.author?.screen_name?.toLowerCase() === h.toLowerCase());
}

const xOsint: ModuleDef = {
  id: "x_osint",
  name: "X OSINT Intelligence",
  category: "x",
  accepts: ["x_account"],
  collect: "tweets",
  description: "تحليل استخباراتي لحساب X: السلوك، توزيع النشاط بالساعات (تقدير المنطقة الزمنية)، نافذة النوم، الوسوم، الروابط المنشورة، واللغات.",
  async run(ctx) {
    if (ctx.entity.depth > 0 && ctx.entity.data?.origin === "handle_match" && ctx.entity.data?.corroborated === false && !ctx.entity.data?.manual_run && (ctx.entity.confidence ?? 0) < (ctx.opts.verifiedThreshold ?? 68) && ![...(ctx.seedHandles ?? [])].some((s) => s && String(ctx.entity.value ?? "").toLowerCase().includes(s.toLowerCase()))) {
      return ok({ skipped: "تم تخطي التوسّع العميق لحساب غير مؤكّد الارتباط" }, [], { engine: "fxtwitter" });
    }
    const h = ctx.entity.value;
    const [{ user: u, missing }, list] = await Promise.all([fxUserEx(h, ctx.signal), fxStatuses(h, Math.min(3, ctx.opts.searchPages + 1), ctx.signal)]);
    if (missing) return ok({ unavailable: true, outcome: "unavailable", unavailable_reason: "ملف X غير متاح علناً — لا تغريدات قابلة للتحليل", manual_check: `https://x.com/${h}` }, [], { engine: "fxtwitter" });
    if (!u && !list.length) return ok({ handle: h, unavailable: true, outcome: "unavailable", unavailable_reason: "تعذّر الوصول إلى خدمات X العامة في هذه الدفعة؛ أُجّل التحليل", manual_check: `https://x.com/${h}` }, [], { engine: "fxtwitter" });
    const own = ownStatuses(h, list);
    const hist = hoursHistogram(own);
    const peak = hist.indexOf(Math.max(...hist));
    // تقدير نافذة النوم (أهدأ 6 ساعات متتالية بـ UTC)
    let quietStart = 0;
    let quietSum = Infinity;
    for (let s = 0; s < 24; s++) {
      let sum = 0;
      for (let k = 0; k < 6; k++) sum += hist[(s + k) % 24];
      if (sum < quietSum) {
        quietSum = sum;
        quietStart = s;
      }
    }
    const estOffset = ((3 - quietStart + 24 + 12) % 24) - 12; // افتراض بداية النوم ~00:00–03:00 محلياً
    const text = own.map((s) => s.text).join("\n");
    const hashtags: Record<string, number> = {};
    for (const m of text.matchAll(/#([\p{L}\p{N}_]{2,40})/gu)) hashtags[m[1].toLowerCase()] = (hashtags[m[1].toLowerCase()] ?? 0) + 1;
    const langs: Record<string, number> = {};
    const devices: Record<string, number> = {};
    for (const s of own) {
      if (s.lang) langs[s.lang] = (langs[s.lang] ?? 0) + 1;
      const cl = cleanSourceClient(s.source);
      if (cl) devices[cl] = (devices[cl] ?? 0) + 1;
    }
    const urls = [...new Set((text.match(/https?:\/\/[^\s]+/g) ?? []).filter((x) => !/t\.co\/|x\.com\/|twitter\.com\//.test(x)))];
    const ageDays = u?.joined ? Math.max(1, Math.round((Date.now() - Date.parse(u.joined)) / 86400000)) : null;
    const tweetsPerDay = u?.tweets && ageDays ? +(u.tweets / ageDays).toFixed(2) : null;
    const ratio = u?.followers != null && u.following ? +(u.followers / Math.max(1, u.following)).toFixed(2) : null;
    const flags: string[] = [];
    if (tweetsPerDay && tweetsPerDay > 100) flags.push("نشاط مرتفع جداً — مؤشر أتمتة/بوت محتمل");
    if (ageDays != null && ageDays < 60) flags.push("حساب حديث الإنشاء");
    if (ratio != null && ratio < 0.05 && (u?.following ?? 0) > 500) flags.push("متابِع لعدد كبير مقابل متابعين قليلين");
    if (u?.protected) flags.push("حساب محمي");
    const cands: Candidate[] = [];
    if (ctx.opts.scope.collect.tweets) {
      for (const x of urls.slice(0, 15)) {
        const c = urlToCandidate(x, 62, "link", "رابط في تغريدة");
        if (c && c.type !== "domain") cands.push(c);
        else if (c) cands.push({ ...c, origin: "search", confidence: 44 });
      }
      // ترقية v5.0: تعدين النص الكامل للتغريدات والنصوص المقتبسة ونصوص الصور البديلة (altText)
      const altJoined = own.flatMap((s) => (s.media?.all ?? []).map((m) => m.altText).filter(Boolean)).join("\n");
      cands.push(...mineTextCandidates(`${text}\n${altJoined}`, 56, "engage", "نص تغريدات الحساب", { platformType: "x_account", maxHandles: 12, skipUrls: true }));
    }
    return ok(
      {
        handle: h,
        sampled_tweets: own.length,
        account_age_days: ageDays,
        tweets_per_day: tweetsPerDay,
        follower_ratio: ratio,
        activity_by_hour_utc: hist,
        peak_hour_utc: own.length ? peak : null,
        quiet_window_utc: own.length >= 10 ? `${quietStart}:00–${(quietStart + 6) % 24}:00 UTC` : null,
        estimated_utc_offset: own.length >= 12 ? `UTC${estOffset >= 0 ? "+" : ""}${estOffset} (تقديري من نافذة الخمول)` : null,
        top_hashtags: Object.entries(hashtags).sort((a, b) => b[1] - a[1]).slice(0, 12),
        languages: langs,
        device_clients: devices,
        links_posted: urls.slice(0, 30),
        flags,
        latest: own.slice(0, 20).map((s) => {
          const rt = typeof s.replying_to === "string" ? s.replying_to : s.replying_to?.screen_name;
          return {
            id: s.id,
            url: s.url,
            text: s.text.slice(0, 8000),
            at: s.created_at || decodeSnowflakeIso(s.id),
            reply_to: rt ?? null,
            parent_url: s.parent_tweet?.url ?? null,
            parent_text: s.parent_tweet?.text ?? null,
            quoted_author: s.quote?.author?.screen_name ?? null,
            quoted_text: s.quote?.text ?? null,
            device_source: cleanSourceClient(s.source),
            media: (s.media?.all ?? []).map((m) => m.url),
            alt_texts: (s.media?.all ?? []).map((m) => m.altText).filter(Boolean),
            likes: s.likes,
            reposts: s.reposts,
            replies: s.replies,
            views: s.views,
          };
        }),
      },
      dedupeCandidates(cands),
      { engine: "fxtwitter", entityPatch: { lastActive: own[0]?.created_at ? isoDate(own[0].created_at) : undefined } },
    );
  },
};

const xMedia: ModuleDef = {
  id: "x_media",
  name: "X Media Extractor",
  category: "x",
  accepts: ["x_account"],
  collect: "media",
  description: "استخراج وسائط حساب X (صور/فيديو) من التغريدات الحديثة.",
  async run(ctx) {
    if (ctx.entity.depth > 0 && ctx.entity.data?.origin === "handle_match" && ctx.entity.data?.corroborated === false && !ctx.entity.data?.manual_run && (ctx.entity.confidence ?? 0) < (ctx.opts.verifiedThreshold ?? 68) && ![...(ctx.seedHandles ?? [])].some((s) => s && String(ctx.entity.value ?? "").toLowerCase().includes(s.toLowerCase()))) {
      return ok({ skipped: "حساب غير مؤكّد الارتباط" }, [], { engine: "fxtwitter" });
    }
    const h = ctx.entity.value;
    const [{ user: u, missing }, list] = await Promise.all([fxUserEx(h, ctx.signal), fxStatuses(h, Math.min(3, ctx.opts.searchPages + 1), ctx.signal)]);
    if (missing) return ok({ unavailable: true, outcome: "unavailable", unavailable_reason: "ملف X غير متاح علناً — لا تغريدات قابلة للتحليل", manual_check: `https://x.com/${h}` }, [], { engine: "fxtwitter" });
    const items: { type: string; url: string; thumb?: string; tweet: string; at: string }[] = [];
    for (const s of ownStatuses(h, list)) {
      for (const m of s.media?.all ?? []) items.push({ type: m.type, url: m.url, thumb: m.thumbnail_url, tweet: s.url, at: s.created_at });
    }
    const cands: Candidate[] = items
      .filter((m) => m.type === "photo" || m.type === "gif" || m.thumb)
      .slice(0, ctx.opts.maxImages)
      .map((m) => ({
        type: "image",
        value: m.type === "photo" ? m.url : (m.thumb as string),
        label: m.type === "photo" ? "صورة تغريدة" : "معاينة فيديو",
        relation: "وسائط الحساب",
        confidence: 80,
        origin: "media" as const,
        terminal: true,
        data: { kind: "media", mediaType: m.type, source: m.tweet, video: m.type !== "photo" ? m.url : undefined, at: m.at },
      }));
    // لا ملف ولا قائمة منشورات = تعذّر وصول للخدمة، لا دليل أن الحساب بلا وسائط.
    if (!items.length && !u) {
      return ok({ handle: h, unavailable: true, outcome: "unavailable", unavailable_reason: "تعذّر الوصول إلى خدمات X العامة لاستخراج الوسائط؛ أُجّل بدلاً من عدّها بلا وسائط", manual_check: `https://x.com/${h}/media` }, [], { engine: "fxtwitter" });
    }
    if (!items.length) {
      return ok({ handle: h, media_count_total: u?.media_count, extracted: 0, items: [], empty: true, empty_reason: "لا وسائط عامة متاحة في المنشورات المقروءة" }, [], { engine: "fxtwitter" });
    }
    return ok({ handle: h, media_count_total: u?.media_count, extracted: items.length, items: items.slice(0, 100) }, cands, { engine: "fxtwitter" });
  },
};

const xEngagement: ModuleDef = {
  id: "x_engagement",
  name: "تفاعل X والصداقات والتعليقات",
  category: "x",
  accepts: ["x_account"],
  collect: "tweets",
  description: "تغريدات حقيقية مع الإعجابات وإعادة التغريد والردود والاقتباسات والمشاهدات، وشبكة الحسابات الأكثر تفاعلاً.",
  async run(ctx) {
    if (ctx.entity.depth > 0 && ctx.entity.data?.origin === "handle_match" && ctx.entity.data?.corroborated === false && !ctx.entity.data?.manual_run && (ctx.entity.confidence ?? 0) < (ctx.opts.verifiedThreshold ?? 68) && ![...(ctx.seedHandles ?? [])].some((s) => s && String(ctx.entity.value ?? "").toLowerCase().includes(s.toLowerCase()))) {
      return ok({ skipped: "حساب غير مؤكّد الارتباط" }, [], { engine: "fxtwitter" });
    }
    const h = ctx.entity.value;
    const [{ user: u, missing }, list] = await Promise.all([fxUserEx(h, ctx.signal), fxStatuses(h, Math.min(3, ctx.opts.searchPages + 1), ctx.signal)]);
    if (missing) return ok({ unavailable: true, outcome: "unavailable", unavailable_reason: "ملف X غير متاح علناً — لا تغريدات قابلة للتحليل", manual_check: `https://x.com/${h}` }, [], { engine: "fxtwitter" });
    // لا ملف ولا timeline يعني أن مرايا X لم تُجب؛ لا نخلطه مع حساب بلا تفاعل.
    if (!u && !list.length) return ok({ handle: h, unavailable: true, outcome: "unavailable", unavailable_reason: "تعذّر الوصول إلى خدمات X العامة لتحليل التفاعل؛ أُجّل بدلاً من استنتاج عدم وجود تغريدات", manual_check: `https://x.com/${h}` }, [], { engine: "fxtwitter" });
    if (!list.length) return ok({ handle: h, empty: true, empty_reason: "لا تغريدات عامة متاحة لتحليل التفاعل (حساب بلا نشر أو محمي)", manual_check: `https://x.com/${h}` }, [], { engine: "fxtwitter" });
    const own = ownStatuses(h, list);
    const counts = new Map<string, { n: number; kinds: Set<string> }>();
    const bump = (hd: string, kind: string) => {
      if (!hd || hd.toLowerCase() === h.toLowerCase()) return;
      const e = counts.get(hd.toLowerCase()) ?? { n: 0, kinds: new Set<string>() };
      e.n++;
      e.kinds.add(kind);
      counts.set(hd.toLowerCase(), e);
    };
    const wantReplies = ctx.opts.scope.collect.replies;
    for (const s of own) {
      const rt = typeof s.replying_to === "string" ? s.replying_to : s.replying_to?.screen_name;
      if (rt && wantReplies) bump(rt, "رد على");
      for (const m of s.text.matchAll(/(?:^|[\s(])@([A-Za-z0-9_]{1,15})\b/g)) bump(m[1], "ذِكر");
      if (s.quote?.author?.screen_name) bump(s.quote.author.screen_name, "اقتباس");
    }
    const totals = own.reduce(
      (a, s) => ({
        likes: a.likes + (s.likes ?? 0),
        reposts: a.reposts + (s.reposts ?? 0),
        replies: a.replies + (s.replies ?? 0),
        views: a.views + (s.views ?? 0),
      }),
      { likes: 0, reposts: 0, replies: 0, views: 0 },
    );
    const top = [...counts.entries()].sort((a, b) => b[1].n - a[1].n);
    const maxM = Math.max(1, ctx.opts.maxMentions);
    const cands: Candidate[] = top
      .filter(([, v]) => v.n >= 2 || ctx.opts.expandMentions)
      .slice(0, maxM)
      .map(([hd, v]) => ({
        type: "x_account",
        value: hd,
        relation: [...v.kinds].join("/"),
        confidence: Math.min(66, 44 + v.n * 6),
        origin: "engage" as const,
        data: { interactions: v.n, kinds: [...v.kinds] },
      }));
    // ترقية 2026-12-21: تعدين نص التغريدات (بريد/هاتف/محافظ/روابط) — التفاعلات مغطاة أعلاه
    cands.push(...mineTextCandidates(own.map((s) => s.text).join("\n"), 52, "engage", "نص تغريدات الحساب", { skipUrls: true }));
    const analyzedTweets = own.slice(0, 40).map((s) => {
      const rt = typeof s.replying_to === "string" ? s.replying_to : s.replying_to?.screen_name;
      const ut = analyzeUtterance({
        id: s.id,
        platform: "X",
        handle: h,
        authorName: s.author?.name,
        url: s.url,
        text: s.text,
        at: s.created_at || decodeSnowflakeIso(s.id),
        replyToHandle: rt ?? s.parent_tweet?.author ?? null,
        replyToName: s.parent_tweet?.author_name ?? null,
        parentUrl: s.parent_tweet?.url ?? null,
        parentText: s.parent_tweet?.text ?? null,
        quotedHandle: s.quote?.author?.screen_name ?? null,
        quotedName: s.quote?.author?.name ?? null,
        quotedText: s.quote?.text ?? null,
        deviceClient: cleanSourceClient(s.source),
        media: (s.media?.all ?? []).map((m) => m.url),
        altTexts: (s.media?.all ?? []).map((m) => m.altText ?? "").filter(Boolean),
        likes: s.likes,
        replies: s.replies,
        reposts: s.reposts,
        views: s.views,
      });
      return {
        id: s.id,
        url: s.url,
        text: ut.fullText,
        at: ut.when.iso ?? s.created_at,
        interaction_kind: ut.interaction.kindAr,
        reply_to: ut.interaction.targetHandle,
        parent_url: ut.interaction.parentUrl,
        parent_text: ut.interaction.parentText,
        quoted_author: s.quote?.author?.screen_name ?? null,
        quoted_text: s.quote?.text ?? null,
        why_reason: ut.why.reasonAr,
        intent: ut.why.intentAr,
        addresses_mentioned: ut.clues.addresses.map((a) => `${a.kindAr}: ${a.value}`),
        numbers_mentioned: ut.clues.numbers.map((n) => `${n.label}: ${n.value}`),
        contacts_mentioned: ut.clues.contacts.map((c) => `${c.label ?? c.kind}: ${c.value}`),
        disclosures: ut.clues.disclosures.map((d) => `${d.label}: ${d.value}`),
        device_source: ut.deviceClient,
        likes: s.likes,
        reposts: s.reposts,
        replies: s.replies,
        quotes: s.quotes,
        views: s.views,
        analysis: ut,
      };
    });
    return ok(
      {
        handle: h,
        sampled: own.length,
        reposts_by_account: list.length - own.length,
        totals,
        avg_likes: own.length ? Math.round(totals.likes / own.length) : 0,
        top_interactions: top.slice(0, 25).map(([hd, v]) => ({ handle: hd, count: v.n, kinds: [...v.kinds] })),
        tweets: analyzedTweets,
      },
      cands,
      { engine: "fxtwitter" },
    );
  },
};

/* =============================== TikTok =============================== */

interface TikUser {
  uniqueId?: string;
  nickname?: string;
  signature?: string;
  avatarLarger?: string;
  verified?: boolean;
  region?: string;
  language?: string;
  createTime?: number;
  secUid?: string;
  id?: string;
  bioLink?: { link?: string };
  privateAccount?: boolean;
  nickNameModifyTime?: number;
  uniqueIdModifyTime?: number;
  UserStoryStatus?: number;
  followingVisibility?: number;
  openFavorite?: boolean;
  commentSetting?: number;
  duetSetting?: number;
  stitchSetting?: number;
  downloadSetting?: number;
  isOrganization?: number;
  ttSeller?: boolean;
  commerceUserInfo?: { commerceUser?: boolean; category?: string };
  roomId?: string;
  ftc?: boolean;
  profileTab?: Record<string, boolean>;
  eventList?: unknown[];
}
interface TikStats {
  followerCount?: number;
  followingCount?: number;
  heartCount?: number;
  videoCount?: number;
  friendCount?: number;
}

export async function tiktokProfile(handle: string, signal?: AbortSignal) {
  return cached(`tt:${handle.toLowerCase()}`, 300_000, async () => {
    const r = await http(`https://www.tiktok.com/@${encodeURIComponent(handle)}`, {
      timeout: 15000,
      signal,
      maxBytes: 2_000_000,
      headers: { accept: "text/html" },
    });
    const m = r.text.match(/<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/);
    let user: TikUser | null = null;
    let stats: TikStats | null = null;
    if (m) {
      try {
        const j = JSON.parse(m[1]);
        const d = j?.__DEFAULT_SCOPE__?.["webapp.user-detail"];
        if (d?.statusCode !== 10221) {
          user = d?.userInfo?.user ?? null;
          stats = d?.userInfo?.stats ?? null;
        }
      } catch {
        /* ignore */
      }
    }
    const videoIds = [...new Set([...r.text.matchAll(/\/video\/(\d{15,22})/g)].map((x) => x[1]))].slice(0, 12);
    return { status: r.status, user, stats, videoIds };
  });
}

/** صفحة التضمين العامة (/embed/@user): قائمة فيديوهات المنشئ بنصوصها وأغلفتها ومشاهداتها — تعمل بلا توقيع */
export interface TikEmbedVideo {
  id: string;
  url: string;
  desc: string;
  cover: string | null;
  plays: number | null;
  at: string | null;
  duration_ratio?: string;
  hashtags: string[];
  mentions: string[];
}
export async function tiktokEmbed(handle: string, signal?: AbortSignal) {
  return cached(`tte:${handle.toLowerCase()}`, 300_000, async () => {
    const r = await http(`https://www.tiktok.com/embed/@${encodeURIComponent(handle)}`, { timeout: 15000, signal, maxBytes: 3_000_000, trusted: true, headers: { accept: "text/html" } });
    const m = r.text.match(/<script id="__FRONTITY_CONNECT_STATE__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) return { status: r.status, user: null as Record<string, unknown> | null, videos: [] as TikEmbedVideo[] };
    try {
      const j = JSON.parse(m[1]);
      const src = j?.source?.data ?? {};
      const key = Object.keys(src).find((k) => k.toLowerCase() === `/embed/@${handle.toLowerCase()}`) ?? Object.keys(src).find((k) => k.startsWith("/embed/@"));
      const d = key ? src[key] : null;
      const list = (Array.isArray(d?.videoList) ? d.videoList : []) as { id?: string; desc?: string; coverUrl?: string; originCoverUrl?: string; playCount?: number | string; privateItem?: boolean; ratio?: string }[];
      const videos: TikEmbedVideo[] = list
        .filter((v) => v.id && !v.privateItem)
        .map((v) => {
          const id = String(v.id);
          const desc = String(v.desc ?? "");
          let at: string | null = null;
          try {
            at = new Date(Number(BigInt(id) >> BigInt(32)) * 1000).toISOString();
          } catch {
            at = null;
          }
          return {
            id,
            url: `https://www.tiktok.com/@${handle}/video/${id}`,
            desc,
            cover: v.originCoverUrl ?? v.coverUrl ?? null,
            plays: v.playCount != null && Number.isFinite(Number(v.playCount)) ? Number(v.playCount) : null,
            at,
            duration_ratio: v.ratio,
            hashtags: [...desc.matchAll(/#([\p{L}\p{N}_]{2,40})/gu)].map((x) => x[1]),
            mentions: [...desc.matchAll(/@([A-Za-z0-9_.]{2,24})/g)].map((x) => x[1].replace(/\.+$/, "")).filter((x) => x.toLowerCase() !== handle.toLowerCase()),
          };
        });
      return { status: r.status, user: (d?.userInfo ?? null) as Record<string, unknown> | null, videos };
    } catch {
      return { status: r.status, user: null as Record<string, unknown> | null, videos: [] as TikEmbedVideo[] };
    }
  });
}

const tiktokMod: ModuleDef = {
  id: "tiktok",
  name: "TikTrace TikTok OSINT",
  category: "tiktok",
  accepts: ["tiktok_account"],
  description: "استخراج ملف TikTok: المعلومات، الإحصاءات، تاريخ الإنشاء المستخرج من معرّف الحساب، المنطقة واللغة، والروابط المرتبطة.",
  async run(ctx) {
    const h = ctx.entity.value;
    const p = await tiktokProfile(h, ctx.signal);
    if (!p.user) return fail(p.status === 404 ? "الحساب غير موجود" : `تعذّر قراءة الملف (HTTP ${p.status})`, { handle: h, status: p.status });
    const u = p.user;
    // تاريخ الإنشاء الحقيقي من createTime فقط؛ اشتقاقه من معرّف المستخدم تقديري وقد يخطئ بسنة (معرّفات TikTok ليست طوابع دقيقة)
    const created: string | null = u.createTime ? isoDate(u.createTime) : null;
    let createdEstimate: string | null = null;
    if (!created && u.id && /^\d{15,20}$/.test(u.id)) {
      try {
        createdEstimate = isoDate(Number(BigInt(u.id) >> BigInt(32)));
      } catch {
        /* ignore */
      }
    }
    const secs = (v?: number) => (v && v > 1e9 ? new Date(v * 1000).toISOString() : null);
    const SETTING = ["الجميع", "الأصدقاء", "لا أحد", "معطّل (صاحب الحساب فقط)"];
    const account_signals = {
      nickname_changed_at: secs(u.nickNameModifyTime),
      handle_changed_at: secs(u.uniqueIdModifyTime),
      handle_never_changed: u.uniqueIdModifyTime === 0 ? true : undefined,
      has_active_story: u.UserStoryStatus === 1,
      following_list: u.followingVisibility === 1 ? "ظاهرة" : u.followingVisibility === 2 ? "مخفية" : u.followingVisibility != null ? `رمز ${u.followingVisibility}` : null,
      favorites_public: u.openFavorite ?? null,
      comments_from: u.commentSetting != null ? SETTING[u.commentSetting] ?? String(u.commentSetting) : null,
      duet_from: u.duetSetting != null ? SETTING[u.duetSetting] ?? String(u.duetSetting) : null,
      stitch_from: u.stitchSetting != null ? SETTING[u.stitchSetting] ?? String(u.stitchSetting) : null,
      downloads_allowed: u.downloadSetting != null ? u.downloadSetting === 0 : null,
      organization: u.isOrganization ? true : undefined,
      seller: u.ttSeller || undefined,
      business_account: u.commerceUserInfo?.commerceUser || undefined,
      business_category: u.commerceUserInfo?.category || undefined,
      live_now: u.roomId ? true : undefined,
      under_13_account: u.ftc || undefined,
      profile_tabs: u.profileTab ? Object.entries(u.profileTab).filter(([, v]) => v).map(([k]) => k.replace(/^show|Tab$/g, "")) : undefined,
      events: Array.isArray(u.eventList) && u.eventList.length ? u.eventList.length : undefined,
    };
    const gate = await gateHandleCollision(ctx, {
      displayName: u.nickname,
      bio: u.signature,
      avatarUrl: u.avatarLarger,
      emails: extractEmails(u.signature ?? ""),
      links: u.bioLink?.link ? [u.bioLink.link] : [],
    });

    const cands: Candidate[] = [];
    if (gate.allowIdentityPivot) {
      if (u.nickname && !isGenericName(u.nickname, h) && looksLikeRealName(u.nickname)) {
        cands.push({ type: "name", value: u.nickname, relation: "الاسم الظاهر في TikTok", confidence: gate.corroborated ? 86 : 64, origin: "self", corroborated: gate.corroborated });
      }
      // الاسم الظاهر غير البشري (زخرفي/علامات) = بصمة بحثية فريدة: كيان keyword يُبحث عنه للعثور
      // على تعليقات المنشئ ومشاركاته وشبكات الأسماء الزخرفية خارج حسابه (2026-12-21)
      if (u.nickname && !isGenericName(u.nickname, h) && [...u.nickname].length >= 3 && /[\p{L}\p{N}]/u.test(u.nickname) && !looksLikeRealName(u.nickname)) {
        cands.push({ type: "keyword", value: u.nickname.slice(0, 80), relation: "الاسم الظاهر (بصمة بحثية فريدة)", confidence: 58, origin: "self", data: { kind: "display_name", handle: h } });
      }
      // منطقة الحساب المعلنة (region) — موقع تقريبي يحدّده المستخدم في ملفه
      if (typeof u.region === "string" && /^[A-Za-z]{2,3}$/.test(u.region)) {
        cands.push({ type: "location", value: u.region, label: `منطقة ${u.region}`, relation: "منطقة الحساب المعلنة في TikTok", confidence: 52, origin: "self", data: { region: u.region, handle: h } });
      }
      if (u.avatarLarger) {
        cands.push({ type: "image", value: u.avatarLarger, label: `صورة TikTok @${h}`, relation: "صورة الحساب", confidence: 88, origin: "self", corroborated: gate.corroborated, data: { kind: "avatar", dhash: gate.patch.avatarDhash } });
      }
      if (u.bioLink?.link) {
        const c = urlToCandidate(u.bioLink.link, gate.corroborated ? 88 : 68, "link", "رابط السيرة في TikTok");
        if (c) cands.push(c);
      }
      cands.push(...textCandidates(u.signature ?? "", gate.corroborated ? 82 : 64, "link", "السيرة الذاتية في TikTok"));
    }

    return ok(
      {
        handle: u.uniqueId ?? h,
        nickname: u.nickname,
        bio: u.signature,
        verified: u.verified,
        region: u.region,
        language: u.language,
        private: u.privateAccount,
        created,
        created_estimated: createdEstimate ?? undefined,
        created_source: created ? "createTime (دقيق)" : createdEstimate ? "مشتق من معرّف الحساب (تقديري)" : null,
        account_signals,
        secUid: u.secUid,
        id: u.id,
        stats: p.stats,
        bio_link: u.bioLink?.link,
        corroborated: gate.corroborated,
      },
      cands,
      {
        engine: "tiktok-web",
        entityPatch: {
          platform: "tiktok",
          displayName: u.nickname,
          bio: u.signature,
          avatar: u.avatarLarger,
          followers: p.stats?.followerCount,
          following: p.stats?.followingCount,
          posts: p.stats?.videoCount,
          created: created ?? undefined,
          created_estimated: createdEstimate ?? undefined,
          nickname_changed_at: account_signals.nickname_changed_at ?? undefined,
          url: `https://www.tiktok.com/@${h}`,
          location: u.region,
          label: u.nickname ? `${u.nickname} (@${h})` : undefined,
          ...gate.patch,
        },
      },
    );
  },
};

const tiktokSocial: ModuleDef = {
  id: "tiktok_social",
  name: "تفاعل TikTok والفيديوهات",
  category: "tiktok",
  accepts: ["tiktok_account"],
  collect: "tweets",
  description: "إحصاءات الحساب ومعدلات التفاعل، وفيديوهات ظاهرة بعناوينها ومعاينتها عبر oEmbed.",
  async run(ctx) {
    if (ctx.entity.depth > 0 && ctx.entity.data?.origin === "handle_match" && ctx.entity.data?.corroborated === false && !ctx.entity.data?.manual_run && (ctx.entity.confidence ?? 0) < (ctx.opts.verifiedThreshold ?? 68) && ![...(ctx.seedHandles ?? [])].some((s) => s && String(ctx.entity.value ?? "").toLowerCase().includes(s.toLowerCase()))) {
      return ok({ skipped: "حساب غير مؤكّد الارتباط" }, [], { engine: "tiktok-web" });
    }
    const h = ctx.entity.value;
    const p = await tiktokProfile(h, ctx.signal);
    if (!p.user) return fail("تعذّر قراءة الملف", { handle: h });
    const s = p.stats ?? {};
    // المصدر الأساسي: صفحة التضمين (قائمة الفيديوهات بنصوصها) — ثم معرّفات صفحة الملف عبر oEmbed احتياطاً
    const emb = await tiktokEmbed(h, ctx.signal).catch(() => null);
    if (emb?.videos.length) {
      const ev = emb.videos;
      const tags = new Map<string, number>();
      const ments = new Map<string, number>();
      for (const v of ev) {
        for (const t of v.hashtags) tags.set(t.toLowerCase(), (tags.get(t.toLowerCase()) ?? 0) + 1);
        for (const m of v.mentions) ments.set(m.toLowerCase(), (ments.get(m.toLowerCase()) ?? 0) + 1);
      }
      const plays = ev.map((v) => v.plays ?? 0);
      const trusted = ctx.entity.depth === 0 || ctx.entity.data?.corroborated === true;
      const cands: Candidate[] = [];
      if (ctx.opts.scope.collect.media) {
        for (const v of ev.filter((x) => x.cover).slice(0, 30)) cands.push({ type: "image", value: v.cover as string, label: (v.desc || "فيديو TikTok").slice(0, 80), relation: "غلاف فيديو الحساب", confidence: 78, origin: "media", terminal: true, data: { kind: "media", source: v.url, at: v.at, plays: v.plays } });
      }
      // نصوص الفيديوهات: روابط/بريد/هواتف معلنة + الحسابات المذكورة (علاقة تفاعل لا هوية)
      cands.push(...textCandidates(ev.map((v) => v.desc).join("\n"), trusted ? 74 : 58, "link", "نص فيديو TikTok"));
      if (ctx.opts.scope.collect.friends !== false) {
        for (const [m, n] of [...ments.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15)) {
          cands.push({ type: "tiktok_account", value: m, relation: `مذكور في ${n} فيديو`, confidence: Math.min(70, 50 + n * 5), origin: "engage", terminal: n < 2, data: { mentions: n } });
        }
      }
      return ok(
        {
          handle: h,
          source: "tiktok-embed",
          stats: s,
          likes_per_video: s.videoCount ? Math.round((s.heartCount ?? 0) / s.videoCount) : null,
          followers_per_following: s.followingCount ? +((s.followerCount ?? 0) / s.followingCount).toFixed(2) : null,
          videos_extracted: ev.length,
          total_plays_sampled: plays.reduce((a, b) => a + b, 0),
          avg_plays: Math.round(plays.reduce((a, b) => a + b, 0) / ev.length),
          top_video: [...ev].sort((a, b) => (b.plays ?? 0) - (a.plays ?? 0))[0]?.url ?? null,
          hashtags: [...tags.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([t, n]) => ({ tag: `#${t}`, count: n })),
          mentioned_accounts: [...ments.entries()].sort((a, b) => b[1] - a[1]).map(([m, n]) => ({ handle: `@${m}`, count: n })),
          activity: activityProfile(ev.map((v) => v.at)),
          videos: ev,
        },
        dedupeCandidates(cands),
        { engine: "tiktok-embed" },
      );
    }
    const vids = await pool(p.videoIds.slice(0, 6), 3, async (id) => {
      const url = `https://www.tiktok.com/@${h}/video/${id}`;
      const r = await getJson<{ title?: string; thumbnail_url?: string; author_name?: string }>(
        `https://www.tiktok.com/oembed?url=${encodeURIComponent(url)}`,
        { timeout: 10000, signal: ctx.signal, trusted: true },
      ).catch(() => null);
      return { id, url, title: r?.data?.title ?? "", thumbnail: r?.data?.thumbnail_url ?? "" };
    });
    const cands: Candidate[] = ctx.opts.scope.collect.media
      ? vids
          .filter((v) => v.thumbnail)
          .map((v) => ({
            type: "image",
            value: v.thumbnail,
            label: v.title.slice(0, 80) || "معاينة فيديو",
            relation: "فيديو الحساب",
            confidence: 78,
            origin: "media" as const,
            terminal: true,
            data: { kind: "media", source: v.url },
          }))
      : [];
    return ok(
      {
        handle: h,
        stats: s,
        likes_per_video: s.videoCount ? Math.round((s.heartCount ?? 0) / s.videoCount) : null,
        followers_per_following: s.followingCount ? +((s.followerCount ?? 0) / s.followingCount).toFixed(2) : null,
        videos: vids,
        empty: !vids.length && !(s.videoCount ?? 0) ? true : undefined,
        empty_reason: !vids.length && !(s.videoCount ?? 0) ? "الحساب بلا فيديوهات عامة (videoCount = 0) — الإعجابات المتبقية من فيديوهات حُذفت أو أُخفيت" : undefined,
        note: vids.length ? undefined : (s.videoCount ?? 0) ? "الفيديوهات موجودة لكنها لم تظهر في صفحة التضمين ولا صفحة الملف (قد تكون مقيّدة)" : undefined,
      },
      cands,
      { engine: "tiktok-web" },
    );
  },
};

/* =============================== GitHub =============================== */

export function ghHeaders(keys: Record<string, string>) {
  const h: Record<string, string> = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" };
  if (keys.GITHUB_TOKEN) h.authorization = `Bearer ${keys.GITHUB_TOKEN}`;
  return h;
}

async function fetchGithubKeys(h: string, signal: AbortSignal) {
  const [sshRes, gpgRes] = await Promise.all([
    http(`https://github.com/${encodeURIComponent(h)}.keys`, { timeout: 9000, signal, trusted: true, maxBytes: 120_000 }).catch(() => null),
    http(`https://github.com/${encodeURIComponent(h)}.gpg`, { timeout: 9000, signal, trusted: true, maxBytes: 120_000 }).catch(() => null),
  ]);
  const ssh = sshRes?.ok ? parseSshKeys(sshRes.text) : [];
  const hasGpg = Boolean(gpgRes?.ok && gpgRes.text.includes("BEGIN PGP PUBLIC KEY BLOCK"));
  return { ssh, hasGpg };
}

async function githubHtmlFallback(ctx: ModuleCtx, h: string): Promise<ModuleOutput> {
  const cheerio = await import("cheerio");
  try {
    const [r, keysInfo] = await Promise.all([
      http(`https://github.com/${encodeURIComponent(h)}`, { timeout: 14000, signal: ctx.signal, trusted: true, maxBytes: 900_000 }),
      fetchGithubKeys(h, ctx.signal),
    ]);
    if (r.status === 404) return fail("الحساب غير موجود", { handle: h, exists: false });
    if (!r.ok) return fail(`تجاوز حد GitHub API (أضف GITHUB_TOKEN) والصفحة غير متاحة HTTP ${r.status}`);
    const $ = cheerio.load(r.text);
    const name = $(".vcard-fullname").first().text().trim();
    const bio = $(".user-profile-bio").first().text().trim();
    const location = $("[itemprop=homeLocation] .p-label, li[itemprop=homeLocation]").first().text().trim();
    const company = $("[itemprop=worksFor] .p-org, li[itemprop=worksFor]").first().text().trim();
    const avatar = $("img.avatar-user").first().attr("src")?.split("?")[0];
    const blog = $("[itemprop=url] a, li[itemprop=url] a").first().attr("href") || "";
    const social = $("li[itemprop=social] a")
      .map((_, el) => $(el).attr("href") ?? "")
      .get();
    const orgs = $("a[data-hovercard-type='organization']")
      .map((_, el) => ($(el).attr("href") ?? "").replace(/^\//, ""))
      .get()
      .filter(Boolean);

    const keyEmails = keysInfo.ssh.map((k) => k.email).filter(Boolean) as string[];
    const gate = await gateHandleCollision(ctx, {
      displayName: name,
      bio,
      avatarUrl: avatar ? `${avatar}?v=4` : null,
      emails: keyEmails,
      links: [blog, ...social].filter(Boolean),
      sshFingerprints: keysInfo.ssh.map((k) => k.fingerprint),
    });

    const cands: Candidate[] = [];
    if (gate.allowIdentityPivot) {
      for (const cleanNm of extractPersonNamesFromDisplay(name, h).names) {
        cands.push({ type: "name", value: cleanNm, relation: "الاسم الظاهر في GitHub", confidence: gate.corroborated ? 90 : 66, origin: "self", corroborated: gate.corroborated });
      }
      if (location) cands.push({ type: "location", value: location, relation: "الموقع المعلن في GitHub", confidence: gate.corroborated ? 80 : 62, origin: "self", corroborated: gate.corroborated });
      if (avatar) cands.push({ type: "image", value: `${avatar}?v=4`, label: `صورة GitHub @${h}`, relation: "صورة الحساب", confidence: 88, origin: "self", corroborated: gate.corroborated, data: { kind: "avatar", dhash: gate.patch.avatarDhash } });
      for (const e of keyEmails) cands.push({ type: "email", value: e, relation: "بريد داخل مفتاح SSH العام", confidence: 94, origin: "self", corroborated: true });
      for (const u of [blog, ...social]) {
        if (!u) continue;
        const c = urlToCandidate(/^https?:/i.test(u) ? u : `https://${u}`, gate.corroborated ? 88 : 68, "link", "رابط معلن في GitHub");
        if (c) cands.push(c);
      }
      cands.push(...textCandidates(bio, gate.corroborated ? 82 : 64, "link", "السيرة الذاتية في GitHub"));
    }

    return ok(
      {
        exists: true,
        source: "html+keys-fallback",
        note: "بيانات من صفحة الملف ومفاتيح التشفير العامة (أضف GITHUB_TOKEN لبيانات الأحداث الكاملة)",
        name,
        bio,
        company,
        location,
        avatar,
        organizations: [...new Set(orgs)],
        ssh_keys: keysInfo.ssh,
        has_gpg_key: keysInfo.hasGpg,
        corroborated: gate.corroborated,
      },
      dedupeCandidates(cands),
      {
        engine: "github-html+ssh",
        entityPatch: {
          platform: "github",
          displayName: name || undefined,
          bio: bio || undefined,
          avatar: avatar ? `${avatar}?v=4` : undefined,
          location: location || undefined,
          url: `https://github.com/${h}`,
          sshFingerprints: keysInfo.ssh.map((k) => k.fingerprint),
          label: name ? `${name} (@${h})` : undefined,
          ...gate.patch,
        },
      },
    );
  } catch (e) {
    return fail(e instanceof Error ? e.message : "فشل");
  }
}

const github: ModuleDef = {
  id: "github",
  name: "GitHub Intelligence (الملف · الـ Commits · مفاتيح SSH/GPG · المنظمات)",
  category: "dev",
  accepts: ["github_account"],
  description: "الملف، المستودعات، المنظمات، بصمات مفاتيح SSH/GPG العامة، واستخراج البريد الحقيقي من الأحداث العامة والـ commits.",
  async run(ctx) {
    const h = ctx.entity.value;
    const hd = ghHeaders(ctx.keys);
    const prof = await getJson<Record<string, unknown>>(`https://api.github.com/users/${encodeURIComponent(h)}`, {
      headers: hd,
      signal: ctx.signal,
      trusted: true,
    });
    if (prof.status === 404) return fail("الحساب غير موجود", { handle: h, exists: false });
    if (prof.status === 403 || prof.status === 429) return githubHtmlFallback(ctx, h);
    const u = prof.data;
    if (!u) return fail(`استجابة غير صالحة (HTTP ${prof.status})`);

    const [repos, events, orgs, socialAccs, keysInfo, issuesRes] = await Promise.all([
      getJson<Record<string, unknown>[]>(`https://api.github.com/users/${encodeURIComponent(h)}/repos?per_page=30&sort=pushed`, { headers: hd, signal: ctx.signal, trusted: true }),
      getJson<{ type: string; created_at: string; repo?: { name: string }; payload?: { action?: string; issue?: { title?: string; body?: string; html_url?: string }; comment?: { body?: string; html_url?: string }; commits?: { sha?: string; message?: string; author?: { name?: string; email?: string } }[] } }[]>(
        `https://api.github.com/users/${encodeURIComponent(h)}/events/public?per_page=100`,
        { headers: hd, signal: ctx.signal, trusted: true },
      ),
      getJson<{ login: string; description?: string }[]>(`https://api.github.com/users/${encodeURIComponent(h)}/orgs`, { headers: hd, signal: ctx.signal, trusted: true }),
      getJson<{ provider: string; url: string }[]>(`https://api.github.com/users/${encodeURIComponent(h)}/social_accounts`, { headers: hd, signal: ctx.signal, trusted: true }),
      fetchGithubKeys(h, ctx.signal),
      getJson<{ items?: { html_url?: string; title?: string; body?: string; created_at?: string; state?: string; repository_url?: string }[] }>(
        `https://api.github.com/search/issues?q=${encodeURIComponent(`author:${h}`)}&sort=updated&per_page=10`,
        { headers: hd, signal: ctx.signal, trusted: true, timeout: 9000 },
      ).catch(() => null),
    ]);

    const name = safeStr(u.name);
    const emails = new Map<string, { name?: string; n: number }>();
    // نتحقق من أن صاحب الـ commit هو نفس المستخدم أو يطابق اسمه لتجنب التقاط بريد مساهم آخر في push جماعي
    const hLow = h.toLowerCase();
    const nLow = name.toLowerCase();
    for (const ev of Array.isArray(events.data) ? events.data : []) {
      for (const c of ev.payload?.commits ?? []) {
        const e = c.author?.email?.toLowerCase();
        const an = (c.author?.name ?? "").toLowerCase();
        if (!e || /noreply|no-reply|users\.noreply\.github\.com|bot@|github-actions/i.test(e)) continue;
        const authorMatches = !an || an === hLow || (nLow && an === nLow) || e.split("@")[0].includes(hLow);
        if (!authorMatches && (ev.payload?.commits?.length ?? 0) > 2) continue;
        const x = emails.get(e) ?? { name: c.author?.name, n: 0 };
        x.n++;
        emails.set(e, x);
      }
    }
    for (const k of keysInfo.ssh) {
      if (k.email && !emails.has(k.email)) emails.set(k.email, { name: k.comment, n: 1 });
    }

    const declaredSocials = (Array.isArray(socialAccs.data) ? socialAccs.data : []).map((s) => s.url).filter(Boolean);
    const blog = safeStr(u.blog, 300);
    const allLinks = [...declaredSocials, ...(blog ? [/^https?:/i.test(blog) ? blog : `https://${blog}`] : []), ...(u.twitter_username ? [`https://x.com/${u.twitter_username}`] : [])];
    const allEmails = [...(u.email ? [safeStr(u.email).toLowerCase()] : []), ...emails.keys()];

    const gate = await gateHandleCollision(ctx, {
      displayName: name,
      bio: safeStr(u.bio),
      avatarUrl: safeStr(u.avatar_url, 300),
      emails: allEmails,
      links: allLinks,
      sshFingerprints: keysInfo.ssh.map((k) => k.fingerprint),
    });

    const cands: Candidate[] = [];
    if (gate.allowIdentityPivot) {
      for (const cleanNm of extractPersonNamesFromDisplay(name, h).names) {
        cands.push({ type: "name", value: cleanNm, relation: "الاسم الظاهر في GitHub", confidence: gate.corroborated ? 90 : 66, origin: "self", corroborated: gate.corroborated });
      }
      if (u.location) {
        cands.push({ type: "location", value: safeStr(u.location), relation: "الموقع المعلن في GitHub", confidence: gate.corroborated ? 82 : 62, origin: "self", corroborated: gate.corroborated });
      }
      if (u.email) {
        cands.push({ type: "email", value: safeStr(u.email), relation: "بريد عام في ملف GitHub", confidence: 95, origin: "self", corroborated: gate.corroborated });
      }
      if (u.avatar_url) {
        cands.push({
          type: "image",
          value: safeStr(u.avatar_url, 300),
          label: `صورة GitHub @${h}`,
          relation: "صورة الحساب",
          confidence: 90,
          origin: "self",
          corroborated: gate.corroborated,
          data: { kind: "avatar", dhash: gate.patch.avatarDhash },
        });
      }
      if (u.twitter_username) {
        cands.push({ type: "x_account", value: safeStr(u.twitter_username), relation: "حساب X معلن في GitHub", confidence: 92, origin: gate.corroborated ? "self" : "link", corroborated: gate.corroborated });
      }
      for (const lk of allLinks) {
        const c = urlToCandidate(lk, gate.corroborated ? 90 : 70, gate.corroborated ? "self" : "link", "رابط معلن في GitHub");
        if (c) cands.push(c);
      }
      cands.push(...textCandidates(safeStr(u.bio, 400), gate.corroborated ? 84 : 66, "link", "السيرة الذاتية في GitHub"));
      for (const [e, v] of emails) {
        cands.push({
          type: "email",
          value: e,
          relation: "بريد من commits/SSH عامة",
          confidence: gate.corroborated ? 88 : 68,
          origin: "self",
          corroborated: gate.corroborated,
          data: { commits: v.n, author_name: v.name },
        });
      }
    }

    const repoList = (Array.isArray(repos.data) ? repos.data : []).map((r) => ({
      name: r.name,
      description: r.description,
      stars: r.stargazers_count,
      language: r.language,
      fork: r.fork,
      homepage: r.homepage,
      pushed_at: r.pushed_at,
      url: r.html_url,
    }));

    return ok(
      {
        exists: true,
        login: u.login,
        id: u.id,
        name,
        bio: u.bio,
        company: u.company,
        blog: u.blog,
        location: u.location,
        email: u.email,
        twitter: u.twitter_username,
        social_accounts: Array.isArray(socialAccs.data) ? socialAccs.data : [],
        organizations: (Array.isArray(orgs.data) ? orgs.data : []).map((o) => o.login),
        ssh_keys: keysInfo.ssh,
        has_gpg_key: keysInfo.hasGpg,
        followers: u.followers,
        following: u.following,
        public_repos: u.public_repos,
        public_gists: u.public_gists,
        created_at: u.created_at,
        updated_at: u.updated_at,
        repos: repoList,
        commit_emails: [...emails.entries()].map(([e, v]) => ({ email: e, ...v })),
        commit_messages: (Array.isArray(events.data) ? events.data : [])
          .flatMap((ev) =>
            (ev.payload?.commits ?? [])
              .filter((c) => c.message)
              .map((c) => ({
                repo: ev.repo?.name,
                at: ev.created_at,
                text: String(c.message ?? "").slice(0, 2000),
                author_email: c.author?.email,
                url: ev.repo?.name && c.sha ? `https://github.com/${ev.repo.name}/commit/${c.sha}` : undefined,
              })),
          )
          .slice(0, 25),
        issues_and_discussions: (issuesRes?.data?.items ?? []).slice(0, 12).map((it) => ({
          url: it.html_url,
          title: it.title,
          text: `${it.title ?? ""}\n${(it.body ?? "").slice(0, 4000)}`.trim(),
          at: it.created_at,
          repo: it.repository_url?.replace("https://api.github.com/repos/", ""),
          state: it.state,
        })),
        recent_events: (Array.isArray(events.data) ? events.data : []).slice(0, 20).map((e) => ({
          type: e.type,
          repo: e.repo?.name,
          at: e.created_at,
          comment_text: e.payload?.comment?.body?.slice(0, 3000),
          comment_url: e.payload?.comment?.html_url,
        })),
        corroborated: gate.corroborated,
      },
      dedupeCandidates(cands),
      {
        engine: "github-api+ssh",
        entityPatch: {
          platform: "github",
          displayName: name || undefined,
          bio: safeStr(u.bio),
          avatar: safeStr(u.avatar_url, 300),
          location: safeStr(u.location),
          followers: u.followers,
          following: u.following,
          posts: u.public_repos,
          created: safeStr(u.created_at),
          lastActive: (Array.isArray(events.data) ? events.data : [])[0]?.created_at,
          url: `https://github.com/${h}`,
          sshFingerprints: keysInfo.ssh.map((k) => k.fingerprint),
          label: name ? `${name} (@${h})` : undefined,
          ...gate.patch,
        },
      },
    );
  },
};

/* =============================== social_activity =============================== */

interface Activity {
  platform: string;
  created?: string | null;
  posts?: number | null;
  followers?: number | null;
  following?: number | null;
  lastActive?: string | null;
  name?: string | null;
  bio?: string | null;
  avatar?: string | null;
  friends?: { type: string; value: string; label?: string }[];
}

async function activityFor(type: string, value: string, keys: Record<string, string>, signal: AbortSignal): Promise<Activity | null> {
  switch (type) {
    case "github_account": {
      const hd = ghHeaders(keys);
      const [u, fl, fg] = await Promise.all([
        getJson<Record<string, unknown>>(`https://api.github.com/users/${value}`, { headers: hd, signal, trusted: true }),
        getJson<{ login: string }[]>(`https://api.github.com/users/${value}/followers?per_page=30`, { headers: hd, signal, trusted: true }),
        getJson<{ login: string }[]>(`https://api.github.com/users/${value}/following?per_page=30`, { headers: hd, signal, trusted: true }),
      ]);
      if (!u.data || u.status !== 200) return null;
      const friends = [...(Array.isArray(fg.data) ? fg.data : []), ...(Array.isArray(fl.data) ? fl.data : [])].map((x) => ({ type: "github_account", value: x.login, label: "github" }));
      return {
        platform: "github",
        created: safeStr(u.data.created_at),
        posts: Number(u.data.public_repos) || 0,
        followers: Number(u.data.followers),
        following: Number(u.data.following),
        lastActive: safeStr(u.data.updated_at),
        name: safeStr(u.data.name),
        bio: safeStr(u.data.bio),
        avatar: safeStr(u.data.avatar_url),
        friends,
      };
    }
    case "x_account": {
      const u = await fxUser(value, signal);
      if (!u) return null;
      return {
        platform: "x",
        created: isoDate(u.joined),
        posts: u.tweets,
        followers: u.followers,
        following: u.following,
        name: u.name,
        bio: u.description,
        avatar: fullAvatar(u.avatar_url),
      };
    }
    case "tiktok_account": {
      const p = await tiktokProfile(value, signal);
      if (!p.user) return null;
      let created: string | null = null;
      if (p.user.id && /^\d{15,20}$/.test(p.user.id)) {
        try {
          created = isoDate(Number(BigInt(p.user.id) >> BigInt(32)));
        } catch {
          /* ignore */
        }
      }
      return {
        platform: "tiktok",
        created,
        posts: p.stats?.videoCount,
        followers: p.stats?.followerCount,
        following: p.stats?.followingCount,
        name: p.user.nickname,
        bio: p.user.signature,
        avatar: p.user.avatarLarger,
      };
    }
    case "bluesky_account": {
      const r = await getJson<{
        createdAt?: string;
        indexedAt?: string;
        postsCount?: number;
        followersCount?: number;
        followsCount?: number;
        displayName?: string;
        description?: string;
        avatar?: string;
      }>(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(value)}`, { signal, trusted: true });
      if (!r.data || r.status !== 200) return null;
      const f = await getJson<{ follows?: { handle: string; displayName?: string }[] }>(
        `https://public.api.bsky.app/xrpc/app.bsky.graph.getFollows?actor=${encodeURIComponent(value)}&limit=40`,
        { signal, trusted: true },
      ).catch(() => null);
      return {
        platform: "bluesky",
        created: r.data.createdAt ?? r.data.indexedAt,
        posts: r.data.postsCount,
        followers: r.data.followersCount,
        following: r.data.followsCount,
        name: r.data.displayName,
        bio: r.data.description,
        avatar: r.data.avatar,
        friends: (f?.data?.follows ?? []).map((x) => ({ type: "bluesky_account", value: x.handle.toLowerCase(), label: x.displayName })),
      };
    }
    case "mastodon_account": {
      const [user, host] = value.includes("@") ? value.split("@") : [value, "mastodon.social"];
      if (!host) return null;
      const r = await getJson<{
        created_at?: string;
        statuses_count?: number;
        followers_count?: number;
        following_count?: number;
        last_status_at?: string;
        display_name?: string;
        note?: string;
        avatar?: string;
      }>(`https://${host}/api/v1/accounts/lookup?acct=${encodeURIComponent(user)}`, { signal });
      if (!r.data || r.status !== 200) return null;
      return {
        platform: "mastodon",
        created: r.data.created_at,
        posts: r.data.statuses_count,
        followers: r.data.followers_count,
        following: r.data.following_count,
        lastActive: r.data.last_status_at,
        name: r.data.display_name,
        bio: (r.data.note ?? "").replace(/<[^>]+>/g, " "),
        avatar: r.data.avatar,
      };
    }
    case "steam_account": {
      const r = await http(`https://steamcommunity.com/id/${encodeURIComponent(value)}?xml=1`, { signal, timeout: 12000, trusted: true });
      if (!r.ok || !/<steamID64>/.test(r.text)) return null;
      const g = (t: string) => r.text.match(new RegExp(`<${t}>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${t}>`))?.[1]?.trim() ?? null;
      return { platform: "steam", created: g("memberSince"), name: g("realname") || g("steamID"), bio: g("summary")?.replace(/<[^>]+>/g, " ") ?? null, avatar: g("avatarFull"), lastActive: null };
    }
    case "account": {
      const hn = value.match(/news\.ycombinator\.com\/user\?id=([A-Za-z0-9_\-]+)/i);
      if (hn) {
        const r = await getJson<{ username?: string; created_at?: string; karma?: number; submission_count?: number; about?: string }>(
          `https://hn.algolia.com/api/v1/users/${encodeURIComponent(hn[1])}`,
          { signal, trusted: true },
        );
        if (!r.data?.username) return null;
        return { platform: "hackernews", created: r.data.created_at, posts: r.data.submission_count, followers: r.data.karma, name: r.data.username, bio: r.data.about?.replace(/<[^>]+>/g, " ") };
      }
      const hf = value.match(/huggingface\.co\/([A-Za-z0-9_\-]+)/i);
      if (hf) {
        const r = await getJson<Record<string, unknown>>(`https://huggingface.co/api/users/${encodeURIComponent(hf[1])}/overview`, { signal, trusted: true });
        if (!r.data?.user) return null;
        return { platform: "huggingface", name: safeStr(r.data.fullname), bio: safeStr(r.data.bio), avatar: safeStr(r.data.avatarUrl), followers: Number(r.data.numFollowers) || 0, following: Number(r.data.numFollowing) || 0, posts: Number(r.data.numModels) || 0 };
      }
      const cb = value.match(/codeberg\.org\/([A-Za-z0-9_.\-]+)/i);
      if (cb) {
        const r = await getJson<Record<string, unknown>>(`https://codeberg.org/api/v1/users/${encodeURIComponent(cb[1])}`, { signal, trusted: true });
        if (!r.data?.login) return null;
        return { platform: "codeberg", created: safeStr(r.data.created), name: safeStr(r.data.full_name), bio: safeStr(r.data.description), avatar: safeStr(r.data.avatar_url), followers: Number(r.data.followers_count) || 0, following: Number(r.data.following_count) || 0 };
      }
      const dv = value.match(/dev\.to\/([A-Za-z0-9_]+)/i);
      if (dv) {
        const r = await getJson<Record<string, unknown>>(`https://dev.to/api/users/by_username?url=${encodeURIComponent(dv[1])}`, { signal, trusted: true });
        if (!r.data?.username) return null;
        return { platform: "devto", created: isoDate(safeStr(r.data.joined_at)), name: safeStr(r.data.name), bio: safeStr(r.data.summary), avatar: safeStr(r.data.profile_image) };
      }
      return null;
    }
    default:
      return null;
  }
}

const socialActivity: ModuleDef = {
  id: "social_activity",
  name: "نشاط الحساب والأصدقاء ومقارنة الهوية",
  category: "account",
  accepts: [
    "account",
    "x_account",
    "github_account",
    "tiktok_account",
    "instagram_account",
    "telegram_account",
    "facebook_account",
    "youtube_channel",
    "bluesky_account",
    "mastodon_account",
    "steam_account",
  ],
  description: "يستخرج لكل حساب: تاريخ الإنشاء، عدد المنشورات، المتابعين والمتابَعين، آخر نشاط، وقائمة الأصدقاء/المتابعين حيث تُتيحها المنصة — مع التحقق البصري من الصورة.",
  async run(ctx) {
    const { type, value } = ctx.entity;
    let act: Activity | null = null;
    try {
      act = await activityFor(type, value, ctx.keys, ctx.signal);
    } catch {
      act = null;
    }
    if (!act) {
      const url = profileUrlFor(type, value);
      if (!url) return fail("لا توجد واجهة عامة لهذه المنصة");
      try {
        const r = await http(url, { timeout: 12000, signal: ctx.signal, maxBytes: 600_000 });
        if (!r.ok) return fail(`الصفحة غير متاحة (HTTP ${r.status})`, { url });
        const pg = parsePage(r.text, url);
        if (isBoilerplate(pg.description)) pg.description = "";
        const cleanedName = cleanProfileTitle(pg.ogTitle || pg.title);
        const validName = !isGenericName(cleanedName) && !isBoilerplate(cleanedName) ? cleanedName : undefined;
        const gate = await gateHandleCollision(ctx, { displayName: validName, bio: pg.description, avatarUrl: pg.ogImage });
        const stat = (pg.description || "").match(/([\d.,KMB]+)\s*(?:Followers|متابع)/i)?.[1];
        // ترقية 2026-12-21: مسار قراءة الصفحة كان يُرجع صفر مرشّح — الآن يُتعَدَّن الاسم والوصف
        // والبريد/الهاتف داخله والحسابات المعلنة (rel=me/JSON-LD) لتصبح كيانات تتفرّع
        const fbCands: Candidate[] = [];
        if (gate.allowIdentityPivot) {
          if (validName) {
            for (const cleanNm of extractPersonNamesFromDisplay(validName, String(value)).names) {
              fbCands.push({ type: "name", value: cleanNm.slice(0, 80), relation: "الاسم الظاهر في صفحة الحساب", confidence: gate.corroborated ? 80 : 58, origin: "self", corroborated: gate.corroborated });
            }
          }
          fbCands.push(...textCandidates(pg.description ?? "", gate.corroborated ? 78 : 60, "link", "وصف صفحة الحساب"));
          for (const e of (pg.emails ?? []).slice(0, 5)) fbCands.push({ type: "email", value: e, relation: "بريد في صفحة الحساب", confidence: gate.corroborated ? 80 : 60, origin: "link" });
          for (const ph of (pg.phones ?? []).slice(0, 3)) fbCands.push({ type: "phone", value: ph, relation: "هاتف في صفحة الحساب", confidence: gate.corroborated ? 76 : 56, origin: "link" });
          for (const s of (pg.socials ?? []).filter((x) => !(x as { suggested?: boolean }).suggested && !isSamePlatformPeer(url, x)).slice(0, 10)) {
            fbCands.push({ type: s.type, value: s.value, label: s.platform, relation: "حساب معلن في صفحة الحساب", confidence: gate.corroborated ? 78 : 58, origin: "link", data: { platform: s.platform, url: s.url } });
          }
          if (pg.ogImage) fbCands.push({ type: "image", value: pg.ogImage, label: "صورة الصفحة", relation: "صورة الحساب", confidence: 72, origin: "self", corroborated: gate.corroborated, data: { kind: "avatar", dhash: gate.patch.avatarDhash } });
        }
        return ok(
          { platform: classifyUrl(url)?.platform ?? type, name: validName, bio: pg.description, avatar: pg.ogImage, followers_text: stat, corroborated: gate.corroborated },
          dedupeCandidates(fbCands),
          {
            engine: "page-meta",
            entityPatch: { displayName: validName, bio: pg.description || undefined, avatar: pg.ogImage || undefined, url, ...gate.patch },
          },
        );
      } catch (e) {
        return fail(e instanceof Error ? e.message : "فشل");
      }
    }

    const gate = await gateHandleCollision(ctx, { displayName: act.name, bio: act.bio, avatarUrl: act.avatar });
    // الأصدقاء/المتابَعون جداول داخل نتيجة الحساب (friends) — لا تُضاف كعقد في الخريطة؛ ولحساب غير مؤكّد لا تُحفظ أصلاً
    const friendCands: Candidate[] = [];
    // ترقية 2026-12-21: المسار الأساسي كان يُرجع صفر مرشّح دائماً — يُتعَدَّن الآن الاسم والوصف
    // (بريد/هاتف/روابط) والصورة ليتفرّع الخريطة من بيانات النشاط الفعلية
    if (gate.allowIdentityPivot) {
      if (act.name && !isGenericName(act.name, String(value))) {
        for (const cleanNm of extractPersonNamesFromDisplay(act.name, String(value)).names) {
          friendCands.push({ type: "name", value: cleanNm.slice(0, 80), relation: `الاسم الظاهر في ${act.platform}`, confidence: gate.corroborated ? 84 : 60, origin: "self", corroborated: gate.corroborated });
        }
      }
      if (act.bio && !isBoilerplate(act.bio)) {
        friendCands.push(...textCandidates(act.bio, gate.corroborated ? 80 : 62, "link", `السيرة في ${act.platform}`));
      }
      if (act.avatar) {
        friendCands.push({ type: "image", value: act.avatar, label: `صورة ${act.platform}`, relation: "صورة الحساب", confidence: 82, origin: "self", corroborated: gate.corroborated, data: { kind: "avatar", dhash: gate.patch.avatarDhash } });
      }
    }
    return ok(
      { ...act, friends: ctx.opts.scope.collect.friends && gate.corroborated ? (act.friends ?? []).slice(0, 200) : [], friends_total_listed: act.friends?.length ?? 0, corroborated: gate.corroborated },
      friendCands,
      {
        engine: "platform-public-api",
        entityPatch: {
          platform: act.platform,
          created: act.created ?? undefined,
          posts: act.posts ?? undefined,
          followers: act.followers ?? undefined,
          following: act.following ?? undefined,
          lastActive: act.lastActive ?? undefined,
          displayName: act.name && !isGenericName(act.name) ? act.name : undefined,
          bio: act.bio && !isBoilerplate(act.bio) ? act.bio : undefined,
          avatar: act.avatar || undefined,
          ...gate.patch,
        },
      },
    );
  },
};

/* =============================== profile_card =============================== */

const profileCard: ModuleDef = {
  id: "profile_card",
  name: "بطاقة الحساب (اسم · بايو · صورة · روابط موثّقة)",
  category: "profile",
  accepts: [
    "account",
    "instagram_account",
    "facebook_account",
    "steam_account",
    "url",
  ],
  collect: "contacts",
  description: "تقرأ صفحة الحساب (HTML/JSON-LD أو عبر قارئ الصفحات عند الحجب) وتستخرج الاسم والبايو والصورة والروابط الموثّقة دون ضجيج القوائم.",
  async run(ctx) {
    const { type, value } = ctx.entity;
    const url = profileUrlFor(type, value) ?? value;
    if (!/^https?:\/\//i.test(url)) return fail("لا رابط لقراءته");
    // المنصات التي لها محلل API مخصص أو مجمّع روابط لا نعيد قراءتها نصياً لمنع التقاط عناصر واجهة المنصة
    const clsCheck = classifyUrl(url);
    if (clsCheck && (clsCheck.linkHub || ["keybase", "hackernews", "huggingface", "codeberg", "gitlab", "devto", "npm", "crates", "orcid", "instagram"].includes(clsCheck.platform))) {
      return ok({ skipped: `تُعالَج عبر وحدة API مخصصة (${clsCheck.platform})` }, [], { engine: "skip-api-backed" });
    }
    let html = "";
    let via = "direct";
    let status = 0;
    try {
      const r = await http(url, { timeout: 14000, signal: ctx.signal, maxBytes: 900_000 });
      status = r.status;
      html = r.text;
    } catch (e) {
      if (!ctx.signal.aborted && e instanceof Error && /داخلي|محظور/.test(e.message)) return fail(e.message);
    }
    let pg = html ? parsePage(html, url) : null;
    const blocked = !pg || status === 403 || status === 429 || status === 999 || (!pg.ogTitle && !pg.description && pg.text.length < 200);
    if (blocked && status !== 404) {
      const md = await readerFetch(url, { signal: ctx.signal });
      if (md && !isBoilerplate(md.slice(0, 300))) {
        via = "reader";
        const title = md.match(/^Title:\s*(.+)$/m)?.[1] ?? "";
        const body = md.replace(/^(Title|URL Source|Published Time|Markdown Content):.*$/gm, "");
        pg = {
          ...(pg ?? parsePage("<html></html>", url)),
          title,
          ogTitle: title,
          description: body.slice(0, 400).replace(/\s+/g, " ").trim(),
          text: body,
          socials: [],
        };
        // P-19: الروابط بعد أول ~1200 حرف (خارج رأس الملف/السيرة) غالباً كتل «مقترح لك» — تُعلَّم ولا تُقبل كجهات اتصال
        const bioZone = body.slice(0, 1200);
        const links = [...body.matchAll(/https?:\/\/[^\s)\]"']+/g)].map((m) => ({ url: m[0], at: m.index ?? 0 }));
        for (const l of links) {
          const c = classifyUrl(l.url);
          if (c) pg.socials.push({ type: c.type, value: c.value, url: c.url, platform: c.platform, suggested: l.at > bioZone.length || /suggested|you might like|مقترح|قد يعجبك|similar accounts|related accounts/i.test(body.slice(Math.max(0, l.at - 300), l.at)) } as (typeof pg.socials)[number]);
        }
        const { extractPhones } = await import("./util");
        pg.emails = extractEmails(body).slice(0, 10);
        pg.phones = extractPhones(body).slice(0, 5);
      }
    }
    if (!pg || (status === 404 && via === "direct")) return fail(`الصفحة غير متاحة (HTTP ${status || "—"})`, { url, status });

    const selfHandle = (
      classifyUrl(url)?.handle ??
      value
        .replace(/^https?:\/\/[^/]+\/(?:[^/]*\/)?/, "")
        .replace(/^[@~]/, "")
        .replace(/[/?#].*$/, "")
    ).toLowerCase();

    // اسم المنصة نفسها (roblox من www.roblox.com) — لحذف لاحقة «on Duolingo» وحسابات المنصة الرسمية في تذييل الصفحة
    const siteBrand = (hostOf(url) ?? "").replace(/^(www|m|mobile)\./, "").split(".")[0].toLowerCase();
    const escB = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const brandSuffix = [siteBrand, String(pg.siteName ?? "").trim()].filter((x) => x.length >= 3).map(escB).join("|");
    const rawName0 = cleanProfileTitle(pg.ogTitle || pg.title);
    const rawName = (brandSuffix ? rawName0.replace(new RegExp(`\\s*(?:\\bon\\b|\\bat\\b|[|\\-–—·•:]|على|في)\\s*(?:${brandSuffix})\\s*$`, "i"), "") : rawName0).replace(/['’]s\s+profile$/i, "").trim();
    const name = rawName && !isGenericName(rawName, selfHandle) && !isBoilerplate(rawName) && rawName.toLowerCase() !== siteBrand ? rawName : "";
    if (isBoilerplate(pg.description)) pg.description = "";

    // sameAs فقط من كائنات JSON-LD التي تصف الشخص/الملف — لا من «Organization» (روابط المنصة الرسمية)
    const personish = (j: unknown) => {
      const t = (j as { "@type"?: unknown })?.["@type"];
      const ts = (Array.isArray(t) ? t : [t]).map((x) => String(x ?? "").toLowerCase());
      return ts.some((x) => x === "person" || x === "profilepage");
    };
    const isPlatformOwn = (u: string) => {
      const c = classifyUrl(u);
      return Boolean(siteBrand && ((c?.handle && c.handle.toLowerCase().replace(/^@/, "") === siteBrand) || new RegExp(`/(company|showcase)/|/${escB(siteBrand)}(?:[/?#]|$)`, "i").test(u)));
    };
    const sameAs = pg.jsonld.flatMap((j) => {
      const objs = [j, (j as { mainEntity?: unknown }).mainEntity].filter(Boolean);
      return objs.filter(personish).flatMap((o) => {
        const v = (o as { sameAs?: unknown }).sameAs;
        return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : typeof v === "string" ? [v] : [];
      });
    }).filter((u) => !isPlatformOwn(u));
    const verifiedRelMe = pg.socials.filter((s) => s.relMe && !isPlatformOwn(s.url)).map((s) => s.url);
    const bioUrls = [...sameAs, ...verifiedRelMe, ...(pg.description.match(/https?:\/\/[^\s]+/g) ?? [])];

    const gate = await gateHandleCollision(ctx, {
      displayName: name || null,
      bio: pg.description || null,
      avatarUrl: pg.ogImage || null,
      emails: extractEmails(pg.description),
      links: bioUrls,
    });

    const isProfile = type !== "url";
    const base = gate.corroborated ? (isProfile ? 82 : 68) : 60;
    const cands: Candidate[] = [];

    if (gate.allowIdentityPivot) {
      if (name) {
        for (const cleanNm of extractPersonNamesFromDisplay(name, selfHandle).names) {
          cands.push({ type: "name", value: cleanNm.slice(0, 80), relation: "الاسم الظاهر في الحساب", confidence: gate.corroborated ? 82 : 60, origin: "self", corroborated: gate.corroborated });
        }
      }
      if (isProfile) {
        const bioText = `${pg.description}\n${sameAs.join("\n")}\n${verifiedRelMe.join("\n")}`;
        cands.push(...textCandidates(bioText, base, "link", "السيرة/الروابط الموثّقة").filter((c) => !isPlatformOwn(String(c.data?.url ?? c.value)) && !(siteBrand && String(c.value).toLowerCase().replace(/^@/, "") === siteBrand)));
        if (pg.ogImage) {
          cands.push({
            type: "image",
            value: pg.ogImage,
            label: "صورة الحساب",
            relation: "og:image",
            confidence: 78,
            origin: "self",
            corroborated: gate.corroborated,
            data: { kind: "avatar", dhash: gate.patch.avatarDhash },
          });
        }
      } else {
        // صفحة رابط شخصي خاص (مثل user.github.io)
        if (pg.ogImage) cands.push({ type: "image", value: pg.ogImage, label: "og:image", relation: "صورة الصفحة", confidence: 62, origin: "media", terminal: true, data: { kind: "media" } });
        for (const e of pg.emails.slice(0, 5)) cands.push({ type: "email", value: e, relation: "بريد في الصفحة الشخصية", confidence: base, origin: "link" });
        for (const p of pg.phones.slice(0, 3)) cands.push({ type: "phone", value: p, relation: "هاتف في الصفحة الشخصية", confidence: base - 4, origin: "link" });
        for (const s of pg.socials.filter((x) => !isPlatformOwn(x.url) && !isSamePlatformPeer(url, x)).slice(0, 12)) {
          const suggested = Boolean((s as { suggested?: boolean }).suggested);
          cands.push({ type: s.type, value: s.value, label: s.platform, relation: suggested ? "اقتراح منصة (ليس جهة اتصال)" : "حساب معلن في الصفحة الشخصية", confidence: base, origin: "link", data: { platform: s.platform, url: s.url, ...(suggested ? { suggested_by_platform: true } : {}) } });
        }
      }
    }

    const patch: Record<string, unknown> = {
      url,
      displayName: name || undefined,
      bio: pg.description || undefined,
      avatar: pg.ogImage || undefined,
      ...gate.patch,
    };

    return ok(
      {
        url,
        via,
        status,
        title: pg.title,
        name: name || null,
        description: pg.description,
        image: pg.ogImage,
        siteName: pg.siteName,
        canonical: pg.canonical,
        emails: pg.emails,
        phones: pg.phones,
        // P-18/P-19: فصل الروابط المعلنة عن اقتراحات المنصة مع أعداد صريحة
        declared_links: pg.socials.filter((x) => !(x as { suggested?: boolean }).suggested),
        platform_suggestions: pg.socials.filter((x) => (x as { suggested?: boolean }).suggested),
        counts: { declared_links: pg.socials.filter((x) => !(x as { suggested?: boolean }).suggested).length, platform_suggestions: pg.socials.filter((x) => (x as { suggested?: boolean }).suggested).length, emails: pg.emails.length, phones: pg.phones.length },
        corroborated: gate.corroborated,
      },
      dedupeCandidates(cands),
      { engine: via === "reader" ? "jina-reader" : "http", entityPatch: isProfile ? patch : undefined },
    );
  },
};

export const SOCIAL_MODULES: ModuleDef[] = [usernameEnum, xOsint, xProfile, xMedia, xEngagement, tiktokMod, tiktokSocial, github, socialActivity, profileCard];
export { hostOf };

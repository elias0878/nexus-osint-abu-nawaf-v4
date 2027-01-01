import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { entities, investigations, results } from "@/db/schema";
import { ACCOUNT_TYPES, TYPE_LABELS, entityUrl } from "@/lib/detect";
import type {
  AliasRow,
  ArchiveProfileRow,
  BiographicalDossierDTO,
  BreachIntelItem,
  ChronoEventDTO,
  ConnectionAccountRow,
  ConnectionItem,
  DiscourseIntelSummary,
  DiscourseUtteranceDTO,
  EmailIntelItem,
  EmailRegisteredSite,
  ExtractedIntelSummary,
  ExtractedPostSample,
  MutualRow,
  PlatformSummaryItem,
  SummaryDTO,
} from "@/lib/intel-types";
import { getKeys, isBoilerplate } from "./util";
import { isPlatformSuggestionDenied } from "./helpers";
import { loadConnections } from "./connections";
import { analyzeUtterance, normalizeAnyIso, type RawUtteranceInput } from "./discourse-intel";
import { isVerifiedEntity, resolveOptions, type InvOptions } from "@/lib/types";

/**
 * فلتر ضجيج الخلاصة (واجهة «تبويب الخلاصة» في التدقيق + P-19):
 * - اقتراحات المنصة/حسابات المشاهير ليست هوية ولا جهات اتصال.
 * - بريد المنصات الآلي (noreply/notifications/users.noreply.github.com…) ليس بريد الهدف.
 * العناصر تبقى في الخريطة/التصدير؛ الفلتر يخص الخلاصة وحدها، ويُعلن عدد ما حُجب في «حدود».
 */
const PLATFORM_EMAIL_RE =
  /^(no-?reply|do-?not-?reply|notifications?|mailer-daemon|postmaster|support|help|info|abuse|security|privacy|press|admin|webmaster|hello|contact|team|bounce[s]?)@|@(users\.noreply\.github\.com|noreply\.github\.com|github\.com|facebookmail\.com|twitter\.com|x\.com|tiktok\.com|instagram\.com|youtube\.com|google\.com|linkedin\.com|reddit\.com|discord\.com|medium\.com|substack\.com|example\.(com|org|net))$/i;
export function isSummaryNoise(e: { type: string; value: string; data?: Record<string, unknown> | null }): boolean {
  if (e.data?.suggested_by_platform === true) return true;
  if (isPlatformSuggestionDenied(e.type, e.value)) return true;
  if (e.type === "email" && PLATFORM_EMAIL_RE.test(e.value.trim())) return true;
  return false;
}

export type Summary = SummaryDTO;

/** وحدات تُقرأ نتائجها للملخص فقط (تجنّب تحميل كل البيانات الخام) */
const SUMMARY_MODULES = [
  "x_profile",
  "x_osint",
  "x_engagement",
  "tiktok",
  "tiktok_social",
  "instagram_osint",
  "snapchat_osint",
  "reddit_osint",
  "telegram_osint",
  "bluesky_osint",
  "fediverse_osint",
  "youtube_osint",
  "github",
  "followers_graph",
  "wayback_profile_history",
  "name_pivot",
  "email_osint",
  "holehe_email",
  "dl_holehe_plus",
  "dl_breach_hudson",
  "github_patch",
  "dl_git_js_secrets",
  "social_activity",
  "web_content",
  "exif_forensics",
  "domain_osint",
];

const num = (v: unknown): number | null => (v == null || v === "" || Number.isNaN(Number(v)) ? null : Number(v));


const handleOf = (value: string) => {
  if (!value.includes("/")) return value;
  return value.replace(/\/+$/, "").split("/").pop() ?? value;
};

const KIND_RANK: Record<string, number> = { username: 0, platform: 1, historic: 2, variant: 3 };

interface WbData {
  platform?: string;
  handle?: string;
  url?: string;
  snapshots_total?: number;
  sampled?: number;
  first_seen?: string | null;
  last_seen?: string | null;
  names?: string[];
  handles?: string[];
  bios?: string[];
  follower_trend?: { at: string | null; followers: number }[];
  avatar_clusters?: { dhash: string; count: number; first: string | null; last: string | null; url: string }[];
  timeline?: {
    at: string | null;
    archive: string;
    name: string;
    handle: string | null;
    followers: number | null;
    following: number | null;
    posts: number | null;
    avatar: string | null;
    bio: string;
  }[];
}

export async function buildSummary(id: number): Promise<SummaryDTO | null> {
  const inv = await db.select().from(investigations).where(eq(investigations.id, id)).limit(1);
  if (!inv.length) return null;
  // حد الإثبات قابل للتخصيص من إعدادات التحقيق (verifiedThreshold): ما يبلغه «مثبت»، وما دونه «غير مثبت»
  const verifiedThreshold = resolveOptions(inv[0].options as Partial<InvOptions>).verifiedThreshold;
  const isConfirmedEntity = (e: { depth: number; data: Record<string, unknown>; confidence: number }) => isVerifiedEntity(e, verifiedThreshold);
  const ents = await db.select().from(entities).where(and(eq(entities.investigationId, id), eq(entities.ignored, false)));
  const res = await db
    .select({ entityId: results.entityId, module: results.module, data: results.data, ok: results.ok })
    .from(results)
    .where(and(eq(results.investigationId, id), inArray(results.module, SUMMARY_MODULES)));

  const byId = new Map(ents.map((e) => [e.id, e]));
  const rel = (e: (typeof ents)[number]) => Number(e.data?.relevance ?? e.confidence);
  const isFriend = (e: (typeof ents)[number]) => e.data?.origin === "friend";
  // البذرة لا تُعدّ ضجيجاً أبداً (قد يكون الهدف نفسه بريد دعم/حساباً عاماً)
  const noisy = (e: (typeof ents)[number]) => e.value !== inv[0].seed && isSummaryNoise(e);
  const noiseCount = ents.filter((e) => !isFriend(e) && noisy(e)).length;
  const identityEnts = ents.filter((e) => !isFriend(e) && !noisy(e));

  // ---------- الهوية المؤكّدة (لا تُلوَّث بتشابه الأسماء) ----------
  const byConfirmed = (t: string) =>
    identityEnts.filter((e) => e.type === t && isConfirmedEntity(e)).sort((a, b) => rel(b) - rel(a));
  const pick = (t: string, n = 12) => byConfirmed(t).slice(0, n).map((e) => ({ value: e.value, relevance: rel(e) }));

  // ---------- الحسابات ----------
  const accts = identityEnts.filter((e) => ACCOUNT_TYPES.has(e.type));
  const platforms: PlatformSummaryItem[] = accts
    .map((e) => {
      const corr = isConfirmedEntity(e);
      const displayHandle = e.type === "account" ? handleOf(e.value.replace(/^https?:\/\/(?:www\.)?/i, "")) : e.value;
      return {
        id: e.id,
        type: e.type,
        platform: String(e.data.platform ?? e.label ?? TYPE_LABELS[e.type] ?? e.type),
        handle: displayHandle,
        url: (e.data.url as string) ?? entityUrl(e.type, e.value),
        name: String(e.data.displayName ?? ""),
        followers: num(e.data.followers),
        following: num(e.data.following),
        posts: num(e.data.posts),
        created: (e.data.created as string) ?? null,
        lastActive: (e.data.lastActive as string) ?? null,
        avatar: (e.data.avatar as string) ?? null,
        relevance: rel(e),
        corroborated: corr,
        reasons: Array.isArray(e.data.corroboration_reasons) ? (e.data.corroboration_reasons as string[]) : [],
        collisionWarning: typeof e.data.collision_warning === "string" ? e.data.collision_warning : null,
      };
    })
    .sort((a, b) => Number(b.corroborated) - Number(a.corroborated) || b.relevance - a.relevance);

  const bios = accts
    .filter((e) => typeof e.data.bio === "string" && e.data.bio.trim() && !isBoilerplate(String(e.data.bio)) && isConfirmedEntity(e))
    .map((e) => ({
      platform: String(e.data.platform ?? e.label ?? e.type),
      handle: e.value,
      bio: String(e.data.bio).slice(0, 400),
      corroborated: true,
    }));

  const friends = ents
    .filter((e) => e.data.origin === "engage")
    .sort((a, b) => rel(b) - rel(a))
    .slice(0, 60)
    .map((e) => ({
      id: e.id,
      type: e.type,
      value: e.value,
      relation: String(e.data.relevance_reason ?? "").split(":")[1]?.split("(")[0]?.trim() || "تفاعل",
      relevance: rel(e),
    }));

  // ---------- الصلات (المتابعون والمتابَعون) — جداول داخل نتائج الحساب، لا عقد في الخريطة ----------
  const conn = await loadConnections(id);
  const connItems: ConnectionItem[] = conn.rows;
  const byLinks = (a: ConnectionItem, b: ConnectionItem) => b.parents.length - a.parents.length || b.relevance - a.relevance;
  const followersList = connItems.filter((c) => c.kind === "follower").sort(byLinks).slice(0, 1500);
  const followingList = connItems.filter((c) => c.kind === "following").sort(byLinks).slice(0, 1500);
  const othersList = connItems.filter((c) => c.kind === "connection").sort(byLinks).slice(0, 1500);
  // المشترك: نفس الحساب في قوائم حسابين أو أكثر (بغضّ النظر عن الاتجاه)
  const byValue = new Map<string, ConnectionItem & { all: Set<string> }>();
  for (const c of connItems) {
    const k = `${c.type}:${c.value.toLowerCase()}`;
    const ex = byValue.get(k);
    if (!ex) byValue.set(k, { ...c, all: new Set(c.parents.map((p) => `${p.platform}:${p.handle}`)) });
    else for (const p of c.parents) ex.all.add(`${p.platform}:${p.handle}`);
  }
  const mutual: MutualRow[] = [...byValue.values()]
    .filter((c) => c.all.size >= 2)
    .sort((a, b) => b.all.size - a.all.size)
    .slice(0, 300)
    .map((c) => ({
      key: c.key,
      entityId: c.entityId,
      url: c.url,
      type: c.type,
      value: c.value,
      name: c.name,
      avatar: c.avatar,
      links: c.all.size,
      accounts: [...c.all],
    }));

  const graphData = new Map<number, Record<string, unknown>>();
  for (const r of res) if (r.ok && r.module === "followers_graph") graphData.set(r.entityId, r.data as Record<string, unknown>);
  const accountRows: ConnectionAccountRow[] = accts
    .filter((a) => graphData.has(a.id) || conn.perAccount.has(a.id) || a.data.followers != null)
    .map((a) => {
      const g = graphData.get(a.id);
      return {
        id: a.id,
        platform: String(a.data.platform ?? (a.type === "account" ? a.value.replace(/^https?:\/\/(www\.)?/i, "").split("/")[0] : a.label ?? a.type)),
        handle: handleOf(a.value),
        url: (a.data.url as string) ?? entityUrl(a.type, a.value),
        corroborated: isConfirmedEntity(a),
        followersListed: conn.perAccount.get(a.id)?.followers ?? Number(g?.followers_listed ?? 0),
        followingListed: conn.perAccount.get(a.id)?.following ?? Number(g?.following_listed ?? 0),
        followersTotal: num(a.data.followers),
        followingTotal: num(a.data.following),
      };
    });

  // ---------- الأسماء المستعارة والمعرّفات عبر المنصات والأرشيف ----------
  const aliasMap = new Map<string, AliasRow>();
  const addAlias = (value: string, kind: AliasRow["kind"], platform: string | null, corroborated: boolean, source: string) => {
    const v = value.trim();
    if (!v || v.length > 80 || /\s/.test(v)) return;
    const k = v.toLowerCase();
    const ex = aliasMap.get(k);
    if (ex) {
      if (corroborated && !ex.corroborated) ex.corroborated = true;
      return;
    }
    aliasMap.set(k, { value: v, kind, platform, corroborated, source });
  };
  for (const e of identityEnts) {
    if (e.type === "username") addAlias(e.value, "username", null, isConfirmedEntity(e), e.sourceModule);
  }
  // المعرّفات المكتوبة كقيمة مباشرة فقط (الروابط العامة لا تُستخرج منها معرّفات موثوقة)
  for (const a of accts) {
    if (a.type === "account" || a.value.includes("/")) continue;
    addAlias(a.value.replace(/^@/, ""), "platform", String(a.data.platform ?? a.label ?? a.type), isConfirmedEntity(a), "platform");
  }

  // ---------- ذاكرة الأرشيف + الوسائط + المعرّفات السابقة ----------
  const archive: ArchiveProfileRow[] = [];
  for (const r of res) {
    if (!r.ok) continue;
    const ent = byId.get(r.entityId);
    if (!ent) continue;
    const d = r.data as Record<string, unknown>;
    if (r.module === "wayback_profile_history") {
      const w = d as WbData;
      const corr = isConfirmedEntity(ent);
      for (const h of w.handles ?? []) addAlias(String(h), "historic", w.platform ?? null, corr, "archive");
      archive.push({
        entityId: ent.id,
        platform: String(w.platform ?? ent.label ?? ent.type),
        handle: String(w.handle ?? handleOf(ent.value)),
        url: w.url ?? entityUrl(ent.type, ent.value),
        snapshots: Number(w.snapshots_total ?? 0),
        sampled: Number(w.sampled ?? 0),
        first: w.first_seen ?? null,
        last: w.last_seen ?? null,
        names: (w.names ?? []).slice(0, 12),
        handles: (w.handles ?? []).slice(0, 12),
        bios: (w.bios ?? []).slice(0, 6),
        followerTrend: (w.follower_trend ?? []).slice(-60),
        avatarClusters: (w.avatar_clusters ?? []).slice(0, 8),
        timeline: (w.timeline ?? []).slice(-40),
        corroborated: corr,
      });
    } else if (r.module === "name_pivot") {
      const vh = (d.variant_hits as { login: string }[] | undefined) ?? [];
      for (const v of vh) addAlias(v.login, "variant", "github", false, "name-pivot");
    }
  }
  const aliases = [...aliasMap.values()]
    .sort((a, b) => Number(b.corroborated) - Number(a.corroborated) || (KIND_RANK[a.kind] ?? 9) - (KIND_RANK[b.kind] ?? 9))
    .slice(0, 250);

  // ---------- المحتوى ----------
  let tweets = 0;
  let replies = 0;
  let comments = 0;
  const arr = (v: unknown) => (Array.isArray(v) ? v.length : 0);
  for (const r of res) {
    if (!r.ok) continue;
    const d = r.data as Record<string, unknown>;
    if (r.module === "x_engagement") {
      tweets += Number(d.sampled ?? 0);
      replies += Number((d.totals as { replies?: number } | undefined)?.replies ?? 0);
    } else if (r.module === "telegram_osint") {
      tweets += Number(d.sampled_messages ?? 0);
    } else if (r.module === "bluesky_osint") {
      tweets += Array.isArray(d.sampled_posts) ? d.sampled_posts.length : 0;
    } else if (r.module === "fediverse_osint") {
      tweets += Array.isArray(d.recent_statuses) ? d.recent_statuses.length : 0;
    } else if (r.module === "youtube_osint") {
      tweets += Array.isArray(d.recent_videos) ? d.recent_videos.length : 0;
    } else if (r.module === "tiktok_social") {
      tweets += arr(d.videos);
    } else if (r.module === "snapchat_osint") {
      tweets += arr(d.spotlight) + arr((d.story as { snaps?: unknown[] } | undefined)?.snaps);
      comments += arr(d.comments);
    } else if (r.module === "reddit_osint") {
      tweets += typeof d.posts === "number" ? d.posts : arr(d.posts);
      comments += typeof d.comments === "number" ? d.comments : arr(d.comments);
    }
  }

  // ---------- استخبارات البريد الإلكتروني (المواقع المسجّل بها + Gravatar) ----------
  const emailMap = new Map<string, EmailIntelItem>();
  const ensureEmailItem = (entityId: number, email: string): EmailIntelItem => {
    const key = email.trim().toLowerCase();
    let item = emailMap.get(key);
    if (!item) {
      item = {
        entityId,
        email: key,
        provider: key.split("@")[1] ?? null,
        disposable: false,
        checkedSites: 0,
        registeredSites: [],
        gravatar: null,
      };
      emailMap.set(key, item);
    }
    return item;
  };
  const addRegSite = (item: EmailIntelItem, siteObj: EmailRegisteredSite) => {
    if (!siteObj.site) return;
    const normKey = siteObj.site.toLowerCase().replace(/\s*\(.*?\)\s*/g, "").trim();
    const existing = item.registeredSites.find((s) => s.site.toLowerCase().replace(/\s*\(.*?\)\s*/g, "").trim() === normKey);
    if (existing) {
      if (!existing.url && siteObj.url) existing.url = siteObj.url;
      if (!existing.username && siteObj.username) existing.username = siteObj.username;
      if (!existing.displayName && siteObj.displayName) existing.displayName = siteObj.displayName;
      if (!existing.category && siteObj.category) existing.category = siteObj.category;
      if (!existing.note && siteObj.note) existing.note = siteObj.note;
      return;
    }
    item.registeredSites.push(siteObj);
  };

  // ---------- استخبارات التسريبات وبرمجيات السرقة (Infostealers & Breaches) ----------
  const breachMap = new Map<string, BreachIntelItem>();
  const ensureBreachItem = (entityId: number, target: string, targetType: string): BreachIntelItem => {
    const key = `${targetType}:${target.trim().toLowerCase()}`;
    let item = breachMap.get(key);
    if (!item) {
      item = {
        entityId,
        target: target.trim(),
        targetType,
        exposed: false,
        infostealerCompromised: false,
        stealerRecords: 0,
        totalUserServices: 0,
        totalCorporateServices: 0,
        stealerSamples: [],
        leakcheckCount: 0,
        leakcheckFields: [],
        leakcheckSources: [],
        xonBreaches: [],
        pastesCount: 0,
        publicGists: [],
      };
      breachMap.set(key, item);
    }
    return item;
  };

  // ---------- استخبارات الكُنى والأدوار والمنشورات وسجل Git ----------
  const kunyaSet = new Set<string>();
  const roleSet = new Set<string>();
  const factList: ExtractedIntelSummary["facts"] = [];
  const gitAuthorMap = new Map<string, ExtractedIntelSummary["gitAuthors"][number]>();
  const postSamples: ExtractedPostSample[] = [];
  const rawUtterances: RawUtteranceInput[] = [];
  const exifChronoPoints: { url: string; at: string; camera?: string; gps?: string }[] = [];
  const domainChronoPoints: { domain: string; at: string; registrar?: string }[] = [];
  const seenPosts = new Set<string>();
  const pushUtterance = (u: RawUtteranceInput) => {
    const txt = (u.text ?? "").trim();
    if (!txt || txt.length < 4) return;
    const k = `${u.platform}:${u.url || txt.slice(0, 120)}`;
    const existingIdx = rawUtterances.findIndex((x) => `${x.platform}:${x.url || x.text.slice(0, 120)}` === k);
    if (existingIdx >= 0) {
      const ex = rawUtterances[existingIdx];
      if (txt.length > ex.text.length || (u.parentText && !ex.parentText)) {
        rawUtterances[existingIdx] = { ...ex, ...u, text: txt.length > ex.text.length ? txt : ex.text };
      }
      return;
    }
    if (rawUtterances.length < 120) rawUtterances.push({ ...u, text: txt.slice(0, 12_000) });
    if (!seenPosts.has(k) && postSamples.length < 50) {
      seenPosts.add(k);
      postSamples.push({
        platform: u.platform,
        handle: u.handle,
        text: txt.slice(0, 8000),
        url: u.url ?? null,
        at: typeof u.at === "string" ? u.at : null,
        likes: u.likes ?? null,
        replies: u.replies ?? null,
        views: u.views ?? null,
        replyTo: u.replyToHandle || u.quotedHandle || u.forwardedFrom || null,
        parentText: u.parentText || u.quotedText || null,
      });
    }
  };

  const snapChronoPoints: { h: string; rawAt: string; displayName?: string; bio?: string; address?: string; url?: string }[] = [];

  for (const e of identityEnts) {
    if (e.type === "email") ensureEmailItem(e.id, e.value);
    for (const k of Array.isArray(e.data?.kunyas) ? (e.data.kunyas as string[]) : []) if (k) kunyaSet.add(k);
    for (const rl of Array.isArray(e.data?.roles) ? (e.data.roles as string[]) : []) if (rl) roleSet.add(rl);
    for (const tf of Array.isArray(e.data?.text_facts) ? (e.data.text_facts as { kind: string; label?: string; value: string; quote?: string }[]) : []) {
      if (!tf?.value) continue;
      if (tf.kind === "kunya") kunyaSet.add(tf.value);
      if (tf.kind === "job") roleSet.add(tf.value);
      if (!factList.some((x) => x.kind === tf.kind && x.value === tf.value) && factList.length < 40) {
        factList.push({ kind: tf.kind, label: tf.label, value: tf.value, source: `${e.type}:${e.value}`, quote: tf.quote });
      }
    }
  }

  for (const r of res) {
    if (!r.ok) continue;
    const ent = byId.get(r.entityId);
    if (!ent) continue;
    const d = r.data as Record<string, unknown>;

    if (r.module === "holehe_email") {
      const em = String(d.email ?? ent.value);
      const item = ensureEmailItem(ent.id, em);
      item.checkedSites = Math.max(item.checkedSites, Number(d.checked_count ?? d.checked ?? 0));
      const sites = Array.isArray(d.results)
        ? (d.results as Record<string, unknown>[])
        : Array.isArray(d.sites)
          ? (d.sites as Record<string, unknown>[])
          : [];
      for (const s of sites) {
        if (s.used === true || s.exists === true) {
          addRegSite(item, {
            site: String(s.site ?? ""),
            category: typeof s.category === "string" ? s.category : undefined,
            url: typeof s.profile_url === "string" ? s.profile_url : typeof s.url === "string" ? s.url : null,
            username: typeof s.username === "string" ? s.username : null,
            displayName: typeof s.name === "string" ? s.name : typeof s.displayName === "string" ? s.displayName : null,
            note: typeof s.note === "string" ? s.note : null,
          });
        }
      }
    } else if (r.module === "dl_holehe_plus") {
      const em = String(d.email ?? ent.value);
      const item = ensureEmailItem(ent.id, em);
      const probes = Array.isArray(d.probes) ? (d.probes as unknown[]) : [];
      item.checkedSites = Math.max(item.checkedSites, probes.length);
      const gv = d.gravatar as Record<string, unknown> | undefined;
      if (gv && (gv.displayName || gv.username)) {
        item.gravatar = item.gravatar ?? {
          exists: true,
          displayName: typeof gv.displayName === "string" ? gv.displayName : null,
          username: typeof gv.username === "string" ? gv.username : null,
          bio: typeof gv.aboutMe === "string" ? gv.aboutMe : null,
        };
        addRegSite(item, {
          site: "Gravatar",
          category: "هوية رقمية ومدونات",
          url: typeof gv.username === "string" ? `https://gravatar.com/${gv.username}` : null,
          username: typeof gv.username === "string" ? gv.username : null,
          displayName: typeof gv.displayName === "string" ? gv.displayName : null,
        });
      }
      const conf = Array.isArray(d.confirmed_sites) ? (d.confirmed_sites as Record<string, unknown>[]) : [];
      for (const s of conf) {
        addRegSite(item, {
          site: String(s.site ?? ""),
          url: typeof s.profileUrl === "string" ? s.profileUrl : null,
          note: typeof s.detail === "string" ? s.detail : null,
        });
      }
    } else if (r.module === "email_osint") {
      const em = String(d.email ?? ent.value);
      const item = ensureEmailItem(ent.id, em);
      if (typeof d.provider === "string") item.provider = d.provider;
      else if (typeof d.provider_type === "string") item.provider = `${d.domain ?? em.split("@")[1] ?? ""} (${d.provider_type})`;
      if (d.disposable === true) item.disposable = true;
      const gv = d.gravatar as Record<string, unknown> | undefined;
      if (gv?.found === true || gv?.exists === true) {
        for (const k of Array.isArray(gv.kunyas) ? (gv.kunyas as string[]) : []) if (k) kunyaSet.add(k);
        for (const rl of Array.isArray(gv.roles) ? (gv.roles as string[]) : []) if (rl) roleSet.add(rl);
        item.gravatar = {
          exists: true,
          displayName: typeof gv.displayName === "string" ? gv.displayName : null,
          username: typeof gv.username === "string" ? gv.username : null,
          location: typeof gv.location === "string" ? gv.location : null,
          bio: typeof gv.about === "string" ? gv.about : typeof gv.bio === "string" ? gv.bio : null,
          avatar: typeof gv.avatar === "string" ? gv.avatar : typeof d.gravatar_avatar === "string" ? d.gravatar_avatar : null,
        };
        addRegSite(item, {
          site: "Gravatar",
          category: "هوية رقمية ومدونات",
          url: typeof gv.profileUrl === "string" ? gv.profileUrl : typeof gv.username === "string" ? `https://gravatar.com/${gv.username}` : null,
          username: typeof gv.username === "string" ? gv.username : null,
          displayName: typeof gv.displayName === "string" ? gv.displayName : null,
        });
      }
      if (Number(d.github_commits ?? 0) > 0) {
        addRegSite(item, { site: "GitHub (سجل Commits)", category: "برمجة وتطوير", note: `${d.github_commits} التزام برمجي` });
      }
      const ghAccts = Array.isArray(d.github_accounts) ? d.github_accounts : [];
      if (ghAccts.length > 0) {
        const first = ghAccts[0];
        const login = typeof first === "string" ? first : (first as { login?: string })?.login ?? null;
        const url = typeof first === "string" ? `https://github.com/${first}` : (first as { url?: string })?.url ?? null;
        addRegSite(item, { site: "GitHub", category: "برمجة وتطوير", url, username: login });
      }

      // تجميع التسريبات من email_osint (يدعم كلتي البنيتين infostealers و hudsonrock_infostealer)
      const hr = (d.hudsonrock_infostealer ?? d.infostealers) as Record<string, unknown> | undefined;
      const lc = d.leakcheck as Record<string, unknown> | undefined;
      const xon = d.xposed_or_not as Record<string, unknown> | undefined;
      const bSum = d.breach_summary as Record<string, unknown> | undefined;
      if (bSum?.any_exposure === true || hr?.compromised === true || lc?.exposed === true || xon?.exposed === true) {
        const bItem = ensureBreachItem(ent.id, em, "email");
        bItem.exposed = true;
        if (hr?.compromised === true) {
          bItem.infostealerCompromised = true;
          bItem.stealerRecords = Math.max(bItem.stealerRecords, Number(hr.stealer_count ?? hr.count ?? 0));
          bItem.totalUserServices = Math.max(bItem.totalUserServices, Number(hr.total_user_services ?? 0));
          bItem.totalCorporateServices = Math.max(bItem.totalCorporateServices, Number(hr.total_corporate_services ?? 0));
          const devArr = Array.isArray(hr.samples) ? hr.samples : Array.isArray(hr.devices) ? hr.devices : [];
          for (const sm of devArr as Record<string, unknown>[]) {
            const dt = typeof sm.date === "string" ? sm.date : null;
            if (bItem.stealerSamples.length < 8 && !bItem.stealerSamples.some((x) => x.date === dt)) {
              bItem.stealerSamples.push({
                date: dt,
                os: typeof sm.os === "string" ? sm.os : null,
                ip: typeof sm.ip === "string" ? sm.ip : null,
                computer: typeof sm.computer === "string" ? sm.computer : null,
                malware: typeof sm.malware === "string" ? sm.malware : null,
                topPasswords: Array.isArray(sm.top_passwords) ? (sm.top_passwords as string[]) : [],
                topLogins: Array.isArray(sm.top_logins) ? (sm.top_logins as string[]) : [],
              });
            }
          }
        }
        if (lc?.exposed === true) {
          bItem.leakcheckCount = Math.max(bItem.leakcheckCount, Number(lc.found ?? 0));
          bItem.leakcheckFields = [...new Set([...bItem.leakcheckFields, ...(Array.isArray(lc.fields) ? (lc.fields as string[]) : [])])];
          for (const src of Array.isArray(lc.sources) ? (lc.sources as { name?: string; date?: string }[]) : []) {
            if (!bItem.leakcheckSources.some((x) => x.name === src.name && x.date === src.date)) bItem.leakcheckSources.push(src);
          }
        }
        if (xon?.exposed === true) {
          bItem.pastesCount = Math.max(bItem.pastesCount, Number(xon.pastes_count ?? 0));
          for (const xb of Array.isArray(xon.breaches) ? (xon.breaches as Record<string, unknown>[]) : []) {
            const nm = String(xb.name ?? "");
            if (nm && !bItem.xonBreaches.some((x) => x.name === nm)) {
              bItem.xonBreaches.push({
                name: nm,
                domain: typeof xb.domain === "string" ? xb.domain : undefined,
                date: typeof xb.date === "string" ? xb.date : undefined,
                dataClasses: Array.isArray(xb.data_classes) ? (xb.data_classes as string[]) : [],
                passwordRisk: typeof xb.password_risk === "string" ? xb.password_risk : undefined,
                records: typeof xb.records === "number" ? xb.records : undefined,
              });
            }
          }
        }
      }
    } else if (r.module === "dl_breach_hudson") {
      const tgt = String(d.target ?? ent.value);
      const tType = String(d.type ?? ent.type);
      const hr = d.hudsonrock as Record<string, unknown> | undefined;
      const lc = d.leakcheck as Record<string, unknown> | undefined;
      const xon = d.xposed_or_not as Record<string, unknown> | undefined;
      const gists = Array.isArray(d.public_gists) ? (d.public_gists as string[]) : [];
      const hasHit =
        (Number(hr?.stealer_records ?? 0) > 0 || Number(hr?.total_user_services ?? 0) > 0) ||
        lc?.exposed === true ||
        xon?.exposed === true ||
        gists.length > 0;
      if (hasHit) {
        const bItem = ensureBreachItem(ent.id, tgt, tType);
        bItem.exposed = true;
        if (Number(hr?.stealer_records ?? 0) > 0 || Number(hr?.total_user_services ?? 0) > 0) {
          bItem.infostealerCompromised = true;
          bItem.stealerRecords = Math.max(bItem.stealerRecords, Number(hr?.stealer_records ?? 0));
          bItem.totalUserServices = Math.max(bItem.totalUserServices, Number(hr?.total_user_services ?? 0));
          bItem.totalCorporateServices = Math.max(bItem.totalCorporateServices, Number(hr?.total_corporate_services ?? 0));
          for (const sm of Array.isArray(hr?.samples) ? (hr!.samples as Record<string, unknown>[]) : []) {
            if (bItem.stealerSamples.length < 8) {
              const dt = typeof sm.date_compromised === "string" ? sm.date_compromised : typeof sm.date === "string" ? sm.date : null;
              const exSm = bItem.stealerSamples.find((x) => x.date === dt);
              if (exSm) {
                if (!exSm.topPasswords?.length && Array.isArray(sm.top_passwords)) exSm.topPasswords = sm.top_passwords as string[];
                if (!exSm.topLogins?.length && Array.isArray(sm.top_logins)) exSm.topLogins = sm.top_logins as string[];
                if ((!exSm.os || exSm.os === "Not Found") && typeof sm.operating_system === "string") exSm.os = sm.operating_system;
                if ((!exSm.ip || exSm.ip === "Not Found") && typeof sm.ip === "string") exSm.ip = sm.ip;
              } else {
                bItem.stealerSamples.push({
                  date: dt,
                  os: typeof sm.operating_system === "string" ? sm.operating_system : null,
                  ip: typeof sm.ip === "string" ? sm.ip : null,
                  computer: typeof sm.computer_name === "string" ? sm.computer_name : null,
                  malware: typeof sm.malware_path === "string" ? sm.malware_path : null,
                  topPasswords: Array.isArray(sm.top_passwords) ? (sm.top_passwords as string[]) : [],
                  topLogins: Array.isArray(sm.top_logins) ? (sm.top_logins as string[]) : [],
                });
              }
            }
          }
        }
        if (lc?.exposed === true) {
          bItem.leakcheckCount = Math.max(bItem.leakcheckCount, Number(lc.found ?? 0));
          bItem.leakcheckFields = [...new Set([...bItem.leakcheckFields, ...(Array.isArray(lc.fields) ? (lc.fields as string[]) : [])])];
          for (const src of Array.isArray(lc.sources) ? (lc.sources as { name?: string; date?: string }[]) : []) {
            if (!bItem.leakcheckSources.some((x) => x.name === src.name && x.date === src.date)) bItem.leakcheckSources.push(src);
          }
        }
        if (xon?.exposed === true) {
          for (const xb of Array.isArray(xon.breaches) ? (xon.breaches as unknown[]) : []) {
            if (typeof xb === "string") {
              if (!bItem.xonBreaches.some((x) => x.name === xb)) bItem.xonBreaches.push({ name: xb });
            } else if (xb && typeof xb === "object") {
              const o = xb as Record<string, unknown>;
              const nm = String(o.name ?? "");
              if (nm && !bItem.xonBreaches.some((x) => x.name === nm)) {
                bItem.xonBreaches.push({
                  name: nm,
                  domain: typeof o.domain === "string" ? o.domain : undefined,
                  date: typeof o.date === "string" ? o.date : undefined,
                  dataClasses: Array.isArray(o.data_classes) ? (o.data_classes as string[]) : [],
                });
              }
            }
          }
        }
        bItem.publicGists = [...new Set([...bItem.publicGists, ...gists])];
      }
    } else if (r.module === "github_patch") {
      const u = String(d.username ?? d.user ?? ent.value);
      for (const a of Array.isArray(d.authors) ? (d.authors as { name?: string; email?: string; count?: number }[]) : []) {
        const em = (a.email ?? "").trim().toLowerCase();
        const nm = (a.name ?? "").trim();
        if (!em) continue;
        if (em.endsWith("@users.noreply.github.com") && nm.toLowerCase() === u.toLowerCase()) continue;
        const gk = `${u.toLowerCase()}:${nm.toLowerCase()}:${em}`;
        const ex = gitAuthorMap.get(gk);
        if (!ex || (a.count ?? 1) > ex.commits) {
          gitAuthorMap.set(gk, { user: u, name: nm, email: em, commits: Number(a.count ?? 1) });
        }
      }
    } else if (r.module === "dl_git_js_secrets") {
      const u = ent.value;
      const cEmails = Array.isArray(d.commit_emails) ? (d.commit_emails as string[]) : [];
      const cNames = Array.isArray(d.commit_names) ? (d.commit_names as string[]) : [];
      for (const em of cEmails) {
        const cleanEm = em.trim().toLowerCase();
        const gk = `${u.toLowerCase()}:${cleanEm}`;
        if (!gitAuthorMap.has(gk)) {
          gitAuthorMap.set(gk, { user: u, name: cNames[0] ?? "", email: cleanEm, commits: 1 });
        }
      }
    } else if (r.module === "x_profile") {
      for (const k of Array.isArray(d.kunyas) ? (d.kunyas as string[]) : []) if (k) kunyaSet.add(k);
      for (const rl of Array.isArray(d.roles) ? (d.roles as string[]) : []) if (rl) roleSet.add(rl);
    } else if (r.module === "x_osint") {
      const h = String(d.handle ?? ent.value);
      for (const tw of Array.isArray(d.latest) ? (d.latest as Record<string, unknown>[]) : []) {
        pushUtterance({
          id: typeof tw.id === "string" ? tw.id : undefined,
          platform: "X",
          handle: h,
          text: String(tw.text ?? ""),
          url: typeof tw.url === "string" ? tw.url : null,
          at: typeof tw.at === "string" ? tw.at : null,
          replyToHandle: typeof tw.reply_to === "string" ? tw.reply_to : null,
          parentUrl: typeof tw.parent_url === "string" ? tw.parent_url : null,
          parentText: typeof tw.parent_text === "string" ? tw.parent_text : null,
          quotedHandle: typeof tw.quoted_author === "string" ? tw.quoted_author : null,
          quotedText: typeof tw.quoted_text === "string" ? tw.quoted_text : null,
          deviceClient: typeof tw.device_source === "string" ? tw.device_source : null,
          media: Array.isArray(tw.media) ? (tw.media as string[]) : undefined,
          altTexts: Array.isArray(tw.alt_texts) ? (tw.alt_texts as string[]) : undefined,
          likes: num(tw.likes),
          replies: num(tw.replies),
          reposts: num(tw.reposts),
          views: num(tw.views),
        });
      }
    } else if (r.module === "x_engagement") {
      const h = String(d.handle ?? ent.value);
      for (const tw of Array.isArray(d.tweets) ? (d.tweets as Record<string, unknown>[]) : []) {
        pushUtterance({
          id: typeof tw.id === "string" ? tw.id : undefined,
          platform: "X",
          handle: h,
          text: String(tw.text ?? ""),
          url: typeof tw.url === "string" ? tw.url : null,
          at: typeof tw.at === "string" ? tw.at : null,
          replyToHandle: typeof tw.reply_to === "string" ? tw.reply_to : null,
          parentUrl: typeof tw.parent_url === "string" ? tw.parent_url : null,
          parentText: typeof tw.parent_text === "string" ? tw.parent_text : null,
          quotedHandle: typeof tw.quoted_author === "string" ? tw.quoted_author : null,
          quotedText: typeof tw.quoted_text === "string" ? tw.quoted_text : null,
          deviceClient: typeof tw.device_source === "string" ? tw.device_source : null,
          likes: num(tw.likes),
          replies: num(tw.replies),
          reposts: num(tw.reposts),
          views: num(tw.views),
        });
      }
    } else if (r.module === "telegram_osint") {
      const h = String(d.channel ?? d.handle ?? ent.value);
      const msgs = Array.isArray(d.latest_messages)
        ? (d.latest_messages as Record<string, unknown>[])
        : Array.isArray(d.messages)
          ? (d.messages as Record<string, unknown>[])
          : [];
      for (const m of msgs) {
        pushUtterance({
          id: typeof m.id === "string" ? m.id : undefined,
          platform: "Telegram",
          handle: h,
          text: String(m.text ?? ""),
          url: typeof m.url === "string" ? m.url : null,
          at: typeof m.at === "string" ? m.at : typeof m.date === "string" ? m.date : null,
          replyToHandle: typeof m.replyToAuthor === "string" ? m.replyToAuthor : null,
          parentUrl: typeof m.replyToUrl === "string" ? m.replyToUrl : null,
          parentText: typeof m.replyToText === "string" ? m.replyToText : null,
          forwardedFrom: typeof m.forwardedFrom === "string" ? m.forwardedFrom : typeof m.forwardedFromName === "string" ? m.forwardedFromName : null,
          media: typeof m.photo === "string" ? [m.photo] : undefined,
          views: num(m.views),
        });
      }
    } else if (r.module === "bluesky_osint") {
      const h = String(d.handle ?? ent.value);
      for (const m of Array.isArray(d.sampled_posts) ? (d.sampled_posts as Record<string, unknown>[]) : []) {
        pushUtterance({
          platform: "Bluesky",
          handle: h,
          text: String(m.text ?? ""),
          at: typeof m.at === "string" ? m.at : null,
          likes: num(m.likes),
          replies: num(m.replies),
          reposts: num(m.reposts),
        });
      }
    } else if (r.module === "fediverse_osint") {
      const h = String(d.acct ?? ent.value);
      for (const m of Array.isArray(d.recent_statuses) ? (d.recent_statuses as Record<string, unknown>[]) : []) {
        pushUtterance({
          platform: "Mastodon",
          handle: h,
          text: String(m.text ?? ""),
          url: typeof m.url === "string" ? m.url : null,
          at: typeof m.at === "string" ? m.at : null,
          likes: num(m.likes),
          reposts: num(m.boosts),
        });
      }
    } else if (r.module === "reddit_osint") {
      const h = String(d.username ?? ent.value);
      for (const s of Array.isArray(d.submissions) ? (d.submissions as Record<string, unknown>[]) : []) {
        pushUtterance({
          platform: "Reddit",
          handle: h,
          title: typeof s.title === "string" ? `[r/${s.subreddit ?? ""}] ${s.title}` : null,
          text: String(s.selftext ?? s.text ?? s.title ?? ""),
          url: typeof s.url === "string" ? s.url : null,
          at: typeof s.created_at === "string" ? s.created_at : typeof s.at === "string" ? s.at : null,
          likes: num(s.score),
          replies: num(s.comments),
        });
      }
      for (const cm of Array.isArray(d.comments) ? (d.comments as Record<string, unknown>[]) : []) {
        pushUtterance({
          platform: "Reddit",
          handle: h,
          interactionKind: "comment",
          replyToHandle: typeof cm.subreddit === "string" ? `r/${cm.subreddit}` : null,
          parentText: typeof cm.link_title === "string" ? cm.link_title : null,
          text: String(cm.body ?? cm.text ?? ""),
          url: typeof cm.permalink === "string" ? cm.permalink : typeof cm.url === "string" ? cm.url : null,
          at: typeof cm.created_at === "string" ? cm.created_at : typeof cm.at === "string" ? cm.at : null,
          likes: num(cm.score),
        });
      }
    } else if (r.module === "tiktok_social") {
      const h = String(d.handle ?? ent.value);
      for (const v of Array.isArray(d.videos) ? (d.videos as Record<string, unknown>[]) : []) {
        pushUtterance({
          platform: "TikTok",
          handle: h,
          text: String(v.desc ?? v.text ?? ""),
          url: typeof v.url === "string" ? v.url : null,
          at: typeof v.at === "string" ? v.at : null,
          views: num(v.plays),
          media: typeof v.cover === "string" ? [v.cover] : undefined,
        });
      }
    } else if (r.module === "youtube_osint") {
      const h = String(d.handle ?? ent.value);
      for (const v of Array.isArray(d.recent_videos) ? (d.recent_videos as Record<string, unknown>[]) : []) {
        pushUtterance({
          platform: "YouTube",
          handle: h,
          title: typeof v.title === "string" ? v.title : null,
          text: String(v.desc ?? v.title ?? ""),
          url: typeof v.url === "string" ? v.url : null,
          at: typeof v.published === "string" ? v.published : null,
          views: num(v.views),
        });
      }
    } else if (r.module === "github") {
      const h = String(d.login ?? ent.value);
      for (const cm of Array.isArray(d.commit_messages) ? (d.commit_messages as Record<string, unknown>[]) : []) {
        pushUtterance({
          platform: "GitHub",
          handle: h,
          interactionKind: "commit",
          title: typeof cm.repo === "string" ? `[${cm.repo}]` : null,
          text: String(cm.text ?? ""),
          url: typeof cm.url === "string" ? cm.url : null,
          at: typeof cm.at === "string" ? cm.at : null,
        });
      }
      for (const iss of Array.isArray(d.issues_and_discussions) ? (d.issues_and_discussions as Record<string, unknown>[]) : []) {
        pushUtterance({
          platform: "GitHub",
          handle: h,
          interactionKind: "comment",
          replyToHandle: typeof iss.repo === "string" ? iss.repo : null,
          title: typeof iss.title === "string" ? iss.title : null,
          text: String(iss.text ?? ""),
          url: typeof iss.url === "string" ? iss.url : null,
          at: typeof iss.at === "string" ? iss.at : null,
        });
      }
    } else if (r.module === "exif_forensics") {
      const exAt = typeof d.date_original === "string" ? d.date_original : typeof d.created === "string" ? d.created : null;
      if (exAt) {
        const gpsObj = d.gps as { lat?: number; lon?: number } | undefined;
        exifChronoPoints.push({
          url: ent.value,
          at: exAt,
          camera: [d.make, d.model].filter(Boolean).join(" ") || undefined,
          gps: gpsObj?.lat != null && gpsObj?.lon != null ? `${gpsObj.lat}, ${gpsObj.lon}` : undefined,
        });
      }
    } else if (r.module === "domain_osint") {
      const cr = typeof d.created === "string" ? d.created : typeof (d.whois as Record<string, unknown> | undefined)?.created === "string" ? String((d.whois as Record<string, unknown>).created) : null;
      if (cr) {
        domainChronoPoints.push({
          domain: ent.value,
          at: cr,
          registrar: typeof d.registrar === "string" ? d.registrar : undefined,
        });
      }
    } else if (r.module === "snapchat_osint") {
      const h = String(d.handle ?? ent.value);
      if (typeof d.account_created === "string" && d.account_created) {
        snapChronoPoints.push({
          h,
          rawAt: d.account_created,
          displayName: typeof d.display_name === "string" ? d.display_name : undefined,
          bio: typeof d.bio === "string" ? d.bio : undefined,
          address: typeof d.address === "string" ? d.address : undefined,
          url: typeof d.url === "string" ? d.url : `https://www.snapchat.com/add/${h}`,
        });
      }
      for (const sp of Array.isArray(d.spotlight) ? (d.spotlight as Record<string, unknown>[]) : []) {
        pushUtterance({
          platform: "Snapchat Spotlight",
          handle: h,
          text: String(sp.text ?? sp.title ?? sp.description ?? ""),
          url: typeof sp.url === "string" ? sp.url : null,
          at: typeof sp.at === "string" ? sp.at : typeof sp.timestamp === "number" ? sp.timestamp : null,
          views: num(sp.views),
        });
      }
      for (const hl of Array.isArray(d.highlights) ? (d.highlights as Record<string, unknown>[]) : []) {
        pushUtterance({
          platform: "Snapchat Highlights",
          handle: h,
          text: String(hl.title ?? hl.text ?? ""),
          url: typeof hl.url === "string" ? hl.url : null,
          at: typeof hl.at === "string" ? hl.at : null,
        });
      }
    } else if (r.module === "instagram_osint") {
      const h = String(d.handle ?? ent.value);
      for (const ip of Array.isArray(d.posts) ? (d.posts as Record<string, unknown>[]) : []) {
        pushUtterance({
          platform: "Instagram",
          handle: h,
          text: String(ip.caption ?? ip.text ?? ""),
          url: typeof ip.url === "string" ? ip.url : null,
          at: typeof ip.at === "string" ? ip.at : typeof ip.taken_at === "number" ? ip.taken_at : null,
          likes: num(ip.likes),
          replies: num(ip.comments),
          views: num(ip.views),
        });
      }
    } else if (r.module === "social_activity" || r.module === "web_content") {
      const h = ent.value;
      const plat = String(d.platform ?? d.site_name ?? ent.label ?? ent.type);
      const posts = Array.isArray(d.posts) ? (d.posts as Record<string, unknown>[]) : Array.isArray(d.recent_posts) ? (d.recent_posts as Record<string, unknown>[]) : [];
      for (const p of posts) {
        pushUtterance({
          platform: plat,
          handle: h,
          interactionKind: r.module === "web_content" ? "article" : "original",
          title: typeof p.title === "string" ? p.title : null,
          text: String(p.text ?? p.title ?? p.excerpt ?? ""),
          url: typeof p.url === "string" ? p.url : null,
          at: typeof p.at === "string" ? p.at : typeof p.date === "string" ? p.date : null,
          media: Array.isArray(p.media) ? (p.media as string[]) : undefined,
        });
      }
      if (r.module === "web_content" && !posts.length && typeof d.main_text === "string" && d.main_text.trim().length >= 25) {
        pushUtterance({
          platform: plat,
          handle: typeof d.byline === "string" && d.byline ? d.byline : h,
          interactionKind: "article",
          title: typeof d.title === "string" ? d.title : null,
          text: d.main_text,
          url: typeof d.url === "string" ? d.url : ent.value,
          at: typeof d.published === "string" ? d.published : typeof d.modified === "string" ? d.modified : null,
        });
      }
      if (r.module === "web_content") {
        const wpComments = Array.isArray((d.wordpress_intel as Record<string, unknown> | undefined)?.comments)
          ? ((d.wordpress_intel as { comments: Record<string, unknown>[] }).comments)
          : [];
        for (const wc of wpComments) {
          pushUtterance({
            platform: `${plat} (تعليق)`,
            handle: String(wc.author_name ?? h),
            interactionKind: "comment",
            replyToHandle: h,
            text: String(wc.text ?? ""),
            url: typeof wc.author_url === "string" ? wc.author_url : ent.value,
            at: typeof wc.date === "string" ? wc.date : null,
          });
        }
      }
    }
  }

  // ---------- التحليل الخطابي العميق لكل النصوص والردود (v5.0) ----------
  const analyzedUtterances: DiscourseUtteranceDTO[] = rawUtterances
    .map((u) => analyzeUtterance(u))
    .sort((a, b) => (b.when.iso ?? "").localeCompare(a.when.iso ?? ""));

  // إثراء postSamples بسبب الرد إن وُجد
  for (const ps of postSamples) {
    const match = analyzedUtterances.find((u) => (ps.url && u.url === ps.url) || u.fullText.startsWith(ps.text.slice(0, 60)));
    if (match) ps.whyReason = match.why.reasonAr;
  }

  const replyTargetsMap = new Map<string, { handle: string; platform: string; count: number }>();
  const intentsMap = new Map<string, number>();
  const clientsMap = new Map<string, number>();
  const allAddrsSet = new Set<string>();
  const allNumsSet = new Set<string>();
  let fullCharsTotal = 0;
  let repliesCnt = 0;
  let quotesCnt = 0;
  let withAddrCnt = 0;
  let withNumCnt = 0;

  for (const u of analyzedUtterances) {
    fullCharsTotal += u.fullText.length;
    if (u.interaction.kind === "reply" || u.interaction.kind === "comment") repliesCnt++;
    if (u.interaction.kind === "quote") quotesCnt++;
    if (u.clues.addresses.length) {
      withAddrCnt++;
      for (const a of u.clues.addresses) allAddrsSet.add(`${a.kindAr}: ${a.value}`);
    }
    if (u.clues.numbers.length) {
      withNumCnt++;
      for (const n of u.clues.numbers) allNumsSet.add(`${n.label}: ${n.value}`);
    }
    if (u.interaction.targetHandle) {
      const tk = `${u.platform}:${u.interaction.targetHandle.toLowerCase()}`;
      const ex = replyTargetsMap.get(tk) ?? { handle: u.interaction.targetHandle, platform: u.platform, count: 0 };
      ex.count++;
      replyTargetsMap.set(tk, ex);
    }
    intentsMap.set(u.why.intentAr, (intentsMap.get(u.why.intentAr) ?? 0) + 1);
    if (u.deviceClient) clientsMap.set(u.deviceClient, (clientsMap.get(u.deviceClient) ?? 0) + 1);
  }

  const discourseIntel: DiscourseIntelSummary = {
    utterances: analyzedUtterances.slice(0, 100),
    stats: {
      totalTexts: analyzedUtterances.length,
      fullChars: fullCharsTotal,
      repliesCount: repliesCnt,
      quotesCount: quotesCnt,
      withAddressesCount: withAddrCnt,
      withNumbersCount: withNumCnt,
      topRepliedHandles: [...replyTargetsMap.values()].sort((a, b) => b.count - a.count).slice(0, 15),
      topIntents: [...intentsMap.entries()].sort((a, b) => b[1] - a[1]).map(([intentAr, count]) => ({ intentAr, count })),
      deviceClients: [...clientsMap.entries()].sort((a, b) => b[1] - a[1]).map(([client, count]) => ({ client, count })),
      allExtractedAddresses: [...allAddrsSet].slice(0, 30),
      allExtractedNumbers: [...allNumsSet].slice(0, 30),
    },
  };

  // ---------- بناء خط التسلسل الزمني الجنائي الموحّد لحياة الهدف الرقمية (Master Chronology) ----------
  const chronoEvents: ChronoEventDTO[] = [];
  const seenChrono = new Set<string>();
  const pushChrono = (ev: Omit<ChronoEventDTO, "iso" | "ts" | "year" | "yearMonth" | "day" | "timeUtc"> & { rawAt: unknown }) => {
    const iso = normalizeAnyIso(ev.rawAt, ev.url);
    if (!iso) return;
    const ts = Date.parse(iso);
    if (Number.isNaN(ts)) return;
    const dedupeKey = `${ev.category}:${iso.slice(0, 16)}:${ev.actor}:${ev.title.slice(0, 60)}`;
    if (seenChrono.has(dedupeKey)) return;
    seenChrono.add(dedupeKey);
    chronoEvents.push({
      id: ev.id,
      iso,
      ts,
      year: iso.slice(0, 4),
      yearMonth: iso.slice(0, 7),
      day: iso.slice(0, 10),
      timeUtc: iso.slice(11, 19),
      category: ev.category,
      badgeAr: ev.badgeAr,
      platform: ev.platform,
      actor: ev.actor,
      title: ev.title,
      fullText: ev.fullText,
      targetHandle: ev.targetHandle,
      parentText: ev.parentText,
      whyAr: ev.whyAr,
      cluesSummary: ev.cluesSummary,
      url: ev.url,
      corroborated: ev.corroborated,
    });
  };

  // 1) تأسيس الحسابات المنصّية
  for (const p of platforms) {
    if (p.created) {
      pushChrono({
        id: `acct:${p.platform}:${p.handle}`,
        rawAt: p.created,
        category: "account_created",
        badgeAr: "تأسيس حساب",
        platform: p.platform,
        actor: `@${p.handle}`,
        title: `إنشاء حساب ${p.platform} (@${p.handle})${p.name ? ` — الاسم: ${p.name}` : ""}`,
        fullText: `تاريخ التسجيل الموثّق للحساب على ${p.platform}.${p.reasons.length ? ` قرائن الارتباط: ${p.reasons.join(" + ")}.` : ""}`,
        cluesSummary: p.followers != null ? [`المتابعون: ${p.followers.toLocaleString("en")}`] : [],
        url: p.url,
        corroborated: p.corroborated,
      });
    }
  }
  // 2) تسجيل النطاقات وحسابات سناب شات
  for (const sp of snapChronoPoints) {
    pushChrono({
      id: `snap:${sp.h}`,
      rawAt: sp.rawAt,
      category: "account_created",
      badgeAr: "تأسيس حساب",
      platform: "Snapchat",
      actor: `@${sp.h}`,
      title: `إنشاء حساب Snapchat (@${sp.h})${sp.displayName ? ` — ${sp.displayName}` : ""}`,
      fullText: sp.bio ? `السيرة في سناب شات: ${sp.bio}` : "حساب Snapchat عام.",
      cluesSummary: sp.address ? [`📍 الموقع: ${sp.address}`] : [],
      url: sp.url ?? `https://www.snapchat.com/add/${sp.h}`,
      corroborated: true,
    });
  }
  for (const dm of domainChronoPoints) {
    pushChrono({
      id: `dom:${dm.domain}`,
      rawAt: dm.at,
      category: "domain_infra",
      badgeAr: "تسجيل نطاق",
      platform: "WHOIS/DNS",
      actor: dm.domain,
      title: `تسجيل النطاق ${dm.domain}`,
      fullText: `تاريخ تسجيل النطاق في سجلات WHOIS${dm.registrar ? ` عبر المسجّل ${dm.registrar}` : ""}.`,
      cluesSummary: [],
      url: `https://${dm.domain}`,
      corroborated: true,
    });
  }
  // 3) اللقطات الأرشيفية التاريخية (Wayback)
  for (const ar of archive) {
    for (const pt of ar.timeline) {
      if (!pt.at) continue;
      pushChrono({
        id: `wb:${ar.platform}:${ar.handle}:${pt.at}`,
        rawAt: pt.at,
        category: "archive",
        badgeAr: "أرشيف تاريخي",
        platform: ar.platform,
        actor: `@${pt.handle || ar.handle}`,
        title: `لقطة أرشيفية لحساب ${ar.platform} — الاسم حينها: «${pt.name || "—"}»`,
        fullText: pt.bio ? `السيرة المؤرشفة: ${pt.bio}` : "نسخة محفوظة في أرشيف الإنترنت.",
        cluesSummary: [
          ...(pt.followers != null ? [`متابعون حينها: ${pt.followers}`] : []),
          ...(pt.posts != null ? [`منشورات حينها: ${pt.posts}`] : []),
        ],
        url: ar.url,
        corroborated: ar.corroborated,
      });
    }
  }
  // 4) الحوادث الأمنية والتسريبات وبرمجيات السرقة
  for (const b of breachMap.values()) {
    for (const sm of b.stealerSamples) {
      if (sm.date) {
        pushChrono({
          id: `stealer:${b.target}:${sm.date}`,
          rawAt: sm.date,
          category: "breach",
          badgeAr: "اختراق Infostealer",
          platform: "HudsonRock",
          actor: b.target,
          title: `إصابة جهاز مرتبط بـ ${b.target} ببرمجية سارقة بيانات`,
          fullText: `رُصدت إصابة ببرمجية سرقة بيانات (${b.totalUserServices} خدمة مستخدم متأثرة).${sm.os ? ` نظام التشغيل: ${sm.os}.` : ""}${sm.ip ? ` عنوان IP: ${sm.ip}.` : ""}`,
          cluesSummary: sm.topPasswords?.length ? [`نماذج كلمات مرور مقنّعة: ${sm.topPasswords.slice(0, 3).join(", ")}`] : [],
          corroborated: true,
        });
      }
    }
    for (const xb of b.xonBreaches) {
      if (xb.date) {
        pushChrono({
          id: `breach:${b.target}:${xb.name}`,
          rawAt: xb.date,
          category: "breach",
          badgeAr: "تسريب قاعدة بيانات",
          platform: xb.name || "Breach",
          actor: b.target,
          title: `ظهور ${b.target} في تسريب ${xb.name}`,
          fullText: `البيانات المكشوفة: ${(xb.dataClasses ?? []).join("، ") || "بريد إلكتروني وبيانات حساب"}.`,
          cluesSummary: [],
          corroborated: true,
        });
      }
    }
  }
  // 5) بيانات التقاط الصور الأصلية (EXIF)
  for (const ex of exifChronoPoints) {
    pushChrono({
      id: `exif:${ex.url}`,
      rawAt: ex.at,
      category: "media_exif",
      badgeAr: "التقاط صورة EXIF",
      platform: "EXIF",
      actor: ex.camera || "كاميرا/هاتف",
      title: `تاريخ التقاط صورة أصلي من بيانات EXIF${ex.camera ? ` (${ex.camera})` : ""}`,
      fullText: `صورة تحمل طابع التقاط زمني مضمّن.${ex.gps ? ` إحداثيات GPS: ${ex.gps}` : ""}`,
      cluesSummary: ex.gps ? [`GPS: ${ex.gps}`] : [],
      url: ex.url,
      corroborated: true,
    });
  }
  // 6) كل المنشورات والردود والاقتباسات والالتزامات البرمجية والمقالات (بالنص الكامل والسياق!)
  for (const u of analyzedUtterances) {
    if (!u.when.iso) continue;
    const isReplyOrQuote = u.interaction.kind === "reply" || u.interaction.kind === "comment" || u.interaction.kind === "quote";
    const isCommit = u.interaction.kind === "commit";
    const cluesArr = [
      ...u.clues.addresses.map((a) => `📍 ${a.kindAr}: ${a.value}`),
      ...u.clues.numbers.map((n) => `🔢 ${n.label}: ${n.value}`),
      ...u.clues.contacts.slice(0, 3).map((c) => `🔗 ${c.label ?? c.kind}: ${c.value}`),
      ...u.clues.disclosures.slice(0, 3).map((d) => `🪪 ${d.label}: ${d.value}`),
    ];
    pushChrono({
      id: `utt:${u.id}`,
      rawAt: u.when.iso,
      category: isCommit ? "git_commit" : isReplyOrQuote ? "reply" : "post",
      badgeAr: u.interaction.kindAr,
      platform: u.platform,
      actor: `@${u.handle}`,
      title: u.interaction.targetHandle
        ? `${u.interaction.kindAr} من @${u.handle} إلى @${u.interaction.targetHandle} (${u.why.intentAr})`
        : `${u.interaction.kindAr} عبر ${u.platform} (@${u.handle}) — ${u.why.intentAr}`,
      fullText: u.fullText,
      targetHandle: u.interaction.targetHandle,
      parentText: u.interaction.parentText,
      whyAr: u.why.reasonAr,
      cluesSummary: cluesArr,
      url: u.url,
      corroborated: true,
    });
  }

  chronoEvents.sort((a, b) => a.ts - b.ts);
  const earliestIso = chronoEvents[0]?.iso ?? null;
  const latestIso = chronoEvents[chronoEvents.length - 1]?.iso ?? null;
  const activeSpanYears =
    earliestIso && latestIso
      ? Math.max(0.1, +((Date.parse(latestIso) - Date.parse(earliestIso)) / (86_400_000 * 365.25)).toFixed(1))
      : null;

  const emailIntel = [...emailMap.values()].sort((a, b) => b.registeredSites.length - a.registeredSites.length);
  const breachIntel = [...breachMap.values()].sort((a, b) => Number(b.infostealerCompromised) - Number(a.infostealerCompromised) || b.leakcheckCount + b.xonBreaches.length - (a.leakcheckCount + a.xonBreaches.length));
  const extractedIntel: ExtractedIntelSummary = {
    kunyas: [...kunyaSet],
    roles: [...roleSet],
    facts: factList,
    gitAuthors: [...gitAuthorMap.values()].sort((a, b) => b.commits - a.commits),
    recentPosts: postSamples,
  };

  // ---------- بناء ملف «نمط السيرة» السردي التحليلي (Biographical Dossier) ----------
  const confirmedNames = pick("name").map((x) => x.value);
  const confirmedLocs = pick("location").map((x) => x.value);
  const confirmedEmails = pick("email").map((x) => x.value);
  const confirmedPhones = pick("phone").map((x) => x.value);
  const confirmedPlatforms = platforms.filter((p) => p.corroborated);

  const primaryName = confirmedNames[0] || extractedIntel.kunyas[0] || inv[0].seed;
  const headlineAr = `ملف سيرة استخباراتية للهدف «${primaryName}» (البذرة: ${inv[0].seed}) — يضم ${confirmedPlatforms.length} حساباً مؤكّداً، و${discourseIntel.stats.totalTexts} نصاً/ردّاً محلَّلاً بالكامل، و${chronoEvents.length} حدثاً مؤرَّخاً${earliestIso ? ` يمتد من ${earliestIso.slice(0, 10)} حتى ${latestIso?.slice(0, 10)}` : ""}.`;

  const biographicalDossier: BiographicalDossierDTO = {
    headlineAr,
    earliestSeenIso: earliestIso,
    latestSeenIso: latestIso,
    activeSpanYears,
    chapters: [
      {
        id: "bio_identity",
        title: "الفصل الأول: الهوية الشخصية والكُنى والتموضع الجغرافي",
        summaryAr: confirmedNames.length || confirmedLocs.length
          ? `تشير القرائن المؤكدة إلى ارتباط الهدف بالاسم ${confirmedNames.join(" / ") || "غير المعلن صراحةً"}${extractedIntel.kunyas.length ? ` والكنية/اللقب (${extractedIntel.kunyas.join("، ")})` : ""}${extractedIntel.roles.length ? `، ويعرّف نفسه مهنياً بـ (${extractedIntel.roles.join("، ")})` : ""}${confirmedLocs.length ? `، مع تمركز جغرافي معلن أو مستنتج في (${confirmedLocs.join("، ")})` : ""}.`
          : `لم يصرّح الهدف باسم ثلاثي مباشر في الحقول العلنية؛ يعتمد التتبع على المعرّفات المتقاطعة والسِّيَر الذاتية والخطاب النصي.`,
        bullets: [
          ...(confirmedNames.length ? [`الأسماء المثبتة: ${confirmedNames.join(" · ")}`] : []),
          ...(extractedIntel.kunyas.length ? [`الكُنى والألقاب المرصودة: ${extractedIntel.kunyas.join(" · ")}`] : []),
          ...(extractedIntel.roles.length ? [`المهن والأدوار الوظيفية المعلنة: ${extractedIntel.roles.join(" · ")}`] : []),
          ...(confirmedLocs.length ? [`المواقع الجغرافية المثبتة: ${confirmedLocs.join(" · ")}`] : []),
          ...bios.filter((b) => b.corroborated).slice(0, 5).map((b) => `السيرة على ${b.platform} (@${b.handle}): «${b.bio.replace(/\s+/g, " ").trim()}»`),
        ],
      },
      {
        id: "bio_genesis",
        title: "الفصل الثاني: النشأة الرقمية وتسلسل بناء الحسابات عبر الزمن",
        summaryAr: confirmedPlatforms.length
          ? `يمتلك الهدف حضوراً رقمياً مؤكّداً عبر ${confirmedPlatforms.length} منصة (${confirmedPlatforms.map((p) => `${p.platform}: @${p.handle}`).slice(0, 6).join("، ")})${earliestIso ? `، يعود أقدم أثر زمني موثّق فيه إلى ${earliestIso.slice(0, 10)}` : ""}.`
          : `رُصدت مؤشرات أولية قيد التوسع دون اكتمال سلسلة حسابات متعددة المؤشرات بعد.`,
        bullets: [
          ...confirmedPlatforms
            .slice()
            .sort((a, b) => (a.created ?? "9999").localeCompare(b.created ?? "9999"))
            .map(
              (p) =>
                `${p.platform} (@${p.handle})${p.created ? ` — أُنشئ في ${p.created.slice(0, 10)}` : ""}${p.followers != null ? ` · المتابعون: ${p.followers.toLocaleString("en")}` : ""}${p.posts != null ? ` · المنشورات: ${p.posts.toLocaleString("en")}` : ""} (${p.reasons.join(" + ") || "مؤكّد"})`,
            ),
          ...archive.map(
            (ar) =>
              `الأرشيف التاريخي (${ar.platform}: @${ar.handle}): ${ar.snapshots} لقطة بين ${ar.first?.slice(0, 10) ?? "?"} و${ar.last?.slice(0, 10) ?? "?"}${ar.names.length ? ` — أسماء تاريخية: ${ar.names.join("، ")}` : ""}${ar.handles.length ? ` — معرّفات سابقة: ${ar.handles.join("، ")}` : ""}`,
          ),
        ],
      },
      {
        id: "bio_discourse",
        title: "الفصل الثالث: تحليل الخطاب والنصوص الكاملة والردود («ماذا قال · على من رد · ولماذا»)",
        summaryAr: discourseIntel.stats.totalTexts
          ? `حُلِّل إجمالاً ${discourseIntel.stats.totalTexts} نصاً كاملاً (${discourseIntel.stats.fullChars.toLocaleString("en")} حرفاً بلا اقتطاع)، بينها ${discourseIntel.stats.repliesCount} ردود/تعليقات و${discourseIntel.stats.quotesCount} اقتباسات. تتركز مقاصد خطابه حول: ${discourseIntel.stats.topIntents.slice(0, 4).map((i) => `${i.intentAr} (${i.count})`).join("، ")}.`
          : `لا تتوافر منشورات نصية علنية كافية لتحليل النمط الخطابي.`,
        bullets: [
          ...(discourseIntel.stats.topRepliedHandles.length
            ? [`أكثر الجهات التي ردّ عليها أو حاورها: ${discourseIntel.stats.topRepliedHandles.slice(0, 8).map((r) => `@${r.handle} على ${r.platform} (${r.count}×)`).join(" · ")}`]
            : []),
          ...(discourseIntel.stats.allExtractedAddresses.length
            ? [`عناوين ومواقع ذُكرت صراحةً داخل النصوص: ${discourseIntel.stats.allExtractedAddresses.join(" · ")}`]
            : []),
          ...(discourseIntel.stats.allExtractedNumbers.length
            ? [`أرقام وهواتف وحسابات مالية/مبالغ ذُكرت داخل النصوص: ${discourseIntel.stats.allExtractedNumbers.join(" · ")}`]
            : []),
          ...(discourseIntel.stats.deviceClients.length
            ? [`بصمة الأجهزة والتطبيقات المستخدمة في النشر: ${discourseIntel.stats.deviceClients.map((d) => `${d.client} (${d.count}×)`).join(" · ")}`]
            : []),
          ...extractedIntel.facts.slice(0, 8).map((f) => `إفصاح نصي (${f.label ?? f.kind}): ${f.value}${f.quote ? ` — الشاهد: «${f.quote}»` : ""}`),
        ],
      },
      {
        id: "bio_tech_security",
        title: "الفصل الرابع: البريد الإلكتروني والبصمة البرمجية والتسريبات الأمنية",
        summaryAr:
          confirmedEmails.length || confirmedPhones.length || breachIntel.length || extractedIntel.gitAuthors.length
            ? `ترتبط بالهدف ${confirmedEmails.length} عناوين بريد و${confirmedPhones.length} أرقام هاتف مثبتة، مع رصد ${emailIntel.reduce((s, e) => s + e.registeredSites.length, 0)} خدمة مسجّلة بالبريد و${breachIntel.length} سجلات انكشاف أمني.`
            : `لم يُرصد انكشاف بريدي أو برمجي مباشر ضمن المصادر المفحوصة.`,
        bullets: [
          ...confirmedEmails.map((e) => `بريد إلكتروني مثبت: ${e}`),
          ...confirmedPhones.map((p) => `رقم هاتف مثبت: ${p}`),
          ...emailIntel.flatMap((em) =>
            em.registeredSites.length
              ? [`المنصات المسجّل بها ${em.email}: ${em.registeredSites.map((s) => `${s.site}${s.username ? ` (@${s.username})` : ""}`).join("، ")}`]
              : [],
          ),
          ...extractedIntel.gitAuthors.map((g) => `بصمة Git البرمجية (${g.user}): ${g.name || "—"} <${g.email}> (${g.commits} التزام)`),
          ...breachIntel.map(
            (b) =>
              `انكشاف أمني (${b.target}): ${b.infostealerCompromised ? `إصابة Infostealer مؤكدة (${b.totalUserServices} خدمة متأثرة)` : ""}${b.leakcheckCount ? ` · LeakCheck: ${b.leakcheckCount} سجل` : ""}${b.xonBreaches.length ? ` · تسريبات: ${b.xonBreaches.map((x) => x.name).join("، ")}` : ""}`,
          ),
        ],
      },
      {
        id: "bio_network",
        title: "الفصل الخامس: شبكة العلاقات والمتفاعلين والبنية التحتية",
        summaryAr: `تضم الدائرة المحيطة ${friends.length} حسابات متفاعلة، و${mutual.length} صلات متقاطعة بين أكثر من منصة، و${ ents.filter((e) => e.type === "domain").length } نطاقات مرتبطة.`,
        bullets: [
          ...mutual.slice(0, 8).map((m) => `صلة متقاطعة عالية الأهمية: ${m.value} (مشترك في ${m.links} حسابات: ${m.accounts.join("، ")})`),
          ...friends.slice(0, 8).map((f) => `تفاعل متكرر: ${f.value} — ${f.relation}`),
        ],
      },
    ],
  };

  const unverifiedCount = platforms.filter((p) => !p.corroborated).length;
  const quality = {
    total: ents.length,
    confirmed: ents.filter(isConfirmedEntity).length,
    unverifiedHandles: unverifiedCount,
    high: ents.filter((e) => !isFriend(e) && rel(e) >= 70).length,
    medium: ents.filter((e) => !isFriend(e) && rel(e) >= 50 && rel(e) < 70).length,
    low: ents.filter((e) => !isFriend(e) && rel(e) < 50).length,
    dropped: Number(inv[0].stats?._dropped ?? 0),
  };

  const keys = await getKeys();
  const limits: string[] = [
    "تعتمد المنصة على مصادر عامة مفتوحة وبروتوكولات تحقق تشفيرية وبصرية (SSH/PGP/ATProto/dHash) دون أي اختراق أو بيانات دخول.",
  ];
  if (unverifiedCount > 0) {
    limits.push(`فُصلت ${unverifiedCount} حسابات موسومة بـ «تشابه معرّف غير مؤكّد» عن هوية الهدف لمنع خلط بيانات غرباء يحملون نفس الاسم.`);
  }
  if (connItems.length) {
    limits.push(`الصلات (${followersList.length} متابِع · ${followingList.length} يتابَع) طبقة مستقلة: الوجود في قائمة متابعين لا يثبت صلة شخصية، لكن المتابَعين المشتركين بين عدّة حسابات مؤكّدة مؤشر قوي.`);
  }
  if (!platforms.length) limits.push("لم يُعثر على حسابات منصّية مرتبطة — جرّب المستوى «متوازن» أو «واسع».");
  if (!keys.SERPAPI_KEY && !keys.GOOGLE_CSE_KEY) limits.push("البحث يستخدم Bing وDuckDuckGo المحليين؛ أضف SerpAPI أو Google CSE لنتائج أوسع.");
  if (!keys.GITHUB_TOKEN) limits.push("GitHub API بلا توكن محدود؛ قوائم المتابعين تُقرأ من صفحات الملف العامة كبديل.");
  if (archive.length) limits.push("بيانات الأرشيف مأخوذة من لقطات Wayback الشهرية؛ قد تكون قديمة أو ناقصة بحسب تغطية الأرشيف.");
  if (noiseCount) limits.push(`حُجب ${noiseCount} عنصراً من الخلاصة كضجيج (اقتراحات منصة/حسابات مشاهير/بريد منصّات آلي) — ما زالت ظاهرة في الخريطة والتصدير.`);
  if (quality.dropped) limits.push(`أُسقط ${quality.dropped} مرشّحاً تلقائياً لوقوعه دون عتبة الصلة والتركيز.`);

  const byDom = (t: string) => ents.filter((e) => e.type === t).sort((a, b) => rel(b) - rel(a));
  return {
    target: {
      seed: inv[0].seed,
      type: inv[0].seedType,
      names: pick("name"),
      locations: pick("location"),
      emails: pick("email"),
      phones: pick("phone"),
      cryptos: byConfirmed("crypto")
        .slice(0, 10)
        .map((e) => ({ value: e.value, label: e.label, relevance: rel(e) })),
      bios: bios.slice(0, 12),
    },
    platforms,
    friends,
    content: {
      tweets,
      replies,
      comments,
      media: ents.filter((e) => e.type === "image" && !isFriend(e)).length,
      archived: ents.filter((e) => e.data.origin === "archive").length,
    },
    links: {
      domains: byDom("domain").slice(0, 30).map((e) => e.value),
      ips: byDom("ip").slice(0, 20).map((e) => e.value),
      urls: byDom("url").length,
    },
    emailIntel,
    breachIntel,
    extractedIntel,
    discourseIntel,
    masterChronology: chronoEvents,
    biographicalDossier,
    verifiedThreshold,
    unverified: identityEnts
      .filter((e) => e.type !== "image" && !isConfirmedEntity(e))
      .sort((a, b) => rel(b) - rel(a))
      .slice(0, 300)
      .map((e) => ({ id: e.id, type: e.type, value: e.value, relevance: rel(e), source: e.sourceModule })),
    quality: { ...quality, confirmed: quality.confirmed },
    connections: {
      accounts: accountRows,
      followers: followersList,
      following: followingList,
      others: othersList,
      mutual,
      totals: { followers: followersList.length, following: followingList.length, others: othersList.length, mutual: mutual.length },
    },
    aliases,
    archive,
    limits,
    generatedAt: new Date().toISOString(),
  };
}

export function summaryToMarkdown(
  s: SummaryDTO,
  mode: "standard" | "chronological" | "biographical" | "discourse" = "standard",
): string {
  const L: string[] = [];
  const modeTitle: Record<typeof mode, string> = {
    standard: "التقرير الاستخباراتي القياسي الشامل",
    chronological: "تقرير التسلسل الزمني الشامل (كل الأحداث والمنشورات وفق الزمن)",
    biographical: "ملف السيرة الاستخباراتية والسرد التحليلي (نمط السِّيَر)",
    discourse: "تقرير تحليل الخطاب والنصوص الكاملة والردود",
  };
  L.push(
    `# تقرير NEXUS OSINT — ${modeTitle[mode]}`,
    ``,
    `- **الهدف:** \`${s.target.seed}\` (${TYPE_LABELS[s.target.type] ?? s.target.type})`,
    `- **نمط التقرير:** ${modeTitle[mode]}`,
    `- **تاريخ التقرير:** ${s.generatedAt}`,
    ``,
  );
  const sec = (title: string, rows: string[]) => {
    if (rows.length) L.push(`## ${title}`, ``, ...rows, ``);
  };

  if (mode === "chronological") {
    const evs = s.masterChronology ?? [];
    L.push(
      `> يعرض هذا النمط **كامل التقرير مرتَّباً زمنياً** من أقدم أثر موثّق للهدف حتى أحدث نشاط (${evs.length} حدثاً مؤرَّخاً).`,
      ``,
    );
    let curYm = "";
    for (const ev of evs) {
      if (ev.yearMonth !== curYm) {
        curYm = ev.yearMonth;
        L.push(`## 🗓 المرحلة الزمنية: ${curYm}`, ``);
      }
      L.push(
        `### [${ev.day} ${ev.timeUtc} UTC] — \`${ev.badgeAr}\` · ${ev.platform} (${ev.actor})`,
        `- **الحدث:** ${ev.title}${ev.url ? ` — [الرابط الأصلي](${ev.url})` : ""}`,
        ...(ev.targetHandle ? [`- **على من رد/تفاعل:** \`@${ev.targetHandle}\`${ev.parentText ? ` — نص الطرف الآخر: _«${ev.parentText.replace(/\n+/g, " ")}»_` : ""}`] : []),
        ...(ev.whyAr ? [`- **لماذا / سياق الخطاب:** ${ev.whyAr}`] : []),
        `- **النص الكامل / التفاصيل:**`,
        `  > ${ev.fullText.replace(/\n/g, "\n  > ")}`,
        ...(ev.cluesSummary.length ? [`- **القرائن والعناوين والأرقام المستخرجة:** ${ev.cluesSummary.join(" · ")}`] : []),
        ``,
      );
    }
    return L.join("\n");
  }

  if (mode === "biographical" && s.biographicalDossier) {
    L.push(`> ${s.biographicalDossier.headlineAr}`, ``);
    for (const ch of s.biographicalDossier.chapters) {
      L.push(`## ${ch.title}`, ``, ch.summaryAr, ``, ...ch.bullets.map((b) => `- ${b}`), ``);
    }
  }

  L.push(`> حد الإثبات: ما يبلغ ${s.verifiedThreshold ?? 68}% فأعلى يُدرج «بيانات مثبتة»، وما دونه في قسم «غير مثبت».`, ``);
  sec(`البيانات المثبتة (≥ ${s.verifiedThreshold ?? 68}%)`, [
    ...s.target.names.map((n) => `- 🪪 اسم: ${n.value} _(صلة ${n.relevance})_`),
    ...(s.extractedIntel?.kunyas?.length ? [`- 🏷 الكُنى والألقاب: ${s.extractedIntel.kunyas.join(" · ")}`] : []),
    ...(s.extractedIntel?.roles?.length ? [`- 💼 الصفة/التخصص المعلن: ${s.extractedIntel.roles.join(" · ")}`] : []),
    ...s.target.locations.map((n) => `- 📍 موقع: ${n.value} _(صلة ${n.relevance})_`),
    ...s.target.emails.map((n) => `- ✉ بريد: ${n.value} _(صلة ${n.relevance})_`),
    ...s.target.phones.map((n) => `- ☎ هاتف: ${n.value} _(صلة ${n.relevance})_`),
    ...s.target.cryptos.map((c) => `- ₿ محفظة/Web3: \`${c.value}\` ${c.label ? `(${c.label})` : ""}`),
  ]);

  if (s.discourseIntel?.utterances.length) {
    sec(
      `تحليل النصوص الكاملة والردود والمضامين (${s.discourseIntel.stats.totalTexts} نصاً · ${s.discourseIntel.stats.fullChars.toLocaleString("en")} حرف)`,
      s.discourseIntel.utterances.slice(0, mode === "discourse" ? 80 : 25).flatMap((u, idx) => [
        `### ${idx + 1}. [${u.platform} @${u.handle}] — ${u.interaction.kindAr}${u.when.iso ? ` · ${u.when.iso.slice(0, 16).replace("T", " ")} UTC (${u.when.dayOfWeekAr ?? ""})` : ""}`,
        ...(u.interaction.targetHandle
          ? [`- **على من رد/اقتبس:** \`@${u.interaction.targetHandle}\`${u.interaction.parentText ? ` — قال الطرف الآخر: _«${u.interaction.parentText.replace(/\n+/g, " ")}»_` : ""}`]
          : []),
        `- **لماذا / القصد الدلالي:** ${u.why.reasonAr} _(${u.why.sentimentAr})_`,
        `- **ماذا قال (النص الكامل بلا اقتطاع):**`,
        `  > ${u.fullText.replace(/\n/g, "\n  > ")}`,
        ...(u.clues.addresses.length ? [`- **📍 عناوين ومواقع مذكورة:** ${u.clues.addresses.map((a) => `${a.kindAr}: ${a.value}`).join(" · ")}`] : []),
        ...(u.clues.numbers.length ? [`- **🔢 أرقام ومبالغ وهواتف مذكورة:** ${u.clues.numbers.map((n) => `${n.label}: \`${n.value}\``).join(" · ")}`] : []),
        ...(u.clues.contacts.length ? [`- **🔗 معرّفات وروابط مذكورة:** ${u.clues.contacts.map((c) => `${c.label ?? c.kind}: \`${c.value}\``).join(" · ")}`] : []),
        ...(u.clues.disclosures.length ? [`- **🪪 إفصاحات ذاتية:** ${u.clues.disclosures.map((d) => `${d.label}: ${d.value}`).join(" · ")}`] : []),
        ...(u.url ? [`- **المصدر:** ${u.url}`] : []),
        ``,
      ]),
    );
  }

  if (s.emailIntel?.length) {
    sec(
      "استخبارات البريد الإلكتروني والمنصات المسجّل بها",
      s.emailIntel.flatMap((em) => [
        `- **\`${em.email}\`** (${em.provider ?? "مزوّد غير محدد"} · فُحصت ${em.checkedSites} خدمة · مسجّل في **${em.registeredSites.length}** منصة):`,
        ...(em.registeredSites.length
          ? em.registeredSites.map(
              (rs) =>
                `  - ✓ **${rs.site}**${rs.category ? ` _(${rs.category})_` : ""}${rs.username ? ` — \`@${rs.username}\`` : ""}${rs.displayName ? ` (${rs.displayName})` : ""}${rs.url ? ` — [رابط](${rs.url})` : ""}${rs.note ? ` · ${rs.note}` : ""}`,
            )
          : [`  - لا منصات مسجّلة مكتشفة من الفحوصات المباشرة`]),
      ]),
    );
  }

  if (s.breachIntel?.length) {
    sec(
      "التسريبات وقواعد البيانات المخترقة وبرمجيات السرقة (Infostealers)",
      s.breachIntel.flatMap((b) => [
        `- **\`${b.target}\`** (${b.targetType}) — ${b.infostealerCompromised ? `🚨 **جهاز مخترق ببرمجية سارقة Infostealer (${b.stealerRecords} سجل · ${b.totalUserServices} خدمة مسروقة)**` : "لا أثر لبرمجية سارقة"}:`,
        ...b.stealerSamples.map(
          (sm) =>
            `  - 💻 إصابة بتاريخ \`${sm.date ?? "غير محدد"}\`${sm.os ? ` · نظام: ${sm.os}` : ""}${sm.ip ? ` · IP: \`${sm.ip}\`` : ""}${sm.topPasswords?.length ? ` · كلمات مرور مقنّعة: \`${sm.topPasswords.join(", ")}\`` : ""}`,
        ),
        ...(b.leakcheckCount > 0
          ? [`  - 🔓 **LeakCheck:** ${b.leakcheckCount} سجل مسرّب (الحقول: ${b.leakcheckFields.join("، ") || "—"}) — المصادر: ${b.leakcheckSources.map((x) => `${x.name ?? "مصدر"}${x.date ? ` (${x.date})` : ""}`).join("، ")}`]
          : []),
        ...b.xonBreaches.map(
          (xb) => `  - 🗄 **${xb.name}**${xb.date ? ` (${xb.date})` : ""}${xb.dataClasses?.length ? ` — البيانات: ${xb.dataClasses.join("، ")}` : ""}`,
        ),
      ]),
    );
  }

  if (s.extractedIntel?.gitAuthors?.length) {
    sec(
      "البريد والأسماء المستخرجة من سجل التزامات البرمجة (Git Commits / .patch)",
      s.extractedIntel.gitAuthors.map((g) => `- **${g.user}** ← \`${g.email}\` (${g.name || "بدون اسم"} · ${g.commits} commit)`),
    );
  }

  if (s.extractedIntel?.recentPosts?.length) {
    sec(
      "أبرز المنشورات والتغريدات المرصودة",
      s.extractedIntel.recentPosts.slice(0, 15).map(
        (p) => `- **[${p.platform} @${p.handle}]** ${p.at ? `_(${p.at.slice(0, 10)})_ ` : ""}${p.text.replace(/\n+/g, " ")}${p.url ? ` — [المصدر](${p.url})` : ""}`,
      ),
    );
  }

  const confirmed = s.platforms.filter((p) => p.corroborated);
  const unverified = s.platforms.filter((p) => !p.corroborated);
  if (confirmed.length) {
    sec(`الحسابات المثبتة (≥ ${s.verifiedThreshold ?? 68}%)`, [
      `| المنصة | المعرّف | الاسم | المتابعون | المنشورات | الإنشاء | القرائن |`,
      `|---|---|---|---|---|---|---|`,
      ...confirmed.map(
        (p) =>
          `| ${p.platform} | ${p.url ? `[${p.handle}](${p.url})` : p.handle} | ${p.name || "—"} | ${p.followers ?? "—"} | ${p.posts ?? "—"} | ${p.created?.slice(0, 10) ?? "—"} | ${p.reasons.join(" + ") || "هدف/ربط مباشر"} |`,
      ),
    ]);
  }
  if (unverified.length) {
    sec(`حسابات غير مثبتة — دون ${s.verifiedThreshold ?? 68}% (قد تخص أشخاصاً آخرين)`, [
      `| المنصة | المعرّف | الاسم الظاهر | ملاحظة |`,
      `|---|---|---|---|`,
      ...unverified.map((p) => `| ${p.platform} | ${p.url ? `[${p.handle}](${p.url})` : p.handle} | ${p.name || "—"} | ${p.collisionWarning || "تشابه معرّف فقط"} |`),
    ]);
  }

  const c = s.connections;
  if (c.totals.followers || c.totals.following) {
    sec("الصلات والمتابعون", [
      `- متابِعون مجمّعون: ${c.totals.followers} · متابَعون مجمّعون: ${c.totals.following} · صلات مشتركة بين حسابين أو أكثر: ${c.totals.mutual}`,
      ...c.mutual.slice(0, 25).map((m) => `- 🔗 \`${m.value}\` (${m.links}×) ← ${m.accounts.join("، ")}`),
    ]);
  }
  if (s.aliases.length) {
    sec("الأسماء المستعارة والمعرّفات", s.aliases.slice(0, 60).map((a) => `- \`${a.value}\` — ${a.kind}${a.platform ? ` @${a.platform}` : ""}${a.corroborated ? " ✓" : ""}`));
  }
  if (s.archive.length) {
    sec(
      "ذاكرة الملف الشخصي في الأرشيف",
      s.archive.flatMap((a) => [
        `- **${a.platform}:${a.handle}** — ${a.snapshots} لقطة (${a.first?.slice(0, 10) ?? "?"} → ${a.last?.slice(0, 10) ?? "?"})`,
        ...(a.names.length ? [`  - أسماء: ${a.names.join("، ")}`] : []),
        ...(a.handles.length ? [`  - معرّفات سابقة: ${a.handles.join("، ")}`] : []),
        ...(a.followerTrend.length ? [`  - المتابعون: ${a.followerTrend[0].followers} → ${a.followerTrend[a.followerTrend.length - 1].followers}`] : []),
        ...(a.avatarClusters.length ? [`  - صور ملف متميّزة: ${a.avatarClusters.length}`] : []),
      ]),
    );
  }
  sec("السِّيَر المؤكّدة (Bio)", s.target.bios.map((b) => `- **${b.platform}** @${b.handle}: ${b.bio.replace(/\n/g, " ")}`));
  sec("التفاعل والأصدقاء", s.friends.slice(0, 40).map((f) => `- ${f.value} — ${f.relation} _(${f.relevance})_`));
  if (s.unverified?.length) {
    sec(`بيانات غير مثبتة (دون ${s.verifiedThreshold}%)`, [
      `| النوع | القيمة | الثقة | المصدر |`,
      `|---|---|---|---|`,
      ...s.unverified.slice(0, 150).map((u) => `| ${TYPE_LABELS[u.type] ?? u.type} | ${u.value.replace(/\|/g, "/")} | ${u.relevance}% | ${u.source} |`),
    ]);
  }
  sec("النطاقات وعناوين IP", [...s.links.domains.map((d) => `- 🌐 ${d}`), ...s.links.ips.map((d) => `- 📡 ${d}`)]);
  L.push(`## المحتوى والوسائط`, ``, `- منشورات مرصودة: ${s.content.tweets} · ردود: ${s.content.replies} · وسائط: ${s.content.media} · أدلة مؤرشفة: ${s.content.archived}`, ``);
  L.push(`## الجودة والتحقق`, ``, `- إجمالي الكيانات ${s.quality.total} · مؤكّدة ${s.quality.confirmed} · عالية الصلة ${s.quality.high} · متوسطة ${s.quality.medium} · منخفضة ${s.quality.low} · مُسقطة ${s.quality.dropped}`, ``);
  sec("حدود وملاحظات منهجية", s.limits.map((l) => `- ${l}`));
  return L.join("\n");
}

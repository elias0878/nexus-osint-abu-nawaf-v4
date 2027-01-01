import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { entities, investigations, results } from "@/db/schema";
import { ACCOUNT_TYPES, TYPE_LABELS, entityUrl } from "@/lib/detect";
import type {
  AliasRow,
  ArchiveProfileRow,
  BreachIntelItem,
  ConnectionAccountRow,
  ConnectionItem,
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
  "tiktok_social",
  "snapchat_osint",
  "reddit_osint",
  "telegram_osint",
  "bluesky_osint",
  "fediverse_osint",
  "youtube_osint",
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
  const seenPosts = new Set<string>();
  const pushPost = (p: ExtractedPostSample) => {
    const txt = (p.text ?? "").trim();
    if (!txt || txt.length < 4) return;
    const k = `${p.platform}:${p.url || txt.slice(0, 80)}`;
    if (seenPosts.has(k) || postSamples.length >= 30) return;
    seenPosts.add(k);
    postSamples.push({ ...p, text: txt.slice(0, 360) });
  };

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
        pushPost({
          platform: "X",
          handle: h,
          text: String(tw.text ?? ""),
          url: typeof tw.url === "string" ? tw.url : null,
          at: typeof tw.at === "string" ? tw.at : null,
          likes: num(tw.likes),
          replies: num(tw.replies),
          views: num(tw.views),
        });
      }
    } else if (r.module === "x_engagement") {
      const h = String(d.handle ?? ent.value);
      for (const tw of Array.isArray(d.tweets) ? (d.tweets as Record<string, unknown>[]) : []) {
        pushPost({
          platform: "X",
          handle: h,
          text: String(tw.text ?? ""),
          url: typeof tw.url === "string" ? tw.url : null,
          at: typeof tw.at === "string" ? tw.at : null,
          likes: num(tw.likes),
          replies: num(tw.replies),
        });
      }
    } else if (r.module === "telegram_osint") {
      const h = String(d.channel ?? d.handle ?? ent.value);
      for (const m of Array.isArray(d.messages) ? (d.messages as Record<string, unknown>[]) : []) {
        pushPost({
          platform: "Telegram",
          handle: h,
          text: String(m.text ?? ""),
          url: typeof m.url === "string" ? m.url : null,
          at: typeof m.date === "string" ? m.date : null,
          views: num(m.views),
        });
      }
    } else if (r.module === "bluesky_osint") {
      const h = String(d.handle ?? ent.value);
      for (const m of Array.isArray(d.sampled_posts) ? (d.sampled_posts as Record<string, unknown>[]) : []) {
        pushPost({ platform: "Bluesky", handle: h, text: String(m.text ?? ""), at: typeof m.at === "string" ? m.at : null, likes: num(m.likes), replies: num(m.replies) });
      }
    } else if (r.module === "fediverse_osint") {
      const h = String(d.acct ?? ent.value);
      for (const m of Array.isArray(d.recent_statuses) ? (d.recent_statuses as Record<string, unknown>[]) : []) {
        pushPost({ platform: "Mastodon", handle: h, text: String(m.text ?? ""), url: typeof m.url === "string" ? m.url : null, at: typeof m.at === "string" ? m.at : null });
      }
    } else if (r.module === "social_activity" || r.module === "web_content") {
      const h = ent.value;
      const plat = String(d.platform ?? ent.label ?? ent.type);
      const posts = Array.isArray(d.posts) ? (d.posts as Record<string, unknown>[]) : Array.isArray(d.recent_posts) ? (d.recent_posts as Record<string, unknown>[]) : [];
      for (const p of posts) {
        pushPost({
          platform: plat,
          handle: h,
          text: String(p.text ?? p.title ?? p.excerpt ?? ""),
          url: typeof p.url === "string" ? p.url : null,
          at: typeof p.at === "string" ? p.at : typeof p.date === "string" ? p.date : null,
        });
      }
    }
  }

  const emailIntel = [...emailMap.values()].sort((a, b) => b.registeredSites.length - a.registeredSites.length);
  const breachIntel = [...breachMap.values()].sort((a, b) => Number(b.infostealerCompromised) - Number(a.infostealerCompromised) || b.leakcheckCount + b.xonBreaches.length - (a.leakcheckCount + a.xonBreaches.length));
  const extractedIntel: ExtractedIntelSummary = {
    kunyas: [...kunyaSet],
    roles: [...roleSet],
    facts: factList,
    gitAuthors: [...gitAuthorMap.values()].sort((a, b) => b.commits - a.commits),
    recentPosts: postSamples,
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

export function summaryToMarkdown(s: SummaryDTO): string {
  const L: string[] = [];
  L.push(
    `# تقرير NEXUS OSINT الاستخباراتي`,
    ``,
    `- **الهدف:** \`${s.target.seed}\` (${TYPE_LABELS[s.target.type] ?? s.target.type})`,
    `- **تاريخ التقرير:** ${s.generatedAt}`,
    ``,
  );
  const sec = (title: string, rows: string[]) => {
    if (rows.length) L.push(`## ${title}`, ``, ...rows, ``);
  };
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

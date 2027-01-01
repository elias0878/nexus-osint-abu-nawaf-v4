import { and, asc, desc, eq, inArray, lt, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { edges, entities, investigations, logs, results } from "@/db/schema";
import { classifyUrl, detectType, normalizeEntity, ACCOUNT_TYPES } from "@/lib/detect";
import { FOCUS_ORIGIN_LIST, resolveOptions, type InvOptions, type Scope } from "@/lib/types";
import { classifyError, decodeDeep, decodeEntities, fingerprint } from "@/lib/format";
import { RETENTION, retentionExpiry, type Retention } from "@/lib/roles";
import { bioRareTokens, isHostOwned, isNoiseValue, mentionsAnchor, isPlatformSuggestionDenied, isSharedPlatformHost } from "./helpers";
import { MODULES, MODULE_MAP } from "./registry";
import { expandShortLinks, harvestModule, mergeCandidates } from "./text-miner";
import { after } from "next/server";
import { randomUUID } from "node:crypto";
import type { AnchorProfile, Candidate, CtxEntity, ModuleCtx, ModuleDef, ModuleOutput, ModuleOutcome, Origin } from "./types";
import { bumpKeyUse } from "./key-usage";
import { extractPersonNamesFromDisplay, fetchAvatarDhash, getKeys, handleEntropy, hostOf, isBoilerplate, isGenericHandle, looksLikeRealName, pool } from "./util";
import { recordModuleStat, setToolsCooldown, toolsCoolingDown } from "./module-stats";
import { gradeEntity } from "./admiralty";
import { notifyInvChanged } from "./events";
import { findPack, installPack, isPackActiveSync, loadPacksState } from "./downloadable-packs";

type Opts = InvOptions & { scope: Scope };

/** سقف صلب لعدد الصلات في التحقيق الواحد (حماية من الانفجار) */
const CONNECTION_HARD_CAP = 3000;

interface RunState {
  id: number;
  paused: boolean;
  stopped: boolean;
  active: number;
  controller: AbortController;
  counts: Record<string, number>;
  total: number;
  dropped: number;
  handles: Set<string>;
  seedValues: string[];
  anchor: AnchorProfile;
  opts: Opts;
  done: Promise<void>;
  /** P-19 */
  suggestionsDropped?: number;
  /** P-03/P-11: أزمنة الوحدات */
  startedAt?: number;
  /** تعلم حيّ: أداء الوحدات في هذه الجلسة (مفيد/فارغ/فشل) — يعيد ترتيب الوحدات لاحقاً تلقائياً */
  feedback?: Map<string, { useful: number; empty: number; fails: number; policy?: number; unavailable?: number }>;
  /** معرّف عقد التشغيل (lease) */
  runnerId: string;
  /** انتهت ميزانية هذا الاستدعاء (serverless) — يُستكمل في استدعاء لاحق دون إنهاء */
  yielded?: boolean;
  /** فُقد العقد (إعادة تشغيل/نسخة أخرى) — توقف صامت دون إنهاء */
  lost?: boolean;
  heartbeat?: ReturnType<typeof setInterval>;
  /** مفاتيح كيانات حذفها المحقق (مع فروعها) — لا يُعاد اكتشافها تلقائياً */
  blocked?: Set<string>;
  /** عدد ما أسقطه فلتر الضجيج المركزي */
  noiseDropped?: number;
  /** مهلة صلبة لهذا الاستدعاء: عندها تُلغى الطلبات الجارية ويُستكمل لاحقاً */
  hardTimer?: ReturnType<typeof setTimeout>;
  /** قُطع الاستدعاء عند المهلة الصلبة: لا تُحفظ نتائج الطلبات الملغاة وتعود عناصرها إلى الطابور */
  cutoff?: boolean;
  /** آخر فحص لتجاوز العمق (يُجرى مرة كل 30ث بدل استعلام قبل كل كيان) */
  overflowAt?: number;
  /** P-31: آخر كنس دوري لليتامى */
  lastSweepAt?: number;
}

/* --------------------- بيئة serverless (Vercel): عقد + ميزانية + استكمال --------------------- */
export const SERVERLESS = Boolean(process.env.VERCEL || process.env.NEXUS_SERVERLESS);
/** ميزانية الاستدعاء الواحد: بعدها يتوقف العمّال عن سحب عناصر جديدة ويُستكمل التحقيق في الاستدعاء التالي */
const RUN_BUDGET_MS = SERVERLESS ? Number(process.env.NEXUS_RUN_BUDGET_SEC ?? 170) * 1000 : Number.POSITIVE_INFINITY;
/** كم صورة منشور للهدف المؤكّد تُحلَّل بعمق (بحث عكسي + قراءة النص داخلها) في التحقيق الواحد */
const PHOTO_LEADS = Number(process.env.NEXUS_PHOTO_LEADS ?? 6);
const MAX_MODULE_SEC = Number(process.env.NEXUS_MAX_MODULE_SEC ?? 90);
/** الوحدات البعيدة الثقيلة لا تُشغَّل متوازية ولا تُستهلك لها مهلة كاملة لكل إعادة. */
const HEAVY_MODULE_RE = /^(?:x_(?:archive(?:_tweets)?|deleted|profile|osint|media|engagement)|archive_(?:harvest|deep|content)|wayback(?:_profile_history)?|tiktok_deep|wmn_enum|web_search|subdomain_passive|domain_intel)$/;
const X_REMOTE_RE = /^(?:x_profile|x_osint)$/;
const isHeavyModule = (id: string) => HEAVY_MODULE_RE.test(id);
const isExpensiveRemoteModule = (id: string) => isHeavyModule(id) || X_REMOTE_RE.test(id);
function effectiveModuleTimeoutSec(state: RunState, mod: ModuleDef): number {
  if (mod.id === "external_tools") return Math.min(SERVERLESS ? 55 : 75, Math.max(25, state.opts.moduleTimeoutSec));
  if (mod.id === "image_reverse" || mod.id === "page_watch" || mod.id === "url_harvest") return Math.min(state.opts.moduleTimeoutSec, 22);
  if (isHeavyModule(mod.id)) return Math.min(state.opts.moduleTimeoutSec, SERVERLESS ? 38 : 48);
  if (X_REMOTE_RE.test(mod.id)) return Math.min(state.opts.moduleTimeoutSec, SERVERLESS ? 28 : 38);
  return Math.min(state.opts.moduleTimeoutSec, 45);
}
/** أقصى عدد جولات للحصاد التدريجي (قراءة دفعات متتالية من لقطات الأرشيف عبر الدفعات/الاستكمال) */
const PARTIAL_MAX_ROUNDS = Number(process.env.NEXUS_PARTIAL_ROUNDS ?? 6);
const LEASE_SEC = 60;
/** المهلة الصلبة بعد الميزانية: تترك هامش ≥75ث لـ selfContinue قبل سقف Vercel (maxDuration = 300ث) */
const HARD_CUTOFF_MS = SERVERLESS ? Math.min(RUN_BUDGET_MS + 45_000, 225_000) : Number.POSITIVE_INFINITY;

/**
 * استكمال ذاتي: بعد انتهاء ميزانية الاستدعاء تستدعي الدالة نفسها دفعة جديدة —
 * فيكتمل التحقيق حتى لو أغلق المحقق الصفحة (لا يعتمد على الاستطلاع).
 */
async function selfContinue(id: number): Promise<boolean> {
  const host = process.env.NEXUS_PUBLIC_URL || process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL;
  if (!host) return false;
  const base = host.startsWith("http") ? host : `https://${host}`;
  // إعادة محاولة (تبديل النشر/خلل شبكة عابر) — العقد يمنع أي تشغيل مزدوج
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(`${base}/api/investigations/${id}/continue`, {
        method: "POST",
        headers: { "x-nexus-continue": process.env.CRON_SECRET || process.env.AUTH_SECRET || "" },
        signal: AbortSignal.timeout(10_000),
      });
      if (r.ok) return true;
    } catch {
      /* يُعاد */
    }
    await new Promise((res) => setTimeout(res, 1500 * (i + 1)));
  }
  return false;
}

/** يُبقي الدالة حيّة حتى انتهاء الوعد (after → waitUntil على Vercel) */
function keepAlive(p: Promise<unknown>) {
  try {
    after(() => p.catch(() => {}));
  } catch {
    /* خارج نطاق طلب (سكربت/خادم طويل العمر) — لا حاجة */
  }
}

async function acquireLease(id: number, runnerId: string): Promise<boolean> {
  const r = await db.execute(sql`
    UPDATE investigations SET runner_id = ${runnerId}, lease_until = now() + (${LEASE_SEC} || ' seconds')::interval
    WHERE id = ${id} AND (lease_until IS NULL OR lease_until < now() OR runner_id = ${runnerId})
    RETURNING id`);
  return r.rows.length > 0;
}

/** نبض العقد + مزامنة الحالة من القاعدة (إيقاف مؤقت/نهائي طُلب من نسخة أخرى) */
async function beat(state: RunState) {
  try {
    const r = await db.execute(sql`
      UPDATE investigations SET lease_until = now() + (${LEASE_SEC} || ' seconds')::interval, updated_at = now()
      WHERE id = ${state.id} AND runner_id = ${state.runnerId}
      RETURNING status`);
    const row = r.rows[0] as { status?: string } | undefined;
    if (!row) {
      state.lost = true;
      state.stopped = true;
      state.controller.abort();
      return;
    }
    if (row.status === "paused") state.paused = true;
    else if (row.status === "running") state.paused = false;
    else if (row.status === "stopped" && !state.stopped) {
      state.stopped = true;
      state.controller.abort();
    }
  } catch {
    /* نبض لاحق */
  }
}

async function releaseLease(state: RunState) {
  if (state.heartbeat) clearInterval(state.heartbeat);
  await db
    .execute(sql`UPDATE investigations SET runner_id = NULL, lease_until = NULL WHERE id = ${state.id} AND runner_id = ${state.runnerId}`)
    .catch(() => {});
}

const overBudget = (s: RunState) => Date.now() - (s.startedAt ?? Date.now()) > RUN_BUDGET_MS;

const g = globalThis as typeof globalThis & { __nexusRuns?: Map<number, RunState>; __nexusRecovered?: boolean };
const RUNS: Map<number, RunState> = (g.__nexusRuns ??= new Map());

/** حذف متسلسل أثناء تشغيل جارٍ في هذه النسخة: تُضاف المفاتيح فوراً لقائمة المنع في الذاكرة */
export function blockKeysLive(id: number, keys: string[]) {
  const st = RUNS.get(id);
  if (!st) return;
  st.blocked ??= new Set();
  for (const k of keys) st.blocked.add(k);
}

export const isLive = (id: number) => RUNS.has(id);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* ----------------------------- سجلات ----------------------------- */

export async function addLog(id: number, level: string, message: string, unit?: string | null) {
  try {
    await db.insert(logs).values({ investigationId: id, level, message: message.slice(0, 1000), unit: unit ?? null });
    notifyInvChanged(id);
  } catch {
    /* ignore */
  }
}

/* ----------------------------- P-26: الخط الزمني (تجميع الدفعات لتقليل قفل الصف 95%) ----------------------------- */

const timelineBuf = new Map<number, { items: { at: string; event: string; detail?: string }[]; timer: ReturnType<typeof setTimeout> | null }>();
const IMMEDIATE_TIMELINE = new Set(["started", "paused", "resumed", "stopped", "done", "error", "rerun", "retention", "owner", "note", "options"]);

export async function flushTimeline(id: number) {
  const b = timelineBuf.get(id);
  if (!b || !b.items.length) return;
  if (b.timer) clearTimeout(b.timer);
  const batch = b.items.splice(0, b.items.length);
  timelineBuf.delete(id);
  try {
    await db
      .update(investigations)
      .set({
        timeline: sql`(
          CASE
            WHEN jsonb_array_length(COALESCE(${investigations.timeline}, '[]'::jsonb)) > 650
            THEN (SELECT COALESCE(jsonb_agg(elem), '[]'::jsonb) FROM (
              SELECT elem FROM jsonb_array_elements(COALESCE(${investigations.timeline}, '[]'::jsonb) || ${JSON.stringify(batch)}::jsonb) WITH ORDINALITY AS t(elem, ord)
              ORDER BY ord DESC LIMIT 600
            ) sub)
            ELSE COALESCE(${investigations.timeline}, '[]'::jsonb) || ${JSON.stringify(batch)}::jsonb
          END
        )`,
      })
      .where(eq(investigations.id, id));
    notifyInvChanged(id);
  } catch {
    /* ignore */
  }
}

export async function pushTimeline(id: number, event: string, detail?: string) {
  const item = { at: new Date().toISOString(), event, ...(detail ? { detail: detail.slice(0, 300) } : {}) };
  let b = timelineBuf.get(id);
  if (!b) {
    b = { items: [], timer: null };
    timelineBuf.set(id, b);
  }
  b.items.push(item);
  if (IMMEDIATE_TIMELINE.has(event) || b.items.length >= 25) {
    await flushTimeline(id);
    return;
  }
  if (!b.timer) {
    b.timer = setTimeout(() => {
      void flushTimeline(id);
    }, 650);
  }
}

/** P-15: تاريخ الانتهاء حسب سياسة الاحتفاظ */
async function expiryFor(id: number, from = new Date()): Promise<Date | null> {
  const r = await db.select({ retention: investigations.retention, keep: investigations.keep }).from(investigations).where(eq(investigations.id, id)).limit(1);
  const ret = (r[0]?.retention as Retention) ?? (r[0]?.keep ? "saved" : "temporary");
  return retentionExpiry(RETENTION[ret] ? ret : "temporary", from);
}

/** P-01: سقف العمق الموحّد — العمق 0 = الهدف، ويُعالَج آلياً حتى العمق maxDepth (شاملاً)
 *  + P-25: القفزة المتخصصة — كيان منصة عند حد العمق (maxDepth+1) يُفحص بوحداته المتخصصة فقط */
const depthAllowed = (depth: number, opts: Opts) => depth <= opts.maxDepth;

/** أنواع عامة (توسّع عام) — وحدة تقبلها تُعدّ أداة توسّع لا متخصصة */
const GENERIC_MODULE_TYPES = new Set(["username", "name", "email", "phone", "domain", "url", "ip", "keyword", "crypto", "image", "account", "location"]);
/** أنواع لها وحدات متخصصة (منصات) — تُستثمر حتى عند حد العمق بدل أن تُترك leaf */
const SPECIALIST_TYPES = new Set(["x_account", "github_account", "instagram_account", "telegram_account", "tiktok_account", "youtube_channel", "bluesky_account", "mastodon_account"]);
const SPECIALIST_TYPE_ARR = Array.from(SPECIALIST_TYPES);
/** وحدة متخصصة لنوع: تقبله ولا تقبل أي نوع عام (لا توسّع عبر الحد) */
const isSpecialistBurst = (m: ModuleDef, type: string) => m.accepts.includes(type) && !m.accepts.some((t) => GENERIC_MODULE_TYPES.has(t));

/* ----------------------------- بناء وتحديث البصمة المرجعية للهدف (Anchor) ----------------------------- */

const normName = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

function absorbIntoAnchor(anchor: AnchorProfile, type: string, value: string, data?: Record<string, unknown>) {
  const low = value.toLowerCase();
  if (type === "username" || (ACCOUNT_TYPES.has(type) && type !== "account")) {
    const clean = low.replace(/^@/, "").replace(/\.bsky\.social$/, "").split("@")[0];
    if (clean.length >= 3) anchor.handles.add(clean);
  } else if (type === "email") {
    anchor.emails.add(low);
    const local = low.split("@")[0]?.split("+")[0];
    if (local && local.length >= 4) anchor.handles.add(local);
  } else if (type === "domain" && !isSharedPlatformHost(low)) {
    anchor.domains.add(low);
  } else if (type === "name") {
    const nn = normName(value);
    if (nn.length >= 4 && !anchor.handles.has(nn.replace(/\s+/g, ""))) anchor.names.add(nn);
  }
  if (data) {
    if (typeof data.displayName === "string") {
      const nn = normName(data.displayName);
      if (nn.length >= 4 && nn.includes(" ") && !anchor.handles.has(nn.replace(/\s+/g, ""))) anchor.names.add(nn);
    }
    if (typeof data.bio === "string") {
      for (const tok of bioRareTokens(data.bio)) anchor.bioTokens.add(tok);
    }
    if (typeof data.avatarDhash === "string" && data.avatarDhash.length === 16) {
      anchor.avatarDhashes.add(data.avatarDhash);
    }
    if (Array.isArray(data.sshFingerprints)) {
      for (const fp of data.sshFingerprints) if (typeof fp === "string") anchor.sshFingerprints.add(fp);
    }
  }
}

async function buildInitialAnchor(id: number): Promise<{ anchor: AnchorProfile; handles: Set<string>; seedValues: string[] }> {
  const rows = await db.select().from(entities).where(and(eq(entities.investigationId, id), eq(entities.ignored, false)));
  const seeds = rows.filter((r) => r.depth === 0);
  const isOrgSeed = seeds.length > 0 && seeds.every((s) => s.type === "domain" || s.type === "ip");
  const anchor: AnchorProfile = {
    isOrgSeed,
    handles: new Set(),
    names: new Set(),
    emails: new Set(),
    domains: new Set(),
    avatarDhashes: new Set(),
    sshFingerprints: new Set(),
    bioTokens: new Set(),
  };
  for (const r of rows) {
    const confirmed = r.depth === 0 || r.data?.corroborated === true || (r.data?.origin === "self" && r.confidence >= 84);
    if (confirmed) absorbIntoAnchor(anchor, r.type, r.value, r.data);
  }
  return { anchor, handles: new Set(anchor.handles), seedValues: seeds.map((s) => s.value) };
}

/* ----------------------------- سياسة التركيز والقبول ----------------------------- */

/** استخراج المعرّف القابل للمحورة من حساب منصة (يشمل روابط «account» مثل snapchat.com/add/x) */
export function pivotableHandle(type: string, value: string): string | null {
  let h = value;
  if (type === "account" || /^https?:\/\//i.test(value)) {
    const c = classifyUrl(value);
    if (!c?.handle || c.linkHub) return null;
    h = c.handle;
  }
  h = h.replace(/^@/, "").replace(/\.bsky\.social$/i, "").split("@")[0].trim();
  if (type === "youtube_channel" && /^UC[\w-]{20,}$/.test(h)) return null; // معرّف قناة داخلي لا معرّف مستخدم
  if (type === "facebook_account" && /^\d+$/.test(h)) return null;
  // النقاط مسموحة (إنستغرام/سناب/تيك توك تستخدمها كثيراً) — نرفض فقط ما يشبه نطاقاً كاملاً أو أرقاماً بحتة
  // الشرطة السفلية في البداية/النهاية مسموحة (معرّفات حقيقية كـ _vhvb) — نرفض فقط النقطة/الشرطة العائمة
  if (!/^[A-Za-z0-9._\-]{3,30}$/.test(h) || /^\d+$/.test(h) || /\.(com|net|org|io|me|app|dev|social)$/i.test(h) || /^\.|^\-|[.\-]$/.test(h)) return null;
  return h;
}

/**
 * محورة المعرّف: حساب مؤكّد (أو بذرة) → كيان «username» بنفس المعرّف ليُفحص على كل المنصات
 * (WhatsMyName + username_enum + Reddit + Keybase + الحزم + البحث). كانت تعمل للمكتشفات فقط — لا للبذور، ولا لمعرّف به نقطة.
 */
async function pivotHandle(state: RunState, src: { id: number; type: string; value: string; depth: number }, rel: number, manual = false): Promise<boolean> {
  const { opts } = state;
  const scope = opts.scope;
  if (!opts.pivotHandles || src.type === "username") return false;
  const h = pivotableHandle(src.type, src.value);
  if (!h) return false;
  const depth = src.depth + 1;
  if (depth > opts.maxDepth) return false;
  const un = normalizeEntity("username", h);
  if (state.blocked?.has(un.key)) return false;
  const has = await db
    .select({ id: entities.id })
    .from(entities)
    .where(and(eq(entities.investigationId, state.id), eq(entities.key, un.key)))
    .limit(1);
  if (has.length) {
    if (has[0].id !== src.id) await db.insert(edges).values({ investigationId: state.id, source: src.id, target: has[0].id, relation: "محورة نفس المعرّف", module: "pivot" }).onConflictDoNothing();
    return false;
  }
  const qk = "accounts";
  if (!(manual || src.depth === 0 || (state.counts[qk] ?? 0) < scope.quotas.accounts) || state.total >= opts.maxEntities) return false;
  const conf = Math.max(60, Math.min(98, rel - 2));
  const ins = await db
    .insert(entities)
    .values({
      investigationId: state.id,
      type: "username",
      value: un.value,
      key: un.key,
      depth,
      status: "pending",
      sourceModule: "pivot",
      confidence: conf,
      data: {
        corroborated: true,
        relevance: conf,
        relevance_band: band(conf),
        relevance_reason: `محورة معرّف ${src.depth === 0 ? "البذرة" : "مؤكّد"} (${h}) من ${src.type} — فحص نفس المعرّف على باقي المنصات`,
        origin: "self",
      },
    })
    .onConflictDoNothing()
    .returning({ id: entities.id });
  if (!ins.length) return false;
  state.total++;
  state.counts[qk] = (state.counts[qk] ?? 0) + 1;
  state.anchor.handles.add(un.value.toLowerCase());
  await db.insert(edges).values({ investigationId: state.id, source: src.id, target: ins[0].id, relation: "محورة نفس المعرّف", module: "pivot" }).onConflictDoNothing();
  await addLog(state.id, "info", `🔀 محورة: ${src.type}:${h} → username:${un.value} (يُفحص على كل المنصات)`);
  return true;
}

/**
 * بذرة بلا معرّف (اسم/هاتف/بريد): إذا ظهر معرّف نادر واحد على منصتين مختلفتين في نتائجها فهو المعرّف المرجّح للهدف،
 * فيُفحص على كل المنصات كمرشّح قوي. لا يُعدّ مؤكّداً ولا يدخل مرساة الهوية.
 */
async function agreementPivot(state: RunState, src: { id: number; type: string; value: string; depth: number }, rel: number): Promise<void> {
  const { opts } = state;
  if (!opts.pivotHandles || state.handles.size || src.depth + 1 > opts.maxDepth || state.total >= opts.maxEntities || (state.counts.agreement ?? 0) >= 2) return;
  const h = pivotableHandle(src.type, src.value)?.toLowerCase();
  if (!h || handleEntropy(h) < 55) return;
  const platformOf = (type: string, value: string) => (type === "account" ? hostOf(value) : type);
  const rows = await db.select({ id: entities.id, type: entities.type, value: entities.value }).from(entities).where(and(eq(entities.investigationId, state.id), eq(entities.ignored, false)));
  const twin = rows.find((r) => r.id !== src.id && ACCOUNT_TYPES.has(r.type) && platformOf(r.type, r.value) !== platformOf(src.type, src.value) && pivotableHandle(r.type, r.value)?.toLowerCase() === h);
  const un = normalizeEntity("username", h);
  if (!twin || state.blocked?.has(un.key)) return;
  const conf = Math.max(62, Math.min(74, rel + 8));
  const why = `المعرّف «${h}» ظهر على منصتين (${twin.type} و${src.type}) في نتائج البحث عن الهدف`;
  const ins = await db
    .insert(entities)
    .values({ investigationId: state.id, type: "username", value: un.value, key: un.key, depth: src.depth + 1, status: "pending", sourceModule: "pivot", confidence: conf, data: { corroborated: false, provisional: true, provisional_hop: 1, provisional_reason: why, relevance: conf, relevance_band: band(conf), relevance_reason: why, origin: "handle_match" } })
    .onConflictDoNothing()
    .returning({ id: entities.id });
  if (!ins.length) return;
  state.total++;
  state.counts.agreement = (state.counts.agreement ?? 0) + 1;
  state.counts.accounts = (state.counts.accounts ?? 0) + 1;
  for (const s of [src.id, twin.id]) await db.insert(edges).values({ investigationId: state.id, source: s, target: ins[0].id, relation: "المعرّف نفسه على منصتين", module: "pivot" }).onConflictDoNothing();
  await addLog(state.id, "info", `🔀 ${why} — يُفحص على كل المنصات`);
}

const FOCUS_ORIGINS: Record<string, Set<Origin>> = Object.fromEntries(
  Object.entries(FOCUS_ORIGIN_LIST).map(([k, v]) => [k, new Set(v as Origin[])]),
);

const QUOTA_OF: Record<string, keyof Scope["quotas"] | undefined> = {
  name: "names",
  domain: "domains",
  ip: "ips",
  url: "urls",
  image: "images",
  email: "emails",
  phone: "phones",
  username: "accounts",
};
const quotaKey = (type: string) => (ACCOUNT_TYPES.has(type) ? "accounts" : QUOTA_OF[type]);

function violatesCollect(c: Candidate, type: string, scope: Scope): string | null {
  const col = scope.collect;
  if (["email", "phone", "name", "location"].includes(type) && !col.contacts) return "contacts";
  if (type === "image" && !col.media) return "media";
  if (c.origin === "archive" && !col.archive) return "archive";
  if (c.origin === "search" && !col.search) return "search";
  if (c.origin === "infra" && !col.infra) return "infra";
  if (c.origin === "friend" && !col.friends) return "friends";
  if (c.origin === "engage" && !(col.replies || col.comments || col.friends)) return "engage";
  return null;
}

const band = (r: number) => (r >= 70 ? "high" : r >= 50 ? "medium" : "low");

interface ParentRef {
  id: number;
  type: string;
  value: string;
  depth: number;
  relevance: number;
  corroborated: boolean;
  /** «مرشّح قوي»: تطابق معرّف عالي التفرّد مباشرةً من البذرة — يُحلَّل ويُوسَّع كاملاً دون أن يُعدّ هوية مؤكّدة */
  provisional?: boolean;
  /** 1 = تطابق معرّف مباشر، 2 = سمة/رابط منه (لا تمتد السلسلة أبعد من ذلك) */
  provisionalHop?: number;
  /** حساب عام ضخم (شخصية/علامة تجارية) غير مؤكّد كهدف — لا يُشتق منه إلا سماته الذاتية */
  publicFigure?: boolean;
}

async function loadCounters(id: number) {
  const rows = await db
    .select({ type: entities.type, data: entities.data })
    .from(entities)
    .where(and(eq(entities.investigationId, id), eq(entities.ignored, false)));
  const counts: Record<string, number> = {};
  const [lead] = await db.select({ n: sql<number>`count(*)::int` }).from(entities).where(and(eq(entities.investigationId, id), sql`${entities.data}->>'photo_lead' = 'true'`));
  if (lead?.n) counts.photo_leads = lead.n;
  for (const r of rows) {
    const k = r.data?.origin === "friend" ? "connections" : quotaKey(r.type);
    if (k) counts[k] = (counts[k] ?? 0) + 1;
  }
  return { counts, total: rows.length };
}

async function admit(state: RunState, parent: ParentRef, mod: string, cand: Candidate, manual = false): Promise<"new" | "dup" | "dropped"> {
  const { opts } = state;
  const scope = opts.scope;
  // P-20: فكّ كيانات HTML قبل التخزين
  let raw = decodeEntities(String(cand.value ?? "")).trim();
  if (cand.label) cand.label = decodeEntities(cand.label);
  if (cand.relation) cand.relation = decodeEntities(cand.relation);
  if (!raw || raw.length > 600) return "dropped";
  // P-19: «اقتراحات المنصة ≠ جهات اتصال» — لا تدخل البيانات إلا يدوياً
  if (!manual && (cand.data?.suggested_by_platform === true || (!cand.corroborated && isPlatformSuggestionDenied(cand.type, raw)))) {
    state.dropped++;
    state.suggestionsDropped = (state.suggestionsDropped ?? 0) + 1;
    return "dropped";
  }
  // حسابات المنصة المضيفة وبريدها في صفحة الملف ليست للهدف
  if (!manual && cand.origin !== "self" && isHostOwned(parent, { type: cand.type, value: raw })) {
    state.noiseDropped = (state.noiseDropped ?? 0) + 1;
    return "dropped";
  }
  // منع الانجراف: نتائج البحث حول حساب/اسم/صفحة لم يثبت ارتباطها بالهدف هي عن شخص آخر ما لم تذكر الهدف نفسه
  const looseWord = parent.type === "keyword" && !/\s/.test(parent.value.trim()) && parent.value.length < 9; // «Gae»: كلمة عامة لا بصمة
  if (!manual && ((!parent.corroborated && !parent.provisional) || looseWord) && parent.depth > 0 && (cand.origin === "search" || cand.origin === "handle_match") && !/^(?:phone|email|ip|crypto|image)/.test(parent.type)) {
    const ev = cand.data?.evidence as { quote?: string; url?: string } | undefined;
    if (!mentionsAnchor(state.anchor, raw, cand.label, ev?.quote, ev?.url, cand.data?.page_title)) {
      state.dropped++;
      return "dropped";
    }
  }
  if (cand.type === "location" && /^(null|undefined|n\/a|-|none|earth|worldwide|global|internet)$/i.test(raw)) return "dropped";
  // فلتر الضجيج المركزي: أصول واجهات المنصات/جدران الدخول/روابط الفحص — لا تدخل البيانات أبداً
  if (!manual && isNoiseValue(cand.type, raw)) {
    state.noiseDropped = (state.noiseDropped ?? 0) + 1;
    return "dropped";
  }
  // علامة تجارية/منصة ككيان تلقائي = ضجيج تسرّب (تذييلات صفحات المنصات: facebook.com/roblox…) — البذرة اليدوية تبقى مسموحة
  {
    const htest = raw.replace(/^https?:\/\/[^/]+\//, "").replace(/^.*[/@]/, "").replace(/[/?#].*$/, "");
    if (!manual && (ACCOUNT_TYPES.has(cand.type) || cand.type === "username") && htest && isGenericHandle(htest)) {
      state.noiseDropped = (state.noiseDropped ?? 0) + 1;
      return "dropped";
    }
  }
  // بريد مؤسسي عام على نطاقات منصات كبرى أو من كيان طرف ثالث غير مؤكّد، أو بريد أمثلة (user@/test@) = ضجيج
  if (!manual && cand.type === "email") {
    const [elocal, edom] = raw.toLowerCase().split("@");
    const isGenericRole = /^(info|admin|support|security|contact|noreply|no-reply|hello|help|press|media|sales|billing|office|abuse|postmaster|privacy|legal|careers|jobs|hr)$/i.test(elocal ?? "");
    const isNoReplyOrExample = /^(noreply|no-reply|abuse|postmaster|mailer-daemon|donotreply|user|test|example|yourname|you|someone|email|name|username|sample|demo)$/i.test(elocal ?? "");
    const isPlatformDom = Boolean(edom && isSharedPlatformHost(edom));
    const uncorrThirdParty = !parent.corroborated && parent.depth > 0;
    if (isNoReplyOrExample || (isGenericRole && (isPlatformDom || uncorrThirdParty || /^(gmail|yahoo|hotmail|outlook|icloud|proton|protonmail|aol|yandex)\./i.test(edom ?? "")))) {
      state.noiseDropped = (state.noiseDropped ?? 0) + 1;
      return "dropped";
    }
  }
  // أصل غير مؤكّد هو حساب عام ضخم: لا نشتق منه حسابات/روابط الآخرين (منع الانجراف إلى المشاهير والعلامات التجارية)
  if (!manual && parent.publicFigure && !parent.corroborated && cand.origin !== "self") {
    state.dropped++;
    return "dropped";
  }

  // «Support Dan Abramov» في صفحات الدعم + تفكيك الأسماء المركّبة من العناوين/الواجهات تلقائياً
  if (cand.type === "name") {
    raw = raw.replace(/^Support\s+(?=\p{Lu})/u, "").replace(/^Buy\s+(.{2,50}?)\s+a\s+coffee.*$/i, "$1").trim();
    if (!manual && !looksLikeRealName(raw)) {
      const parsed = extractPersonNamesFromDisplay(raw);
      if (parsed.names.length) raw = parsed.names[0];
    }
  }
  const n = normalizeEntity(cand.type, raw);
  raw = n.value;
  if (!raw) return "dropped";
  const type = n.type;
  // رابط صفحة قد يُطبَّع إلى حساب صاحبها (github.com/github/…): يُعاد فحص الاسم العام بعد التطبيع
  if (!manual && type !== cand.type && ACCOUNT_TYPES.has(type) && isGenericHandle(raw.replace(/\/+$/, "").replace(/^.*[/@]/, ""))) {
    state.noiseDropped = (state.noiseDropped ?? 0) + 1;
    return "dropped";
  }
  // ما حذفه المحقق (مع فروعه) لا يُعاد اكتشافه تلقائياً
  if (!manual && state.blocked?.has(n.key)) return "dropped";

  // الاسم في هوية الهدف المكتشف تلقائياً يجب أن يبدو اسماً بشرياً حقيقياً (الإدخال اليدوي مسموح دائماً)
  if (!manual && type === "name" && !looksLikeRealName(raw)) return "dropped";
  if (scope.blockTypes.includes(type)) return "dropped";
  if (scope.allowTypes.length && !scope.allowTypes.includes(type)) return "dropped";
  const low = raw.toLowerCase();
  if (scope.excludeWords.some((w) => w && low.includes(w.toLowerCase()))) return "dropped";
  const host = type === "email" ? raw.split("@")[1] : type === "domain" ? raw : type === "url" || type === "image" ? hostOf(raw) : "";
  if (host && scope.excludeDomains.some((d) => d && (host === d.toLowerCase() || host.endsWith(`.${d.toLowerCase()}`)))) return "dropped";

  // حساب درجة الصلة بدقة:
  // - الحسابات/السمات المؤكّدة (corroborated) لا تتآكل قيمتها كثيراً بالعمق.
  // - تطابق المعرّف غير المؤكّد (handle_match) لا يحصل على مكافأة مصطنعة ترفعه فوق عتبة الوضع الصارم إلا إذا كان المعرّف نفسه عالي التفرّد.
  // لا يُورَّث التأكيد الجنائي إلا إذا أكدته الوحدة صراحةً أو كان سمة ذاتية مباشرة (self) من كيان مؤكّد!
  // بوابة التأكيد: «مؤكّد» من الوحدة لا يُقبل إلا إن كان الأصل نفسه مؤكّداً (أو بذرة)، أو حمل المرشّح دليلاً صريحاً
  // (corroboration_reasons: بصمة SSH/PGP/صورة/ربط متبادل). صفحة نطاق غريب لا تؤكّد حساباتها كهوية للهدف.
  const parentTrusted = parent.corroborated || parent.depth === 0;
  const strongEvidence = Array.isArray(cand.data?.corroboration_reasons) && (cand.data.corroboration_reasons as unknown[]).length > 0;
  const isCorr = Boolean((cand.corroborated && (parentTrusted || strongEvidence)) || (parentTrusted && cand.origin === "self" && !manual) || (manual && cand.corroborated));
  // المرشّح القوي (provisional): يُوسَّع ويُحلَّل بعمق كالمؤكّد، لكنه يبقى «غير مؤكّد» في الهوية حتى يتقاطع دليل.
  // 1) حساب بنفس معرّف البذرة عالي التفرّد (≥55) مكتشف مباشرة من البذرة/من مؤكّد.
  // 2) سمة ذاتية/رابط معلن (self/link) من مرشّح قوي (رابط في سيرته، صورته، اسمه) — قفزة واحدة إضافية.
  const candHandle = low.replace(/^https?:\/\/[^/]+\//, "").replace(/^.*[/@]/, "").replace(/[/?#].*$/, "").replace(/\.bsky\.social$/, "");
  const provisional =
    !isCorr &&
    !manual &&
    ((cand.origin === "handle_match" &&
      (ACCOUNT_TYPES.has(type) || type === "username") &&
      parentTrusted &&
      !parent.publicFigure &&
      // وجود مؤكد عبر API (existence_checked) يُغني عن عتبة التفرّد: الحساب موجود فعلاً — يُحلَّل كاملاً كمرشّح قوي
      (handleEntropy(candHandle) >= 55 || cand.data?.existence_checked === true)) ||
      (parent.provisional === true && (parent.provisionalHop ?? 1) < 2 && (cand.origin === "self" || cand.origin === "link") && cand.confidence >= 60));
  const provisionalHop = provisional ? (cand.origin === "handle_match" ? 1 : (parent.provisionalHop ?? 1) + 1) : undefined;
  let rel = isCorr
    ? Math.round(cand.confidence * (0.75 + 0.25 * (parent.relevance / 100)))
    : Math.round(cand.confidence * (0.6 + 0.4 * (parent.relevance / 100)));
  // سقف الصلة: ابن غير مؤكّد لأصل غير مؤكّد لا يمكن أن يكون أوثق من أصله (تتآكل الصلة مع كل قفزة غير مؤكّدة)
  if (!isCorr && !parentTrusted && !provisional) rel = Math.min(rel, parent.relevance - 6);

  if (!isCorr && cand.origin !== "handle_match" && (ACCOUNT_TYPES.has(type) || type === "username")) {
    const cleanH = low.replace(/^.*[/@]/, "").replace(/\.bsky\.social$/, "");
    if (state.anchor.handles.has(cleanH) && handleEntropy(cleanH) >= 62) {
      rel = Math.min(95, rel + 8);
    }
  }
  const reason = `${mod}: ${cand.relation ?? "مرتبط"} (ثقة ${cand.confidence}، أصل ${parent.relevance})`;

  // الصلات (المتابعون/المتابَعون) طبقة مستقلة: لا تدخل هوية الهدف، لها حصّتها الخاصة، ولا تُوسَّع تلقائياً
  const isConnection = cand.origin === "friend";
  const qk = isConnection ? "connections" : quotaKey(type);
  if (!manual) {
    if (isConnection) {
      if (!scope.collect.friends) return "dropped";
    } else {
      // P-21: علم الجمع يتفوّق على بوابة الأصل — إن كان «بحث ويب»/«نطاقات» مفعّلاً في الجمع
      // فلا يُرمى مرشحهما بصمت بعد أن عملت الوحدة واستهلكت ميزانيتها (عتبة الصلة تبقى فلتتر الجودة)
      const collectOverridesOrigin =
        (cand.origin === "search" && scope.collect.search) || (cand.origin === "infra" && scope.collect.infra);
      if (!FOCUS_ORIGINS[scope.focus]?.has(cand.origin) && !collectOverridesOrigin) {
        state.dropped++;
        return "dropped";
      }
      if (violatesCollect(cand, type, scope)) return "dropped";
      if (rel < scope.minRelevance) {
        state.dropped++;
        return "dropped";
      }
    }
    // حصة الصلات تُطبَّق لكل قائمة من المصدر (في الوحدة نفسها)، ويبقى سقف صلب إجمالي للأمان
    if (isConnection) {
      if ((state.counts.connections ?? 0) >= CONNECTION_HARD_CAP) return "dropped";
    } else if (qk && (state.counts[qk] ?? 0) >= (scope.quotas[qk] ?? 999)) {
      return "dropped";
    }
  }
  if (state.total >= opts.maxEntities && !isConnection) return "dropped";

  const depth = parent.depth + 1;
  const processable = MODULES.some((m) => !m.post && m.accepts.includes(type));
  const archived = (type === "url" || type === "image") && /(^|\.)archive\.org$/.test(hostOf(raw));
  // الصور: صورة الملف تُحلَّل دائماً، ومعها عدد محدود من صور منشورات الهدف المؤكّد (بحث عكسي + نص داخل الصورة)، والبقية تُعرض فقط
  const photoLead =
    type === "image" && cand.data?.kind !== "avatar" && !manual && !archived && parentTrusted && (cand.origin === "media" || cand.origin === "self") && scope.collect.media && depthAllowed(depth, opts) && (state.counts.photo_leads ?? 0) < PHOTO_LEADS;
  const isMediaLeaf = type === "image" && cand.data?.kind !== "avatar" && !photoLead;
  // P-01: لا استثناء يدوي للسقف — أبناء التشغيل اليدوي فوق السقف يصبحون «حد العمق» ويمكن تشغيلهم يدوياً بالاختيار
  // منع الانجراف: لا توسّع تلقائي عبر قفزتين غير مؤكّدتين متتاليتين (يبقى متاحاً للتشغيل اليدوي)
  const driftBlocked = !manual && !isCorr && !parentTrusted && !provisional && !(parent.provisional && (parent.provisionalHop ?? 1) < 2 && cand.origin !== "handle_match");
  // P-25: قفزة متخصص — كيان منصة وصل حد العمق → pending بدل leaf كي تُشغَّل وحداته المتخصصة فقط
  // P-33: حساب في حدّ العمق → تخصص لقراءة ملفه كاملاً من كل الوحدات المتاحة (name/bio/links/email…) — بلا فرع عام جديد
  const specialize = !depthAllowed(depth, opts) && depth === opts.maxDepth + 1 && (SPECIALIST_TYPES.has(type) || type === "account") && processable && !driftBlocked && !isConnection;
  const status = isConnection || !processable || (cand.terminal && !photoLead) || archived || isMediaLeaf || driftBlocked ? "done" : !depthAllowed(depth, opts) ? (specialize ? "pending" : "leaf") : "pending";

  const admiralty = gradeEntity({
    sourceModule: mod,
    corroborated: isCorr,
    provisional,
    origin: cand.origin,
    depth,
    confidence: rel,
    corroborationReasons: Array.isArray(cand.data?.corroboration_reasons) ? (cand.data.corroboration_reasons as unknown[]) : undefined,
  });
  const data: Record<string, unknown> = {
    ...(decodeDeep(cand.data ?? {}) as Record<string, unknown>),
    ...(specialize ? { specialize: true } : {}),
    ...(photoLead ? { photo_lead: true } : {}),
    corroborated: isCorr,
    admiralty: admiralty.code,
    admiralty_rel: admiralty.reliability,
    admiralty_cred: admiralty.credibility,
    ...(provisional ? { provisional: true, provisional_hop: provisionalHop, provisional_reason: cand.origin === "handle_match" ? `نفس معرّف الهدف وهو عالي التفرّد (${handleEntropy(candHandle)}) — يُحلَّل بعمق؛ الهوية غير مؤكّدة بعد` : "سمة/رابط معلن من مرشّح قوي" } : {}),
    relevance: rel,
    relevance_band: band(rel),
    relevance_reason: reason,
    origin: cand.origin,
    ...(driftBlocked && processable ? { expand_blocked: "أصل غير مؤكّد — لم يُوسَّع تلقائياً (شغّله يدوياً عند الحاجة)" } : {}),
  };
  // bio جاهز من أي وحدة (غلاف Pinterest «Skip to content»/نصوص Roblox…) — يُرفض مركزياً عند كل مسار كتابة
  if (typeof data.bio === "string" && isBoilerplate(data.bio)) delete data.bio;

  const inserted = await db
    .insert(entities)
    .values({ investigationId: state.id, type, value: raw, key: n.key, label: cand.label ?? null, depth, status, sourceModule: mod, confidence: rel, data })
    .onConflictDoNothing()
    .returning({ id: entities.id });

  let eid: number;
  let isNew = false;
  if (inserted.length) {
    eid = inserted[0].id;
    isNew = true;
    state.total++;
    if (qk) state.counts[qk] = (state.counts[qk] ?? 0) + 1;
    if (photoLead) state.counts.photo_leads = (state.counts.photo_leads ?? 0) + 1;
    if (isCorr) absorbIntoAnchor(state.anchor, type, raw, data);
  } else {
    const ex = await db
      .select({ id: entities.id, confidence: entities.confidence, data: entities.data })
      .from(entities)
      .where(and(eq(entities.investigationId, state.id), eq(entities.key, n.key)))
      .limit(1);
    if (!ex.length) return "dropped";
    eid = ex[0].id;
    // دليل جديد على كيان معروف (تطابق صورة / مقطع نص): يُثبَّت عليه بدل أن يضيع
    {
      const d0 = (ex[0].data ?? {}) as Record<string, unknown>;
      const extra: Record<string, unknown> = {};
      if (cand.data?.image_match && !d0.image_match) extra.image_match = cand.data.image_match;
      if (cand.data?.evidence && !d0.evidence) extra.evidence = cand.data.evidence;
      if (isCorr && strongEvidence) {
        const prev = Array.isArray(d0.corroboration_reasons) ? (d0.corroboration_reasons as string[]) : [];
        const add = (cand.data!.corroboration_reasons as string[]).filter((x) => !prev.includes(x));
        if (add.length) extra.corroboration_reasons = [...prev, ...add].slice(0, 12);
      }
      if (Object.keys(extra).length && eid !== parent.id) {
        await db.update(entities).set({ data: sql`${entities.data} || ${JSON.stringify(extra)}::jsonb` }).where(eq(entities.id, eid));
        ex[0].data = { ...d0, ...extra };
      }
    }
    if (rel > ex[0].confidence || (isCorr && !ex[0].data?.corroborated) || (provisional && !ex[0].data?.provisional && !ex[0].data?.corroborated)) {
      const nextRel = Math.max(rel, ex[0].confidence);
      const upgradingFriend = isCorr && ex[0].data?.origin === "friend";
      // ترقية إلى مؤكّد/مرشّح قوي → يُعاد إلى الطابور لتشغيل الوحدات العميقة التي تُخطّيت وهو «غير مؤكّد»
      const upgradingTrust = (isCorr && !ex[0].data?.corroborated) || (provisional && !ex[0].data?.provisional && !ex[0].data?.corroborated);
      if ((upgradingFriend || upgradingTrust) && processable && !cand.terminal) {
        await db
          .update(entities)
          .set({ status: depthAllowed(depth, opts) ? "pending" : "leaf" })
          .where(and(eq(entities.id, eid), ne(entities.status, "running")));
      }
      const patch = {
        ...(isCorr ? { corroborated: true } : {}),
        ...(provisional && !isCorr ? { provisional: true, provisional_hop: provisionalHop } : {}),
        ...(upgradingFriend ? { origin: cand.origin } : {}),
        relevance: nextRel,
        relevance_band: band(nextRel),
        relevance_reason: reason,
      };
      await db
        .update(entities)
        .set({ confidence: nextRel, data: sql`${entities.data} || ${JSON.stringify(patch)}::jsonb` })
        .where(eq(entities.id, eid));
      if (isCorr) absorbIntoAnchor(state.anchor, type, raw, { ...ex[0].data, ...patch });
    }
  }

  if (eid !== parent.id) {
    await db
      .insert(edges)
      .values({ investigationId: state.id, source: parent.id, target: eid, relation: cand.relation ?? "related", module: mod })
      .onConflictDoNothing();
  }

  // محورة المعرّفات (Pivot): فقط من الحسابات المؤكّدة فعلاً بالهدف! لا نحور أبداً من تشابه أسماء غير مؤكّد!
  if (isNew && isCorr && !["engage", "friend", "search", "media"].includes(String(cand.origin)) && opts.pivotHandles && ACCOUNT_TYPES.has(type) && rel >= Math.max(scope.minRelevance, 72) && depth < opts.maxDepth) {
    // قرار التشعب الموحّد: يجب أن يجتازه الكيان (أو أن يكون الابن نفسه دليلاً قوياً)
    const dec = shouldBranch({ id: eid, type, value: raw, label: null, depth, confidence: rel, data: { corroborated: true, relevance: rel } }, depth, opts.maxDepth);
    // أدلة الوجود المؤكّدة بالأدوات تشرع التشعب حتى لو خفّت الانتروبيا — لكن كل قرار يُسجَّل زمنياً بشفافية
    const evidenceBranch = cand.data?.existence_checked === true || rel >= 78 || (cand.confidence ?? 0) >= 80;
    if (dec.branch || evidenceBranch) {
      const why = dec.branch ? dec.reason : "دليل أدوات مؤكّد";
      await pushTimeline(state.id, "branch", `${type}: ${raw} — ${why}`.slice(0, 140));
      await pivotHandle(state, { id: eid, type, value: raw, depth }, rel, manual);
    } else {
      await pushTimeline(state.id, "branch_skip", `${type}: ${raw} — ${dec.reason}`.slice(0, 140));
      await addLog(state.id, "info", `⏸ تشعب مؤجَّل (${dec.reason}): ${type} ${raw}`.slice(0, 160));
    }
  }
  if (isNew && !isCorr && !manual && ACCOUNT_TYPES.has(type) && !["engage", "friend", "infra"].includes(String(cand.origin))) await agreementPivot(state, { id: eid, type, value: raw, depth }, rel).catch(() => {});
  return isNew ? "new" : "dup";
}

/* ----------------------------- تشغيل وحدة ----------------------------- */

function makeCtx(state: RunState, ent: CtxEntity, keys: Record<string, string>, signal: AbortSignal, unit?: string, moduleTimeoutSec?: number): ModuleCtx {
  // المرشّح القوي: تُرفع عنه بوابة «تطابق غير مؤكّد» داخل الوحدات (corroborated=false) ليُحلَّل كاملاً
  if (ent.data?.provisional === true && ent.data?.corroborated !== true) ent = { ...ent, data: { ...ent.data, corroborated: undefined } };
  return {
    entity: ent,
    opts: moduleTimeoutSec == null ? state.opts : { ...state.opts, moduleTimeoutSec },
    keys,
    signal,
    seedHandles: state.handles,
    seedValues: state.seedValues,
    investigationId: state.id,
    anchor: state.anchor,
    log: (level, msg) => void addLog(state.id, level, msg, unit),
    allEntities: async () => {
      const rows = await db.select().from(entities).where(and(eq(entities.investigationId, state.id), eq(entities.ignored, false)));
      return rows.map((r) => ({
        id: r.id,
        type: r.type,
        value: r.value,
        label: r.label,
        depth: r.depth,
        confidence: r.confidence,
        sourceModule: r.sourceModule,
        data: r.data,
      }));
    },
    resultsOf: async (module: string) => {
      const rows = await db
        .select({ entityId: results.entityId, data: results.data })
        .from(results)
        .where(and(eq(results.investigationId, state.id), eq(results.module, module), eq(results.ok, 1)));
      return rows;
    },
  };
}

async function execModule(state: RunState, mod: ModuleDef, ent: CtxEntity, keys: Record<string, string>): Promise<{ out: ModuleOutput; ms: number }> {
  const t0 = Date.now();
  // حدود مخصّصة للمصادر البطيئة: لا نسمح لتثبيت CLI أو Wayback/X بحجز كامل دفعة serverless.
  const timeoutSec = effectiveModuleTimeoutSec(state, mod);
  const timeoutMs = timeoutSec * 1000;
  // التحديث 2026-12-20: تعطيل اختياري (NEXUS_TOOLS_MODE=off) + تهدئة 10 دقائق بعد فشل تثبيت/مهلة
  // حتى لا تتكرر أخطاء 58ث في كل تشغيل (سابقاً كان كل استدعاء يعيد محاولة التثبيت الفاشلة بلا فائدة)
  if (mod.id === "external_tools") {
    if (process.env.NEXUS_TOOLS_MODE === "off") {
      return { out: { ok: true, data: { skipped: "الأدوات الخارجية معطّلة عبر NEXUS_TOOLS_MODE=off", unavailable: true, outcome: "unavailable" }, candidates: [] }, ms: 0 };
    }
    if (await toolsCoolingDown()) {
      return {
        out: {
          ok: true,
          data: { skipped: "الأدوات الخارجية في فترة تهدئة (10 دقائق) بعد فشل تثبيت/مهلة سابق — أعد المحاولة لاحقاً أو استخدم وضع VPS (NEXUS_TOOLS_ROOT)", unavailable: true, outcome: "unavailable" },
          candidates: [],
        },
        ms: 0,
      };
    }
  }
  const ac = new AbortController();
  const onStop = () => ac.abort();
  state.controller.signal.addEventListener("abort", onStop);
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    // P-13: عدّاد استخدام المفاتيح — كل قراءة لمفتاح مُعيَّن داخل الوحدة = استخدام
    const used = new Set<string>();
    const trackedKeys = new Proxy(keys, {
      get(t, p: string) {
        const v = t[p];
        if (v && typeof p === "string" && /_(KEY|TOKEN)$/.test(p)) used.add(p);
        return v;
      },
    });
    const ctx = makeCtx(state, ent, trackedKeys, ac.signal, mod.id, timeoutSec);
    const flushUse = () => used.size && void bumpKeyUse(Array.from(used));
    const out = await Promise.race([
      mod.run(ctx),
      new Promise<ModuleOutput>((_, rej) =>
        ac.signal.addEventListener("abort", () =>
          rej(new Error(state.cutoff ? "قُطع عند نهاية الدفعة — يُستكمل" : state.controller.signal.aborted ? "أُوقف يدوياً" : `انتهت مهلة الوحدة (${timeoutSec}ث)`)),
        ),
      ),
    ]);
    flushUse();
    return { out, ms: Date.now() - t0 };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // فشل الأدوات الخارجية (تثبيت/مهلة) ← تهدئة مؤقتة بدل إعادة المحاولة الفاشلة في كل تشغيل
    if (mod.id === "external_tools" && /مهلة|timeout|تثبيت|ENOENT|venv/i.test(msg)) void setToolsCooldown();
    return { out: { ok: false, data: {}, candidates: [], error: msg }, ms: Date.now() - t0 };
  } finally {
    clearTimeout(timer);
    state.controller.signal.removeEventListener("abort", onStop);
  }
}

/** «لا بيانات» ≠ «خطأ»: رسائل الوحدات التي تعني غياب النتائج أو عدم وجود الحساب */
const NO_DATA_RE =
  /(لم ت?ُ?عثر|لا (توجد |يوجد )?(لقطات|نتائج|تغريدات|وسائط|بيانات|منشورات|فيديوهات|سجلات|أثر|سجل|حسابات|صور)|غير موجود|غير متاح علناً|لا لقطات|no (results|data|snapshots)|not found|does not exist|الصفحة غير متاحة \(HTTP 404\)|HTTP 404|404\b)/i;
const ACCOUNT_MISSING_RE = /(الحساب|حساب [A-Za-z]+)\s+غير موجود|account (not found|does not exist)|user not found/i;
function isNoDataError(err: unknown): boolean {
  const s = String(err ?? "");
  if (!s) return false;
  // لا نحوّل الأخطاء الحقيقية: مهلة/حد طلبات/شبكة/حجب
  if (/مهلة|timeout|429|rate.?limit|حدّ? ?(ال)?طلبات|ECONN|ENOTFOUND|fetch failed|socket|مشغول|503|502|500|403|401|999/i.test(s)) return false;
  return NO_DATA_RE.test(s);
}

/** P-06: تراجع أُسّي للأخطاء المؤقتة: 1.5ث ← 3ث ← 6ث */
const RETRY_MAX = 3;
const backoff = (n: number) => 1500 * 2 ** n;
const UNAVAILABLE_RE = /لا أدوات مثبّتة|الأدوات الخارجية|غير متاح.*(?:خدمة|بيئة|مزوّد)|(?:wayback|أرشيف).*(?:مشغول|timeout|مهلة|HTTP 5|غير متاح)|not installed|missing (?:tool|binary)|ENOENT|unsupported runtime|يتطلب.*(?:تثبيت|بيئة)/i;

function dataRecord(data: unknown): Record<string, unknown> {
  return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
}

/** «ok» يعني أن الاستدعاء انتهى فقط؛ هذه الدالة تعطيه دلالة تشغيلية صادقة تُخزّن مع النتيجة. */
function classifyModuleOutcome(out: ModuleOutput, cls: ReturnType<typeof classifyError> | null): ModuleOutcome {
  const data = dataRecord(out.data);
  const declared = data.outcome;
  if (declared === "productive" || declared === "empty" || declared === "blocked" || declared === "unavailable" || declared === "failed") return declared;
  if (!out.ok) {
    if (UNAVAILABLE_RE.test(String(out.error ?? ""))) return "unavailable";
    return cls?.kind === "policy" ? "blocked" : "failed";
  }
  if (data.unavailable === true || typeof data.skipped === "string") return "unavailable";
  if (data.blocked === true) return "blocked";
  if (data.empty === true) return "empty";
  return "productive";
}

function stampModuleOutcome(out: ModuleOutput, outcome: ModuleOutcome): ModuleOutput {
  const data = dataRecord(out.data);
  return { ...out, data: { ...data, outcome } };
}

async function runModuleOnEntity(state: RunState, mod: ModuleDef, row: CtxEntity, keys: Record<string, string>, manual: boolean): Promise<number> {
  let { out, ms } = await execModule(state, mod, row, keys);
  let retries = 0;
  // المصادر الثقيلة لها fallback/استكمال لاحق، لا ثلاث محاولات متتالية تستنزف الدفعة ذاتها.
  const retryMax = isExpensiveRemoteModule(mod.id) ? 0 : RETRY_MAX;
  while (!out.ok && !state.stopped && !overBudget(state) && retries < retryMax && classifyError(out.error).retryable) {
    await addLog(state.id, "warn", `↻ ${mod.id}: ${row.value} — خطأ مؤقت (${classifyError(out.error).code})، إعادة تلقائية ${retries + 1}/${retryMax} بعد ${backoff(retries) / 1000}ث`, mod.id);
    await sleep(backoff(retries));
    retries++;
    const r = await execModule(state, mod, row, keys);
    out = r.out;
    ms += r.ms;
  }
  // قُطع الاستدعاء: إن لم تُنجز الوحدة شيئاً نعيدها للطابور؛ وإن أنتجت مرشّحين بالفعل نحفظها كـ partial حتى لا يضيع العمل
  if (state.cutoff && (!out.ok || !out.candidates.length)) return 0;
  if (state.cutoff && out.ok && out.candidates.length) {
    out = { ...out, data: { ...(out.data && typeof out.data === "object" ? (out.data as Record<string, unknown>) : {}), partial: true, cutoff_saved: true } };
  }
  // «لا نتائج» ليست خطأً: لا أرشيف/لا وسائط/لا تغريدات/الحساب غير موجود ← نتيجة فارغة موثّقة (لا تُحتسب فشلاً)
  let accountMissing = false;
  if (!out.ok && isNoDataError(out.error)) {
    accountMissing = ACCOUNT_MISSING_RE.test(String(out.error ?? ""));
    out = { ...out, ok: true, candidates: [], data: { ...(out.data ?? {}), empty: true, empty_reason: String(out.error ?? "").slice(0, 200) } };
  }
  const cls = out.ok ? null : classifyError(out.error);
  const outcome = classifyModuleOutcome(out, cls);
  out = stampModuleOutcome(out, outcome);

  // إحصاءات الأداء المعمّرة: المنتج/الفارغ/المحجوب/غير المتاح/الفاشل منفصلة عن نجاح النقل التقني.
  void recordModuleStat(mod.id, {
    ok: out.ok,
    err: !out.ok,
    empty: outcome === "empty",
    outcome,
    ms,
    cands: out.ok ? out.candidates.length : 0,
  });

  // تحديث كيان المدخل أولاً (حتى تنعكس ترقية corroborated وبصمة الصورة على البصمة المرجعية وقبول الأبناء!)
  let entityNowCorroborated = Boolean(row.depth === 0 || row.data?.corroborated);
  if (out.ok && out.entityPatch) {
    const patch = Object.fromEntries(Object.entries(out.entityPatch).filter(([, v]) => v !== undefined && v !== ""));
    // bio جاهز عبر الترقيع أيضاً — نفس المرفوض في الابتلاع (غلاف Pinterest/نصوص Roblox…)
    if (typeof patch.bio === "string" && isBoilerplate(patch.bio)) delete patch.bio;
    const label = typeof patch.label === "string" ? decodeEntities(patch.label) : null;
    delete patch.label;

    // للكيان الأساسي (depth === 0): نحسب البصمة البصرية لصورته فوراً لتصبح مرجعاً لكل المنصات الأخرى!
    if (row.depth === 0 && typeof patch.avatar === "string" && !patch.avatarDhash) {
      const dh = await fetchAvatarDhash(patch.avatar, state.controller.signal);
      if (dh) patch.avatarDhash = dh;
    }

    if (patch.corroborated === true) entityNowCorroborated = true;
    if (entityNowCorroborated) {
      absorbIntoAnchor(state.anchor, row.type, row.value, { ...row.data, ...patch });
    }
    if (Object.keys(patch).length || label) {
      row.data = { ...row.data, ...patch };
      await db
        .update(entities)
        .set({ data: sql`${entities.data} || ${JSON.stringify(patch)}::jsonb`, ...(label ? { label } : {}) })
        .where(eq(entities.id, row.id));
    }
  }

  // تطابق معرّف لم يتحقق: المنصة نفسها تقول إن الحساب غير موجود ← يُهمَل الكيان (إيجابية كاذبة) مع السبب
  if (accountMissing && row.depth > 0 && !entityNowCorroborated && !row.data?.not_found) {
    row.data = { ...row.data, not_found: true };
    await db
      .update(entities)
      .set({ ignored: true, data: sql`${entities.data} || ${JSON.stringify({ not_found: true, ignored_reason: `${mod.id}: الحساب غير موجود على المنصة — أُهمل تلقائياً` })}::jsonb` })
      .where(eq(entities.id, row.id));
    await addLog(state.id, "info", `🚫 ${row.value}: الحساب غير موجود فعلياً على المنصة (${mod.id}) — أُهمل كإيجابية كاذبة`, mod.id);
  }
  // حساب عام ضخم (≥ 500 ألف متابع) غير مؤكّد كهدف = شخصية عامة/علامة تجارية ← لا يُشتق منه إلا سماته
  const followers = Number((out.entityPatch as Record<string, unknown> | undefined)?.followers ?? row.data?.followers ?? 0);
  const publicFigure = !entityNowCorroborated && row.depth > 0 && followers >= 500_000;
  if (publicFigure && !row.data?.public_figure) {
    row.data = { ...row.data, public_figure: true };
    await db.update(entities).set({ data: sql`${entities.data} || ${JSON.stringify({ public_figure: true })}::jsonb` }).where(eq(entities.id, row.id));
  }

  const parent: ParentRef = {
    publicFigure: publicFigure || Boolean(row.data?.public_figure),
    id: row.id,
    type: row.type,
    value: row.value,
    depth: row.depth,
    relevance: entityNowCorroborated ? Math.max(85, Number(row.data?.relevance ?? row.confidence ?? 100)) : Number(row.data?.relevance ?? row.confidence ?? 60),
    corroborated: entityNowCorroborated,
    provisional: !entityNowCorroborated && row.data?.provisional === true,
    provisionalHop: typeof row.data?.provisional_hop === "number" ? (row.data.provisional_hop as number) : 1,
  };

  let fresh = 0;
  let kept = 0;
  if (out.ok) {
    // منجم النصوص المركزي: كل سيرة/منشور/وصف/رسالة أخرجتها أي وحدة تُدقَّق مرة واحدة هنا ويتفرّع منها ما يستحق — مع مقطع الدليل
    try {
      const h = harvestModule(mod.id, row, out.data, out.candidates);
      if (h) {
        const { intel } = h;
        out.candidates = h.candidates;
        if (intel.short_links?.length && !state.cutoff && !state.stopped) {
          out.candidates = mergeCandidates(out.candidates, await expandShortLinks(intel.short_links, { signal: state.controller.signal, trusted: entityNowCorroborated }));
        }
        if (intel.findings.length || intel.facts.length || intel.hashtags.length || intel.links.length) {
          out.data = { ...(out.data as Record<string, unknown>), text_intel: intel };
        }
        // حقائق الهدف (عمر/عمل/دراسة/كنية) تُثبَّت على بطاقة الحساب نفسه
        const facts = intel.facts.filter((f) => f.kind !== "invite");
        if (facts.length && row.type !== "url" && row.type !== "domain") {
          const prev = Array.isArray(row.data?.text_facts) ? (row.data.text_facts as { kind: string; value: string }[]) : [];
          const merged = [...prev, ...facts.filter((f) => !prev.some((x) => x.kind === f.kind && x.value === f.value)).map((f) => ({ kind: f.kind, label: f.label, value: f.value, quote: f.quote.slice(0, 160) }))].slice(0, 24);
          if (merged.length > prev.length) {
            row.data = { ...row.data, text_facts: merged };
            await db.update(entities).set({ data: sql`${entities.data} || ${JSON.stringify({ text_facts: merged })}::jsonb` }).where(eq(entities.id, row.id));
          }
        }
      }
    } catch (e) {
      await addLog(state.id, "warn", `منجم النصوص: ${e instanceof Error ? e.message.slice(0, 140) : "خطأ"}`, mod.id);
    }
    // P-32: كل معلومة تُستفاد — الاسم الظاهر (بما فيه الأسماء المركّبة العربية/اللاتينية والكنية) والصورة من أي منصة يُحوَّلان إلى كيانات مستقلة
    if (row.type !== "name" && row.type !== "username") {
      const dn = String(row.data?.displayName ?? "").trim();
      if (dn.length >= 2 && dn.length <= 140) {
        const parsedDn = extractPersonNamesFromDisplay(dn, row.value);
        for (const cleanNm of parsedDn.names) {
          try {
            await admit(state, parent, mod.id, { type: "name", value: cleanNm.slice(0, 80), relation: "الاسم الظاهر في ملف المنصة", confidence: 78, origin: "self", corroborated: parent.corroborated }, manual);
          } catch { /* تجاهل تصادم */ }
        }
      }
      const av = typeof row.data?.avatar === "string" ? row.data.avatar as string : "";
      if (/^https?:\/\//.test(av)) {
        try {
          await admit(state, parent, mod.id, { type: "image", value: av, label: "صورة الملف", relation: "صورة من ملف المنصة", confidence: 76, origin: "self", data: { kind: "avatar" } }, manual);
        } catch { /* تجاهل تصادم */ }
      }
    }
    // P-30: حماية من الحذف الحيّ — إن حُذف الكيان الأب أثناء عمل الوحدة فلا يُقَرّ أبناء لكيان ميت (منع أيتام الحذف)
    let parentAlive = true;
    if (out.candidates.length) {
      const aliveRow = await db.select({ id: entities.id }).from(entities).where(eq(entities.id, row.id)).limit(1);
      parentAlive = aliveRow.length > 0;
    }
    for (const c of out.candidates) {
      if (state.stopped && !manual) break;
      if (!parentAlive) break;
      try {
        const r = await admit(state, parent, mod.id, c, manual);
        if (r === "new") fresh++;
        if (r !== "dropped") kept++;
      } catch (e) {
        await addLog(state.id, "warn", `تعذّر قبول مرشّح: ${e instanceof Error ? e.message.slice(0, 120) : ""}`);
      }
    }
  }

  const [ins] = await db.insert(results).values({
    investigationId: state.id,
    entityId: row.id,
    module: mod.id,
    engine: out.engine ?? null,
    ok: out.ok ? 1 : 0,
    durationMs: ms,
    data: decodeDeep(out.data ?? {}),
    // P-06: لا تُعرض أخطاء JS الخام — يُحفظ الوصف البشري مع الكود، والخام مختصراً للمطوّر
    error: cls ? `[${cls.code}] ${cls.human}${cls.code === "BUG" || cls.code === "UNKNOWN" ? ` — ${String(out.error ?? "").slice(0, 160)}` : ` — ${String(out.error ?? "").slice(0, 200)}`}` : null,
    errorKind: cls?.kind ?? null,
    retries,
  }).returning({ id: results.id });
  // الحصاد التدريجي: النتيجة الجديدة تدمج سابقتها الجزئية → تُحذف الجزئيات الأقدم لنفس الوحدة/الكيان
  if (out.ok && ins?.id) {
    await db.execute(sql`DELETE FROM results WHERE entity_id = ${row.id} AND module = ${mod.id} AND ok = 1 AND id <> ${ins.id} AND data->>'partial' = 'true'`);
  }
  // سير زمني حقيقي: كل تنفيذ وحدة يُسجَّل بزمنه ومدته وعدد مخرجاته — أساس التقرير المُفهرس زمنياً
  {
    const candN = out.candidates?.length ?? 0;
    const dur = Math.round(ms / 100) / 10;
    if (outcome === "productive") await pushTimeline(state.id, `mod_ok:${mod.id}`, `${row.value.slice(0, 60)} · ${candN} مرشّح · ${dur}ث`);
    else if (outcome === "empty") await pushTimeline(state.id, `mod_empty:${mod.id}`, `${row.value.slice(0, 60)} · ${dur}ث`);
    else if (outcome === "unavailable" || outcome === "blocked") await pushTimeline(state.id, `mod_unavailable:${mod.id}`, `${row.value.slice(0, 60)} · ${outcome} · ${dur}ث`);
    else await pushTimeline(state.id, `mod_err:${mod.id}`, `${row.value.slice(0, 60)} · ${dur}ث`);
  }
  // تعلّم حيّ: الحالة الإنتاجية، لا HTTP/ok وحده، هي التي تقود ترتيب الوحدات التالية.
  {
    if (!state.feedback) state.feedback = new Map();
    const fb = state.feedback.get(mod.id) ?? { useful: 0, empty: 0, fails: 0, policy: 0, unavailable: 0 };
    if (outcome === "productive") fb.useful++;
    else if (outcome === "empty") fb.empty++;
    else if (outcome === "blocked") fb.policy = (fb.policy ?? 0) + 1;
    else if (outcome === "unavailable") fb.unavailable = (fb.unavailable ?? 0) + 1;
    else fb.fails++;
    state.feedback.set(mod.id, fb);
  }
  const details = dataRecord(out.data);
  if (outcome === "empty") {
    await addLog(state.id, "info", `${mod.id}: ${row.value} → ∅ لا نتائج (${String(details.empty_reason ?? "").replace(/^\[[A-Z_]+\]\s*/, "").slice(0, 90)})`, mod.id);
  } else if (outcome === "unavailable") {
    await addLog(state.id, "info", `${mod.id}: ${row.value} → ⊘ غير متاحة الآن (${String(details.skipped ?? details.unavailable_reason ?? details.note ?? "مصدر/أداة غير متوفرة").slice(0, 110)})`, mod.id);
  } else if (outcome === "blocked") {
    await addLog(state.id, "info", `${mod.id}: ${row.value} → ⛔ محجوبة/مقيّدة${cls ? ` [${cls.code}] ${cls.human}` : ""}`, mod.id);
  } else if (out.ok) {
    await addLog(state.id, "info", `${mod.id}: ${row.value} → ${out.candidates.length} مرشّح، ${kept} مقبول، ${fresh} جديد`, mod.id);
  } else {
    await addLog(state.id, "warn", `${mod.id}: ${row.value} ✗ [${cls!.code}] ${cls!.human} — ${cls!.decision}${retries ? ` (بعد ${retries} إعادة)` : ""}`, mod.id);
  }
  return fresh;
}

export function applicableModules(type: string, opts: Opts, manual = false, value?: string): ModuleDef[] {
  return MODULES.filter((m) => {
    if (m.post || !m.accepts.includes(type)) return false;
    // الحزم القابلة للتنزيل (dl_*): تعمل تلقائياً فقط إن ثبّتها المستخدم وفعّلها من مركز الأدوات، وتُتاح دائماً في التشغيل اليدوي
    if (findPack(m.id) && !manual && !isPackActiveSync(m.id)) return false;
    if (m.acceptsValue && value != null && !m.acceptsValue(value, type)) return false;
    if (!manual && opts.excludedModules.includes(m.id)) return false;
    if (!manual && m.collect && !opts.scope.collect[m.collect]) return false;
    return true;
  });
}

/* ----------------------------- الاختيار الذكي للوحدات والترتيب والتشعب ----------------------------- */

/** عائلات المحركات: الوحدات التي تتقاطع في نفس المصدر لا تُشغَّل معاً إن غطّى أحدها الآخر */
const ENGINE_FAMILIES: [RegExp, string][] = [
  [/sherlock|maigret|username_enum|whatsmyname|blackbird|socialscan|holehe/i, "username-scan"],
  [/simples_wm|whatsmyname/i, "username-scan"],
  [/dns|crtsh|subdomain|subfinder|cert/i, "dns-recon"],
  [/theharvester/i, "harvester"],
  [/shodan|censys|zoomeye|fofa|quake/i, "host-intel"],
  [/virustotal|urlscan|otx|abuseipdb|threatfox|malwarebazaar/i, "threat-intel"],
];

function familyOf(id: string): string | null {
  for (const [re, fam] of ENGINE_FAMILIES) if (re.test(id)) return fam;
  return null;
}

/**
 * ترتيبنا تباعاً: (1) أدوات CLI المثبّتة الفعلية أولاً لأنها الأغنى بالمعلومات العميقة،
 * (2) الوحدات التي لم تُشغَّل بعد على الكيان، (3) التي أنتجت نتائج سابقاً على كيانات مماثلة (تعلم),
 * (4) ترجيح العائلات المتقاطعة لتفادي التكرار. الأداة التي لا تصلح (منصّة أخرى) تُستبعد فوراً.
 */
export function rankModules(type: string, mods: ModuleDef[], ent: CtxEntity, allModsFeedback?: Map<string, { useful: number; empty: number; fails: number }>): ModuleDef[] {
  const runs = new Set(ent.modulesRuns ?? []);
  const famsSeen = new Set<string>();
  const scored = mods.map((m) => {
    const fam = familyOf(m.id);
    let score = 0;
    // CLI الفعلي: أولوية قصوى (معلومات عميقة حقيقية)
    if (/^cli:|external_tools/.test(m.id) || /external_tools/.test(m.id)) score += 40;
    // لم تُشغَّل بعد
    if (!runs.has(m.id)) score += 30;
    // تعلم من التاريخ
    const fb = allModsFeedback?.get(m.id);
    if (fb) score += Math.min(20, fb.useful / Math.max(1, fb.useful + fb.empty + fb.fails) * 30) - (fb.fails > 3 ? 10 : 0);
    // عائلة مكررة → خصم
    if (fam) {
      if (famsSeen.has(fam)) score -= 25;
      famsSeen.add(fam);
    }
    // ملاءمة النوع: الكيان الحقيقي (حساب/نطاق…) يستحق وحدات مختصة به أكثر من وحدات عامة
    if (m.accepts.includes(type)) score += 12;
    // كيانات عميقة: فضّل وحدات التحليل والأدلة على وحدات الاستطلاع الخام
    if (ent.depth >= 2 && /graph|correlat|alias|evidence|identity|verify|cross/i.test(m.id)) score += 8;
    // تعميق حقيقي: على عمق ≥1 فضّل وحدات الاستخراج العميق (تويتر/أرشيف/وسائط) على وحدات الفحص السريع
    if (ent.depth >= 1 && /deep|harvest|activity|history|content|archive/i.test(m.id)) score += 6;
    // البذرة: فضّل كل شيء، لا تمييز
    return { m, score, fam };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored.map((x) => x.m);
}

/** هل هناك فروع جديدة تستحق التوسّع؟ يقود التشعب الذكي: تأكيد المستوى، ثم محوره لعمق أقل */
export function shouldBranch(ent: CtxEntity, depth: number, maxDepth: number): { branch: boolean; reason: string } {
  if (depth >= maxDepth) return { branch: false, reason: "بلغ السقف" };
  const corroborated = ent.depth === 0 || ent.data?.corroborated === true;
  const strong = Number(ent.data?.relevance ?? 0) >= 78 || Number(ent.confidence ?? 0) >= 84;
  if (!corroborated && !strong) return { branch: false, reason: "غير مؤكّد" };
  return { branch: true, reason: corroborated ? "مؤكّد → محورة كاملة" : "مرشّح قوي → محورة محسوبة" };
}

/* ----------------------------- حلقة التشغيل ----------------------------- */

async function claim(id: number, maxDepth: number): Promise<(CtxEntity & { sourceModule: string }) | null> {
  // نعطي الأولوية المطلقة للعمق 0 ثم الكيانات المؤكّدة ذات الصلة الأعلى، حتى تتغذى البصمة المرجعية Anchor قبل فحص تطابقات الأسماء!
  const r = await db.execute(sql`
    UPDATE entities SET status = 'running'
    WHERE id = (
      SELECT id FROM entities WHERE investigation_id = ${id} AND status = 'pending' AND ignored = false
        AND (depth <= ${maxDepth} OR (depth = ${maxDepth} + 1 AND COALESCE(data->>'specialize', 'false') = 'true'))
      ORDER BY depth ASC, COALESCE((data->>'corroborated')::boolean, false) DESC, confidence DESC, id ASC
      LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    RETURNING id, type, value, label, depth, confidence, data, source_module,
      (SELECT COALESCE(jsonb_agg(r.module), '[]'::jsonb) FROM results r WHERE r.entity_id = entities.id AND r.ok = 1) AS modules_runs`);
  const row = (r.rows as Record<string, unknown>[])[0];
  if (!row) return null;
  return {
    id: Number(row.id),
    type: String(row.type),
    value: String(row.value),
    label: (row.label as string) ?? null,
    depth: Number(row.depth),
    confidence: Number(row.confidence),
    data: (row.data as Record<string, unknown>) ?? {},
    sourceModule: String(row.source_module),
    modulesRuns: (row.modules_runs as string[]) ?? [],
  };
}

async function worker(state: RunState, keys: Record<string, string>) {
  for (;;) {
    if (state.stopped) return;
    if (overBudget(state)) {
      state.yielded = true;
      return;
    }
    if (state.paused) {
      await sleep(500);
      continue;
    }
    // P-01: أي معلّق فوق السقف (تغيّر الإعداد/إعادة/ترقية) يُحوَّل إلى «حد العمق» ويُسجَّل — كل 30ث لا قبل كل كيان
    const now = Date.now();
    const doOverflow = !state.overflowAt || now - state.overflowAt > 30_000;
    if (doOverflow) state.overflowAt = now;
    if (doOverflow && (!state.lastSweepAt || now - state.lastSweepAt > 120_000)) {
      // P-31: كنس دوري لليتامى — فروع قُطعت بالحذف الحيّ وتُعلَّمت يتيمة تُمحى بعد10 دقائق تلقائيًا بلا زر يدوي
      state.lastSweepAt = now;
      const { sweepDangling } = await import("./actions");
      await sweepDangling(state.id, "تنظيف دوري").catch(() => {});
    }
    const over = !doOverflow
      ? []
      : await db
          .update(entities)
          .set({ status: "leaf" })
            .where(and(eq(entities.investigationId, state.id), eq(entities.status, "pending"), sql`${entities.depth} > ${state.opts.maxDepth}`, sql`COALESCE(${entities.data}->>'specialize', 'false') <> 'true'`))
          .returning({ id: entities.id, value: entities.value, depth: entities.depth });
    for (const o of over.slice(0, 5)) await addLog(state.id, "info", `⊘ بلغت الحد الأقصى للعمق (${state.opts.maxDepth}): [عمق ${o.depth}] ${o.value} — لم يُوسَّع`);
    if (over.length > 5) await addLog(state.id, "info", `⊘ بلغت الحد الأقصى للعمق: و${over.length - 5} عنصراً آخر`);
    // يُحسب العامل نشطاً قبل المطالبة: وإلا خرج عمّال مبكراً وانخفض التوازي الفعلي
    state.active++;
    let ent: Awaited<ReturnType<typeof claim>> = null;
    try {
      ent = await claim(state.id, state.opts.maxDepth);
    } catch (e) {
      state.active--;
      throw e;
    }
    if (!ent) {
      state.active--;
      if (state.active === 0) return;
      await sleep(100);
      continue;
    }
    try {
      // بوابة الانجراف على الطابور القائم أيضاً (عناصر أُدرجت قبل القاعدة): كيان غير مؤكّد بعمق ≥2
      // لا يُوسَّع تلقائياً إلا إن كان له أصل موثوق (بذرة أو مؤكّد) — يمنع سلاسل «منصة ← حسابات المنصة ← …»
      if (ent.depth >= 2 && ent.data?.corroborated !== true && ent.data?.provisional !== true && !(Array.isArray(ent.data?.corroboration_reasons) && (ent.data.corroboration_reasons as unknown[]).length) && ent.sourceModule !== "manual") {
        const tr = await db.execute(sql`
          SELECT 1 FROM edges e JOIN entities p ON p.id = e.source
          WHERE e.investigation_id = ${state.id} AND e.target = ${ent.id}
            AND (p.depth = 0 OR COALESCE((p.data->>'corroborated')::boolean, false) = true OR COALESCE((p.data->>'provisional')::boolean, false) = true)
          LIMIT 1`);
        if (!tr.rows.length) {
          await db
            .update(entities)
            .set({ status: "done", data: { ...ent.data, expand_blocked: "أصل غير مؤكّد — لم يُوسَّع تلقائياً (شغّله يدوياً عند الحاجة)" } })
            .where(eq(entities.id, ent.id));
          await addLog(state.id, "info", `⊘ لم يُوسَّع ${ent.type}: ${ent.value} — أصله غير مؤكّد الارتباط بالهدف (منع الانجراف)`);
          continue;
        }
      }
      // البذور والحسابات المؤكّدة: محورة المعرّف قبل تشغيل الوحدات (حتى لا تبقى البذرة حبيسة منصتها)
      if (ACCOUNT_TYPES.has(ent.type) && ent.data?.specialize !== true && (ent.depth === 0 || ent.data?.corroborated === true)) {
        // P-29: بوابة الإقرار نفسها — محورة بصلة ≥72 (أو عتبة التركيز الأعلى) فقط؛ الحسابات الضعيفة لا تُشعل فروعًا (منع تضخّم الروابط الخاطئة)
        const pRel = Number(ent.data?.relevance ?? ent.confidence ?? 90);
        if (ent.depth === 0 || pRel >= Math.max(state.opts.scope.minRelevance, 72) || ent.data?.existence_checked === true || Number(ent.confidence ?? 0) >= 80) {
          await pivotHandle(state, ent, pRel, ent.sourceModule === "manual").catch(() => false);
        }
      }
      const all = applicableModules(ent.type, state.opts, false, ent.value);
      if (!all.length) {
        await db.update(entities).set({ status: "skipped" }).where(eq(entities.id, ent.id));
        continue;
      }
      // استعلام واحد مدمج بدل استعلامَين متكررَين على results لنفس الكيان
      const priorRes = await db.execute(sql`
        SELECT module,
               data->>'skipped' AS skipped,
               (data->>'partial' = 'true' AND COALESCE((data->>'round')::int, 1) < ${PARTIAL_MAX_ROUNDS}) AS is_partial
          FROM results
         WHERE entity_id = ${ent.id} AND ok = 1`);
      const prior = priorRes.rows as { module: string; skipped: string | null; is_partial: boolean }[];
      const trustedNow = ent.depth === 0 || ent.data?.corroborated === true || ent.data?.provisional === true;
      const doneMods = new Set(prior.filter((p) => !(trustedNow && p.skipped && /غير مؤكّد/.test(p.skipped)) && !p.is_partial).map((p) => p.module));
      // P-25: كيان متخصص (فوق حد العمق) → وحداته المتخصصة فقط، بلا توسّع عام
      const base = ent.data?.specialize === true ? (ent.type === "account" ? all : all.filter((m) => isSpecialistBurst(m, ent.type))) : all;
      // لا نقتل الوحدة بنتيجة فارغة، لكن لا نكرر مصدراً محجوباً/غير متاح على كل كيان في الدفعة نفسها.
      const chronicOff = (m: ModuleDef) => {
        const f = state.feedback?.get(m.id);
        if (!f) return false;
        if ((f.policy ?? 0) >= 2) return true;
        if (m.id === "external_tools" && (f.unavailable ?? 0) >= 1) return true;
        return isExpensiveRemoteModule(m.id) && (f.unavailable ?? 0) >= 2;
      };
      const usable = base.filter((m) => !doneMods.has(m.id) && !chronicOff(m));
      const cut = base.filter((m) => !doneMods.has(m.id) && chronicOff(m));
      if (cut.length) await addLog(state.id, "info", `⛔ تأجيل وحدات محجوبة/غير متاحة في هذه الدفعة: ${cut.map((m) => m.id).join("، ")}`);
      // ترتيب ذكي: CLI والوحدات غير المُشغَّلة أولاً، تقليل التكرار بين العائلات، تعلم من نتائج الجلسة
      const mods = rankModules(ent.type, usable, ent, state.feedback);
      if (trustedNow && prior.some((p) => p.skipped && /غير مؤكّد/.test(p.skipped))) {
        await db.execute(sql`DELETE FROM results WHERE entity_id = ${ent.id} AND ok = 1 AND data->>'skipped' LIKE '%غير مؤكّد%'`);
      }
      if (!mods.length) {
        await db.update(entities).set({ status: "done" }).where(eq(entities.id, ent.id));
        continue;
      }
      // P-02: المستوى المُعلن نفسه يُمرَّر ويُسجَّل في كل سطر بداية وحدة
      const f = state.opts.scope.focus;
      await addLog(state.id, "info", `▶ [عمق ${ent.depth}/${state.opts.maxDepth}] [تركيز ${f}≥${state.opts.scope.minRelevance}] ${ent.type}: ${ent.value} → ${mods.map((m) => m.id).join("، ")}`);
      // الوحدات الثقيلة تشترك في مصادر بطيئة (X/Wayback/محركات بحث)؛ ترتيبها وحده لا يمنع تشغيل أربعٍ منها معاً.
      // ننفذ الخفيفة بحوض صغير، ثم الثقيلة واحدةً واحدةً كي يبقى بديل/استكمال منخفض الكلفة متاحاً.
      const res: PromiseSettledResult<number>[] = [];
      const cliMods = mods.filter((m) => /external_tools/.test(m.id));
      const lightMods = mods.filter((m) => !/external_tools/.test(m.id) && !isHeavyModule(m.id));
      const heavyMods = mods.filter((m) => !/external_tools/.test(m.id) && isHeavyModule(m.id));
      const runPlanned = async (m: ModuleDef) => {
        try {
          res.push({ status: "fulfilled", value: await runModuleOnEntity(state, m, ent, keys, false) });
        } catch (e) {
          res.push({ status: "rejected", reason: e });
        }
      };
      // نتحقق من جسر CLI مرة واحدة مبكراً؛ إن كان غير متاح سيمنع feedback تشغيله على باقي الكيانات.
      for (const m of cliMods) await runPlanned(m);
      await pool(lightMods, 4, runPlanned);
      for (const m of heavyMods) {
        if (state.stopped || state.cutoff) break;
        if (overBudget(state)) {
          state.yielded = true;
          break;
        }
        await runPlanned(m);
      }
      const failed = res.filter((r) => r.status === "rejected").length;
      // وحدة حصاد تدريجي لم تكتمل (ما زالت هناك لقطات غير مقروءة) → يبقى الكيان في الطابور لجولة قراءة تالية
      const stillPartial = (await db.execute(sql`SELECT 1 FROM results WHERE entity_id = ${ent.id} AND ok = 1 AND data->>'partial' = 'true' AND COALESCE((data->>'round')::int, 1) < ${PARTIAL_MAX_ROUNDS} LIMIT 1`)).rows.length > 0;
      await db.update(entities).set({ status: state.stopped || state.cutoff || state.yielded || stillPartial ? "pending" : failed === mods.length ? "error" : "done" }).where(eq(entities.id, ent.id));
    } catch (e) {
      await db.update(entities).set({ status: state.cutoff ? "pending" : "error" }).where(eq(entities.id, ent.id));
      const c = classifyError(e instanceof Error ? e.message : String(e));
      await addLog(state.id, "error", `خطأ في معالجة ${ent.value}: [${c.code}] ${c.human} — ${c.decision}`);
    } finally {
      state.active--;
      await db.update(investigations).set({ updatedAt: new Date() }).where(eq(investigations.id, state.id));
    }
  }
}

async function computeStats(id: number, dropped?: number) {
  const rows = await db
    .select({ type: entities.type, c: sql<number>`count(*)::int` })
    .from(entities)
    .where(and(eq(entities.investigationId, id), eq(entities.ignored, false)))
    .groupBy(entities.type);
  const stats: Record<string, number> = {};
  for (const r of rows) stats[r.type] = r.c;
  if (dropped !== undefined) stats._dropped = dropped;
  else {
    const cur = await db.select({ stats: investigations.stats }).from(investigations).where(eq(investigations.id, id)).limit(1);
    stats._dropped = cur[0]?.stats?._dropped ?? 0;
  }
  return stats;
}

/**
 * موجة تفرّع جديدة (تكرار ذكي): بعد فراغ الطابور نُجري المطابقة المتقاطعة للهوية فوراً (لا في النهاية فقط)،
 * ثم نعيد إلى الطابور كل حساب صار مؤكّداً/مرشّحاً قوياً لكن وحداته العميقة تُخطّيت سابقاً، ونحوّر معرّفاته الجديدة.
 * هذا ما يعيد «إعادة التشغيل والتفرّع» تلقائياً بدل الاعتماد على التشغيل اليدوي.
 */
async function crossWave(state: RunState, keys: Record<string, string>): Promise<number> {
  const id = state.id;
  const first = await db.select().from(entities).where(and(eq(entities.investigationId, id), eq(entities.depth, 0))).orderBy(asc(entities.id)).limit(1);
  const idm = MODULE_MAP.get("identity_report");
  if (first.length && idm && !state.opts.excludedModules.includes("identity_report")) {
    const ent: CtxEntity = { id: first[0].id, type: first[0].type, value: first[0].value, label: first[0].label, depth: 0, confidence: 100, data: first[0].data };
    await runModuleOnEntity(state, idm, ent, keys, true).catch(() => 0);
    // نتيجة مطابقة واحدة (الأحدث) بدل تكدّسها مع كل موجة
    await db.execute(sql`DELETE FROM results WHERE investigation_id = ${id} AND module = 'identity_report' AND id < (SELECT max(id) FROM results WHERE investigation_id = ${id} AND module = 'identity_report')`);
  }
  if (state.stopped || state.cutoff) return 0;
  // حسابات موثوقة الآن وفيها نتائج «تُخطّيت لعدم التأكيد»
  const rows = await db.execute(sql`
    SELECT e.id, e.type, e.value, e.depth, e.confidence, e.data
      FROM entities e
     WHERE e.investigation_id = ${id} AND e.ignored = false AND e.status = 'done' AND e.depth > 0 AND e.depth < ${state.opts.maxDepth + 1}
       AND (COALESCE((e.data->>'corroborated')::boolean, false) = true OR COALESCE((e.data->>'provisional')::boolean, false) = true)
       AND EXISTS (SELECT 1 FROM results r WHERE r.entity_id = e.id AND r.ok = 1 AND r.data->>'skipped' LIKE '%غير مؤكّد%')`);
  const list = rows.rows as { id: number; type: string; value: string; depth: number; confidence: number; data: Record<string, unknown> | null }[];
  for (const r of list) await db.update(entities).set({ status: "pending" }).where(eq(entities.id, r.id));
  // محورة معرّفات الحسابات التي تأكّدت لاحقاً (لم تُحوَّر عند قبولها لأنها لم تكن مؤكّدة)
  const corr = await db.execute(sql`
    SELECT e.id, e.type, e.value, e.depth, e.confidence FROM entities e
     WHERE e.investigation_id = ${id} AND e.ignored = false AND e.depth > 0 AND e.depth < ${state.opts.maxDepth}
       AND COALESCE((e.data->>'corroborated')::boolean, false) = true AND COALESCE((e.data->>'pivoted')::boolean, false) = false
       AND COALESCE(e.data->>'origin', '') NOT IN ('engage', 'friend', 'search', 'media')`);
  let pivots = 0;
  for (const r of corr.rows as { id: number; type: string; value: string; depth: number; confidence: number }[]) {
    if (!ACCOUNT_TYPES.has(r.type)) continue;
    if (await pivotHandle(state, { id: r.id, type: r.type, value: r.value, depth: r.depth }, Math.max(r.confidence, 72)).catch(() => false)) pivots++;
    await db.update(entities).set({ data: sql`${entities.data} || '{"pivoted":true}'::jsonb` }).where(eq(entities.id, r.id));
  }
  if (list.length || pivots)
    await addLog(id, "info", `🔁 موجة تفرّع: ${list.length} حساب تأكّد/ترشّح حديثاً أُعيد لتشغيل الوحدات العميقة${pivots ? `، و${pivots} معرّف جديد للمحورة` : ""}${list.length ? ` (${list.slice(0, 6).map((x) => `${x.type}:${x.value}`).join("، ")})` : ""}`);
  return list.length + pivots;
}

async function finalize(state: RunState) {
  const id = state.id;
  if (state.stopped) {
    await db
      .update(investigations)
      .set({ status: "stopped", updatedAt: new Date(), finishedAt: new Date(), stats: await computeStats(id, state.dropped), expiresAt: await expiryFor(id) })
      .where(eq(investigations.id, id));
    await addLog(id, "warn", "⏹ أُوقف التحقيق نهائياً");
    await pushTimeline(id, "stopped", "إيقاف نهائي");
    return;
  }
  const keys = await getKeys();
  // تمريرة الإنقاذ لو لم يُكتشف شيء سوى الهدف
  if (state.opts.rescuePass && state.total <= state.seedValues.length) {
    await addLog(id, "info", "🛟 تمريرة الإنقاذ: لم تُكتشف كيانات حية — فحص الأرشيف والبحث الموسّع");
    const seeds = await db.select().from(entities).where(and(eq(entities.investigationId, id), eq(entities.depth, 0)));
    for (const s of seeds) {
      const ent: CtxEntity = { id: s.id, type: s.type, value: s.value, label: s.label, depth: 0, confidence: s.confidence, data: s.data };
      for (const mid of ["wayback", "x_archive", "web_search"]) {
        const m = MODULE_MAP.get(mid);
        if (!m || !m.accepts.includes(s.type) || state.opts.excludedModules.includes(mid) || state.stopped) continue;
        await runModuleOnEntity(state, m, ent, keys, false).catch(() => 0);
      }
    }
  }
  // وحدات التحليل ومطابقة الهوية الجنائية في النهاية
  const first = await db.select().from(entities).where(and(eq(entities.investigationId, id), eq(entities.depth, 0))).orderBy(asc(entities.id)).limit(1);
  if (first.length && !state.stopped) {
    for (const m of MODULES.filter((x) => x.post && !state.opts.excludedModules.includes(x.id))) {
      const ent: CtxEntity = { id: first[0].id, type: first[0].type, value: first[0].value, label: first[0].label, depth: 0, confidence: 100, data: first[0].data };
      await runModuleOnEntity(state, m, ent, keys, true).catch(() => 0);
      // نسخة واحدة (الأحدث) من كل وحدة تحليل نهائية — لا تكدّس مع موجات التفرّع/الإعادة
      await db.execute(sql`DELETE FROM results WHERE investigation_id = ${id} AND module = ${m.id} AND id < (SELECT max(id) FROM results WHERE investigation_id = ${id} AND module = ${m.id})`);
    }
  }
  // P-23: شبكة أمان الإغلاق — لا يُعلَّم التحقيق «مكتملاً» ما دام هناك كيان في‑النطاق لم يُعالج
  // (يحدث عند إقراط متأخر من مرور الإنقاذ/وحدات التحليل أو عند خفض العمق أثناء التشغيل)
  await db.execute(sql`
    UPDATE entities SET status = 'leaf'
    WHERE investigation_id = ${id} AND status = 'pending' AND ignored = false AND depth > ${state.opts.maxDepth}
      AND COALESCE(data->>'specialize', 'false') <> 'true'`);
  for (;;) {
    // إيقاف أثناء التقارير الختامية: يُسجَّل «متوقف» بدل بقاء الحالة running ثم إعادة التشغيل تلقائياً
    if (state.stopped) return finalize(state);
    if (state.yielded) return;
    const left = await db.execute(sql`
      SELECT count(*)::int AS c FROM entities
      WHERE investigation_id = ${id} AND status = 'pending' AND ignored = false
        AND (depth <= ${state.opts.maxDepth}
             OR (depth = ${state.opts.maxDepth} + 1 AND COALESCE(data->>'specialize', 'false') = 'true'))`);
    const leftCount = Number((left.rows[0] as { c?: number }).c ?? 0);
    if (!leftCount) break;
    await addLog(id, "info", `🔁 ${leftCount} كيان في‑النطاق بقي معلّقاً — جولة سحب أخيرة قبل الإغلاق`);
    await Promise.all(Array.from({ length: state.opts.concurrency }, () => worker(state, keys)));
  }
  const stats = await computeStats(id, state.dropped);
  const pending = await db
    .select({ c: sql<number>`count(*)::int` })
    .from(entities)
    .where(and(eq(entities.investigationId, id), eq(entities.status, "pending"), eq(entities.ignored, false)));
  const now = new Date();
  if (state.suggestionsDropped) stats._suggestions = state.suggestionsDropped;
  await db
    .update(investigations)
    .set({ status: "done", updatedAt: now, finishedAt: now, stats, expiresAt: await expiryFor(id, now) })
    .where(eq(investigations.id, id));
  const total = Object.entries(stats)
    .filter(([k]) => !k.startsWith("_"))
    .reduce((a, [, v]) => a + v, 0);
  await addLog(
    id,
    "success",
    `✅ اكتمل التحقيق — ${total} كيان، أُسقط ${state.dropped} مرشّحاً دون عتبة الصلة${state.suggestionsDropped ? ` (منها ${state.suggestionsDropped} اقتراح منصة)` : ""}${pending[0]?.c ? `، ${pending[0].c} بانتظار المعالجة` : ""}`,
  );
  await pushTimeline(id, "done", `${total} كيان`);
  // حفظ وسائط التحقيق مبكراً (قبل انتهاء صلاحية روابط CDN الموقّعة) — التقرير والـ ZIP يقرآن منها لاحقاً فوراً
  try {
    const { warmReportMedia } = await import("./report-full");
    const w = await warmReportMedia(id, 25_000);
    if (w.total) await addLog(id, "info", `🗂 حُفظت وسائط التقرير/التصدير: ${w.cached + w.fetched}/${w.total}${w.pending ? ` (يُستكمل ${w.pending} عند فتح التقرير)` : ""}`);
  } catch {
    /* غير حرج — نقطة الوسائط تجلب عند الطلب */
  }
}

export async function startRun(id: number): Promise<boolean> {
  if (RUNS.has(id)) {
    const s = RUNS.get(id) as RunState;
    s.paused = false;
    return true;
  }
  const rows = await db.select().from(investigations).where(eq(investigations.id, id)).limit(1);
  if (!rows.length) return false;
  const inv = rows[0];
  // عقد التشغيل: نسخة واحدة فقط تعالج التحقيق (الطابور نفسه آمن بـ SKIP LOCKED، لكن الإنهاء يجب أن يحدث مرة)
  const runnerId = randomUUID();
  if (!(await acquireLease(id, runnerId))) return false;
  const continuing = inv.status === "running";
  await loadPacksState().catch(() => {});
  const opts = resolveOptions(inv.options as Partial<InvOptions>);
  if (SERVERLESS) opts.moduleTimeoutSec = Math.min(opts.moduleTimeoutSec, MAX_MODULE_SEC);
  await db.update(entities).set({ status: "pending" }).where(and(eq(entities.investigationId, id), eq(entities.status, "running")));
  // P-25: استرداد كيانات المنصة المقطوعة عند حد العمق (leaf) في هذه التحقيقات → قفزة متخصصة
  await db
    .update(entities)
    .set({ status: "pending", data: sql`${entities.data} || '{"specialize":true}'::jsonb` })
    .where(and(eq(entities.investigationId, id), eq(entities.status, "leaf"), inArray(entities.type, SPECIALIST_TYPE_ARR), sql`${entities.depth} = ${opts.maxDepth + 1}`));

  const [{ counts, total }, { anchor, handles, seedValues }] = await Promise.all([loadCounters(id), buildInitialAnchor(id)]);
  const prevDropped = Number(inv.stats?._dropped ?? 0);
  const state: RunState = {
    id,
    paused: false,
    stopped: false,
    active: 0,
    controller: new AbortController(),
    counts,
    total,
    dropped: prevDropped,
    handles,
    seedValues,
    anchor,
    opts,
    done: Promise.resolve(),
    startedAt: Date.now(),
    runnerId,
  };
  state.blocked = new Set(Array.isArray(inv.blockedKeys) ? (inv.blockedKeys as string[]) : []);
  RUNS.set(id, state);
  state.heartbeat = setInterval(() => void beat(state), 15_000);
  if (SERVERLESS && Number.isFinite(HARD_CUTOFF_MS)) {
    state.hardTimer = setTimeout(() => {
      state.cutoff = true;
      state.yielded = true;
      state.controller.abort();
    }, HARD_CUTOFF_MS);
  }
  await db.update(investigations).set({ status: "running", finishedAt: null, expiresAt: null, updatedAt: new Date() }).where(eq(investigations.id, id));
  if (!continuing) await pushTimeline(id, "started", `عمق ${opts.maxDepth} · تركيز ${opts.scope.focus} · حد ${opts.maxEntities}`);
  state.done = (async () => {
    try {
      const keys = await getKeys(true);
      if (continuing) await addLog(id, "info", `⏭ استكمال التشغيل (دفعة جديدة${SERVERLESS ? " — بيئة serverless" : ""})`);
      else
        await addLog(
          id,
          "success",
          `🚀 بدء التحقيق: ${inv.seedType} "${inv.seed}" | العمق ${opts.maxDepth} | الحد ${opts.maxEntities} | التوازي ${opts.concurrency} | التركيز ${opts.scope.focus} (≥${opts.scope.minRelevance})`,
        );
      await Promise.all(Array.from({ length: opts.concurrency }, () => worker(state, keys)));
      // موجات التفرّع: مطابقة متقاطعة ← إعادة الحسابات المؤكّدة حديثاً ← معالجة (حتى 3 موجات لكل دفعة)
      for (let wave = 0; wave < 3 && !state.lost && !state.yielded && !state.stopped; wave++) {
        const re = await crossWave(state, keys).catch(() => 0);
        if (!re || state.yielded || state.stopped) break;
        await Promise.all(Array.from({ length: opts.concurrency }, () => worker(state, keys)));
      }
      if (state.lost) return;
      if (state.yielded && !state.stopped) {
        await addLog(id, "info", `⏸⏭ انتهت ميزانية هذا الاستدعاء (${Math.round(RUN_BUDGET_MS / 1000)}ث${state.cutoff ? " + قطع الطلبات المعلّقة" : ""}) — يُستكمل تلقائياً بدفعة جديدة`);
        return;
      }
      await finalize(state);
    } catch (e) {
      const c = classifyError(e instanceof Error ? e.message : String(e));
      await addLog(id, "error", `فشل المشغّل: [${c.code}] ${c.human}`);
      await db.update(investigations).set({ status: "error", updatedAt: new Date(), finishedAt: new Date(), expiresAt: await expiryFor(id) }).where(eq(investigations.id, id));
      await pushTimeline(id, "error", c.human);
    } finally {
      if (state.hardTimer) clearTimeout(state.hardTimer);
      RUNS.delete(id);
      await releaseLease(state);
      // استكمال ذاتي بعد تحرير العقد (حتى لا يعتمد الإكمال على بقاء صفحة التحقيق مفتوحة)
      if (state.yielded && !state.stopped && !state.lost && SERVERLESS) {
        const okc = await selfContinue(id);
        if (!okc) await addLog(id, "warn", "تعذّر الاستكمال الذاتي — سيُستكمل عند فتح صفحة التحقيق أو مهمة الاسترداد");
      }
    }
  })();
  keepAlive(state.done);
  return true;
}

/**
 * استكمال تحقيق حيّ لا يعمل حالياً في أي نسخة (انتهت ميزانية الاستدعاء السابق أو أُعيد تشغيل الخادم).
 * يُستدعى من الاستطلاع (GET) — العقد يضمن نسخة واحدة.
 */
export async function kickIfStale(id: number): Promise<boolean> {
  if (RUNS.has(id)) return false;
  const r = await db.execute(sql`
    SELECT status, options FROM investigations
    WHERE id = ${id} AND status IN ('running','queued') AND (lease_until IS NULL OR lease_until < now())`);
  const row = r.rows[0] as { status?: string; options?: Partial<InvOptions> } | undefined;
  if (!row || !resolveOptions(row.options ?? {}).autoRun) return false;
  return startRun(id);
}

/* ----------------------------- واجهة التحكم ----------------------------- */

export async function createInvestigation(seeds: string[], forcedType: string, options: Partial<InvOptions>, owner = "operator") {
  const opts = resolveOptions({ ...options, forcedType });
  const typed = seeds.map((s) => {
    const t = forcedType && forcedType !== "auto" ? forcedType : detectType(s);
    const n = normalizeEntity(
      t,
      s.replace(/^(?:x|twitter|tiktok|github|instagram|telegram|facebook|youtube|bluesky|bsky|mastodon|steam|username|email|phone|domain|ip|name|crypto)\s*:\s*/i, ""),
    );
    return n;
  });
  const first = typed[0];
  const seedLabel = typed.length > 1 ? typed.map((t) => t.value).join(" · ").slice(0, 200) : first.value;
  const [inv] = await db
    .insert(investigations)
    .values({
      seed: seedLabel,
      seedType: first.type,
      status: opts.autoRun ? "queued" : "paused",
      options: opts as unknown as Record<string, unknown>,
      // P-09: لقطة إعدادات مُثبّتة للقراءة فقط + بصمتها
      configSnapshot: { options: opts, fingerprint: fingerprint(opts), modules: MODULES.filter((m) => !opts.excludedModules.includes(m.id)).map((m) => m.id), createdBy: owner, at: new Date().toISOString(), seeds: typed.map((t) => ({ type: t.type, value: t.value })) } as unknown as Record<string, unknown>,
      owner,
      // الافتراضي «محفوظ» 30 يوماً (يبدأ العدّ بعد الاكتمال) — لا تُفقد النتائج بعد 24 ساعة
      retention: "saved",
      keep: true,
      timeline: [{ at: new Date().toISOString(), event: "created", detail: `${typed.length} هدف · بواسطة ${owner}` }],
    })
    .returning({ id: investigations.id });
  const seen = new Set<string>();
  for (const t of typed) {
    if (seen.has(t.key)) continue;
    seen.add(t.key);
    await db.insert(entities).values({
      investigationId: inv.id,
      type: t.type,
      value: t.value,
      key: t.key,
      depth: 0,
      status: "pending",
      sourceModule: "seed",
      confidence: 100,
      data: { corroborated: true, relevance: 100, relevance_band: "high", relevance_reason: "هدف التحقيق نفسه", origin: "self" },
    });
  }
  await addLog(inv.id, "info", `تم إنشاء التحقيق (${typed.length} هدف)${opts.autoRun ? "" : " — الوضع اليدوي"}`);
  if (opts.autoRun) await startRun(inv.id);
  return inv.id;
}

export async function controlRun(id: number, action: "pause" | "resume" | "stop" | "rerun") {
  const s = RUNS.get(id);
  if (action === "pause") {
    // تُكتب الحالة في القاعدة دائماً: المشغّل قد يكون في نسخة أخرى ويلتقطها مع النبض
    if (s) s.paused = true;
    await db.update(investigations).set({ status: "paused", updatedAt: new Date() }).where(and(eq(investigations.id, id), inArray(investigations.status, ["running", "queued"])));
    await addLog(id, "warn", "⏸ إيقاف مؤقت");
    await pushTimeline(id, "paused");
    return;
  }
  if (action === "resume") {
    if (s) {
      s.paused = false;
      await db.update(investigations).set({ status: "running", updatedAt: new Date() }).where(eq(investigations.id, id));
      await addLog(id, "info", "▶ استئناف");
      await pushTimeline(id, "resumed");
    } else {
      await pushTimeline(id, "resumed");
      await addLog(id, "info", "▶ استئناف التحقيق");
      // إن كان المشغّل حيّاً في نسخة أخرى يكفي تغيير الحالة — يلتقطها مع النبض
      await db.update(investigations).set({ status: "running", updatedAt: new Date() }).where(and(eq(investigations.id, id), eq(investigations.status, "paused")));
      await startRun(id);
    }
    return;
  }
  if (action === "stop") {
    if (s) {
      s.stopped = true;
      s.paused = false;
      s.controller.abort();
      await s.done.catch(() => {});
    } else {
      await db.update(investigations).set({ status: "stopped", updatedAt: new Date(), finishedAt: new Date(), expiresAt: await expiryFor(id) }).where(eq(investigations.id, id));
      await pushTimeline(id, "stopped", "إيقاف نهائي");
    }
    return;
  }
  if (action === "rerun") {
    if (s) {
      s.stopped = true;
      s.controller.abort();
      await s.done.catch(() => {});
    }
    // سحب العقد من أي نسخة أخرى — تتوقف صامتة عند نبضها التالي
    await db.update(investigations).set({ runnerId: null, leaseUntil: null }).where(eq(investigations.id, id));
    await db.delete(results).where(eq(results.investigationId, id));
    await db.delete(edges).where(eq(edges.investigationId, id));
    await db.delete(logs).where(eq(logs.investigationId, id));
    await db.delete(entities).where(and(eq(entities.investigationId, id), sql`${entities.depth} > 0`));
    await db.update(entities).set({ status: "pending" }).where(eq(entities.investigationId, id));
    await db.update(investigations).set({ stats: {}, status: "queued", finishedAt: null, expiresAt: null }).where(eq(investigations.id, id));
    await pushTimeline(id, "rerun", "مسح النتائج وإعادة من الهدف");
    await startRun(id);
  }
}

export async function setOptions(id: number, patch: Partial<InvOptions>) {
  const rows = await db.select({ options: investigations.options }).from(investigations).where(eq(investigations.id, id)).limit(1);
  if (!rows.length) return;
  const merged = { ...(rows[0].options as object), ...patch };
  await db.update(investigations).set({ options: merged }).where(eq(investigations.id, id));
  const s = RUNS.get(id);
  if (s) s.opts = resolveOptions(merged as Partial<InvOptions>);
  await pushTimeline(id, "options", Object.keys(patch).join("، "));
  await addLog(id, "info", `⚙ تعديل الإعدادات أثناء التحقيق: ${Object.keys(patch).join("، ")} (اللقطة الأصلية محفوظة)`);
}

export async function addManualEntities(id: number, items: { type?: string; value: string }[]) {
  const rows = await db.select().from(investigations).where(eq(investigations.id, id)).limit(1);
  if (!rows.length) throw new Error("التحقيق غير موجود");
  const added: number[] = [];
  const live = RUNS.get(id);
  for (const it of items) {
    const v = String(it.value ?? "").trim();
    if (!v) continue;
    const t = it.type && it.type !== "auto" ? it.type : detectType(v);
    const n = normalizeEntity(t, v);
    const processable = MODULES.some((m) => !m.post && m.accepts.includes(n.type));
    const ins = await db
      .insert(entities)
      .values({
        investigationId: id,
        type: n.type,
        value: n.value,
        key: n.key,
        depth: 0,
        status: processable ? "pending" : "done",
        sourceModule: "manual",
        confidence: 100,
        data: { corroborated: true, relevance: 100, relevance_band: "high", relevance_reason: "أُضيف يدوياً من المحقق", origin: "self" },
      })
      .onConflictDoNothing()
      .returning({ id: entities.id });
    if (ins.length) {
      added.push(ins[0].id);
      if (live) {
        live.total++;
        absorbIntoAnchor(live.anchor, n.type, n.value);
      }
      await addLog(id, "info", `➕ أُضيف يدوياً: ${n.type} ${n.value}`);
    }
  }
  const cur = rows[0];
  if (added.length && resolveOptions(cur.options as Partial<InvOptions>).autoRun && !RUNS.has(id)) await startRun(id);
  return added;
}

export async function runManual(id: number, ids: number[], moduleIds: string[]) {
  await loadPacksState().catch(() => {});
  for (const mid of moduleIds) {
    if (findPack(mid) && !isPackActiveSync(mid)) {
      await installPack(mid).catch(() => {});
    }
  }
  const invRows = await db.select().from(investigations).where(eq(investigations.id, id)).limit(1);
  if (!invRows.length) throw new Error("التحقيق غير موجود");
  const opts = resolveOptions(invRows[0].options as Partial<InvOptions>);
  const ents = await db.select().from(entities).where(and(eq(entities.investigationId, id), inArray(entities.id, ids)));
  const existing = RUNS.get(id);
  let state = existing;
  let temp = false;
  if (!state) {
    const [{ counts, total }, { anchor, handles, seedValues }] = await Promise.all([loadCounters(id), buildInitialAnchor(id)]);
    state = {
      id,
      paused: false,
      stopped: false,
      active: 0,
      controller: new AbortController(),
      counts,
      total,
      dropped: 0,
      handles,
      seedValues,
      anchor,
      opts,
      done: Promise.resolve(),
      runnerId: `manual-${randomUUID()}`,
      blocked: new Set(Array.isArray(invRows[0].blockedKeys) ? (invRows[0].blockedKeys as string[]) : []),
    };
    temp = true;
  }
  const keys = await getKeys(true);
  const before = state.total;
  await addLog(id, "info", `🖐 تشغيل يدوي: ${moduleIds.join("، ")} على ${ents.length} عنصر [تركيز ${opts.scope.focus}≥${opts.scope.minRelevance}]`);
  const plan: { m: ModuleDef; e: CtxEntity }[] = [];
  for (const e of ents) {
    for (const mid of moduleIds) {
      const m = MODULE_MAP.get(mid);
      if (m && !m.post && m.accepts.includes(e.type)) {
        plan.push({
          m,
          e: { id: e.id, type: e.type, value: e.value, label: e.label, depth: e.depth, confidence: e.confidence, sourceModule: e.sourceModule, data: { ...e.data, manual_run: true } },
        });
      }
    }
  }
  let ran = 0;
  const queue = [...plan];
  await Promise.all(
    Array.from({ length: Math.min(opts.concurrency, Math.max(1, queue.length)) }, async () => {
      for (;;) {
        const t = queue.shift();
        if (!t) return;
        await db.update(entities).set({ status: "running" }).where(eq(entities.id, t.e.id));
        await runModuleOnEntity(state as RunState, t.m, t.e, keys, true).catch(() => 0);
        ran++;
        await db.update(entities).set({ status: "done" }).where(eq(entities.id, t.e.id));
      }
    }),
  );
  const found = state.total - before;
  if (temp) {
    const stats = await computeStats(id);
    await db.update(investigations).set({ stats, updatedAt: new Date() }).where(eq(investigations.id, id));
  }
  return { ran, found };
}

export async function deleteInvestigation(id: number) {
  const s = RUNS.get(id);
  if (s) {
    s.stopped = true;
    s.controller.abort();
    await s.done.catch(() => {});
  }
  // الجداول المرتبطة بـFK تُحذف تلقائياً (cascade)؛ وطابور الموافقات بلا FK — يُنظَّف صراحةً كي لا يبقى معلّقاً
  await db.execute(sql`DELETE FROM approvals WHERE investigation_id = ${id}`).catch(() => {});
  await db.delete(investigations).where(eq(investigations.id, id));
}

let lastRecovery = 0;
export async function ensureRecovery() {
  if (SERVERLESS) {
    // في serverless لا «إقلاع خادم» — نستكمل التحقيقات المتروكة كل 30ث على الأكثر لكل نسخة
    if (Date.now() - lastRecovery < 30_000) return;
    lastRecovery = Date.now();
    const stale = await db.execute(sql`
      SELECT id FROM investigations WHERE status IN ('running','queued') AND (lease_until IS NULL OR lease_until < now()) ORDER BY id DESC LIMIT 5`);
    for (const r of stale.rows as { id: number }[]) await kickIfStale(Number(r.id)).catch(() => false);
    return;
  }
  if (g.__nexusRecovered) return;
  g.__nexusRecovered = true;
  try {
    const stale = await db
      .select({ id: investigations.id, options: investigations.options })
      .from(investigations)
      .where(inArray(investigations.status, ["running", "queued", "paused"]));
    for (const s of stale) {
      if (RUNS.has(s.id)) continue;
      const o = resolveOptions(s.options as Partial<InvOptions>);
      if (o.autoRun) {
        await addLog(s.id, "warn", "♻ استُؤنف التحقيق تلقائياً بعد إعادة تشغيل الخادم");
        void startRun(s.id);
      } else {
        await db.update(investigations).set({ status: "paused" }).where(eq(investigations.id, s.id));
      }
    }
  } catch {
    g.__nexusRecovered = false;
  }
}

/** معاينة التنظيف دون تنفيذ (P-04: بوابة موافقة تعرض الأثر أولاً) */
export async function maintenancePreview() {
  const now = new Date();
  const expired = await db
    .select({ id: investigations.id, seed: investigations.seed, retention: investigations.retention, expiresAt: investigations.expiresAt })
    .from(investigations)
    .where(and(eq(investigations.retention, "temporary"), lt(investigations.expiresAt, now), inArray(investigations.status, ["done", "stopped", "error"])));
  const expiredSaved = await db
    .select({ id: investigations.id, seed: investigations.seed })
    .from(investigations)
    .where(and(eq(investigations.retention, "saved"), lt(investigations.expiresAt, now), inArray(investigations.status, ["done", "stopped", "error"])));
  const trim = await db.execute(sql`
    SELECT count(*)::int AS c FROM (
      SELECT l.id, row_number() OVER (PARTITION BY l.investigation_id ORDER BY l.id DESC) rn
      FROM logs l JOIN investigations i ON i.id = l.investigation_id
      WHERE i.retention = 'temporary'
    ) t WHERE rn > 400`);
  return { expired, expiredSaved, logsToTrim: Number((trim.rows[0] as { c?: number })?.c ?? 0) };
}

/**
 * P-05/P-15: التنظيف يحذف المؤقت المنتهي فقط؛ «المحفوظ» المنتهي يُخفَّض إلى مؤقت بمهلة 24س (لا حذف صامت)،
 * والأرشيفي لا يُمس. تقليم السجلات للتحقيقات المؤقتة فقط — المحفوظ/الأرشيفي يبقى سجله كاملاً.
 */
export async function maintenance() {
  const now = new Date();
  const { expired, expiredSaved } = await maintenancePreview();
  // ضمان الإغلاق: تحقيقات «منتهية» لم يُضبط لها expiresAt (بيانات قديمة/سباقات) — نُسند لها المهلة من finishedAt
  await db.execute(sql`
    UPDATE investigations SET expires_at = COALESCE(finished_at, updated_at, created_at) + interval '1 day'
    WHERE expires_at IS NULL AND retention = 'temporary' AND status IN ('done','stopped','error')`);
  await db.execute(sql`
    UPDATE investigations SET expires_at = COALESCE(finished_at, updated_at, created_at) + interval '30 days'
    WHERE expires_at IS NULL AND retention = 'saved' AND status IN ('done','stopped','error')`);
  // تحقيقات عالقة يومين بلا أي نشاط: تُغلق بمهلة سياستها. 48س لا 6س كي تمر عليها محاولة استكمال يومية (cron) قبل الإغلاق
  const stuck = await db.execute(sql`
    UPDATE investigations SET status = 'error', finished_at = now(), updated_at = now(),
      expires_at = CASE retention WHEN 'archive' THEN NULL WHEN 'saved' THEN now() + interval '30 days' ELSE now() + interval '1 day' END
    WHERE status IN ('queued','running') AND COALESCE(lease_until, updated_at, created_at) < now() - interval '48 hours'
    RETURNING id`);
  const stuckIds = (stuck.rows as { id: number }[]).map((r) => Number(r.id));
  const { expired: expired2, expiredSaved: saved2 } = await maintenancePreview();
  const uniqBy = <T extends { id: number }>(a: T[]) => Array.from(new Map(a.map((x) => [x.id, x])).values());
  const toDelete = uniqBy([...expired, ...expired2]);
  const toDemote = uniqBy([...expiredSaved, ...saved2]).filter((x) => !toDelete.some((d) => d.id === x.id));
  for (const e of toDelete) await deleteInvestigation(e.id);
  for (const s0 of toDemote) {
    await db.update(investigations).set({ retention: "temporary", keep: false, expiresAt: new Date(now.getTime() + 24 * 3600_000) }).where(eq(investigations.id, s0.id));
    await pushTimeline(s0.id, "retention", "انتهت مهلة الحفظ (30 يوماً) — خُفّض إلى مؤقت 24س");
  }
  if (stuckIds.length) await addLog(0, "warn", `♻ أُغلقت ${stuckIds.length} تحقيقاً عالقاً (بلا نشاط 48س)`).catch(() => {});
  // كنس التعليق على مستوى كل التحقيقات: نتائج/حواف بلا كيانات تُحذف، وأيتام بلا أي ارتباط تُنظّف
  let swept = { staleResults: 0, staleEdges: 0, orphans: 0, investigations: 0 };
  try {
    const invIds = await db.select({ id: investigations.id }).from(investigations);
    const { sweepDangling } = await import("./actions");
    for (const r of invIds) {
      const x = await sweepDangling(r.id, "system (cron)");
      swept.staleResults += x.staleResults;
      swept.staleEdges += x.staleEdges;
      swept.orphans += x.orphans;
      if (x.staleResults + x.staleEdges + x.orphans > 0) swept.investigations++;
    }
  } catch { /* كنس أفضل-جهد */ }
  const old = await db.execute(sql`
    DELETE FROM logs WHERE id IN (
      SELECT id FROM (
        SELECT l.id, row_number() OVER (PARTITION BY l.investigation_id ORDER BY l.id DESC) rn
        FROM logs l JOIN investigations i ON i.id = l.investigation_id
        WHERE i.retention = 'temporary'
      ) t WHERE rn > 400
    )`);
  return { investigations: toDelete.length, demoted: toDemote.length, logs: old.rowCount ?? 0, stuck: stuckIds.length, swept, deleted: toDelete.map((e) => ({ id: e.id, seed: e.seed })) };
}

/** P-15: تغيير سياسة الاحتفاظ (الأرشيفي يمر عبر بوابة الموافقة في الواجهة البرمجية) */
export async function setRetention(id: number, retention: Retention, by = "operator") {
  const now = new Date();
  const rows = await db.select({ status: investigations.status }).from(investigations).where(eq(investigations.id, id)).limit(1);
  if (!rows.length) throw new Error("التحقيق غير موجود");
  const finished = ["done", "stopped", "error"].includes(rows[0].status);
  await db
    .update(investigations)
    .set({ retention, keep: retention !== "temporary", expiresAt: finished || retention !== "temporary" ? retentionExpiry(retention, now) : null })
    .where(eq(investigations.id, id));
  await pushTimeline(id, "retention", `${RETENTION[retention].label} — بواسطة ${by}`);
  await addLog(id, "info", `${RETENTION[retention].icon} سياسة الاحتفاظ: ${RETENTION[retention].label}`);
}

/** P-21: تعليم العقد اليتيمة بسياقها بعد حذف فرع (من/متى/أي حذف) */
export async function markOrphans(id: number, cause: string, by: string, removedIds: number[]) {
  const r = await db.execute(sql`
    SELECT e.id FROM entities e
    WHERE e.investigation_id = ${id} AND e.depth > 0
      AND NOT EXISTS (SELECT 1 FROM edges x WHERE x.investigation_id = ${id} AND x.target = e.id)`);
  const ids = (r.rows as { id: number }[]).map((x) => Number(x.id));
  if (!ids.length) return 0;
  const ctx = { orphan: { at: new Date().toISOString(), by, cause, removed_parents: removedIds.slice(0, 20) } };
  await db
    .update(entities)
    .set({ data: sql`${entities.data} || ${JSON.stringify(ctx)}::jsonb` })
    .where(and(eq(entities.investigationId, id), inArray(entities.id, ids), sql`NOT (${entities.data} ? 'orphan')`));
  return ids.length;
}

export async function listEntitiesDesc(id: number) {
  return db.select().from(entities).where(eq(entities.investigationId, id)).orderBy(desc(entities.confidence), asc(entities.id));
}

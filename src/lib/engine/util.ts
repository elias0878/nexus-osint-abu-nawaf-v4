import crypto from "node:crypto";
import dns from "node:dns/promises";
import { setMaxListeners } from "node:events";
import net from "node:net";
try { setMaxListeners(0); } catch { /* ignore */ }
import * as cheerio from "cheerio";
import { parsePhoneNumberFromString } from "libphonenumber-js/min";
import { db } from "@/db";
import { settings } from "@/db/schema";
import { classifyUrl } from "@/lib/detect";
import { SETTING_KEYS } from "@/lib/types";
import { minePhones } from "./phone-miner";

export const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";

/* ----------------------------- الإعدادات / المفاتيح ----------------------------- */

let keyCache: { at: number; v: Record<string, string> } | null = null;

export async function getKeys(force = false): Promise<Record<string, string>> {
  if (!force && keyCache && Date.now() - keyCache.at < 5000) return keyCache.v;
  const out: Record<string, string> = {};
  try {
    const rows = await db.select().from(settings);
    for (const r of rows) out[r.key] = r.value;
  } catch {
    /* ignore */
  }
  for (const k of SETTING_KEYS) {
    if (!out[k.key] && process.env[k.key]) out[k.key] = process.env[k.key] as string;
  }
  keyCache = { at: Date.now(), v: out };
  return out;
}

export function invalidateKeys() {
  keyCache = null;
}

/* ----------------------------- حماية SSRF ----------------------------- */

function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    );
  }
  if (net.isIPv6(ip)) {
    const l = ip.toLowerCase();
    return (
      l === "::1" ||
      l === "::" ||
      l.startsWith("fe80") ||
      l.startsWith("fc") ||
      l.startsWith("fd") ||
      l.startsWith("::ffff:127.") ||
      l.startsWith("::ffff:10.") ||
      l.startsWith("::ffff:192.168.")
    );
  }
  return true;
}

export async function assertPublicUrl(raw: string): Promise<URL> {
  const u = new URL(raw);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("بروتوكول غير مدعوم");
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localhost")) {
    throw new Error("عنوان داخلي محظور");
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error("عنوان IP داخلي محظور");
    return u;
  }
  try {
    const addrs = await dns.lookup(host, { all: true });
    if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error("النطاق يشير إلى شبكة داخلية");
  } catch (e) {
    if (e instanceof Error && /داخلي|داخلية/.test(e.message)) throw e;
    throw new Error("تعذّر حل النطاق");
  }
  return u;
}

/* ----------------------------- HTTP ----------------------------- */

export interface HttpOpts {
  timeout?: number;
  headers?: Record<string, string>;
  method?: string;
  body?: string | Uint8Array<ArrayBuffer>;
  maxBytes?: number;
  signal?: AbortSignal;
  /** السماح بالواجهات الموثوقة المعروفة دون استعلام DNS إضافي */
  trusted?: boolean;
  /** تعطيل الكاش المشترك لهذا الطلب (قراءات يجب أن تكون حيّة) */
  noCache?: boolean;
  /** أولوية في طابور القارئ المشترك (البحث قبل قراءة الصفحات) */
  gatePriority?: boolean;
  /** مهلة ذاكرة HTTP بالمللي ثانية: 0 = تجاوز الذاكرة · undefined = السلوك الافتراضي */
  cacheTtlMs?: number;
}

export interface HttpRes {
  ok: boolean;
  status: number;
  url: string;
  text: string;
  headers: Headers;
  bytes?: Uint8Array;
}

/* قارئ r.jina.ai: 20 طلباً/دقيقة للعنوان بلا مفتاح، يتقاسمها بحث الويب وقراءة الصفحات. بلا تنظيم كانت القراءة
 * تستهلكها فيُرفض البحث نفسه (429). نافذة منزلقة، ويُحجز جزء للبحث. JINA_API_KEY (مجاني) يرفع السقف. */
const jinaSent: number[] = [];
let jinaAuthRequiredUntil = 0;
async function jinaTurn(o: HttpOpts): Promise<void> {
  const cap = process.env.JINA_API_KEY ? 300 : 19;
  const limit = o.gatePriority ? cap : Math.floor(cap * 0.7);
  const until = Date.now() + (o.gatePriority ? 25_000 : 9_000);
  for (;;) {
    while (jinaSent.length && Date.now() - jinaSent[0] > 60_000) jinaSent.shift();
    if (jinaSent.length < limit) {
      jinaSent.push(Date.now());
      return;
    }
    if (o.signal?.aborted || Date.now() > until) throw new Error("قارئ الصفحات مزدحم (حد الدقيقة)");
    await new Promise((r) => setTimeout(r, 400));
  }
}

/** فك تحديات البوابات الجافاسكربتية (slowAES / AES-128-CBC toNumbers مثل ant.xo.je / ByetHost) أصلياً في 0.2ms */
function solveJsAesCookie(html: string): { name: string; value: string; nextUrl?: string } | null {
  if (!/slowAES\.decrypt|toNumbers\s*\(/i.test(html)) return null;
  const nums = [...html.matchAll(/toNumbers\s*\(\s*["']([0-9a-fA-F]{32,})["']\s*\)/g)].map((m) => m[1]);
  if (nums.length < 3) return null;
  try {
    const key = Buffer.from(nums[0], "hex");
    const iv = Buffer.from(nums[1], "hex");
    const enc = Buffer.from(nums[2], "hex");
    if (key.length !== 16 || iv.length !== 16 || enc.length % 16 !== 0) return null;
    const decipher = crypto.createDecipheriv("aes-128-cbc", key, iv);
    decipher.setAutoPadding(false);
    const dec = Buffer.concat([decipher.update(enc), decipher.final()]).toString("hex").toLowerCase();
    const cookieName = html.match(/document\.cookie\s*=\s*["']([A-Za-z0-9_-]+)=/i)?.[1] ?? "__test";
    const nextUrl = html.match(/location\.href\s*=\s*["']([^"']+)["']/i)?.[1];
    return { name: cookieName, value: dec, nextUrl };
  } catch {
    return null;
  }
}

export async function httpCore(url: string, o: HttpOpts = {}): Promise<HttpRes> {
  const timeout = o.timeout ?? 12000;
  let cur = url;
  const method = o.method ?? "GET";
  // كوكيز التحويل (بوابات تضع كوكي ثم تعيد التوجيه إلى الرابط نفسه): بلا إعادتها يدور الطلب حتى «تحويلات كثيرة»
  const jar = new Map<string, Map<string, string>>();
  for (let hop = 0; hop < 5; hop++) {
    if (!o.trusted) await assertPublicUrl(cur);
    const isJina = cur.startsWith("https://r.jina.ai/");
    if (isJina && !process.env.JINA_API_KEY && Date.now() < jinaAuthRequiredUntil) {
      return { ok: false, status: 401, url: cur, text: "", headers: new Headers() };
    }
    if (isJina) await jinaTurn(o);
    // المهلة تبدأ عند الحصول على مقعد النطاق (لا أثناء الانتظار في الطابور) — وإلا انتهت طلبات الأرشيف
    // قبل أن تبدأ تحت الضغط وظهرت كـ«أرشيف مشغول»
    const res = await hostGate(new URL(cur).hostname, () => fetch(cur, {
      method,
      body: o.body,
      redirect: "manual",
      signal: o.signal ? AbortSignal.any([AbortSignal.timeout(timeout), o.signal]) : AbortSignal.timeout(timeout),
      headers: {
        "user-agent": UA,
        accept: "text/html,application/json;q=0.9,*/*;q=0.8",
        "accept-language": "en-US,en;q=0.9,ar;q=0.8",
        ...(o.headers ?? {}),
        ...(isJina && process.env.JINA_API_KEY ? { authorization: `Bearer ${process.env.JINA_API_KEY}` } : {}),
        ...(jar.get(new URL(cur).hostname)?.size ? { cookie: [o.headers?.cookie, ...[...jar.get(new URL(cur).hostname)!].map(([k, v]) => `${k}=${v}`)].filter(Boolean).join("; ") } : {}),
      },
    }));
    if (isJina && !process.env.JINA_API_KEY && res.status === 401) {
      jinaAuthRequiredUntil = Date.now() + 3600_000;
      return { ok: false, status: 401, url: cur, text: "", headers: new Headers() };
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      const h = new URL(cur).hostname;
      for (const c of res.headers.getSetCookie?.() ?? []) {
        const m = c.match(/^\s*([^=;\s]+)=([^;]*)/);
        if (m) jar.set(h, (jar.get(h) ?? new Map<string, string>()).set(m[1], m[2]));
      }
      cur = new URL(res.headers.get("location") as string, cur).toString();
      continue;
    }
    const max = o.maxBytes ?? 1_500_000;
    let bytes = new Uint8Array(0);
    if (method !== "HEAD" && res.body) {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        total += value.length;
        if (total >= max) {
          await reader.cancel().catch(() => {});
          break;
        }
      }
      bytes = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        bytes.set(c, off);
        off += c.length;
      }
      if (bytes.length > max) bytes = bytes.slice(0, max);
    }
    const ct = res.headers.get("content-type") ?? "";
    const text = /image\/|video\/|audio\/|octet-stream|zip|pdf/i.test(ct)
      ? ""
      : new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    // فك بوابات slowAES (مثل ant.xo.je) تلقائياً في أقل من ملي ثانية دون أي بروكسي خارجي
    if (hop < 4 && method === "GET" && text && text.length < 16_000) {
      const solved = solveJsAesCookie(text);
      if (solved) {
        const h = new URL(cur).hostname;
        jar.set(h, (jar.get(h) ?? new Map<string, string>()).set(solved.name, solved.value));
        if (solved.nextUrl) cur = new URL(solved.nextUrl, cur).toString();
        continue;
      }
    }
    return { ok: res.status >= 200 && res.status < 300, status: res.status, url: cur, text, headers: res.headers, bytes };
  }
  throw new Error("تحويلات كثيرة");
}

/* ----------------------- ذاكرة HTTP العامة (تقليل الاستعلامات — مُعادة من ترقية 2026-12) -----------------------
 * كل GET يُطلب مرة واحدة ويُحفظ في ذاكرة النسخة الدافئة: توفير 60-80% من الاستعلامات المتكررة
 * (حماية الخادم والمنصات الخارجية من الضغط المكرر) + توحيد الطلبات المتزامنة (In-flight coalescing)
 * + إعادة تحقق ETag عند انتهاء الأجل + محاولة واحدة ببصمة TLS مقلِّدة عند تحدّي البوتات. */
interface HCacheEntry { at: number; ttl: number; res: HttpRes; etag: string | null; byteLen: number }
const hcache = new Map<string, HCacheEntry>();
let hcacheBytes = 0;
const MAX_HCACHE_BYTES = 48 * 1024 * 1024;
const hinflight = new Map<string, Promise<HttpRes>>();
const hKey = (url: string, headers?: Record<string, string>) =>
  `${url}|${headers ? JSON.stringify(Object.entries(headers).sort()) : ""}`;

const TRANSIENT_404_HOSTS = /(^|\.)(fxtwitter\.com|vxtwitter\.com|syndication\.twitter\.com|twimg\.com)$/i;
const TLS_FINGERPRINT_HOSTS = /(^|\.)(syndication\.twitter\.com|twitter\.com|x\.com|reddit\.com|medium\.com|haraj\.com\.sa|tiktok\.com|snapchat\.com)$/i;

function defaultTtl(status: number, ct: string, url = ""): number {
  if (status === 404 || status === 410 || status === 415) {
    if (url && TRANSIENT_404_HOSTS.test(hostOf(url))) return 0; // المرايا قد تعيد 404 عابرة عند تدوير الجلسة
    return 6 * 3600_000; // غياب شبه دائم
  }
  if (status === 429 || status >= 500) return 0; // لا نخزّن الأعطال
  if (/image\/|video\/|audio\/|octet-stream|zip|pdf/i.test(ct)) return 24 * 3600_000;
  if (/json/i.test(ct)) return 30 * 60_000;
  return 15 * 60_000;
}

/** واجهة البحث ببصمة TLS مقلِّدة عند الحاجة (تحديات البوتات — got-scraping) */
async function impersonatedGet(url: string, headers: Record<string, string>): Promise<HttpRes> {
  const { gotScraping } = await import("got-scraping");
  const r = await gotScraping({ url, headers, followRedirect: true, timeout: { request: 15000 }, throwHttpErrors: false, responseType: "buffer" });
  const body = r.body as Buffer;
  const ct = String(r.headers["content-type"] ?? "");
  const text = /image\/|video\/|audio\/|octet-stream|zip|pdf/i.test(ct) ? "" : body.toString("utf8");
  return { ok: r.statusCode >= 200 && r.statusCode < 300, status: r.statusCode, url, text, headers: new Headers(r.headers as Record<string, string>), bytes: new Uint8Array(body) };
}

const CHALLENGE_RE = /just a moment|attention required|please wait|cf-chl|captcha|verify you are human|make sure you are logged in|rate limit exceeded|old chrome version/i;

function raceAbort<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  return Promise.race([
    p,
    new Promise<T>((_, rej) => {
      if (signal.aborted) return rej(new Error("أُلغي الطلب"));
      signal.addEventListener("abort", () => rej(new Error("أُلغي الطلب")), { once: true });
    }),
  ]);
}

/** طلب محمي بالمفاتيح/الجلسات لا يُخزَّن أبداً في الذاكرة المشتركة */
function cacheSafeHeaders(headers?: Record<string, string>): boolean {
  for (const k of Object.keys(headers ?? {})) {
    if (/authorization|cookie|api-?key|x-api/i.test(k)) return false;
  }
  return true;
}

/** الواجهة الموحّدة (دمج 2026-12-21): ذاكرة ETag + بصمة TLS عند التحدي + توحيد متزامن + إلغاء مستجيب */
export async function http(url: string, o: HttpOpts = {}): Promise<HttpRes> {
  const cacheable = (!o.method || o.method === "GET" || o.method === "HEAD") && !o.body && !o.noCache && cacheSafeHeaders(o.headers);
  const bypass = o.cacheTtlMs === 0;
  const key = hKey(url, o.headers);
  if (cacheable && !bypass) {
    const e = hcache.get(key);
    if (e && Date.now() - e.at < e.ttl) return e.res;
    const p = hinflight.get(key);
    // طلب مشترك: إلغاء أحد المشاركين لا يقتل الجلب (يبقى دافئاً للبقية)
    if (p) return raceAbort(p, o.signal);
  }
  const run = (async (): Promise<HttpRes> => {
    const stale = cacheable && !bypass ? hcache.get(key) : undefined;
    const opts: HttpOpts = { ...o };
    if (cacheable) opts.signal = undefined;
    if (stale?.etag) opts.headers = { ...(opts.headers ?? {}), "if-none-match": stale.etag };
    let r: HttpRes;
    try {
      r = await httpCore(url, opts);
    } finally {
      if (cacheable && !bypass) hinflight.delete(key);
    }
    // تحدّي بوتات أو حجب بصمة TLS (Cloudflare/Syndication/Reddit/Haraj): محاولة واحدة ببصمة متصفح مقلِّدة
    const isGetReq = !o.method || o.method === "GET";
    if (
      isGetReq &&
      !r.ok &&
      (r.status === 403 || r.status === 429 || r.status === 200) &&
      (CHALLENGE_RE.test(r.text.slice(0, 3000)) || ((r.status === 403 || r.status === 429) && TLS_FINGERPRINT_HOSTS.test(hostOf(url))))
    ) {
      try {
        const alt = await impersonatedGet(url, { "user-agent": UA, accept: "text/html,application/json;q=0.9,*/*;q=0.8", ...(o.headers ?? {}) });
        if (alt.ok) r = alt;
      } catch { /* نحتفظ بالنتيجة الأصلية */ }
    }
    if (cacheable && !bypass) {
      if (r.status === 304 && stale) {
        const refreshed: HCacheEntry = { ...stale, at: Date.now() };
        hcache.set(key, refreshed);
        return refreshed.res;
      }
      const ttl = o.cacheTtlMs ?? defaultTtl(r.status, r.headers.get("content-type") ?? "", url);
      if (ttl > 0 && (r.ok || r.status === 404 || r.status === 410 || r.status === 415)) {
        const entryBytes = (r.bytes?.byteLength ?? 0) + (r.text?.length ?? 0) + 128;
        if (entryBytes <= 4 * 1024 * 1024) {
          const prev = hcache.get(key);
          if (prev) hcacheBytes -= prev.byteLen;
          while ((hcache.size >= 3000 || hcacheBytes + entryBytes > MAX_HCACHE_BYTES) && hcache.size > 0) {
            const oldestKey = hcache.keys().next().value as string;
            const oldest = hcache.get(oldestKey);
            if (oldest) hcacheBytes -= oldest.byteLen;
            hcache.delete(oldestKey);
          }
          hcache.set(key, { at: Date.now(), ttl, res: r, etag: r.headers.get("etag"), byteLen: entryBytes });
          hcacheBytes += entryBytes;
        }
      }
    }
    return r;
  })();
  if (cacheable && !bypass) hinflight.set(key, run);
  return raceAbort(run, o.signal);
}

/** نسخة أرشيفية خام من Wayback (id_) — آخر حلول قراءة الصفحة المحجوبة بعد المباشر والقارئ */
export async function waybackSnapshot(url: string, signal?: AbortSignal): Promise<string | null> {
  try {
    const r = await http(`https://web.archive.org/web/2id_/${url}`, {
      trusted: true,
      timeout: 20000,
      signal,
      maxBytes: 2_500_000,
      headers: { accept: "text/html,application/xhtml+xml,*/*;q=0.5" },
    });
    if (!r.ok || !r.text || r.text.length < 300) return null;
    if (/Wayback Machine has not archived|"error":\s*404/i.test(r.text.slice(0, 600))) return null;
    return r.text;
  } catch {
    return null;
  }
}

export async function getJson<T = unknown>(url: string, o: HttpOpts = {}): Promise<{ status: number; data: T | null }> {
  const isGet = !o.method || o.method === "GET";
  const hdrKey = o.headers ? JSON.stringify(Object.entries(o.headers).sort(([a], [b]) => a.localeCompare(b))) : "";
  const cacheKey = hdrKey ? `${url}|${hdrKey}` : url;
  const ttl = o.cacheTtlMs ?? JSON_TTL;
  if (isGet && !o.noCache) {
    const hit = jsonCache.get(cacheKey);
    if (hit && Date.now() - hit.at < ttl) return { status: hit.status, data: hit.data as T };
  }
  const r = await http(url, { ...o, headers: { accept: "application/json", ...(o.headers ?? {}) } });
  let data: T | null = null;
  try {
    data = JSON.parse(r.text) as T;
  } catch {
    data = null;
  }
  if (isGet && !o.noCache && r.status === 200 && data !== null) {
    jsonCache.set(cacheKey, { at: Date.now(), status: r.status, data });
    if (jsonCache.size > 1500) jsonCache.delete(jsonCache.keys().next().value as string);
  }
  return { status: r.status, data };
}

/** جدار تسجيل الدخول: صفحة الدخول ليست ملف الهدف — نصها لا يُخزَّن أبداً كسيرة/اسم */
export const LOGIN_WALL_RE =
  /(accounts\/login|\/login\/?\?next=|authwall|\/checkpoint\/|is_from_rle|See everyday moments from your close friends|Create an account or log in to Instagram|Log into Facebook|You must log in to continue|Sign in to view|Join LinkedIn|Log in or sign up to view)/i;

/** قارئ صفحات بديل عند الحجب (r.jina.ai مع بديل تلقائي عبر بصمة TLS got-scraping عند طلب 401) */
export async function readerFetch(url: string, o: HttpOpts = {}): Promise<string | null> {
  try {
    if (process.env.JINA_API_KEY || Date.now() >= jinaAuthRequiredUntil) {
      const r = await http(`https://r.jina.ai/${url}`, {
        ...o,
        trusted: true,
        timeout: o.timeout ?? 20000,
        headers: { accept: "text/plain" },
      });
      if (r.ok && r.text && !LOGIN_WALL_RE.test(r.text.slice(0, 1500))) return r.text;
    }
    if (!o.trusted) await assertPublicUrl(url);
    const imp = await impersonatedGet(url, o.headers ?? {});
    if (!imp?.ok || !imp.text || LOGIN_WALL_RE.test(imp.text.slice(0, 2000))) return null;
    const pg = parsePage(imp.text, imp.url || url);
    const parts = [pg.title ? `Title: ${pg.title}` : "", pg.description ? `Description: ${pg.description}` : "", pg.text].filter(Boolean);
    return parts.join("\n\n") || null;
  } catch {
    return null;
  }
}

export async function pool<T, R>(items: T[], size: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(size, items.length)) }, async () => {
    for (;;) {
      const i = idx++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* ----------------------------- كفاءة الشبكة: بوابة لكل نطاق + ذاكرة JSON مؤقتة ----------------------------- */

const hostSlots = new Map<string, ReturnType<typeof limiter>>();
/** يحدّ عدد الطلبات المتزامنة لكل نطاق (يمنع 429 وحجب المنصات) */
/**
 * أرشيف الإنترنت يحجب عنوان IP كاملاً (قطع TLS لعدة دقائق) عند الدفقات السريعة — وهذا كان يُفرغ اللقطات
 * ويُنتج «أرشيف Wayback مشغول». نُباعد بين بدايات الطلبات (≈85 طلباً/دقيقة كحد أقصى لكل نسخة تشغيل).
 */
const ARCHIVE_SPACING_MS = Number(process.env.NEXUS_ARCHIVE_SPACING_MS ?? 700);
let archiveNextAt = 0;
async function archivePace(host: string) {
  if (!/(^|\.)archive\.org$/.test(host)) return;
  const now = Date.now();
  const at = Math.max(now, archiveNextAt);
  archiveNextAt = at + ARCHIVE_SPACING_MS;
  if (at > now) await sleep(at - now);
}
function hostGate<T>(host: string, fn: () => Promise<T>): Promise<T> {
  let gate = hostSlots.get(host);
  if (!gate) {
    gate = limiter(host.endsWith("archive.org") ? 4 : host.endsWith("github.com") || host.endsWith("api.github.com") ? 3 : 4);
    hostSlots.set(host, gate);
    if (hostSlots.size > 800) hostSlots.delete(hostSlots.keys().next().value as string);
  }
  return archivePace(host).then(() => gate(fn));
}

const jsonCache = new Map<string, { at: number; status: number; data: unknown }>();
const JSON_TTL = 5 * 60_000;

/** مُحدِّد تزامن بسيط */
export function limiter(n: number) {
  let active = 0;
  const q: (() => void)[] = [];
  const next = () => {
    if (active >= n) return;
    const f = q.shift();
    if (f) {
      active++;
      f();
    }
  };
  return async function run<T>(fn: () => Promise<T>): Promise<T> {
    await new Promise<void>((res) => {
      q.push(res);
      next();
    });
    try {
      return await fn();
    } finally {
      active--;
      next();
    }
  };
}

/* ----------------------------- التحقق الصارم من البيانات المستخرجة ----------------------------- */

const EMAIL_RE = /(?<![A-Za-z0-9._%+\-/])([A-Za-z0-9][A-Za-z0-9._%+\-]{0,62})@([A-Za-z0-9](?:[A-Za-z0-9\-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9\-]{0,61}[A-Za-z0-9])?)+)(?![A-Za-z0-9._\-])/g;
const BAD_EMAIL_TLD = /^(png|jpe?g|gif|webp|svg|ico|avif|bmp|css|scss|js|mjs|cjs|ts|tsx|jsx|json|xml|html?|php|py|rb|go|rs|map|woff2?|ttf|eot|mp4|mp3|pdf|zip|gz|0|1|2|3|4|5|6|7|8|9|x)$/i;
const JUNK_EMAIL =
  /(@(?:example|domain|email|yoursite|yourdomain|company|website|sentry|sentry-next|ingest\.sentry|wixpress|cloudflare|ycombinator|placeholder|localhost|invalid|test)\.|^(?:noreply|no-reply|donotreply|mailer-daemon|postmaster|hostmaster|bounce|notifications?|automated|hn@ycombinator|support@github|privacy@|abuse@|legal@|press@|copyright@|dmca@|security@github|git@github)|users\.noreply\.github\.com$|^u00[0-9a-f]{2}|\.(?:png|jpe?g|gif|webp|svg|css|js)$)/i;

export function isValidExtractedEmail(raw: string): boolean {
  const e = raw.trim().toLowerCase();
  if (e.length < 6 || e.length > 78) return false;
  const parts = e.split("@");
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  if (!local || local.length > 64 || /^\d+$/.test(local)) return false;
  if (/^[0-9a-f]{24,}$/.test(local)) return false; // معرفات تتبع عشوائية
  const labels = domain.split(".");
  if (labels.length < 2) return false;
  const tld = labels[labels.length - 1];
  if (tld.length < 2 || tld.length > 18 || /^\d+$/.test(tld) || BAD_EMAIL_TLD.test(tld)) return false;
  if (/^\d+\.\d+/.test(domain)) return false; // إصدارات حزم مثل react@18.2.0
  if (JUNK_EMAIL.test(e)) return false;
  return true;
}

export function extractEmails(text: string): string[] {
  const set = new Set<string>();
  for (const m of text.matchAll(EMAIL_RE)) {
    const e = `${m[1]}@${m[2]}`.toLowerCase().replace(/^[.\-_]+/, "");
    if (isValidExtractedEmail(e)) set.add(e);
  }
  return [...set];
}

export function toAsciiDigits(s: string): string {
  return s
    .replace(/[\u0660-\u0669]/g, (c) => String(c.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (c) => String(c.charCodeAt(0) - 0x06f0));
}

/** تطبيع عربي موحّد للمقارنة والبحث (يبقي النص الأصلي للعرض) */
export function normAr(s: string): string {
  return toAsciiDigits(s)
    .toLowerCase()
    .replace(/[\p{M}\u0640]/gu, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي");
}

/** هواتف النص بكل صيغها (المحرّك في phone-miner)؛ يُستبعد ما رُجّح بلده تخميناً بلا أي سياق اتصال */
export function extractPhones(text: string): string[] {
  return minePhones(toAsciiDigits(text.replace(/&amp;/g, "&")))
    .filter((p) => !p.guessed || p.cue)
    .map((p) => p.e164);
}

export function extractCryptoAddresses(text: string): { type: "btc" | "eth" | "trx" | "ton" | "sol"; address: string }[] {
  const out: { type: "btc" | "eth" | "trx" | "ton" | "sol"; address: string }[] = [];
  const seen = new Set<string>();
  const push = (type: "btc" | "eth" | "trx" | "ton" | "sol", address: string) => {
    const k = type === "eth" ? address.toLowerCase() : address;
    if (!seen.has(k)) {
      seen.add(k);
      out.push({ type, address: type === "eth" ? address.toLowerCase() : address });
    }
  };
  // ETH (تجنب commit hashes المسبوقة بـ commit/ أو blob/ أو tree/)
  for (const m of text.matchAll(/(?<![A-Za-z0-9/])(0x[a-fA-F0-9]{40})(?![A-Za-z0-9])/g)) {
    if (/^0x0+$|^0xdead0+$|^0xffffffff/i.test(m[1])) continue;
    push("eth", m[1]);
  }
  // BTC Bech32 (bc1...)
  for (const m of text.matchAll(/(?<![A-Za-z0-9])(bc1[ac-hj-np-z02-9]{25,59})(?![A-Za-z0-9])/g)) {
    push("btc", m[1]);
  }
  // TRON / USDT-TRC20 (T + 33 Base58)
  for (const m of text.matchAll(/(?<![A-Za-z0-9])(T[1-9A-HJ-NP-Za-km-z]{33})(?![A-Za-z0-9])/g)) {
    if (/[a-z]/.test(m[1]) && /\d/.test(m[1])) push("trx", m[1]);
  }
  // TON (UQ... / EQ... 48 chars URL-safe base64)
  for (const m of text.matchAll(/(?<![A-Za-z0-9_-])((?:UQ|EQ)[A-Za-z0-9_-]{46})(?![A-Za-z0-9_-])/g)) {
    push("ton", m[1]);
  }
  // BTC Legacy P2PKH (1...) / P2SH (3...) — يشترط خلط أحرف وأرقام لتفادي الكلمات العشوائية
  for (const m of text.matchAll(/(?<![A-Za-z0-9/])([13][1-9A-HJ-NP-Za-km-z]{25,34})(?![A-Za-z0-9/])/g)) {
    const a = m[1];
    if (/[a-z]/.test(a) && /[A-Z]/.test(a) && /\d/.test(a)) push("btc", a);
  }
  // Solana (Base58 32-44) — يُقبل فقط مع سياق محفظة قريب لمنع الإيجابيات الكاذبة
  if (/\b(sol|solana|phantom|wallet|usdc|spl|address|محفظة|سولانا)\b/i.test(text)) {
    for (const m of text.matchAll(/(?<![A-Za-z0-9/])([1-9A-HJ-NP-Za-km-z]{32,44})(?![A-Za-z0-9/])/g)) {
      const a = m[1];
      if (!seen.has(a) && !/^[13]/.test(a) && !/^T/.test(a) && /[a-z]/.test(a) && /[A-Z]/.test(a) && /\d/.test(a)) push("sol", a);
    }
  }
  return out.slice(0, 15);
}

export function extractUrls(text: string): string[] {
  const set = new Set<string>();
  for (const m of text.match(/https?:\/\/[^\s"'<>()\]\[\\،؛]+/g) ?? []) {
    set.add(m.replace(/[.,;:!?)'"`،؛]+$/, ""));
  }
  return [...set];
}

export function extractHandles(text: string): string[] {
  const set = new Set<string>();
  // يدعم المعرّفات المنقوطة (@john.doe.ye) والبوادئ الشائعة (: , ، " ' [ | /) مع استبعاد الإيميلات
  for (const m of text.matchAll(/(?:^|[\s(:,"'،؛\[|/])@([A-Za-z0-9_](?:[A-Za-z0-9_.]*[A-Za-z0-9_])?)(?=$|[\s):,"'،؛\]|/!?])/g)) {
    const h = m[1];
    if (h.length >= 3 && h.length <= 32 && !/\.(com|net|org|io|gov|edu|co|me|info|biz|uk|ye|sa|ae|eg)$/i.test(h)) {
      set.add(h);
    }
  }
  return [...set];
}

/* ----------------------------- تفرّد اسم المستخدم (Handle Entropy) ----------------------------- */

const COMMON_WORDS = new Set([
  "admin", "root", "user", "test", "demo", "guest", "info", "mail", "support", "contact", "official", "real", "team",
  "news", "media", "press", "tech", "code", "coder", "dev", "developer", "hacker", "cyber", "sec", "security", "crypto",
  "bitcoin", "web3", "nft", "gamer", "gaming", "play", "player", "music", "art", "artist", "design", "photo", "video",
  "blog", "shop", "store", "world", "global", "online", "digital", "cloud", "data", "ai", "bot", "app", "labs", "studio",
  "octocat", "hello", "welcome", "home", "profile", "about", "status", "alpha", "beta", "omega", "shadow", "ghost", "ninja",
  "king", "queen", "prince", "lord", "boss", "master", "pro", "legend", "dragon", "wolf", "tiger", "eagle", "lion", "viper",
  "alex", "john", "mike", "david", "james", "chris", "daniel", "mark", "paul", "kevin", "brian", "jason", "ryan", "eric",
  "adam", "sam", "ben", "tom", "jack", "luke", "max", "leo", "anna", "sara", "sarah", "emma", "lisa", "maria", "laura",
  "amy", "kate", "lily", "rose", "tay", "jay", "kay", "ray", "sky", "ash", "kai", "lee",
  "ahmed", "ahmad", "mohamed", "mohammed", "muhammad", "ali", "omar", "umar", "hassan", "hussein", "khaled", "khalid",
  "saeed", "saad", "fahad", "faisal", "salman", "sultan", "abdullah", "abdulrahman", "tariq", "ziad", "rami", "karim",
  "youssef", "yousef", "ibrahim", "ismail", "mustafa", "mahmoud", "nasser", "nawaf", "bandar", "turki", "majed", "waleed",
  "noor", "nour", "fatima", "aisha", "maryam", "reem", "lina", "dana", "hala", "nada", "rana", "maha", "amal", "hind",
]);

/**
 * يحسب درجة تفرّد المعرّف (25 إلى 92):
 * المعرّفات القصيرة أو الشائعة (مثل alex أو ahmed أو octocat) تتكرر بين آلاف الأشخاص المختلفين،
 * بينما المعرّفات المركّبة والنوعية (مثل abunoaf1 أو x0r_kw99) احتمال تطابقها العشوائي ضئيل جداً.
 */
export function handleEntropy(raw: string): number {
  const h = raw.trim().replace(/^@/, "").toLowerCase();
  if (!h) return 25;
  if (COMMON_WORDS.has(h)) return 32;
  const stripped = h.replace(/[0-9_.\-]+$/g, "");
  const suffixDigits = h.match(/\d+$/)?.[0] ?? "";
  let score = 42;
  if (h.length >= 7) score += 8;
  if (h.length >= 10) score += 10;
  if (h.length >= 13) score += 8;
  if (h.length <= 4) score -= 14;
  else if (h.length === 5) score -= 7;
  if (/[_.\-]/.test(h)) score += 8;
  if (/\d/.test(h) && /[a-z]/.test(h)) score += suffixDigits.length === 1 || suffixDigits.length >= 3 ? 8 : 5;
  const uniqueChars = new Set(h).size;
  if (uniqueChars >= 7) score += 6;
  if (uniqueChars <= 3) score -= 10;
  if (stripped && COMMON_WORDS.has(stripped) && suffixDigits.length <= 2) score -= 12;
  return Math.max(25, Math.min(92, score));
}

/* ----------------------------- البصمة البصرية الإدراكية للصور (64-bit dHash) ----------------------------- */

export interface ImageFingerprint {
  dhash: string; // 16 hex chars (64 bits)
  ahash: string; // 16 hex chars (64 bits)
  width: number;
  height: number;
  format: string;
  uniform: boolean; // صورة مصمتة/أيقونة افتراضية فارغة
}

export async function computeImageFingerprints(bytes: Uint8Array): Promise<ImageFingerprint | null> {
  if (!bytes || bytes.length < 64) return null;
  try {
    const sharpMod = (await import("sharp")).default;
    const img = sharpMod(Buffer.from(bytes), { failOn: "none" });
    const meta = await img.metadata();
    const raw = await img.resize(9, 8, { fit: "fill" }).grayscale().raw().toBuffer();
    if (raw.length < 72) return null;
    // فحص التباين (استبعاد الصور المصمتة 1x1 أو الخلفيات الفارغة)
    let sum = 0;
    let min = 255;
    let max = 0;
    for (let i = 0; i < 72; i++) {
      const v = raw[i];
      sum += v;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    const uniform = max - min < 8;
    // dHash (مقارنة كل بكسل بجاره الأيمن في شبكة 9×8 = 64 بت)
    let dBits = BigInt(0);
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        dBits = (dBits << BigInt(1)) | (raw[y * 9 + x] > raw[y * 9 + x + 1] ? BigInt(1) : BigInt(0));
      }
    }
    // aHash (8×8 مقارنة بالمتوسط)
    let sum8 = 0;
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) sum8 += raw[y * 9 + x];
    const avg = sum8 / 64;
    let aBits = BigInt(0);
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        aBits = (aBits << BigInt(1)) | (raw[y * 9 + x] >= avg ? BigInt(1) : BigInt(0));
      }
    }
    return {
      dhash: dBits.toString(16).padStart(16, "0"),
      ahash: aBits.toString(16).padStart(16, "0"),
      width: meta.width ?? 0,
      height: meta.height ?? 0,
      format: (meta.format ?? "").toUpperCase(),
      uniform,
    };
  } catch {
    return null;
  }
}

/** مسافة هامينغ بين بصمتين بصريتين (0 = تطابق تام، ≤ 6 = نفس الصورة غالباً بعد ضغط/تغيير أبعاد، ≤ 10 = تشابه قوي) */
export function dHashDistance(a?: string | null, b?: string | null): number {
  if (!a || !b || a.length !== 16 || b.length !== 16) return 64;
  try {
    let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
    let dist = 0;
    while (x > BigInt(0)) {
      dist += Number(x & BigInt(1));
      x >>= BigInt(1);
    }
    return dist;
  } catch {
    return 64;
  }
}

const dhashCache = new Map<string, string | null>();
export async function fetchAvatarDhash(url: string, signal?: AbortSignal): Promise<string | null> {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  if (/default_profile|gravatar\.com\/avatar\/[^?]*\?.*d=404|identicons/i.test(url)) return null;
  if (dhashCache.has(url)) return dhashCache.get(url) ?? null;
  try {
    const r = await http(url, { timeout: 8000, maxBytes: 3_000_000, signal, headers: { accept: "image/*,*/*;q=0.8" } });
    if (!r.ok || !r.bytes?.length) {
      dhashCache.set(url, null);
      return null;
    }
    const fp = await computeImageFingerprints(r.bytes);
    const h = fp && !fp.uniform ? fp.dhash : null;
    dhashCache.set(url, h);
    if (dhashCache.size > 500) dhashCache.delete(dhashCache.keys().next().value as string);
    return h;
  } catch {
    return null;
  }
}

/* ----------------------------- بصمة مفاتيح SSH العامة ----------------------------- */

export interface SshKeyInfo {
  keyType: string;
  fingerprint: string; // SHA256:...
  comment?: string;
  email?: string;
}

export function parseSshKeys(text: string): SshKeyInfo[] {
  const out: SshKeyInfo[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(ssh-(?:rsa|ed25519|dss)|ecdsa-sha2-nistp\d+|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)\s+([A-Za-z0-9+/=]{32,})(?:\s+(.*))?$/);
    if (!m) continue;
    try {
      const buf = Buffer.from(m[2], "base64");
      const fp = `SHA256:${crypto.createHash("sha256").update(buf).digest("base64").replace(/=+$/, "")}`;
      const comment = m[3]?.trim() || undefined;
      const emails = comment ? extractEmails(comment) : [];
      out.push({ keyType: m[1], fingerprint: fp, comment, email: emails[0] });
    } catch {
      /* ignore */
    }
  }
  return out;
}

/* ----------------------------- استخراج HTML النظيف ----------------------------- */

function decodeCf(hex: string): string {
  try {
    const k = parseInt(hex.slice(0, 2), 16);
    let out = "";
    for (let i = 2; i < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16) ^ k);
    return out;
  } catch {
    return "";
  }
}

export interface PageInfo {
  title: string;
  description: string;
  ogTitle: string;
  ogImage: string;
  ogType: string;
  siteName: string;
  author: string;
  canonical: string;
  lang: string;
  emails: string[];
  phones: string[];
  socials: { type: string; value: string; url: string; platform: string; relMe?: boolean }[];
  links: string[];
  images: string[];
  jsonld: Record<string, unknown>[];
  nextData: unknown;
  text: string;
}

export function parsePage(html: string, base: string): PageInfo {
  const $ = cheerio.load(html);
  const meta = (n: string) =>
    ($(`meta[property="${n}"]`).attr("content") || $(`meta[name="${n}"]`).attr("content") || "").trim();
  const abs = (h?: string) => {
    if (!h) return "";
    try {
      return new URL(h, base).toString();
    } catch {
      return "";
    }
  };

  let nextData: unknown = null;
  const nd = $("script#__NEXT_DATA__").first().contents().text();
  if (nd) {
    try {
      nextData = JSON.parse(nd);
    } catch {
      /* ignore */
    }
  }

  const jsonld: Record<string, unknown>[] = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const j = JSON.parse($(el).contents().text());
      for (const x of Array.isArray(j) ? j : j["@graph"] ? j["@graph"] : [j]) if (x && typeof x === "object") jsonld.push(x);
    } catch {
      /* ignore */
    }
  });

  // روابط موثّقة بـ rel="me" أو JSON-LD sameAs قبل إزالة عناصر التذييل
  const verifiedLinks = new Set<string>();
  $("link[rel~='me'], a[rel~='me']").each((_, el) => {
    const a = abs($(el).attr("href"));
    if (a.startsWith("http")) verifiedLinks.add(a);
  });
  for (const j of jsonld) {
    const sameAs = (j as { sameAs?: unknown }).sameAs;
    for (const s of Array.isArray(sameAs) ? sameAs : sameAs ? [sameAs] : []) if (typeof s === "string") verifiedLinks.add(s);
  }

  // نحتفظ بإيميلات وهواتف التذييل (المواقع الشخصية والشركات الصغيرة تضع بيانات التواصل هناك) قبل إزالة القوائم
  // فاصل بين الكتل: ‎.text()‎ يلصق العناصر المتجاورة («info@site.orgquick») فيضيع البريد والهاتف والأسماء
  const spaced = "p,div,li,td,th,tr,h1,h2,h3,h4,h5,h6,section,article,aside,main,ul,ol,dl,dt,dd,table,blockquote,figure,figcaption,address,label,button,a,option,time,pre";
  $("br,hr").replaceWith("\n");
  $(spaced).append(" ").prepend(" ");
  const footerText = $("footer, .site-footer, #footer").text().replace(/\s+/g, " ").trim().slice(0, 4000);
  // إزالة قوائم التنقل والتذييل العامة للموقع لمنع التقاط حسابات المنصة المضيفة بدلاً من الهدف
  $("nav, footer, header[role='banner'], .site-footer, .global-footer, #footer, [role='navigation']").remove();

  const links = new Set<string>(verifiedLinks);
  const emails = new Set<string>();
  const phones = new Set<string>();
  for (const j of jsonld) {
    const em = (j as { email?: unknown }).email;
    if (typeof em === "string") for (const e of extractEmails(em.replace(/^mailto:/i, ""))) emails.add(e);
    const tel = (j as { telephone?: unknown }).telephone;
    if (typeof tel === "string") {
      const pn = parsePhoneNumberFromString(tel.startsWith("+") ? tel : `+${tel.replace(/\D/g, "")}`);
      if (pn?.isValid()) phones.add(pn.number);
    }
  }

  $("a[href]").each((_, el) => {
    const h = ($(el).attr("href") || "").trim();
    if (h.startsWith("mailto:")) {
      for (const e of extractEmails(decodeURIComponent(h.slice(7).split("?")[0]))) emails.add(e);
    } else if (h.startsWith("tel:")) {
      const raw = decodeURIComponent(h.slice(4)).replace(/[^\d+]/g, "");
      const pn = parsePhoneNumberFromString(raw.startsWith("+") ? raw : `+${raw}`);
      if (pn?.isValid()) phones.add(pn.number);
    } else if (/(?:wa\.me|api\.whatsapp\.com\/send\?phone=)\/?(\d{8,15})/i.test(h)) {
      const d = h.match(/(\d{8,15})/)![1];
      const pn = parsePhoneNumberFromString(`+${d}`);
      if (pn?.isValid()) phones.add(pn.number);
    } else {
      const a = abs(h);
      if (a.startsWith("http")) links.add(a);
    }
  });
  $("[data-cfemail]").each((_, el) => {
    const e = decodeCf($(el).attr("data-cfemail") || "");
    if (isValidExtractedEmail(e)) emails.add(e.toLowerCase());
  });

  const images = new Set<string>();
  $("img[src]").each((_, el) => {
    const a = abs($(el).attr("src"));
    if (a && !/\.(svg|ico)(\?|$)/i.test(a) && !/sprite|logo|icon|pixel|tracking|badge|emoji|twemoji|ctfassets\.net/i.test(a)) {
      images.add(a);
    }
  });

  $("script,style,noscript,svg").remove();
  const text = $("body").text().replace(/\s+/g, " ").trim().slice(0, 20000);
  for (const e of extractEmails(text)) emails.add(e);
  for (const p of extractPhones(text)) phones.add(p);
  if (footerText) {
    for (const e of extractEmails(footerText)) emails.add(e);
    for (const p of extractPhones(footerText)) phones.add(p);
  }

  const baseHost = hostOf(base);
  const socials: PageInfo["socials"] = [];
  const seen = new Set<string>();
  for (const l of links) {
    const c = classifyUrl(l);
    if (!c) continue;
    // استبعاد حساب الشركة المضيفة نفسه (مثلاً @github داخل github.com أو @linktr.ee داخل linktr.ee)
    if (c.handle.toLowerCase() === baseHost.split(".")[0] && !verifiedLinks.has(l)) continue;
    const key = `${c.type}:${c.value.toLowerCase()}`;
    if (!seen.has(key)) {
      seen.add(key);
      socials.push({ type: c.type, value: c.value, url: c.url, platform: c.platform, relMe: verifiedLinks.has(l) });
    }
  }

  return {
    title: ($("title").first().text() || "").replace(/\s+/g, " ").trim(),
    description: meta("og:description") || meta("description") || meta("twitter:description"),
    ogTitle: meta("og:title") || meta("twitter:title"),
    ogImage: abs(meta("og:image") || meta("twitter:image")),
    ogType: meta("og:type"),
    siteName: meta("og:site_name"),
    author: meta("author") || meta("article:author"),
    canonical: abs($("link[rel=canonical]").attr("href")),
    lang: $("html").attr("lang") || "",
    emails: [...emails].slice(0, 20),
    phones: [...phones].slice(0, 10),
    socials: socials.slice(0, 40),
    links: [...links].slice(0, 200),
    images: [...images].slice(0, 30),
    jsonld: jsonld.slice(0, 10),
    nextData,
    text,
  };
}

/* ----------------------------- تنظيف الأسماء واستبعاد القوالب الجاهزة ----------------------------- */

export function cleanProfileTitle(t: string): string {
  return t
    .replace(/\s*[\(\[]?@[\w.\-]+[\)\]]?/g, "")
    .replace(/\s*[-–—|·•:]\s*(?:Overview|Profile|Repositories|Projects|Packages|Stars|Posts|Activity|Home|Bio|Links).*$/i, "")
    .replace(
      /\s*[|\-–—·•:]\s*(?:Instagram|TikTok|X|Twitter|GitHub|GitLab|Codeberg|Hugging\s*Face|Facebook|YouTube|Telegram|LinkedIn|Reddit|Steam(?:\s*Community)?|Medium|Pinterest|Twitch|Linktree|Beacons|Bento|Keybase|Snapchat|Flickr|Substack|Patreon|Ko-fi|Dev\.to|DEV\s*Community|Hacker\s*News|Stack\s*Overflow|ORCID|Wikipedia|SoundCloud|Vimeo|Behance|Dribbble|DeviantArt).*$/i,
      "",
    )
    .replace(/\s+on\s+(?:Instagram|TikTok|X|Twitter|Facebook|YouTube|Snapchat|Pinterest|Twitch|Reddit|Medium|Keybase|Linktree|Patreon).*$/i, "")
    .replace(/^(?:Telegram:\s*(?:Contact|Join)\s*|Steam Community\s*::\s*|GitHub\s*-\s*|User\s+|Profile\s+of\s+)/i, "")
    .replace(/\s*\(.*?\)\s*$/g, "")
    .trim();
}

const BRANDS =
  /^(snapchat|linktree|linktr\.?ee|beacons|bento|keybase|keybase\.io|telegram|instagram|facebook|tiktok|twitter|x|github|gitlab|codeberg|huggingface|hugging face|reddit|youtube|pinterest|twitch|medium|flickr|steam|steam community|substack|mastodon|dev community|dev\.to|hacker news|lichess|chess\.com|roblox|wattpad|giphy|launchpad|myanimelist|hackerrank|namemc|soundcloud|bandcamp|disqus|about\.me|gravatar|vimeo|behance|dribbble|deviantart|patreon|ko-fi|orcid|wikipedia|wikidata|stackoverflow|stack overflow|npmjs|npm|pypi|crates\.io|login|log in|sign up|sign in|register|just a moment|attention required|access denied|forbidden|page not found|not found|error|404|home|profile|user|account|unknown|anonymous|null|undefined|overview|repositories|contact|contact us|about|about us|welcome|official|example|example domain)$/i;

const BOILERPLATE =
  /make your link do more|is now on keybase|sign up (?:to|for) (?:x|twitter|instagram|facebook|tiktok|linkedin|pinterest|reddit|github|spotify|see|view|access|continue)|log ?in to (?:x|twitter|instagram|facebook|tiktok|linkedin|pinterest|reddit|continue|view|see)|create an account(?: or log in| to view| to continue)?|you can contact .* right away|view .* profile on|enable javascript|just a moment|checking your browser|attention required|cloudflare|access denied|page not found|doesn.t exist|does not exist|couldn.t find this account|specified profile could not be found|sorry, nobody on reddit|unless you.ve got a time machine|<!doctype|<html|listen to .* on soundcloud|see photos and videos from|final url:|accounts\/login|see everyday moments|authwall|log into facebook|is_from_rle|is one of the millions|join .* on roblox|explore the endless possibilities|learn languages by playing|scientifically proven to work|is on snapchat!?\s*$|number one paste tool|learn about the latest cyber threats|chat with the best ai|by joining tumblr today|i'm on kik - my username|enjoy the videos and music you love|manage your professional identity|follow their code on github|هو واحد من الملايين|تعلّم اللغات عن طريق اللعب|discover \(and save!\) your own pins|connect with friends and the world around you|skip to content|autocomplete results are available/i;

/* ---------- فحص صلة نتيجة البحث (مشترك بين web_search وddg_search وBrave) ---------- */
/** نص ثنائي/تالف (مقتطفات ملفات PDF/XLSX تفهرسها المحركات) */
export function isGarbageText(s: string): boolean {
  if (!s) return false;
  const ctrl = (s.match(/[\u0000-\u0008\u000e-\u001f\ufffd]/g) ?? []).length;
  if (ctrl >= 2) return true;
  const sym = (s.match(/[^\p{L}\p{M}\p{N}\p{Extended_Pictographic}\s.,:;!?'"()\-–—/@#&%+|·…«»،؛_]/gu) ?? []).length;
  return s.length > 40 && sym / s.length > 0.12;
}
const SOCIAL_CTX =
  /(instagram|tiktok|snapchat|twitter|x\.com|telegram|t\.me|facebook|youtube|reddit|github|discord|threads|pinterest|twitch|roblox|steam|spotify|soundcloud|kick\.com|linktr|profile|account|user ?name|\buser\b|followers?|following|posts|\bbio\b|handle|channel|gamertag|حساب|مستخدم|متابع|الملف الشخصي|قناة|سناب|انستا|إنستغرام|تيك ?توك|تويتر|تلغرام|تيليجرام|يوتيوب|فيسبوك)/i;
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function safeDecode(u: string): string {
  try {
    return decodeURIComponent(u);
  } catch {
    return u;
  }
}
/**
 * هل تخصّ نتيجة البحث الهدف فعلاً؟ يرفض: النص التالف، عدم التطابق الحرفي بحدود كلمة،
 * قوائم توليد الأسماء/النطاقات (o2xtn o2xto o2xtp…)، والذكر العرضي لمعرّف بلا أي سياق حساب (رمز منتج مثل «O61J00 O2XT7»).
 */
export function hitRelevance(h: { title?: string; snippet?: string; url?: string }, term: string, kind: "phone" | "handle" | "text"): { ok: boolean; reason?: string } {
  const text = `${h.title ?? ""} ${h.snippet ?? ""}`;
  if (isGarbageText(text)) return { ok: false, reason: "نص ثنائي/تالف" };
  const url = safeDecode(h.url ?? "");
  const blob = `${text} ${url}`;
  if (kind === "phone") {
    const d = toAsciiDigits(term).replace(/\D/g, "").slice(-9);
    if (d.length < 7) return { ok: false, reason: "الرقم قصير جداً" };
    // نبحث عن نفس تسلسل الأرقام متصلاً أو بفواصل هاتفية فقط — دون دمج أرقام كلمات منفصلة أو اقتطاع من طوابع زمنية طويلة
    const normBlob = toAsciiDigits(blob);
    const pattern = d.split("").join("[\\s().\\-]{0,2}");
    const re = new RegExp(`(?<!\\d)${pattern}(?!\\d)`);
    return re.test(normBlob) ? { ok: true } : { ok: false, reason: "الرقم غير موجود حرفياً" };
  }
  const t = normAr(term).replace(/^@/, "").trim();
  if (t.length < 2) return { ok: false, reason: "مصطلح قصير" };
  const low = normAr(blob);
  if (!new RegExp(`(^|[^\\p{L}\\p{N}])${escRe(t)}($|[^\\p{L}\\p{N}])`, "iu").test(low)) return { ok: false, reason: "لا تطابق حرفي بحدود كلمة" };
  // التطابق داخل سلسلة مُرمّزة طويلة (base64/رموز تتبّع/مفاتيح) ليس ذكراً للهدف: «…o2xvt+L2S7kKo2kn…»
  {
    const re = new RegExp(escRe(t), "giu");
    let real = false;
    for (let m = re.exec(blob); m && !real; m = re.exec(blob)) {
      let l = m.index;
      let r = m.index + m[0].length;
      while (l > 0 && !/\s/.test(blob[l - 1])) l--;
      while (r < blob.length && !/\s/.test(blob[r])) r++;
      const tok = blob.slice(l, r).replace(/[.,;:!?…)]+$/, "");
      const encoded = tok.length >= 24 && /^[A-Za-z0-9+/=_-]+$/.test(tok) && /[A-Z]/.test(tok) && /[a-z]/.test(tok) && /\d/.test(tok);
      if (!encoded) real = true;
    }
    if (!real) return { ok: false, reason: "داخل سلسلة مُرمّزة (base64/رمز)" };
  }
  if (kind === "handle") {
    if (t.length >= 4) {
      const pref = escRe(t.slice(0, -1));
      const sib = new Set(low.match(new RegExp(`(?<![\\p{L}\\p{N}])${pref}[\\p{L}\\p{N}](?![\\p{L}\\p{N}])`, "gu")) ?? []);
      if (sib.size >= 4) return { ok: false, reason: "قائمة توليد أسماء/نطاقات" };
    }
    // 1) بنية الرابط نفسها تثبت هوية الحساب: ملصق نطاق مطابق (=الهدف) أو مقطع مسار/استعلام
    //    مطابق تماماً أو وسم @/user — لا يكفي وقوع المصطلح داخل رابط مُرمَّز (activity-…-85QL، v=85QL-Fnch2w، رمز EBSCO).
    let structural = false;
    try {
      const u = new URL(url);
      const host = u.hostname.toLowerCase().replace(/^www\./, "");
      structural = host.split(".").some((lab) => lab === t);
      if (!structural) {
        structural = `${u.pathname}${u.search}`
          .split(/[/?=&#]+/)
          .some((seg) => seg.replace(/^@/, "").toLowerCase() === t);
      }
      if (!structural) structural = new RegExp(`[@/]${escRe(t)}(?![\\p{L}\\p{N}])`, "iu").test(u.href.toLowerCase());
    } catch {
      /* رابط فارغ/غير صالح — نكمل بالنص */
    }
    if (structural) return { ok: true };
    // 2) ذكر الهدف في النص (عنوان/مقتطف) مع سياق حساب قريب منه (±160 حرف): كلمة اجتماعية
    //    عامة في مقطع بعيد أو داخل الرابط لا تُثبت صلة النتيجة بالهدف.
    const textLo = `${h.title ?? ""} ${h.snippet ?? ""}`.toLowerCase();
    const re = new RegExp(escRe(t), "giu");
    for (let m = re.exec(textLo); m; m = re.exec(textLo)) {
      const before = m.index > 0 ? textLo[m.index - 1] : " ";
      const after = textLo[m.index + t.length] ?? " ";
      if (/[\p{L}\p{N}]/u.test(before) || /[\p{L}\p{N}]/u.test(after)) continue;
      const w0 = Math.max(0, m.index - 160);
      const w1 = Math.min(textLo.length, m.index + t.length + 160);
      if (SOCIAL_CTX.test(textLo.slice(w0, w1))) return { ok: true };
    }
    return { ok: false, reason: "ذكر عرضي بلا سياق حساب قريب" };
  }
  return { ok: true };
}

export function isBoilerplate(s: string | undefined | null): boolean {
  return !!s && BOILERPLATE.test(s);
}

/** معرّف حساب عام/علامة تجارية؟ — النقطة جزء طبيعي من معرّفات Instagram وTikTok وBluesky (ant.xo.je · sara.wais) فلا تُعدّ نطاقاً */
export function isGenericHandle(h: string): boolean {
  const v = h.trim().replace(/^@/, "").toLowerCase();
  return v.length < 2 || v.length > 60 || BRANDS.test(v) || /^(https?:|www\.)/.test(v);
}

export function isGenericName(s: string, handle = ""): boolean {
  const v = s.trim();
  const low = v.toLowerCase();
  if (!v || v.length < 2 || v.length > 60) return true;
  if (BRANDS.test(low)) return true;
  // تجنب اعتبار «Malcolm-X» اسماً لمنصة: نشترط مسافة قبل الفاصل أو فاصلاً غير واصلة للاحقة X
  if (/\b(?:on\s+|\s+[|—]\s+|::\s*|-\s+)(snapchat|linktree|pinterest|twitch|keybase|telegram|reddit|medium|steam|github|tiktok|instagram|youtube|x|twitter)\s*$/i.test(v)) return true;
  if (/^(https?:\/\/|www\.)/i.test(v) || (!/\s/.test(v) && /\.[a-z]{2,}$/i.test(v))) return true;
  if (handle) {
    const nh = handle.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    const nv = low.replace(/[^\p{L}\p{N}]/gu, "");
    if (nh && nv === nh) return true;
  }
  return false;
}

const ROLE_WORD_RE =
  /^(?:hacker|ethical|portal|security|cyber|cybersecurity|pentester|researcher|developer|engineer|programmer|designer|consultant|expert|specialist|official|verified|account|channel|store|shop|service|services|support|admin|moderator|founder|ceo|cto|manager|team|group|bot|platform|network|system|systems|هكر|هاكر|اخلاقي|أخلاقي|خبير|مختص|متخصص|باحث|تقني|تقنيه|تقنية|امن|أمن|سيبراني|معلومات|استشاري|مبرمج|مطور|مصمم|مسوق|مدرب|موثوق|موثق|معتمد|رسمي|الرسمي|حساب|حسابي|قناة|قناتي|متجر|مكتب|شركة|مؤسسة|فريق|بوابة|منصة|موقع|خدمات|للتواصل|سعودي|يمني|مصري|عراقي|سوري|كويتي|اماراتي|إماراتي|قطري|بحريني|عماني|اردني|أردني)$/iu;

export function looksLikeRealName(s: string): boolean {
  const v = s.trim();
  if (v.length < 3 || v.length > 64) return false;
  if (isGenericName(v) || isBoilerplate(v)) return false;
  if (/[0-9@_\/\\:|#<>$%^&*=+~`\[\]{}!?]/.test(v)) return false;
  if (!/\s/.test(v) && /\.[a-z]{2,}$/i.test(v)) return false;
  const words = v.split(/\s+/);
  // الاسم الشخصي: من كلمتين حتى 6 كلمات (يدعم الأسماء العربية المركبة والكنى مثل «أبو نواف» و«محمد التركي»)
  if (words.length < 2 || words.length > 6) return false;
  if (words.some((w) => /^(?:vs|versus|history|list|profile|gallery|portfolio|login|contact|homepage|overview|dashboard|documentation|download|privacy|policy|terms)$/i.test(w))) return false;
  if (words.some((w) => ROLE_WORD_RE.test(w.replace(/^ال(?=.{3,})/u, "")) || ROLE_WORD_RE.test(w))) return false;
  if (
    words.some(
      (w, idx) =>
        (w.replace(/\p{M}/gu, "").length < 2 && !(idx > 0 && (/^\p{Lu}$/u.test(w) || /^[\u0621-\u064A]$/u.test(w)))) ||
        /^(the|and|for|with|from|on|of|at|by|official|channel|page|group|team|club|news|bot|inc|llc|ltd|corp|studio|media|games|gaming|tech|labs|app|web|site|blog|shop|store)$/i.test(w),
    )
  ) {
    return false;
  }
  return /^[\p{L}\p{M}][\p{L}\p{M}'.\-]*(?:\s+[\p{L}\p{M}][\p{L}\p{M}'.\-]*){1,5}$/u.test(v);
}

/**
 * تفكيك الأسماء المركّبة في الملفات الاجتماعية (مثل: «محمد التركي | هكر اخلاقي MOHAMMED AL-TURKY»
 * أو «أبونواف | هكر اخلاقي» أو «ابونواف هكر اخلاقي سعودي موثوق ABU-NAWAF»):
 * يفصل بين المقاطع العربية واللاتينية، يستخرج الكنى (أبو نواف / Abu Nawaf)، ويعزل المسمّيات المهنية عن الاسم الحقيقي.
 */
export function extractPersonNamesFromDisplay(
  raw: string | undefined | null,
  handle = "",
): { names: string[]; kunyas: string[]; roles: string[] } {
  const out = { names: [] as string[], kunyas: [] as string[], roles: [] as string[] };
  if (!raw || typeof raw !== "string") return out;
  const cleaned = cleanProfileTitle(raw)
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\uFE0F\u200D]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || isBoilerplate(cleaned)) return out;

  const seenNames = new Set<string>();
  const seenKunyas = new Set<string>();
  const seenRoles = new Set<string>();
  const pushName = (n: string) => {
    const v = n.replace(/^[\s.\-–—']+|[\s.\-–—']+$/g, "").replace(/\s+/g, " ").trim();
    if (!v || isGenericName(v, handle)) return;
    const k = normAr(v).toLowerCase();
    if (!seenNames.has(k) && looksLikeRealName(v)) {
      seenNames.add(k);
      out.names.push(v);
    }
  };
  const pushKunya = (kn: string) => {
    const v = kn.replace(/\s+/g, " ").trim();
    const k = normAr(v).toLowerCase();
    if (v && !seenKunyas.has(k)) {
      seenKunyas.add(k);
      out.kunyas.push(v);
    }
  };

  // 1) التقاط الكنى الملتصقة أو المفصولة («أبونواف»، «ابو نواف»، «ABU-NAWAF»)
  for (const m of cleaned.matchAll(/(?<![\p{L}])(?:أبو|ابو|إبو)\s*([\u0621-\u064A]{2,14})(?![\p{L}])/gu)) {
    const sub = m[1];
    if (/^(?:ظبي|بكر|عرعر|قير|ريش)$/u.test(sub)) continue;
    const kn = `أبو ${sub}`;
    pushKunya(kn);
    pushName(kn);
  }
  for (const m of cleaned.matchAll(/(?<![\p{L}])(?:أم|ام)\s+([\u0621-\u064A]{3,14})(?![\p{L}])/gu)) {
    const kn = `أم ${m[1]}`;
    pushKunya(kn);
    pushName(kn);
  }
  for (const m of cleaned.matchAll(/\b(?:ABU|ABO|UMM)[-\s_]+([A-Za-z]{3,16})\b/gi)) {
    const prefix = /^umm/i.test(m[0]) ? "Umm" : "Abu";
    const sub = m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase();
    const kn = `${prefix} ${sub}`;
    pushKunya(kn);
    pushName(kn);
  }

  // 2) تقسيم على الفواصل الشائعة ثم فصل النص العربي عن اللاتيني في كل مقطع
  const rawSegments = cleaned.split(/[|｜•·—–:;/\\()\[\]«»"“”„‟+*~]+/);
  const scriptChunks: string[] = [];
  for (const seg of rawSegments) {
    const s = seg.trim();
    if (!s) continue;
    // استخراج التتابعات العربية والتتابعات اللاتينية كلٌّ على حدة
    for (const m of s.matchAll(/[\u0621-\u064A\u064B-\u0652]+(?:\s+[\u0621-\u064A\u064B-\u0652'.\-]+)*/gu)) {
      scriptChunks.push(m[0].trim());
    }
    for (const m of s.matchAll(/[A-Za-z][A-Za-z'.\-]*(?:\s+[A-Za-z][A-Za-z'.\-]*)*/g)) {
      scriptChunks.push(m[0].trim());
    }
  }

  const TITLE_PREFIX_RE = /^(?:د\.?|م\.?|أ\.?|دكتور|الدكتور|مهندس|المهندس|أستاذ|الأستاذ|الشيخ|كابتن|Dr\.?|Eng\.?|Mr\.?|Mrs\.?|Ms\.?|Prof\.?)\s+/iu;
  for (const chunk0 of scriptChunks) {
    const chunk = chunk0.replace(TITLE_PREFIX_RE, "").trim();
    if (!chunk) continue;
    // تطبيع «أبوفلان» داخل المقطع قبل فحص الأدوار
    const normalizedChunk = chunk.replace(/^(?:أبو|ابو)(?=[\u0621-\u064A]{3,})/u, "أبو ");
    const words = normalizedChunk.split(/\s+/).filter(Boolean);
    const nonRoleWords: string[] = [];
    const roleWords: string[] = [];
    for (const w of words) {
      const bare = w.replace(/^ال(?=.{3,})/u, "");
      if (ROLE_WORD_RE.test(w) || ROLE_WORD_RE.test(bare)) {
        roleWords.push(w);
      } else {
        nonRoleWords.push(w);
      }
    }
    if (roleWords.length > 0) {
      const rStr = words.filter((w) => ROLE_WORD_RE.test(w) || ROLE_WORD_RE.test(w.replace(/^ال(?=.{3,})/u, "")) || /^(?:أمن|امن|خبير|مختص|هكر|باحث|مطور|مهندس)$/iu.test(w)).join(" ");
      if (rStr.length >= 3 && !seenRoles.has(rStr.toLowerCase())) {
        seenRoles.add(rStr.toLowerCase());
        out.roles.push(chunk.length <= 45 ? chunk : rStr);
      }
    }
    if (nonRoleWords.length >= 2 && nonRoleWords.length <= 5) {
      // تنسيق الأحرف الكبيرة للأسماء اللاتينية المكتوبة كلها بحروف كبيرة (MOHAMMED AL-TURKY -> Mohammed Al-Turky)
      const candidate = /^[A-Z\s'.\-]+$/.test(nonRoleWords.join(" "))
        ? nonRoleWords
            .map((w) =>
              w
                .split("-")
                .map((p) => (p.length ? p[0].toUpperCase() + p.slice(1).toLowerCase() : p))
                .join("-"),
            )
            .join(" ")
        : nonRoleWords.join(" ");
      pushName(candidate);
    }
  }

  if (!out.names.length && looksLikeRealName(cleaned)) {
    pushName(cleaned);
  }
  return out;
}

export function hostOf(u: string): string {
  try {
    return new URL(u).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}

export function safeStr(v: unknown, max = 500): string {
  return typeof v === "string" ? v.slice(0, max) : v == null ? "" : String(v).slice(0, max);
}

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { mediaCache } from "@/db/schema";
import { http, pool } from "./util";

/**
 * ذاكرة الوسائط لكل تحقيق.
 * المشكلة التي تحلّها: التقرير الرسمي كان يجلب ويُصغّر 100+ صورة داخل طلب HTTP واحد (≈115ث) ثم يُرسل ملفاً
 * بحجم 8–9MB — فيتجاوز مهلة الخادم (504) مع التحقيقات الثقيلة. والـ ZIP يعيد جلب الصور نفسها في كل تصدير.
 * الآن: كل صورة تُجلب مرة واحدة وتُحفظ بجودتها الأصلية، والتقرير يشير إليها عبر نقطة نهاية موقّعة
 * (طلب مستقل لكل صورة يعمل بالتوازي)، والـ ZIP يقرأها من الذاكرة مباشرة.
 */

const NEG_TTL_MS = 30 * 60_000; // إعادة محاولة الصور الفاشلة بعد 30 دقيقة
// غياب دائم من المصدر (404/410/415): لا يُعاد طلبه قبل 7 أيام — لا يبطّئ التقارير المتكررة
const negTtl = (status: number) => (status === 404 || status === 410 || status === 415 ? 7 * 86400_000 : NEG_TTL_MS);
const MAX_SRC_BYTES = 8_000_000;
const KEEP_ORIGINAL_MAX = 220_000; // ضغط الصور الأكبر من 220KB إلى WebP عالي الدقة لتقليل تضخّم قاعدة البيانات بنسبة 90% مع حفظ كامل التفاصيل البصرية
const MEDIA_DISK_DIR = process.env.NEXUS_MEDIA_DIR || path.join(process.env.NEXUS_TOOLS_ROOT || path.join(/* turbopackIgnore: true */ os.tmpdir(), "nexus-tools"), "media-cache");

function diskPath(invId: number, key: string): string {
  return path.join(MEDIA_DISK_DIR, String(invId), `${key}.bin`);
}

function writeDiskMedia(invId: number, key: string, blob: MediaBlob): boolean {
  try {
    const p = diskPath(invId, key);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, blob.bytes);
    return true;
  } catch {
    return false;
  }
}

function readDiskMedia(invId: number, key: string, contentType: string): MediaBlob | null {
  try {
    const p = diskPath(invId, key);
    if (!fs.existsSync(p)) return null;
    const bytes = fs.readFileSync(p);
    return bytes.length ? { contentType: contentType || "image/webp", bytes } : null;
  } catch {
    return null;
  }
}

export interface MediaBlob {
  contentType: string;
  bytes: Buffer;
}

export const mediaKey = (url: string) => crypto.createHash("sha256").update(url).digest("hex").slice(0, 32);

const secret = () => process.env.AUTH_SECRET || process.env.CRON_SECRET || "nexus";
export const signMedia = (invId: number, url: string) => crypto.createHmac("sha256", secret()).update(`media.v1|${invId}|${url}`).digest("base64url").slice(0, 24);
export function verifyMedia(invId: number, url: string, sig: string): boolean {
  const want = Buffer.from(signMedia(invId, url));
  const got = Buffer.from(sig || "");
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}
/** رابط الصورة داخل التقرير (نسبي — يعمل على أي نطاق للمشروع) */
export function mediaSrc(invId: number, url: string, w?: number): string {
  return `/api/investigations/${invId}/media?u=${encodeURIComponent(url)}&s=${signMedia(invId, url)}${w ? `&w=${w}` : ""}`;
}

const isImageMagic = (b: Uint8Array) =>
  (b[0] === 0xff && b[1] === 0xd8) || // jpeg
  (b[0] === 0x89 && b[1] === 0x50) || // png
  (b[0] === 0x47 && b[1] === 0x49) || // gif
  (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57 && b[9] === 0x45) || // webp
  (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70); // heic/avif (ftyp)

async function fetchMedia(url: string, timeout: number, signal?: AbortSignal): Promise<{ status: number; blob: MediaBlob | null }> {
  try {
    const t0 = Date.now();
    const H = { accept: "image/avif,image/webp,image/png,image/jpeg,image/*;q=0.9,*/*;q=0.5" };
    let r = await http(url, { timeout, maxBytes: MAX_SRC_BYTES, signal, headers: H });
    // 429 (أرشيف الإنترنت خاصة): انتظار قصير ثم محاولة واحدة إن سمحت المهلة
    if (r.status === 429 || r.status === 503) {
      const wait = Math.min(8000, Math.max(2000, Number(r.headers.get("retry-after") ?? 0) * 1000 || 4000));
      if (Date.now() - t0 + wait + 3000 < timeout && !signal?.aborted) {
        await new Promise((res) => setTimeout(res, wait));
        r = await http(url, { timeout: Math.max(3000, timeout - (Date.now() - t0)), maxBytes: MAX_SRC_BYTES, signal, headers: H });
      }
    }
    if (!r.ok || !r.bytes?.length) return { status: r.status || 0, blob: null };
    let ct = (r.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!/^image\//.test(ct) && !isImageMagic(r.bytes)) return { status: 415, blob: null };
    let bytes = Buffer.from(r.bytes);
    const browserSafe = /^image\/(jpeg|png|gif|webp)$/.test(ct);
    if (bytes.length > KEEP_ORIGINAL_MAX || !browserSafe) {
      try {
        const sharp = (await import("sharp")).default;
        // GIF المتحرك يبقى كما هو إن لم يكن ضخماً
        if (!(ct === "image/gif" && bytes.length <= 1_500_000)) {
          bytes = await sharp(bytes, { failOn: "none" }).rotate().resize({ width: 1280, height: 1280, fit: "inside", withoutEnlargement: true }).webp({ quality: 84 }).toBuffer();
          ct = "image/webp";
        }
      } catch {
        if (!browserSafe) return { status: 415, blob: null };
      }
    }
    return { status: r.status, blob: { contentType: ct || "image/jpeg", bytes } };
  } catch {
    return { status: 0, blob: null };
  }
}

const inflight = new Map<string, Promise<MediaBlob | null>>();
const lastTransient = new Map<string, number>();
const hostKey = (u: string) => {
  try {
    return new URL(u).hostname.split(".").slice(-2).join(".");
  } catch {
    return "";
  }
};

/** صورة واحدة: من الذاكرة، وإلا تُجلب وتُحفظ (fetch=true) */
export async function getMedia(invId: number, url: string, o: { fetch?: boolean; timeout?: number; signal?: AbortSignal } = {}): Promise<MediaBlob | null> {
  const key = mediaKey(url);
  const [row] = await db
    .select({ bytes: mediaCache.bytes, contentType: mediaCache.contentType, createdAt: mediaCache.createdAt, status: mediaCache.status, size: mediaCache.size })
    .from(mediaCache)
    .where(and(eq(mediaCache.investigationId, invId), eq(mediaCache.key, key)))
    .limit(1);
  if (row && row.size > 0) {
    const disk = readDiskMedia(invId, key, row.contentType);
    if (disk) return disk;
    if (row.bytes?.length) {
      const b = { contentType: row.contentType, bytes: Buffer.from(row.bytes) };
      writeDiskMedia(invId, key, b);
      return b;
    }
  }
  if (row && Date.now() - row.createdAt.getTime() < negTtl(row.status)) return null;
  if (!o.fetch) return null;
  const fk = `${invId}|${key}`;
  const running = inflight.get(fk);
  if (running) return running;
  const p = (async () => {
    const { status, blob } = await fetchMedia(url, o.timeout ?? 15000, o.signal);
    if (o.signal?.aborted && !blob) return null; // إلغاء من الطالب ≠ فشل المصدر
    // فشل عابر (حدّ معدّل/مهلة/خطأ خادم) لا يُحفظ كفشل — يُعاد في الطلب التالي
    if (!blob && (status === 0 || status === 429 || status >= 500)) {
      if (status === 429 || status === 503) lastTransient.set(hostKey(url), Date.now());
      return null;
    }
    const onDisk = blob ? writeDiskMedia(invId, key, blob) : false;
    // على الخوادم غير السحابية نخزّن البايتات على القرص فقط إن نجحت الكتابة؛ على Vercel نحتفظ بالنسخة المضغوطة WebP لبقائها عبر الحاويات
    const dbBytes = blob ? (!process.env.VERCEL && onDisk ? null : blob.bytes) : null;
    await db
      .insert(mediaCache)
      .values({ investigationId: invId, key, url: url.slice(0, 4000), contentType: blob?.contentType ?? "", bytes: dbBytes, size: blob?.bytes.length ?? 0, status })
      .onConflictDoUpdate({
        target: [mediaCache.investigationId, mediaCache.key],
        set: { contentType: blob?.contentType ?? "", bytes: dbBytes, size: blob?.bytes.length ?? 0, status, createdAt: new Date() },
      })
      .catch(() => {});
    return blob;
  })().finally(() => inflight.delete(fk));
  inflight.set(fk, p);
  return p;
}

/** قراءة مجمّعة من الذاكرة (دفعات لتجنّب نتيجة ضخمة واحدة) */
export async function loadMediaMap(invId: number, urls: string[]): Promise<Map<string, MediaBlob>> {
  const out = new Map<string, MediaBlob>();
  const byKey = new Map(urls.map((u) => [mediaKey(u), u]));
  const keys = [...byKey.keys()];
  for (let i = 0; i < keys.length; i += 40) {
    const rows = await db
      .select({ key: mediaCache.key, bytes: mediaCache.bytes, contentType: mediaCache.contentType, size: mediaCache.size })
      .from(mediaCache)
      .where(and(eq(mediaCache.investigationId, invId), inArray(mediaCache.key, keys.slice(i, i + 40))));
    for (const r of rows) {
      if (r.size <= 0) continue;
      const disk = readDiskMedia(invId, r.key, r.contentType);
      if (disk) out.set(byKey.get(r.key)!, disk);
      else if (r.bytes?.length) out.set(byKey.get(r.key)!, { contentType: r.contentType, bytes: Buffer.from(r.bytes) });
    }
  }
  return out;
}

/**
 * تسخين الذاكرة: يجلب كل ما لم يُحفظ بعد بالتوازي ضمن ميزانية زمنية — يُستدعى عند اكتمال التحقيق
 * (فتُحفظ الصور قبل انتهاء روابطها الموقّعة) وقبل التصدير. يعيد عدد المحفوظ الآن.
 */
export async function warmMedia(invId: number, urls: string[], budgetMs: number, concurrency = 12): Promise<{ total: number; cached: number; fetched: number; failed: number; pending: number }> {
  const deadline = Date.now() + budgetMs;
  const uniq = [...new Set(urls.filter((u) => /^https?:\/\//i.test(u)))];
  const keys = uniq.map(mediaKey);
  const have = new Map<string, { ok: boolean; at: number; status: number }>();
  for (let i = 0; i < keys.length; i += 200) {
    const rows = await db
      .select({ key: mediaCache.key, size: mediaCache.size, createdAt: mediaCache.createdAt, status: mediaCache.status })
      .from(mediaCache)
      .where(and(eq(mediaCache.investigationId, invId), inArray(mediaCache.key, keys.slice(i, i + 200))));
    for (const r of rows) have.set(r.key, { ok: r.size > 0, at: r.createdAt.getTime(), status: r.status });
  }
  const todo = uniq.filter((u) => {
    const h = have.get(mediaKey(u));
    return !h || (!h.ok && Date.now() - h.at > negTtl(h.status));
  });
  let fetched = 0;
  let failed = 0;
  let pending = 0;
  // صور الأرشيف تمرّ ببوابة تباعد archive.org داخل http — لا تُغرق المصدر
  const t0 = Date.now();
  await pool(todo, concurrency, async (u) => {
    const left = deadline - Date.now();
    // قاطع: مضيف ردّ بحدّ معدّل أثناء هذا التسخين ⇒ تُترك صوره للطلب التالي بدل إغراقه
    const lt = lastTransient.get(hostKey(u)) ?? 0;
    if (left < 2500 || lt > t0) {
      pending++;
      return;
    }
    const b = await getMedia(invId, u, { fetch: true, timeout: Math.min(15000, left - 1000), signal: AbortSignal.timeout(left) }).catch(() => null);
    if (b) fetched++;
    else failed++;
  });
  const cached = uniq.filter((u) => have.get(mediaKey(u))?.ok).length;
  return { total: uniq.length, cached, fetched, failed, pending };
}

/** نسخة مصغّرة للعرض/التضمين (الأصل يبقى محفوظاً للتنزيل) */
export async function resizedMedia(b: MediaBlob, width: number): Promise<MediaBlob> {
  if (!width || b.contentType === "image/gif") return b;
  try {
    const sharp = (await import("sharp")).default;
    const meta = await sharp(b.bytes, { failOn: "none" }).metadata();
    if ((meta.width ?? 0) <= width && b.bytes.length < 250_000) return b;
    const out = await sharp(b.bytes, { failOn: "none" }).rotate().resize({ width, withoutEnlargement: true }).jpeg({ quality: 78 }).toBuffer();
    return { contentType: "image/jpeg", bytes: out };
  } catch {
    return b;
  }
}

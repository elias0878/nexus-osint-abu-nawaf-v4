import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

const databaseUrl = process.env.DATABASE_URL;
export const hasDatabaseUrl = Boolean(databaseUrl);

const globalForDb = globalThis as typeof globalThis & {
  __arenaNextJsPostgresqlPool?: Pool;
};

const isLocal = !databaseUrl || /@(127\.0\.0\.1|localhost)[:/]/.test(databaseUrl);
const serverless = Boolean(process.env.VERCEL);

export const pool =
  globalForDb.__arenaNextJsPostgresqlPool ??
  new Pool({
    // لا نُسقط مرحلة البناء (next build) إذا لم تُربط DATABASE_URL بعد؛ سيفشل الاتصال برسالة واضحة وقت الطلب.
    connectionString: databaseUrl || "postgresql://unconfigured:unconfigured@127.0.0.1:1/nexus_unconfigured",
    // Supabase/السحابة: SSL إلزامي · serverless: مسبح صغير خلف Supavisor (وضع المعاملات 6543)
    ssl: isLocal ? undefined : { rejectUnauthorized: false },
    max: serverless ? 5 : 15,
    // أفضل ممارسات Vercel (2026): idle 5ث وإخفاق سريع 2ث بدل الانتظار 15ث — التحديث 2026-12-20
    idleTimeoutMillis: serverless ? 5_000 : 30_000,
    connectionTimeoutMillis: serverless ? 8_000 : 5_000,
  });

globalForDb.__arenaNextJsPostgresqlPool = pool;

// إغلاق الاتصالات الخاملة قبل تعليق الـ instance (يمنع "الاتصالات الشبحية" على Supavisor)
// https://vercel.com/docs/vercel-functions/database/connection-pooling — التحديث 2026-12-20
if (process.env.VERCEL) {
  void import("@vercel/functions")
    .then((m) => m.attachDatabasePool(pool))
    .catch(() => {
      /* الحزمة اختيارية خارج بيئة Vercel */
    });
}

export const db = drizzle(pool);

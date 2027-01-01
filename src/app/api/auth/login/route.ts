import { NextResponse } from "next/server";
import { and, eq, gt, sql } from "drizzle-orm";
import { db } from "@/db";
import { authEvents, users } from "@/db/schema";
import { hashPassword, verifyPassword } from "@/lib/auth/password";
import { audit, clientIp } from "@/lib/auth/server";
import { cookieOptions, newSession, SESSION_COOKIE } from "@/lib/auth/token";
import { publicUser } from "@/lib/auth/users";

export const dynamic = "force-dynamic";

const MAX_FAILS = 5;
const LOCK_MIN = 15;
const IP_LIMIT = 25;
let dummyHash: string | null = null;

export async function POST(req: Request) {
  let body: { email?: string; password?: string; remember?: boolean };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "طلب غير صالح" }, { status: 400 });
  }
  const email = String(body.email ?? "").trim().toLowerCase().slice(0, 200);
  const password = String(body.password ?? "");
  if (!email || !password) return NextResponse.json({ error: "أدخل البريد وكلمة المرور" }, { status: 400 });

  // حدّ المحاولات لكل عنوان IP (ضد التخمين الموزّع على حسابات متعددة)
  const ip = clientIp(req);
  if (ip) {
    const [{ n }] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(authEvents)
      .where(and(eq(authEvents.event, "login_failed"), eq(authEvents.ip, ip), gt(authEvents.createdAt, sql`now() - interval '15 minutes'`)));
    if (n >= IP_LIMIT) return NextResponse.json({ error: "محاولات كثيرة من هذا العنوان — حاول بعد 15 دقيقة" }, { status: 429 });
  }

  const [u] = await db.select().from(users).where(eq(users.email, email)).limit(1);
  if (!u) {
    dummyHash ??= await hashPassword("nexus-dummy-password-0");
    await verifyPassword(password, dummyHash); // زمن متكافئ: لا يكشف وجود البريد
    await audit(req, { email, event: "login_failed", detail: "بريد غير مسجّل" });
    return NextResponse.json({ error: "البريد أو كلمة المرور غير صحيحة" }, { status: 401 });
  }
  if (u.lockedUntil && u.lockedUntil.getTime() > Date.now()) {
    const mins = Math.ceil((u.lockedUntil.getTime() - Date.now()) / 60000);
    await audit(req, { userId: u.id, email, event: "login_blocked", detail: "الحساب مقفل مؤقتاً" });
    return NextResponse.json({ error: `الحساب مقفل مؤقتاً بسبب محاولات فاشلة — حاول بعد ${mins} دقيقة` }, { status: 423 });
  }
  const okPw = await verifyPassword(password, u.passwordHash);
  if (!okPw) {
    const fails = u.failedLogins + 1;
    if (fails >= MAX_FAILS) {
      await db.update(users).set({ failedLogins: 0, lockedUntil: new Date(Date.now() + LOCK_MIN * 60000) }).where(eq(users.id, u.id));
      await audit(req, { userId: u.id, email, event: "login_locked", detail: `${MAX_FAILS} محاولات فاشلة متتالية — قفل ${LOCK_MIN} دقيقة` });
      return NextResponse.json({ error: `تم قفل الحساب ${LOCK_MIN} دقيقة بعد ${MAX_FAILS} محاولات فاشلة` }, { status: 423 });
    }
    await db.update(users).set({ failedLogins: fails }).where(eq(users.id, u.id));
    await audit(req, { userId: u.id, email, event: "login_failed", detail: `كلمة مرور خاطئة (${fails}/${MAX_FAILS})` });
    return NextResponse.json({ error: "البريد أو كلمة المرور غير صحيحة", remaining: MAX_FAILS - fails }, { status: 401 });
  }
  if (!u.active) {
    await audit(req, { userId: u.id, email, event: "login_blocked", detail: "الحساب معطّل" });
    return NextResponse.json({ error: "هذا الحساب معطّل — تواصل مع مدير النظام" }, { status: 403 });
  }
  const [fresh] = await db.update(users).set({ failedLogins: 0, lockedUntil: null, lastLoginAt: new Date(), lastLoginIp: ip || null }).where(eq(users.id, u.id)).returning();
  const s = newSession(u.id, u.sessionVersion, Boolean(body.remember));
  await audit(req, { userId: u.id, email, event: "login_ok", detail: body.remember ? "تذكّرني (30 يوماً)" : "جلسة 12 ساعة" });
  const res = NextResponse.json({ ok: true, user: publicUser(fresh), mustChangePassword: fresh.mustChangePassword, sessionToken: s.token });
  res.cookies.set(SESSION_COOKIE, s.token, cookieOptions(s.maxAge, req));
  return res;
}

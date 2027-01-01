import { NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { users } from "@/db/schema";
import { hashPassword, passwordProblem, verifyPassword } from "@/lib/auth/password";
import { audit, reqUser } from "@/lib/auth/server";
import { cookieOptions, newSession, SESSION_COOKIE } from "@/lib/auth/token";

export const dynamic = "force-dynamic";

/** تغيير كلمة المرور الشخصية: يُبطل كل الجلسات الأخرى ويُبقي الجلسة الحالية بإصدار رمز جديد */
export async function POST(req: Request) {
  const r = reqUser(req);
  if (!r) return NextResponse.json({ error: "يلزم تسجيل الدخول" }, { status: 401 });
  let body: { current?: string; next?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "طلب غير صالح" }, { status: 400 });
  }
  const [u] = await db.select().from(users).where(eq(users.id, r.id)).limit(1);
  if (!u) return NextResponse.json({ error: "المستخدم غير موجود" }, { status: 404 });
  if (!(await verifyPassword(String(body.current ?? ""), u.passwordHash))) return NextResponse.json({ error: "كلمة المرور الحالية غير صحيحة" }, { status: 400 });
  const next = String(body.next ?? "");
  const prob = passwordProblem(next, u.email);
  if (prob) return NextResponse.json({ error: prob }, { status: 400 });
  if (await verifyPassword(next, u.passwordHash)) return NextResponse.json({ error: "اختر كلمة مرور مختلفة عن الحالية" }, { status: 400 });
  const [fresh] = await db
    .update(users)
    .set({ passwordHash: await hashPassword(next), mustChangePassword: false, sessionVersion: sql`${users.sessionVersion} + 1`, updatedAt: new Date() })
    .where(eq(users.id, u.id))
    .returning();
  await audit(req, { userId: u.id, email: u.email, event: "password_changed", actor: u.email, detail: "تغيير ذاتي — أُنهيت الجلسات الأخرى" });
  const s = newSession(fresh.id, fresh.sessionVersion, false);
  const res = NextResponse.json({ ok: true, sessionToken: s.token });
  res.cookies.set(SESSION_COOKIE, s.token, cookieOptions(s.maxAge, req));
  return res;
}

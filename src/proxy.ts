// بوابة المصادقة الإلزامية: لا صفحة ولا واجهة برمجية بدون جلسة صالحة.
// - يدعم الكوكي القياسي (HttpOnly) + ترويسة x-nexus-session / معامل _nst الموقَّع HMAC-SHA256 لضمان عمل المعاينات المضمّنة (iframe) حتى عند حظر المتصفح لكوكيز الطرف الثالث.
import { NextResponse, type NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { users } from "@/db/schema";
import { decisionCaps, effectiveCaps } from "@/lib/auth/perms";
import { cookieOptions, newSession, SESSION_COOKIE, SESSION_TTL_SEC, verifySession } from "@/lib/auth/token";

const PUBLIC_PATHS = [/^\/login(?:\/|$)/, /^\/api\/auth\/login$/, /^\/api\/health(?:\/|$)/, /^\/api\/cron\//, /^\/api\/investigations\/\d+\/continue$/, /^\/brand\//, /^\/favicon\.ico$/, /^\/robots\.txt$/];
const PASSWORD_PATHS = [/^\/account(?:\/|$)/, /^\/api\/auth\//];
const IDENTITY_HEADERS = ["x-nexus-uid", "x-nexus-role", "x-nexus-user", "x-nexus-email", "x-nexus-owner", "x-nexus-caps", "x-nexus-decide"];

type U = typeof users.$inferSelect;
const cache = new Map<number, { at: number; u: U | null }>();
const TTL = 15_000;

async function loadUser(id: number): Promise<U | null> {
  const c = cache.get(id);
  if (c && Date.now() - c.at < TTL) return c.u;
  const [u] = await db.select().from(users).where(eq(users.id, id)).limit(1);
  cache.set(id, { at: Date.now(), u: u ?? null });
  if (cache.size > 500) cache.delete(cache.keys().next().value as number);
  return u ?? null;
}

function deny(req: NextRequest, reason: string, clear = true) {
  const p = req.nextUrl.pathname;
  let res: NextResponse;
  if (p.startsWith("/api/")) {
    res = NextResponse.json({ error: reason === "must_change_password" ? "يجب تغيير كلمة المرور أولاً" : "يلزم تسجيل الدخول", code: reason }, { status: reason === "must_change_password" ? 403 : 401 });
  } else {
    const url = req.nextUrl.clone();
    url.searchParams.delete("_nst");
    const cleanSearch = url.search;
    url.pathname = reason === "must_change_password" ? "/account" : "/login";
    url.search = reason === "must_change_password" ? "?force=1" : p && p !== "/" ? `?next=${encodeURIComponent(p + cleanSearch)}` : "";
    res = NextResponse.redirect(url);
  }
  if (clear && reason !== "must_change_password" && req.cookies.get(SESSION_COOKIE)) {
    res.cookies.set(SESSION_COOKIE, "", cookieOptions(0, req));
  }
  return res;
}

export async function proxy(req: NextRequest) {
  const path = req.nextUrl.pathname;
  const headers = new Headers(req.headers);
  for (const h of IDENTITY_HEADERS) headers.delete(h);

  const cookieTok = req.cookies.get(SESSION_COOKIE)?.value;
  const headerTok = req.headers.get("x-nexus-session");
  const queryTok = req.nextUrl.searchParams.get("_nst");
  const tok = cookieTok || headerTok || queryTok || undefined;
  const sess = verifySession(tok);

  if (PUBLIC_PATHS.some((r) => r.test(path))) {
    if (sess && path === "/login") {
      const u = await loadUser(sess.u).catch(() => null);
      if (u && u.active && u.sessionVersion === sess.v) {
        const dest = new URL(req.nextUrl.searchParams.get("next") || "/", req.url);
        if (!cookieTok && tok) dest.searchParams.set("_nst", tok);
        return NextResponse.redirect(dest);
      }
    }
    return NextResponse.next({ request: { headers } });
  }

  if (!sess) return deny(req, tok ? "session_invalid" : "unauthenticated", Boolean(cookieTok));
  let u: U | null;
  try {
    u = await loadUser(sess.u);
  } catch {
    return NextResponse.json({ error: "تعذّر التحقق من الجلسة (قاعدة البيانات)" }, { status: 503 });
  }
  if (!u || !u.active || u.sessionVersion !== sess.v) return deny(req, "session_revoked", Boolean(cookieTok));
  if (u.mustChangePassword && !PASSWORD_PATHS.some((r) => r.test(path))) return deny(req, "must_change_password", false);

  const caps = effectiveCaps({ role: u.role, isOwner: u.isOwner, permissions: u.permissions });
  const decide = decisionCaps({ role: u.role, isOwner: u.isOwner, permissions: u.permissions }, caps);
  headers.set("x-nexus-uid", String(u.id));
  headers.set("x-nexus-role", u.isOwner ? "admin" : u.role);
  headers.set("x-nexus-user", encodeURIComponent(u.name || u.email));
  headers.set("x-nexus-email", encodeURIComponent(u.email));
  headers.set("x-nexus-owner", u.isOwner ? "1" : "0");
  headers.set("x-nexus-caps", caps.join(","));
  headers.set("x-nexus-decide", decide.join(","));

  const res = NextResponse.next({ request: { headers } });
  const now = Math.floor(Date.now() / 1000);
  if (sess.e - now < (sess.e - sess.i) / 2) {
    const n = newSession(u.id, u.sessionVersion, Boolean(sess.r));
    res.cookies.set(SESSION_COOKIE, n.token, cookieOptions(n.maxAge, req));
  } else if (queryTok && !cookieTok && tok) {
    res.cookies.set(SESSION_COOKIE, tok, cookieOptions(Math.max(60, sess.e - now || SESSION_TTL_SEC), req));
  }
  return res;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|brand/|favicon.ico).*)"],
};

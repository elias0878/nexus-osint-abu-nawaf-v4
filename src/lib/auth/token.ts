// رمز الجلسة الموقَّع (HMAC-SHA256) — يحمل رقم المستخدم ونسخة الجلسة وتاريخ الانتهاء.
// نسخة الجلسة تُقارن بقاعدة البيانات في كل طلب (عبر proxy) → التعطيل/الخروج القسري/تغيير كلمة المرور يُبطل الرمز فوراً.
import crypto from "node:crypto";

export const SESSION_COOKIE = "nexus_session";
export const SESSION_TTL_SEC = 12 * 3600;
export const REMEMBER_TTL_SEC = 30 * 24 * 3600;

export interface SessionPayload {
  u: number; // user id
  v: number; // session version
  i: number; // issued at (sec)
  e: number; // expires at (sec)
  r?: 1; // remember me
}

function secret(): string {
  const s = process.env.AUTH_SECRET;
  if (!s || s.length < 32) throw new Error("AUTH_SECRET غير مضبوط (32 حرفاً على الأقل)");
  return s;
}

const b64 = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export function signSession(p: SessionPayload): string {
  const body = b64(JSON.stringify(p));
  const mac = crypto.createHmac("sha256", secret()).update(`v1.${body}`).digest("base64url");
  return `v1.${body}.${mac}`;
}

export function verifySession(tok: string | undefined | null): SessionPayload | null {
  if (!tok) return null;
  const [ver, body, mac] = tok.split(".");
  if (ver !== "v1" || !body || !mac) return null;
  let expect: string;
  try {
    expect = crypto.createHmac("sha256", secret()).update(`v1.${body}`).digest("base64url");
  } catch {
    return null;
  }
  const a = Buffer.from(mac);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as SessionPayload;
    if (!Number.isInteger(p.u) || !Number.isInteger(p.v) || typeof p.e !== "number") return null;
    if (p.e * 1000 < Date.now()) return null;
    return p;
  } catch {
    return null;
  }
}

export function newSession(uid: number, sv: number, remember: boolean): { token: string; maxAge: number } {
  const now = Math.floor(Date.now() / 1000);
  const ttl = remember ? REMEMBER_TTL_SEC : SESSION_TTL_SEC;
  return { token: signSession({ u: uid, v: sv, i: now, e: now + ttl, ...(remember ? { r: 1 as const } : {}) }), maxAge: ttl };
}

export function cookieOptions(maxAge: number, req?: Request) {
  const host = (req?.headers.get("x-forwarded-host") || req?.headers.get("host") || "").toLowerCase();
  const proto = (req?.headers.get("x-forwarded-proto") || "").toLowerCase();
  const origin = (req?.headers.get("origin") || req?.headers.get("referer") || "").toLowerCase();
  const fetchSite = (req?.headers.get("sec-fetch-site") || "").toLowerCase();
  const fetchDest = (req?.headers.get("sec-fetch-dest") || "").toLowerCase();
  const isPlainLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) && proto !== "https" && !origin.startsWith("https://");
  const isIframeOrCrossSite =
    fetchSite === "cross-site" ||
    fetchDest === "iframe" ||
    /\.e2b\.(?:app|dev)|\.arena\.|arenapreview/i.test(host) ||
    process.env.NEXUS_IFRAME_PREVIEW === "1";

  if (!isPlainLocal && isIframeOrCrossSite) {
    return { httpOnly: true, secure: true, sameSite: "none" as const, partitioned: true, path: "/", maxAge };
  }
  return { httpOnly: true, secure: !isPlainLocal && process.env.NODE_ENV === "production", sameSite: "lax" as const, path: "/", maxAge };
}

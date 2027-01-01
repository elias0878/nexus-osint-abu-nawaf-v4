"use client";
// مساعد الواجهة: هوية المستخدم المسجّل وصلاحياته + دعم الجلسة داخل المعاينات المضمّنة (iframe) عند حظر كوكيز الطرف الثالث
import { useEffect, useState } from "react";
import type { ActionId, RoleId } from "@/lib/roles";

export const SESSION_STORAGE_KEY = "nexus_session_tok";

export interface Me {
  id: number;
  email: string;
  name: string;
  role: RoleId;
  roleName: string;
  isOwner: boolean;
  caps: ActionId[];
  decide: ActionId[];
  mustChangePassword: boolean;
  lastLoginAt: string | null;
}

export function getClientSessionToken(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage.getItem(SESSION_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function setClientSessionToken(tok: string | null | undefined) {
  if (typeof window === "undefined") return;
  try {
    if (tok) window.sessionStorage.setItem(SESSION_STORAGE_KEY, tok);
    else window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

export function withSessionUrl(url: string): string {
  const tok = getClientSessionToken();
  if (!tok || !url.startsWith("/") || url.startsWith("/login")) return url;
  try {
    const u = new URL(url, window.location.origin);
    u.searchParams.set("_nst", tok);
    return u.pathname + u.search + u.hash;
  } catch {
    return url;
  }
}

let meCache: Me | null = null;
let mePromise: Promise<Me | null> | null = null;

export function loadMe(force = false): Promise<Me | null> {
  if (!force && meCache) return Promise.resolve(meCache);
  if (!force && mePromise) return mePromise;
  const tok = getClientSessionToken();
  const headers: Record<string, string> = tok ? { "x-nexus-session": tok } : {};
  mePromise = fetch("/api/auth/me", { cache: "no-store", headers })
    .then(async (r) => {
      if (r.status === 401) {
        setClientSessionToken(null);
        redirectToLogin();
        return null;
      }
      return r.ok ? ((await r.json()) as Me) : null;
    })
    .catch(() => null)
    .then((m) => {
      meCache = m;
      mePromise = null;
      if (typeof window !== "undefined") window.dispatchEvent(new Event("nexus-me"));
      return m;
    });
  return mePromise;
}

export function useMe(): Me | null {
  const [me, setMe] = useState<Me | null>(meCache);
  useEffect(() => {
    let alive = true;
    void loadMe().then((m) => alive && setMe(m));
    const f = () => setMe(meCache);
    window.addEventListener("nexus-me", f);
    return () => {
      alive = false;
      window.removeEventListener("nexus-me", f);
    };
  }, []);
  return me;
}

export function useRole(): [RoleId, string] {
  const me = useMe();
  return [me?.role ?? ("operator" as RoleId), me?.name || me?.email || ""];
}

export function useCan(action: ActionId): boolean {
  const me = useMe();
  return Boolean(me?.caps.includes(action));
}

export function hardNav(url: string) {
  if (url.startsWith("/login")) {
    window.location.href = url;
    return;
  }
  window.location.href = withSessionUrl(url);
}

function redirectToLogin() {
  if (typeof window === "undefined" || window.location.pathname.startsWith("/login")) return;
  const u = new URL(window.location.href);
  u.searchParams.delete("_nst");
  window.location.href = `/login?next=${encodeURIComponent(u.pathname + u.search)}`;
}

export async function logout() {
  const tok = getClientSessionToken();
  setClientSessionToken(null);
  meCache = null;
  await fetch("/api/auth/logout", {
    method: "POST",
    headers: tok ? { "x-nexus-session": tok } : undefined,
  }).catch(() => {});
  window.location.href = "/login";
}

export function roleHeaders(): Record<string, string> {
  const tok = getClientSessionToken();
  return tok ? { "x-nexus-session": tok } : {};
}

export interface ApiResult<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  data: T & { error?: string; message?: string; pendingApproval?: boolean; approvalId?: number };
  pendingApproval: boolean;
}

export async function api<T = Record<string, unknown>>(url: string, init: { method?: string; body?: unknown } = {}): Promise<ApiResult<T>> {
  const r = await fetch(url, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers: { "content-type": "application/json", ...roleHeaders() },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    cache: "no-store",
  });
  const data = (await r.json().catch(() => ({}))) as ApiResult<T>["data"];
  if (r.status === 401) {
    setClientSessionToken(null);
    redirectToLogin();
  }
  if (r.status === 403 && (data as { code?: string })?.code === "must_change_password" && typeof window !== "undefined") hardNav("/account?force=1");
  return { ok: r.ok, status: r.status, data, pendingApproval: r.status === 202 && Boolean(data?.pendingApproval) };
}

export async function apiOrThrow<T = Record<string, unknown>>(url: string, init: { method?: string; body?: unknown } = {}) {
  const r = await api<T>(url, init);
  if (!r.ok) throw new Error(r.data?.error ?? `HTTP ${r.status}`);
  return r;
}

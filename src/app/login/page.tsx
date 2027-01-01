"use client";
// صفحة الدخول — لا تسجيل ذاتي: الحسابات يُنشئها المالك أو من يملك صلاحية «إدارة المستخدمين»
import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { getClientSessionToken, hardNav, setClientSessionToken } from "@/lib/client";

function LoginForm() {
  const sp = useSearchParams();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(true);
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [isPreviewHost, setIsPreviewHost] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const h = window.location.hostname.toLowerCase();
    if (h !== "nexus-abu-nawaf.vercel.app" && !h.endsWith(".abunawaf.com")) {
      setIsPreviewHost(true);
    }
    // استعادة الجلسة تلقائياً عند تحديث الصفحة داخل معاينة تحظر كوكيز الطرف الثالث
    const existing = getClientSessionToken();
    if (!existing) return;
    fetch("/api/auth/me", { cache: "no-store", headers: { "x-nexus-session": existing } })
      .then((r) => {
        if (r.ok) {
          const next = sp.get("next");
          hardNav(next && next.startsWith("/") && !next.startsWith("//") ? next : "/");
        } else {
          setClientSessionToken(null);
        }
      })
      .catch(() => {});
  }, [sp]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      const r = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password, remember }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        setErr(d.error ?? `HTTP ${r.status}`);
        return;
      }
      if (typeof d.sessionToken === "string" && d.sessionToken) {
        setClientSessionToken(d.sessionToken);
      }
      const next = sp.get("next");
      hardNav(d.mustChangePassword ? "/account?force=1" : next && next.startsWith("/") && !next.startsWith("//") ? next : "/");
    } catch {
      setErr("تعذّر الاتصال بالخادم");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-3">
      {isPreviewHost && (
        <button
          type="button"
          onClick={() => {
            setEmail("admin@abunawaf.local");
            setPassword("AbuNawaf2026!");
          }}
          className="w-full rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs font-bold text-emerald-300 transition hover:bg-emerald-500/20"
        >
          ⚡ تعبئة بيانات الدخول المحلية (admin@abunawaf.local)
        </button>
      )}
      <label className="block text-xs text-slate-400">
        البريد الإلكتروني
        <input
          type="email"
          required
          autoComplete="username"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          dir="ltr"
          className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-emerald-400"
          placeholder="name@example.com"
        />
      </label>
      <label className="block text-xs text-slate-400">
        كلمة المرور
        <div className="relative mt-1">
          <input
            type={show ? "text" : "password" }
            required
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            dir="ltr"
            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-emerald-400"
          />
          <button
            type="button"
            onClick={() => setShow((v) => !v)}
            className="absolute left-2 top-1/2 -translate-y-1/2 text-[11px] text-slate-400 hover:text-emerald-300"
          >
            {show ? "إخفاء" : "إظهار"}
          </button>
        </div>
      </label>
      <label className="flex items-center gap-2 text-xs text-slate-400">
        <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} className="accent-emerald-400" /> تذكّرني على هذا الجهاز (30 يوماً)
      </label>
      {err && <div className="rounded-lg border border-rose-700/50 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">{err}</div>}
      <button
        disabled={busy}
        className="w-full rounded-xl bg-gradient-to-l from-emerald-400 to-cyan-400 py-2.5 text-sm font-black text-slate-950 shadow-lg shadow-emerald-950/30 transition hover:brightness-110 disabled:opacity-60"
      >
        {busy ? "جارٍ التحقق والدخول…" : "🔐 تسجيل الدخول"}
      </button>
    </form>
  );
}

export default function LoginPage() {
  return (
    <main className="grid min-h-screen place-items-center px-4">
      <div className="w-full max-w-md">
        <div className="mb-5 flex items-center justify-center gap-4">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/brand/abunawaf-logo.png" alt="فريق ابونواف" className="h-16 w-16 rounded-xl bg-white object-contain p-1 ring-1 ring-emerald-500/30" />
          <span className="h-10 w-px bg-slate-700" />
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/brand/nexus-logo.svg" alt="NEXUS OSINT" className="h-16 w-16" />
        </div>
        <div className="nexus-glass rounded-2xl p-6 sm:p-7">
          <div className="mb-2 flex items-center justify-center gap-2">
            <h1 className="text-center text-2xl font-black tracking-tight text-slate-100">
              <span className="bg-gradient-to-l from-emerald-300 via-cyan-300 to-sky-400 bg-clip-text text-transparent">NEXUS</span> OSINT
            </h1>
            <span className="tactical-badge mono rounded-full px-2.5 py-0.5 text-[10px] font-bold">v4.0 · TACTICAL</span>
          </div>
          <p className="mt-1 text-center text-xs text-slate-400">فريق ابونواف — قسم الاستخبارات السيبرانية مفتوحة المصدر OSINT</p>
          <p className="mb-5 text-center text-[11px] text-emerald-400/85" dir="ltr">ant.gav.ac</p>
          <Suspense fallback={null}>
            <LoginForm />
          </Suspense>
          <p className="mt-4 text-center text-[11px] text-slate-500">الدخول للمصرّح لهم فقط. لا يوجد تسجيل ذاتي — تُنشأ الحسابات من مدير النظام.</p>
        </div>
      </div>
    </main>
  );
}

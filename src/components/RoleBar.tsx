"use client";
// شريط التنقل التكتيكي v6.0 + نافذة الأوامر السريعة الشاملة (⌘K / Ctrl+K) + قائمة الحساب وطابور الموافقات
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { logout, useMe } from "@/lib/client";
import { CommandPalette, type PaletteCommand } from "@/components/CommandPalette";
import type { EntityDTO } from "@/lib/types";

export function RoleBar({
  extraCommands,
  entities,
  onPickEntity,
}: {
  extraCommands?: PaletteCommand[];
  entities?: EntityDTO[];
  onPickEntity?: (e: EntityDTO) => void;
} = {}) {
  const me = useMe();
  const pathname = usePathname();
  const [pending, setPending] = useState(0);
  const [open, setOpen] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const f = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      fetch("/api/approvals?status=pending", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : []))
        .then((d) => Array.isArray(d) && setPending(d.length))
        .catch(() => {});
    };
    f();
    const t = setInterval(f, 20000);
    const onVis = () => {
      if (!document.hidden) f();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);

  useEffect(() => {
    const h = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (ev: KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") {
        ev.preventDefault();
        setCmdOpen((v) => !v);
      }
    };
    document.addEventListener("mousedown", h);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", h);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  const canUsers = Boolean(me?.caps.includes("manage_users"));
  const initials = (me?.name || me?.email || "?").trim().slice(0, 1).toUpperCase();

  const navCls = (
    href: string,
    activeTone = "border-emerald-400/70 bg-emerald-500/15 text-emerald-200 shadow-[0_0_14px_rgba(16,185,129,0.22)]",
  ) =>
    `rounded-xl border px-2.5 py-1.5 text-xs font-semibold transition-all ${
      pathname === href || (href !== "/" && pathname?.startsWith(href))
        ? activeTone
        : "border-slate-800/90 bg-slate-900/75 text-slate-300 hover:border-cyan-400/60 hover:text-cyan-200"
    }`;

  return (
    <>
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <button
          type="button"
          onClick={() => setCmdOpen(true)}
          title="نافذة الأوامر والقفز الفوري (Ctrl+K / ⌘K)"
          className="flex items-center gap-1.5 rounded-xl border border-cyan-400/45 bg-gradient-to-l from-cyan-500/15 to-emerald-500/15 px-2.5 py-1.5 font-bold text-cyan-200 shadow-[0_0_16px_-4px_rgba(6,182,212,0.35)] transition hover:border-cyan-300 hover:brightness-110"
        >
          <span>⚡</span>
          <span className="hidden sm:inline">أوامر سريعة</span>
          <kbd className="mono rounded bg-slate-950/80 px-1.5 py-0.5 text-[10px] text-cyan-300">⌘K</kbd>
        </button>

        <Link href="/" className={navCls("/")}>
          🎯 العمليات
        </Link>
        <Link href="/dashboard" className={navCls("/dashboard")} title="لوحة الأداء ومؤشرات القيادة">
          📊 اللوحة
        </Link>
        <Link
          href="/faces"
          className={navCls("/faces", "border-cyan-400/70 bg-cyan-500/15 text-cyan-200 shadow-[0_0_12px_rgba(6,182,212,0.2)]")}
          title="استوديو البصمة الحيوية للوجوه 128D"
        >
          🧑 الوجوه 128D
        </Link>
        <Link href="/tools" className={navCls("/tools")} title="مركز الحزم والوحدات القابلة للتنزيل">
          ⬇ الحزم
        </Link>
        <Link href="/catalog" className={navCls("/catalog")} title="كتالوج الأدوات بلا API">
          🧰 الكتالوج
        </Link>
        <Link
          href="/approvals"
          className={`relative ${
            pending
              ? "rounded-xl border border-amber-500/70 bg-amber-500/12 px-2.5 py-1.5 font-semibold text-amber-200 transition-colors hover:bg-amber-500/20"
              : navCls("/approvals")
          }`}
          title="طابور الموافقات"
        >
          ✅ الموافقات
          {pending ? <span className="mono mr-1 rounded bg-amber-400 px-1 text-[10px] font-black text-slate-950">{pending}</span> : null}
        </Link>
        {canUsers && (
          <Link href="/admin/users" className={navCls("/admin/users", "border-violet-400/80 bg-violet-500/20 text-violet-100")} title="إدارة المستخدمين والصلاحيات">
            👥 المستخدمون
          </Link>
        )}
        <Link href="/help" className={navCls("/help")} title="الدليل المضمّن وRunbooks وRACI">
          ❓ الدليل
        </Link>
        <span className="mx-0.5 h-5 w-px bg-slate-800" />
        <div ref={ref} className="relative">
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            className="flex items-center gap-2 rounded-xl border border-emerald-500/35 bg-slate-950/90 px-2.5 py-1 hover:border-emerald-400"
            title="حسابي"
          >
            <span className="grid h-6 w-6 place-items-center rounded-full bg-gradient-to-br from-emerald-400 to-cyan-500 text-[11px] font-black text-slate-950">
              {initials}
            </span>
            <span className="hidden max-w-[125px] truncate text-right sm:inline">
              <span className="block text-[11px] text-slate-200">{me?.name || me?.email || "…"}</span>
              <span className="block text-[9px] text-emerald-300">{me?.roleName ?? ""}</span>
            </span>
            <span className="text-slate-500">▾</span>
          </button>
          {open && me && (
            <div className="nx-pop nexus-glass absolute left-0 z-50 mt-1.5 w-64 rounded-2xl p-2.5 shadow-2xl">
              <div className="border-b border-slate-800 px-2 pb-2">
                <div className="truncate text-sm font-bold text-slate-100">{me.name || "—"}</div>
                <div className="mono truncate text-[11px] text-slate-400" dir="ltr">
                  {me.email}
                </div>
                <div className="mt-1 text-[10px] text-emerald-300">
                  {me.roleName} · {me.caps.length} صلاحية
                </div>
              </div>
              <Link href="/account" className="mt-1 block rounded-xl px-2.5 py-1.5 hover:bg-slate-800/80">
                🔑 حسابي وتغيير كلمة المرور
              </Link>
              {canUsers && (
                <Link href="/admin/users" className="block rounded-xl px-2.5 py-1.5 hover:bg-slate-800/80">
                  👥 إدارة المستخدمين والصلاحيات
                </Link>
              )}
              <button
                type="button"
                onClick={() => void logout()}
                className="mt-1 block w-full rounded-xl px-2.5 py-1.5 text-right text-rose-300 hover:bg-rose-950/40"
              >
                🚪 تسجيل الخروج
              </button>
            </div>
          )}
        </div>
      </div>

      <CommandPalette
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        extraCommands={extraCommands}
        entities={entities}
        onPickEntity={onPickEntity}
      />
    </>
  );
}

export default RoleBar;

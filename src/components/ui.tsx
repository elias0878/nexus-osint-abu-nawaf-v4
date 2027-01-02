"use client";

import { useEffect, useState, type ReactNode } from "react";
import { STATUS_DOTS, STATUS_LABELS, STATUS_STYLES, isLiveStatus } from "@/lib/types";
import { fmtTs } from "@/lib/format";
import { STATUS_HELP } from "@/lib/roles";

export function StatusBadge({ s, size = "md" }: { s: string; size?: "sm" | "md" }) {
  const style = STATUS_STYLES[s] ?? "text-slate-300 bg-slate-500/10 ring-slate-500/30";
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-md ring-1 ${style} ${size === "sm" ? "px-1.5 py-0.5 text-[10px]" : "px-2 py-0.5 text-xs"}`} title={STATUS_LABELS[s] ?? s}>
      <span className={`${isLiveStatus(s) ? "live-dot" : ""} inline-block h-1.5 w-1.5 rounded-full ${STATUS_DOTS[s] ?? "bg-slate-400"}`} />
      {STATUS_LABELS[s] ?? s}
    </span>
  );
}

export function CopyButton({ text, label = "نسخ" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      onClick={async (e) => {
        e.stopPropagation();
        try {
          await navigator.clipboard.writeText(text);
        } catch {
          const ta = document.createElement("textarea");
          ta.value = text;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand("copy");
          ta.remove();
        }
        setDone(true);
        setTimeout(() => setDone(false), 1400);
      }}
      className="rounded border border-slate-700 px-1.5 py-0.5 text-[10px] text-slate-400 hover:border-cyan-500 hover:text-cyan-300"
    >
      {done ? "✓ تم" : label}
    </button>
  );
}

export function Card({ title, hint, children, className = "" }: { title?: ReactNode; hint?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={`rounded-2xl border border-slate-800/90 bg-gradient-to-b from-slate-900/65 to-slate-950/80 p-3.5 shadow-[0_12px_32px_-20px_rgba(0,0,0,0.85)] transition-colors hover:border-slate-700/90 ${className}`}>
      {title && <div className="mb-1 flex items-center justify-between gap-2 text-sm font-bold text-slate-100">{title}</div>}
      {hint && <div className="mb-2.5 text-[11px] leading-relaxed text-slate-400">{hint}</div>}
      <div className="space-y-2 text-sm text-slate-300">{children}</div>
    </div>
  );
}

export function NumField({ label, v, min, max, on }: { label: ReactNode; v: number; min?: number; max?: number; on: (n: number) => void }) {
  return (
    <label className="flex items-center justify-between gap-3">
      <span>{label}</span>
      <input type="number" min={min} max={max} value={Number.isFinite(v) ? v : 0} onChange={(e) => on(Number(e.target.value))} className="w-24 rounded border border-slate-700 bg-slate-950 px-2 py-1" />
    </label>
  );
}

export function Check({ label, v, on, hint }: { label: ReactNode; v: boolean; on: (b: boolean) => void; hint?: string }) {
  return (
    <label className="flex items-start gap-2" title={hint}>
      <input type="checkbox" checked={v} onChange={(e) => on(e.target.checked)} className="mt-1 accent-cyan-400" />
      <span>
        {label}
        {hint && <span className="block text-[10px] text-slate-500">{hint}</span>}
      </span>
    </label>
  );
}

export function JsonBlock({ data, max = 400 }: { data: unknown; max?: number }) {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return (
    <div className="relative">
      <div className="absolute left-1 top-1">
        <CopyButton text={text} label="نسخ JSON" />
      </div>
      <pre dir="ltr" className="mono scroll-thin overflow-auto rounded-lg border border-slate-800 bg-slate-950 p-2 pt-6 text-[11px] leading-relaxed text-slate-300" style={{ maxHeight: max }}>
        {text}
      </pre>
    </div>
  );
}

export const fmtNum = (n: number | null | undefined) => (n == null ? "—" : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${(n / 1e3).toFixed(1)}K` : String(n));

/** P-16: موحّد زمني واحد — مُبقى للتوافق ويحيل إلى fmtTs */
export function fmtDate(s?: string | null, time = true) {
  return fmtTs(s, { time, seconds: false });
}

export function relBand(r: number) {
  return r >= 70 ? { t: "عالية", c: "text-emerald-300 bg-emerald-500/10 ring-emerald-500/30" } : r >= 50 ? { t: "متوسطة", c: "text-amber-300 bg-amber-500/10 ring-amber-500/30" } : { t: "منخفضة", c: "text-slate-400 bg-slate-500/10 ring-slate-500/30" };
}

export function RelBadge({ r }: { r: number }) {
  const b = relBand(r);
  return <span className={`mono rounded px-1.5 py-0.5 text-[10px] ring-1 ${b.c}`} title={`الصلة: ${b.t}`}>{r}</span>;
}

export function Modal({ children, onClose, wide = false, xl = false }: { children: ReactNode; onClose: () => void; wide?: boolean; xl?: boolean }) {
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-3 backdrop-blur-sm sm:p-4" onClick={onClose}>
      <div
        className={`nx-pop scroll-thin max-h-[92vh] w-full ${
          xl ? "max-w-6xl" : wide ? "max-w-4xl" : "max-w-xl"
        } overflow-auto rounded-2xl border border-cyan-500/25 bg-gradient-to-b from-[#081326] to-[#030814] p-4 shadow-[0_24px_70px_-16px_rgba(0,0,0,0.95)]`}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}

/** P-22: تلميح مساعدة مضمّن (ⓘ) */
export function Help({ text }: { text?: string }) {
  if (!text) return null;
  return (
    <span className="group relative inline-block cursor-help align-middle text-[10px] text-slate-500 hover:text-cyan-300" tabIndex={0}>
      ⓘ
      <span className="pointer-events-none absolute bottom-full right-0 z-50 mb-1 hidden w-64 rounded-lg border border-slate-700 bg-slate-950 p-2 text-[11px] leading-relaxed text-slate-300 shadow-xl group-hover:block group-focus:block">
        {text}
      </span>
    </span>
  );
}

/** P-25: شارة حالة مع تعريفها (متى تُستخدم/هل يُستأنف) */
export function StatusHelpLine({ s }: { s: string }) {
  const h = STATUS_HELP[s];
  if (!h) return null;
  return (
    <span className="text-[10px] text-slate-500">
      {h.def} · <b className="text-slate-400">متى:</b> {h.when} · <b className="text-slate-400">الاستئناف:</b> {h.resume}
    </span>
  );
}

/** P-04: بوابة تأكيد موحّدة — تأكيد بزر واحد فقط (بلا كتابة أو إعادة إدخال). «phrase» يُعرض للتوضيح فقط. */
export function ConfirmTyped({
  title,
  body,
  phrase,
  danger = true,
  confirmLabel = "تأكيد",
  onConfirm,
  onClose,
  children,
}: {
  title: string;
  body?: ReactNode;
  phrase?: string;
  danger?: boolean;
  confirmLabel?: string;
  onConfirm: () => void | Promise<void>;
  onClose: () => void;
  children?: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Modal onClose={onClose}>
      <h3 className={`text-lg font-black ${danger ? "text-rose-300" : "text-cyan-300"}`}>{title}</h3>
      {phrase && (
        <div className="mt-1 text-xs text-slate-400">
          العنصر: <b className="mono rounded bg-slate-800 px-1 text-slate-100" dir="auto">{phrase}</b>
        </div>
      )}
      {body && <div className="mt-2 text-sm text-slate-300">{body}</div>}
      {children}
      <div className="mt-4 flex justify-end gap-2">
        <button onClick={onClose} className="rounded-lg border border-slate-700 px-3 py-1.5 text-sm">إلغاء</button>
        <button
          autoFocus
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await onConfirm();
            } finally {
              setBusy(false);
            }
          }}
          className={`rounded-lg px-4 py-1.5 text-sm font-bold disabled:opacity-30 ${danger ? "bg-rose-600 text-white hover:bg-rose-500" : "bg-cyan-500 text-slate-950 hover:bg-cyan-400"}`}
        >
          {busy ? "…" : confirmLabel}
        </button>
      </div>
    </Modal>
  );
}

/* تأكيد إجرائي عام بزر (بديل window.confirm) — يُستدعى: if (await askConfirm("…")) … */
type AskReq = { message: ReactNode; title?: string; danger?: boolean; confirmLabel?: string; resolve: (v: boolean) => void };
let askListener: ((r: AskReq) => void) | null = null;
export function askConfirm(message: ReactNode, o: { title?: string; danger?: boolean; confirmLabel?: string } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    if (!askListener) return resolve(typeof window !== "undefined" ? window.confirm(typeof message === "string" ? message : o.title ?? "تأكيد؟") : false);
    askListener({ message, ...o, resolve });
  });
}
export function ConfirmHost() {
  const [req, setReq] = useState<AskReq | null>(null);
  useEffect(() => {
    askListener = (r) => setReq(r);
    return () => {
      askListener = null;
    };
  }, []);
  if (!req) return null;
  const done = (v: boolean) => {
    req.resolve(v);
    setReq(null);
  };
  return (
    <ConfirmTyped title={req.title ?? "تأكيد الإجراء"} body={req.message} danger={req.danger ?? false} confirmLabel={req.confirmLabel ?? "تأكيد"} onConfirm={() => done(true)} onClose={() => done(false)} />
  );
}

/** P-11: خط شرارة صغير */
export function Sparkline({ values, w = 80, h = 18 }: { values: number[]; w?: number; h?: number }) {
  if (!values.length) return <span className="text-[10px] text-slate-600">—</span>;
  const max = Math.max(...values, 1);
  const step = values.length > 1 ? w / (values.length - 1) : w;
  const pts = values.map((v, i) => `${(i * step).toFixed(1)},${(h - (v / max) * (h - 2) - 1).toFixed(1)}`).join(" ");
  return (
    <svg width={w} height={h} className="inline-block align-middle">
      <polyline points={pts} fill="none" stroke="#22d3ee" strokeWidth="1.3" />
    </svg>
  );
}

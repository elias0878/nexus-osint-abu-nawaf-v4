"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ACCOUNT_TYPES, TYPE_COLORS, TYPE_ICONS, TYPE_LABELS, entityUrl } from "@/lib/detect";
import type { EdgeDTO, EntityDTO } from "@/lib/types";
import { RelBadge } from "@/components/ui";

const THUMB_KEYS = ["avatar", "thumbnail", "photo", "image", "preview", "cover", "media_url", "snapcode"] as const;

/** استخراج الصورة المصغّرة لأي كيان (صورة مباشرة، أو avatar في البيانات، أو عقدة صورة مرتبطة) */
export function buildThumbMap(entities: EntityDTO[], edges: EdgeDTO[]): Map<number, string> {
  const map = new Map<number, string>();
  const byId = new Map<number, EntityDTO>();
  for (const e of entities) {
    byId.set(e.id, e);
    if (e.type === "image" && /^https?:\/\//i.test(e.value)) {
      map.set(e.id, e.value);
      continue;
    }
    const d = e.data ?? {};
    for (const k of THUMB_KEYS) {
      const v = d[k];
      if (typeof v === "string" && /^https?:\/\//i.test(v)) {
        map.set(e.id, v);
        break;
      }
    }
  }
  // ربط الحسابات التي لا تملك حقل avatar مباشر بأول صورة مرتبطة بها (تفضيل avatar)
  for (const ed of edges) {
    const a = byId.get(ed.source);
    const b = byId.get(ed.target);
    if (!a || !b) continue;
    if (!map.has(a.id) && b.type === "image" && /^https?:\/\//i.test(b.value)) {
      map.set(a.id, b.value);
    } else if (a.id && b.type === "image" && b.data?.kind === "avatar" && /^https?:\/\//i.test(b.value) && ACCOUNT_TYPES.has(a.type)) {
      map.set(a.id, b.value);
    }
    if (!map.has(b.id) && a.type === "image" && /^https?:\/\//i.test(a.value)) {
      map.set(b.id, a.value);
    }
  }
  return map;
}

export interface QuickActionCallbacks {
  onInspect: (e: EntityDTO) => void;
  onRunModules: (e: EntityDTO) => void;
  onFocusGraph: (e: EntityDTO) => void;
  onNewInvestigation: (seed: string) => void;
  onFace128?: (imageUrl: string) => void;
  onVisualSimilar?: (imageUrl: string) => void;
  onAnalyzeImage?: (e: EntityDTO) => void;
  onProvenance?: (url: string) => void;
  onOpenLightbox?: (e: EntityDTO) => void;
  onOpenConnections?: (e: EntityDTO) => void;
  onToggleIgnore?: (e: EntityDTO) => void;
  onRetry?: (e: EntityDTO) => void;
  onDeleteBranch?: (e: EntityDTO) => void;
  onCopy?: (val: string) => void;
}

export interface QuickMenuState {
  entity: EntityDTO;
  x: number;
  y: number;
  thumb?: string;
}

export function QuickTriggerButton({
  onClick,
  label,
  compact = false,
}: {
  onClick: (ev: React.MouseEvent) => void;
  label?: string;
  compact?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={(ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        onClick(ev);
      }}
      title="إجراءات وخيارات سريعة لهذا العنصر"
      className={`inline-flex items-center gap-1 rounded-lg border border-cyan-500/35 bg-cyan-500/10 font-bold text-cyan-200 transition hover:border-cyan-400 hover:bg-cyan-500/25 hover:shadow-[0_0_14px_rgba(6,182,212,0.3)] ${
        compact ? "px-1.5 py-0.5 text-[10px]" : "px-2 py-1 text-[11px]"
      }`}
    >
      <span>⚡</span>
      {label && <span>{label}</span>}
    </button>
  );
}

export function EntityQuickPopover({
  state,
  onClose,
  actions,
  verifiedThreshold = 70,
}: {
  state: QuickMenuState | null;
  onClose: () => void;
  actions: QuickActionCallbacks;
  verifiedThreshold?: number;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [copied, setCopied] = useState(false);
  const [imgErr, setImgErr] = useState(false);

  useEffect(() => {
    setImgErr(false);
    setCopied(false);
  }, [state?.entity.id]);

  useEffect(() => {
    if (!state) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") onClose();
    };
    const onDown = (ev: MouseEvent) => {
      if (ref.current && !ref.current.contains(ev.target as Node)) onClose();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
    };
  }, [state, onClose]);

  if (!state) return null;

  const { entity: e, thumb } = state;
  const rel = Number(e.data?.relevance ?? e.confidence ?? 0);
  const isConfirmed = Boolean(e.depth === 0 || e.data?.corroborated || rel >= verifiedThreshold);
  const isAccount = ACCOUNT_TYPES.has(e.type);
  const isImage = e.type === "image";
  const mediaUrl = isImage ? e.value : thumb;
  const extUrl = entityUrl(e.type, e.value) || (typeof e.data?.url === "string" ? e.data.url : /^https?:\/\//i.test(e.value) ? e.value : null);

  // تموضع ذكي داخل حدود الشاشة
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const menuW = 340;
  const menuH = 440;
  const left = Math.max(12, Math.min(state.x - menuW / 2, vw - menuW - 12));
  const top = state.y + menuH + 16 > vh ? Math.max(12, state.y - menuH - 10) : Math.max(12, state.y + 10);

  const run = (fn: () => void) => {
    fn();
    onClose();
  };

  const copyVal = async () => {
    try {
      await navigator.clipboard.writeText(e.value);
    } catch {
      /* ignore */
    }
    setCopied(true);
    actions.onCopy?.(e.value);
    setTimeout(() => onClose(), 450);
  };

  return (
    <div
      ref={ref}
      style={{ left, top, width: menuW }}
      className="nx-pop nexus-hud fixed z-[85] overflow-hidden rounded-2xl border border-cyan-400/40 p-3 text-xs shadow-[0_24px_64px_rgba(0,0,0,0.92)]"
      onClick={(ev) => ev.stopPropagation()}
      onContextMenu={(ev) => ev.preventDefault()}
    >
      {/* رأس البطاقة مع الصورة المصغرة */}
      <div className="flex items-start gap-2.5 border-b border-slate-800/90 pb-2.5">
        {mediaUrl && !imgErr ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={mediaUrl}
            alt=""
            referrerPolicy="no-referrer"
            onError={() => setImgErr(true)}
            onClick={() => actions.onOpenLightbox && run(() => actions.onOpenLightbox!(e))}
            className="h-12 w-12 shrink-0 cursor-pointer rounded-xl border border-cyan-400/40 bg-slate-950 object-cover shadow-md transition hover:scale-105"
          />
        ) : (
          <div
            className="grid h-12 w-12 shrink-0 place-items-center rounded-xl border border-slate-700/80 bg-slate-950 text-xl"
            style={{ color: TYPE_COLORS[e.type] ?? "#38bdf8" }}
          >
            {TYPE_ICONS[e.type] ?? "●"}
          </div>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-1">
            <span className="inline-flex items-center gap-1 text-[10px] font-bold text-slate-400">
              <span style={{ color: TYPE_COLORS[e.type] }}>{TYPE_ICONS[e.type]}</span>
              {TYPE_LABELS[e.type] ?? e.type} · عمق {e.depth}
            </span>
            <button
              type="button"
              onClick={onClose}
              className="rounded-md px-1.5 py-0.5 text-[11px] text-slate-400 hover:bg-slate-800 hover:text-rose-300"
            >
              ✕
            </button>
          </div>
          <div className="mono mt-0.5 truncate text-xs font-bold text-slate-100" dir="ltr" title={e.value}>
            {e.value}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <RelBadge r={rel} />
            {isConfirmed ? (
              <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300 ring-1 ring-emerald-500/30">
                ✓ مثبت
              </span>
            ) : (
              <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-300 ring-1 ring-amber-500/30">
                غير مثبت
              </span>
            )}
            {e.label && e.label !== e.value && <span className="max-w-[130px] truncate text-[10px] text-slate-400">{e.label}</span>}
          </div>
        </div>
      </div>

      {/* شبكة الإجراءات الرئيسية الفورية */}
      <div className="mt-2.5 grid grid-cols-2 gap-1.5">
        <button
          type="button"
          onClick={() => run(() => actions.onInspect(e))}
          className="flex items-center gap-1.5 rounded-xl border border-cyan-500/35 bg-cyan-500/12 px-2.5 py-2 text-right font-bold text-cyan-200 transition hover:border-cyan-400 hover:bg-cyan-500/22"
        >
          <span>🔍</span>
          <span>الفحص العميق</span>
        </button>
        <button
          type="button"
          onClick={() => run(() => actions.onRunModules(e))}
          className="flex items-center gap-1.5 rounded-xl border border-emerald-500/35 bg-emerald-500/12 px-2.5 py-2 text-right font-bold text-emerald-200 transition hover:border-emerald-400 hover:bg-emerald-500/22"
        >
          <span>⚙</span>
          <span>تشغيل وحدات</span>
        </button>
        <button
          type="button"
          onClick={() => run(() => actions.onFocusGraph(e))}
          className="flex items-center gap-1.5 rounded-xl border border-slate-700/90 bg-slate-900/80 px-2.5 py-2 text-right font-semibold text-slate-200 transition hover:border-cyan-400 hover:text-cyan-200"
        >
          <span>🗺</span>
          <span>تتبّع في الخريطة</span>
        </button>
        <button
          type="button"
          onClick={() => run(() => actions.onNewInvestigation(extUrl && isImage ? e.value : e.value))}
          className="flex items-center gap-1.5 rounded-xl border border-violet-500/35 bg-violet-500/12 px-2.5 py-2 text-right font-semibold text-violet-200 transition hover:border-violet-400 hover:bg-violet-500/22"
        >
          <span>🚀</span>
          <span>تحقيق جديد ↗</span>
        </button>
      </div>

      {/* إجراءات تخصصية ذكية بحسب نوع الكيان */}
      <div className="mt-2 space-y-1 border-t border-slate-800/80 pt-2">
        {mediaUrl && (
          <div className="grid grid-cols-2 gap-1.5">
            {actions.onOpenLightbox && (
              <button
                type="button"
                onClick={() => run(() => actions.onOpenLightbox!(e))}
                className="flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-slate-900/70 px-2 py-1.5 text-[11px] text-slate-200 hover:border-cyan-400"
              >
                <span>🖼</span>
                <span>عارض الوسائط</span>
              </button>
            )}
            {actions.onFace128 && (
              <button
                type="button"
                onClick={() => run(() => actions.onFace128!(mediaUrl))}
                className="flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-950/35 px-2 py-1.5 text-[11px] font-semibold text-emerald-200 hover:border-emerald-400"
              >
                <span>🧑</span>
                <span>بصمة الوجه 128D</span>
              </button>
            )}
            {actions.onVisualSimilar && (
              <button
                type="button"
                onClick={() => run(() => actions.onVisualSimilar!(mediaUrl))}
                className="flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-slate-900/70 px-2 py-1.5 text-[11px] text-slate-200 hover:border-emerald-400"
              >
                <span>🔎</span>
                <span>مطابقات بصرية</span>
              </button>
            )}
            {isImage && actions.onAnalyzeImage && (
              <button
                type="button"
                onClick={() => run(() => actions.onAnalyzeImage!(e))}
                className="flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-slate-900/70 px-2 py-1.5 text-[11px] text-slate-200 hover:border-violet-400"
              >
                <span>🔬</span>
                <span>فحص EXIF/dHash</span>
              </button>
            )}
          </div>
        )}

        {(isImage || e.type === "url") && actions.onProvenance && (
          <button
            type="button"
            onClick={() => run(() => actions.onProvenance!(e.value))}
            className="flex w-full items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-950/20 px-2.5 py-1.5 text-[11px] text-amber-200 hover:border-amber-400"
          >
            <span>🧭</span>
            <span>من أين جاء هذا العنصر؟ (سلسلة الدليل)</span>
          </button>
        )}

        {isAccount && actions.onOpenConnections && (
          <button
            type="button"
            onClick={() => run(() => actions.onOpenConnections!(e))}
            className="flex w-full items-center gap-1.5 rounded-lg border border-cyan-500/30 bg-slate-900/80 px-2.5 py-1.5 text-[11px] text-cyan-200 hover:border-cyan-400"
          >
            <span>👥</span>
            <span>استعراض المتابعين والصلات المرتبطة</span>
          </button>
        )}
      </div>

      {/* شريط الروابط الخارجية والبحث الاستخباراتي السريع */}
      <div className="mt-2 flex flex-wrap items-center gap-1 border-t border-slate-800/80 pt-2 text-[10px]">
        <button
          type="button"
          onClick={copyVal}
          className="rounded-lg border border-slate-700 bg-slate-900/80 px-2 py-1 text-slate-200 hover:border-cyan-400"
        >
          {copied ? "✓ نُسخ!" : "📋 نسخ"}
        </button>
        {extUrl && (
          <a
            href={extUrl}
            target="_blank"
            rel="noreferrer noopener"
            onClick={() => onClose()}
            className="rounded-lg border border-slate-700 bg-slate-900/80 px-2 py-1 text-cyan-300 hover:border-cyan-400"
          >
            🌐 فتح ↗
          </a>
        )}
        <a
          href={`https://www.google.com/search?q=${encodeURIComponent(`"${e.value}"`)}`}
          target="_blank"
          rel="noreferrer noopener"
          onClick={() => onClose()}
          className="rounded-lg border border-slate-700 bg-slate-900/80 px-2 py-1 text-slate-300 hover:border-cyan-400"
          title="بحث دقيق بالتنصيص على Google"
        >
          🔎 Dork
        </a>
        {(extUrl || e.type === "domain") && (
          <a
            href={`https://web.archive.org/web/*/${extUrl || e.value}`}
            target="_blank"
            rel="noreferrer noopener"
            onClick={() => onClose()}
            className="rounded-lg border border-slate-700 bg-slate-900/80 px-2 py-1 text-amber-300 hover:border-amber-400"
            title="لقطات الأرشيف Wayback Machine"
          >
            📦 أرشيف
          </a>
        )}
      </div>

      {/* شريط الإدارة السفلية */}
      <div className="mt-2 flex items-center justify-between gap-1 border-t border-slate-800/80 pt-2 text-[10px]">
        {actions.onRetry && (
          <button
            type="button"
            onClick={() => run(() => actions.onRetry!(e))}
            className="rounded-md border border-slate-800 px-2 py-1 text-slate-400 hover:border-cyan-500 hover:text-cyan-300"
          >
            ↻ إعادة المحاولة
          </button>
        )}
        {actions.onToggleIgnore && (
          <button
            type="button"
            onClick={() => run(() => actions.onToggleIgnore!(e))}
            className="rounded-md border border-slate-800 px-2 py-1 text-slate-400 hover:border-amber-500 hover:text-amber-300"
          >
            {e.ignored ? "↩ استعادة" : "🚫 إهمال"}
          </button>
        )}
        {e.depth > 0 && actions.onDeleteBranch && (
          <button
            type="button"
            onClick={() => run(() => actions.onDeleteBranch!(e))}
            className="rounded-md border border-rose-900/60 px-2 py-1 text-rose-300 hover:border-rose-500 hover:bg-rose-950/40"
          >
            🗑 حذف الفرع
          </button>
        )}
      </div>
    </div>
  );
}

/* ============================================================================
   استوديو وعارض الوسائط الجنائي التفاعلي (MediaLightboxModal)
   ============================================================================ */

export function MediaLightboxModal({
  items,
  activeEntity,
  thumbMap,
  onSelectEntity,
  onClose,
  actions,
}: {
  items: EntityDTO[];
  activeEntity: EntityDTO | null;
  thumbMap: Map<number, string>;
  onSelectEntity: (e: EntityDTO) => void;
  onClose: () => void;
  actions: QuickActionCallbacks;
}) {
  const [zoom, setZoom] = useState(1);
  const [rot, setRot] = useState(0);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ x: number; y: number; px: number; py: number } | null>(null);

  const list = useMemo(() => {
    if (!activeEntity) return items;
    return items.some((x) => x.id === activeEntity.id) ? items : [activeEntity, ...items];
  }, [items, activeEntity]);

  const idx = useMemo(() => (activeEntity ? list.findIndex((x) => x.id === activeEntity.id) : -1), [list, activeEntity]);

  useEffect(() => {
    setZoom(1);
    setRot(0);
    setPan({ x: 0, y: 0 });
  }, [activeEntity?.id]);

  useEffect(() => {
    if (!activeEntity) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") onClose();
      else if (ev.key === "ArrowLeft" && list.length > 1) {
        onSelectEntity(list[(idx + 1) % list.length]);
      } else if (ev.key === "ArrowRight" && list.length > 1) {
        onSelectEntity(list[(idx - 1 + list.length) % list.length]);
      } else if (ev.key === "+" || ev.key === "=") {
        setZoom((z) => Math.min(5, +(z * 1.25).toFixed(2)));
      } else if (ev.key === "-") {
        setZoom((z) => Math.max(0.5, +(z / 1.25).toFixed(2)));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeEntity, idx, list, onClose, onSelectEntity]);

  if (!activeEntity) return null;

  const imgUrl = activeEntity.type === "image" ? activeEntity.value : thumbMap.get(activeEntity.id) ?? activeEntity.value;
  const d = activeEntity.data ?? {};
  const rel = Number(d.relevance ?? activeEntity.confidence ?? 0);

  return (
    <div
      className="fixed inset-0 z-[80] flex flex-col bg-slate-950/92 backdrop-blur-md"
      onClick={onClose}
    >
      {/* الشريط العلوي */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/90 bg-slate-950/90 px-4 py-2.5 text-xs"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="rounded-lg border border-cyan-500/35 bg-cyan-500/12 px-2 py-0.5 font-bold text-cyan-200">
            🖼 استوديو الوسائط الجنائي
          </span>
          <span className="mono text-slate-400">
            {idx + 1} / {list.length}
          </span>
          <span className="max-w-[36vw] truncate font-semibold text-slate-200">
            {activeEntity.label || activeEntity.value}
          </span>
          <RelBadge r={rel} />
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setZoom((z) => Math.max(0.5, +(z / 1.25).toFixed(2)))}
            className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 hover:border-cyan-400"
            title="تصغير (-)"
          >
            －
          </button>
          <span className="mono w-12 text-center text-[11px] text-cyan-300">{Math.round(zoom * 100)}%</span>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.min(5, +(z * 1.25).toFixed(2)))}
            className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 hover:border-cyan-400"
            title="تكبير (+)"
          >
            ＋
          </button>
          <button
            type="button"
            onClick={() => setRot((r) => (r + 90) % 360)}
            className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 hover:border-cyan-400"
            title="تدوير 90°"
          >
            ↻ تدوير
          </button>
          <button
            type="button"
            onClick={() => {
              setZoom(1);
              setRot(0);
              setPan({ x: 0, y: 0 });
            }}
            className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 hover:border-cyan-400"
          >
            1:1
          </button>
          <a
            href={imgUrl}
            target="_blank"
            rel="noreferrer noopener"
            className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-cyan-300 hover:border-cyan-400"
          >
            الأصل ↗
          </a>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1 font-bold text-rose-200 hover:bg-rose-500/25"
          >
            ✕ إغلاق
          </button>
        </div>
      </div>

      {/* منطقة العرض الوسطى + الشريط الجانبي للإجراءات */}
      <div className="grid min-h-0 flex-1 lg:grid-cols-[minmax(0,1fr)_320px]" onClick={(e) => e.stopPropagation()}>
        <div
          className="relative flex items-center justify-center overflow-hidden bg-[#02060e] select-none"
          onWheel={(ev) => {
            ev.preventDefault();
            setZoom((z) => Math.max(0.5, Math.min(5, +(z * (ev.deltaY < 0 ? 1.15 : 1 / 1.15)).toFixed(2))));
          }}
          onPointerDown={(ev) => {
            dragRef.current = { x: ev.clientX, y: ev.clientY, px: pan.x, py: pan.y };
          }}
          onPointerMove={(ev) => {
            if (!dragRef.current) return;
            setPan({
              x: dragRef.current.px + (ev.clientX - dragRef.current.x),
              y: dragRef.current.py + (ev.clientY - dragRef.current.y),
            });
          }}
          onPointerUp={() => {
            dragRef.current = null;
          }}
        >
          {list.length > 1 && (
            <>
              <button
                type="button"
                onClick={() => onSelectEntity(list[(idx - 1 + list.length) % list.length])}
                className="nexus-hud absolute right-3 z-10 rounded-full px-3.5 py-2.5 text-base text-slate-100 hover:border-cyan-400"
                title="السابق (→)"
              >
                ❯
              </button>
              <button
                type="button"
                onClick={() => onSelectEntity(list[(idx + 1) % list.length])}
                className="nexus-hud absolute left-3 z-10 rounded-full px-3.5 py-2.5 text-base text-slate-100 hover:border-cyan-400"
                title="التالي (←)"
              >
                ❮
              </button>
            </>
          )}

          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={imgUrl}
            alt={activeEntity.label ?? ""}
            referrerPolicy="no-referrer"
            draggable={false}
            style={{
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom}) rotate(${rot}deg)`,
              transition: dragRef.current ? "none" : "transform 120ms ease-out",
            }}
            className="max-h-[72vh] max-w-[88%] cursor-grab rounded-lg object-contain shadow-2xl active:cursor-grabbing"
          />
        </div>

        {/* اللوحة الجانبية الجنائية السريعة */}
        <aside className="scroll-thin flex flex-col gap-3 overflow-y-auto border-t border-slate-800/90 bg-slate-950/95 p-3.5 text-xs lg:border-r lg:border-t-0">
          <div>
            <div className="text-[11px] font-bold text-cyan-300">⚡ إجراءات جنائية فورية على الصورة</div>
            <div className="mt-2 grid grid-cols-1 gap-1.5">
              {actions.onFace128 && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    actions.onFace128!(imgUrl);
                  }}
                  className="flex items-center gap-2 rounded-xl border border-emerald-500/45 bg-emerald-500/15 px-3 py-2 font-bold text-emerald-200 hover:bg-emerald-500/25"
                >
                  <span>🧑</span>
                  <span>فحص بصمة الوجه العصبية 128D</span>
                </button>
              )}
              {actions.onVisualSimilar && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    actions.onVisualSimilar!(imgUrl);
                  }}
                  className="flex items-center gap-2 rounded-xl border border-cyan-500/40 bg-cyan-500/12 px-3 py-2 font-bold text-cyan-200 hover:bg-cyan-500/22"
                >
                  <span>🔎</span>
                  <span>بحث عكسي ومطابقات بصرية</span>
                </button>
              )}
              {activeEntity.type === "image" && actions.onAnalyzeImage && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    actions.onAnalyzeImage!(activeEntity);
                  }}
                  className="flex items-center gap-2 rounded-xl border border-violet-500/40 bg-violet-500/12 px-3 py-2 font-semibold text-violet-200 hover:bg-violet-500/22"
                >
                  <span>🔬</span>
                  <span>استخراج EXIF / GPS / dHash</span>
                </button>
              )}
              {actions.onProvenance && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    actions.onProvenance!(imgUrl);
                  }}
                  className="flex items-center gap-2 rounded-xl border border-amber-500/40 bg-amber-500/12 px-3 py-2 font-semibold text-amber-200 hover:bg-amber-500/22"
                >
                  <span>🧭</span>
                  <span>من أين جاءت؟ (سلسلة الدليل)</span>
                </button>
              )}
              <div className="grid grid-cols-2 gap-1.5 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    actions.onFocusGraph(activeEntity);
                  }}
                  className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-slate-200 hover:border-cyan-400"
                >
                  🗺 في الخريطة
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    actions.onInspect(activeEntity);
                  }}
                  className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-slate-200 hover:border-cyan-400"
                >
                  🔍 بطاقة الكيان
                </button>
              </div>
            </div>
          </div>

          <div className="space-y-1.5 rounded-xl border border-slate-800 bg-slate-900/50 p-2.5 text-[11px]">
            <div className="font-bold text-slate-300">📋 البيانات الوصفية المرصودة</div>
            <div className="mono break-all text-[10px] text-slate-400" dir="ltr">
              {imgUrl}
            </div>
            <div>المصدر: <b className="mono text-cyan-300">{activeEntity.sourceModule || "seed"}</b></div>
            {typeof d.kind === "string" && <div>التصنيف: <b className="text-slate-200">{d.kind}</b></div>}
            {typeof d.width === "number" && typeof d.height === "number" && (
              <div>الأبعاد: <b className="mono text-slate-200">{d.width} × {d.height}</b></div>
            )}
            {typeof d.dhash === "string" && (
              <div>بصمة dHash: <b className="mono text-emerald-300">{d.dhash}</b></div>
            )}
            {typeof d.exif_date === "string" && (
              <div>تاريخ الالتقاط: <b className="mono text-amber-300">{d.exif_date}</b></div>
            )}
            {typeof d.camera === "string" && (
              <div>الكاميرا/الجهاز: <b className="text-amber-200">{d.camera}</b></div>
            )}
            {typeof d.source === "string" && (
              <div>
                صفحة المنشأ:{" "}
                <a href={d.source} target="_blank" rel="noreferrer noopener" className="mono break-all text-cyan-300 underline" dir="ltr">
                  {d.source}
                </a>
              </div>
            )}
          </div>
        </aside>
      </div>

      {/* شريط الصور المصغّرة السفلي (Filmstrip) */}
      {list.length > 1 && (
        <div
          className="scroll-thin flex items-center gap-1.5 overflow-x-auto border-t border-slate-800/90 bg-slate-950 px-3 py-2"
          onClick={(e) => e.stopPropagation()}
        >
          {list.slice(0, 80).map((it) => {
            const u = it.type === "image" ? it.value : thumbMap.get(it.id) ?? it.value;
            const active = it.id === activeEntity.id;
            return (
              <button
                key={it.id}
                type="button"
                onClick={() => onSelectEntity(it)}
                className={`relative h-12 w-12 shrink-0 overflow-hidden rounded-lg border-2 transition ${
                  active ? "scale-105 border-cyan-400 shadow-[0_0_12px_rgba(6,182,212,0.5)]" : "border-slate-800 opacity-60 hover:opacity-100"
                }`}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={u} alt="" referrerPolicy="no-referrer" loading="lazy" className="h-full w-full object-cover" />
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

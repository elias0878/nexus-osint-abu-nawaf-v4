"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { TYPE_ICONS, TYPE_LABELS } from "@/lib/detect";
import type { EntityDTO } from "@/lib/types";

export interface PaletteCommand {
  id: string;
  icon: string;
  title: string;
  subtitle?: string;
  group: string;
  run: () => void;
}

export function CommandPalette({
  open,
  onClose,
  extraCommands = [],
  entities = [],
  onPickEntity,
}: {
  open: boolean;
  onClose: () => void;
  extraCommands?: PaletteCommand[];
  entities?: EntityDTO[];
  onPickEntity?: (e: EntityDTO) => void;
}) {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [cursor, setCursor] = useState(0);
  const [recentInvs, setRecentInvs] = useState<{ id: number; seed: string; seedType: string; status: string; entityCount: number }[]>([]);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setQ("");
    setCursor(0);
    setTimeout(() => inputRef.current?.focus(), 20);
    fetch("/api/investigations", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        const arr = Array.isArray(d) ? d : Array.isArray(d?.items) ? d.items : Array.isArray(d?.investigations) ? d.investigations : [];
        setRecentInvs(arr.slice(0, 12));
      })
      .catch(() => {});
  }, [open]);

  const navCommands: PaletteCommand[] = useMemo(
    () => [
      { id: "nav:home", icon: "🎯", title: "مركز العمليات وإطلاق التحقيقات", subtitle: "/", group: "التنقل الرئيسي", run: () => router.push("/") },
      { id: "nav:dash", icon: "📊", title: "لوحة القيادة ومؤشرات الأداء", subtitle: "/dashboard", group: "التنقل الرئيسي", run: () => router.push("/dashboard") },
      { id: "nav:faces", icon: "🧑", title: "استوديو البصمة الحيوية للوجوه 128D", subtitle: "/faces", group: "التنقل الرئيسي", run: () => router.push("/faces") },
      { id: "nav:tools", icon: "⬇", title: "الحزم والوحدات القابلة للتنزيل", subtitle: "/tools", group: "التنقل الرئيسي", run: () => router.push("/tools") },
      { id: "nav:catalog", icon: "🧰", title: "كتالوج أدوات الاستخبارات المفتوحة", subtitle: "/catalog", group: "التنقل الرئيسي", run: () => router.push("/catalog") },
      { id: "nav:approvals", icon: "✅", title: "طابور الموافقات والصلاحيات الحدّية", subtitle: "/approvals", group: "التنقل الرئيسي", run: () => router.push("/approvals") },
      { id: "nav:help", icon: "❓", title: "الدليل الميداني وخطط التشغيل (Runbooks)", subtitle: "/help", group: "التنقل الرئيسي", run: () => router.push("/help") },
    ],
    [router],
  );

  const items = useMemo(() => {
    const term = q.trim().toLowerCase();
    const all: PaletteCommand[] = [...extraCommands];

    // كيانات التحقيق الحالي (إن وجدت)
    if (entities.length && onPickEntity) {
      const matchedEnts = entities
        .filter((e) => !e.ignored && (!term || e.value.toLowerCase().includes(term) || (e.label ?? "").toLowerCase().includes(term) || (TYPE_LABELS[e.type] ?? "").includes(term)))
        .slice(0, term ? 14 : 5);
      for (const e of matchedEnts) {
        all.push({
          id: `ent:${e.id}`,
          icon: TYPE_ICONS[e.type] ?? "●",
          title: e.value,
          subtitle: `${TYPE_LABELS[e.type] ?? e.type} · عمق ${e.depth}${e.label && e.label !== e.value ? ` · ${e.label}` : ""}`,
          group: "كيانات التحقيق الحالي",
          run: () => onPickEntity(e),
        });
      }
    }

    // التحقيقات الحديثة
    for (const inv of recentInvs) {
      all.push({
        id: `inv:${inv.id}`,
        icon: TYPE_ICONS[inv.seedType] ?? "🕵️",
        title: `تحقيق #${inv.id} — ${inv.seed}`,
        subtitle: `${inv.entityCount ?? 0} كيان · ${inv.status}`,
        group: "التحقيقات المحفوظة",
        run: () => router.push(`/inv/${inv.id}`),
      });
    }

    all.push(...navCommands);

    if (!term) return all.slice(0, 24);
    return all.filter(
      (c) =>
        c.title.toLowerCase().includes(term) ||
        (c.subtitle ?? "").toLowerCase().includes(term) ||
        c.group.toLowerCase().includes(term),
    ).slice(0, 30);
  }, [q, extraCommands, entities, onPickEntity, recentInvs, navCommands, router]);

  useEffect(() => {
    setCursor(0);
  }, [q]);

  useEffect(() => {
    if (!open) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        onClose();
      } else if (ev.key === "ArrowDown") {
        ev.preventDefault();
        setCursor((c) => (items.length ? (c + 1) % items.length : 0));
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        setCursor((c) => (items.length ? (c - 1 + items.length) % items.length : 0));
      } else if (ev.key === "Enter" && items[cursor]) {
        ev.preventDefault();
        const target = items[cursor];
        onClose();
        target.run();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, items, cursor, onClose]);

  if (!open) return null;

  let flatIdx = -1;
  const grouped = new Map<string, PaletteCommand[]>();
  for (const it of items) {
    if (!grouped.has(it.group)) grouped.set(it.group, []);
    grouped.get(it.group)!.push(it);
  }

  return (
    <div
      className="fixed inset-0 z-[90] flex items-start justify-center bg-slate-950/75 px-3 pt-[10vh] backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="nx-pop nexus-hud w-full max-w-2xl overflow-hidden rounded-2xl border border-cyan-400/40 shadow-[0_28px_80px_rgba(0,0,0,0.95)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5 border-b border-slate-800/90 px-4 py-3">
          <span className="text-lg text-cyan-300">⚡</span>
          <input
            ref={inputRef}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="ابحث في الأوامر السريعة، الكيانات، التبويبات، التقارير، أو التحقيقات…"
            className="flex-1 bg-transparent text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none"
          />
          <kbd className="mono rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-[10px] text-slate-400">
            ESC
          </kbd>
        </div>

        <div className="scroll-thin max-h-[62vh] overflow-y-auto p-2">
          {!items.length ? (
            <div className="py-10 text-center text-xs text-slate-500">لا نتائج مطابقة لـ «{q}»</div>
          ) : (
            [...grouped.entries()].map(([grp, list]) => (
              <div key={grp} className="mb-2">
                <div className="px-2.5 py-1 text-[10px] font-bold tracking-wider text-cyan-400/80">
                  {grp}
                </div>
                {list.map((cmd) => {
                  flatIdx++;
                  const myIdx = flatIdx;
                  const active = myIdx === cursor;
                  return (
                    <button
                      key={cmd.id}
                      type="button"
                      onMouseEnter={() => setCursor(myIdx)}
                      onClick={() => {
                        onClose();
                        cmd.run();
                      }}
                      className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-right text-xs transition ${
                        active
                          ? "border border-cyan-400/40 bg-cyan-500/15 text-slate-100"
                          : "border border-transparent text-slate-300 hover:bg-slate-900/70"
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-2.5">
                        <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-slate-900/90 text-sm">
                          {cmd.icon}
                        </span>
                        <span className="truncate font-semibold">{cmd.title}</span>
                      </span>
                      {cmd.subtitle && (
                        <span className="mono max-w-[230px] truncate text-[10px] text-slate-400" dir="ltr">
                          {cmd.subtitle}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <div className="flex items-center justify-between border-t border-slate-800/90 bg-slate-950/80 px-4 py-2 text-[10px] text-slate-500">
          <span>↑↓ للتنقل · Enter للتنفيذ الفوري · Esc للإغلاق</span>
          <span className="mono text-cyan-400/80">NEXUS COMMAND OS v6.0</span>
        </div>
      </div>
    </div>
  );
}

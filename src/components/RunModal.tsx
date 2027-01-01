"use client";

import { useEffect, useMemo, useState } from "react";
import type { EntityDTO, ModuleInfo } from "@/lib/types";
import { Modal } from "./ui";

export function RunModal({
  invId,
  entities,
  onDone,
  onClose,
}: {
  invId: number;
  entities: EntityDTO[];
  onDone: (msg: string) => void;
  onClose: () => void;
}) {
  const [mods, setMods] = useState<ModuleInfo[]>([]);
  const [pick, setPick] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [filterMode, setFilterMode] = useState<"all" | "core" | "packs">("all");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    fetch("/api/modules")
      .then((r) => r.json())
      .then((d) => {
        const list = (d.modules ?? []) as ModuleInfo[];
        setMods(list);
      })
      .catch(() => setErr("تعذّر تحميل قائمة الوحدات"));
  }, []);

  const types = useMemo(() => new Set(entities.map((e) => e.type)), [entities]);
  const applicable = useMemo(() => mods.filter((m) => m.accepts.some((t) => types.has(t))), [mods, types]);
  const packsCount = useMemo(() => applicable.filter((m) => m.downloadable).length, [applicable]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return applicable.filter((m) => {
      if (filterMode === "core" && m.downloadable) return false;
      if (filterMode === "packs" && !m.downloadable) return false;
      if (!q) return true;
      return m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q) || m.description.toLowerCase().includes(q);
    });
  }, [applicable, filterMode, query]);

  const groups = useMemo(() => {
    const m = new Map<string, ModuleInfo[]>();
    for (const x of filtered) m.set(x.category, [...(m.get(x.category) ?? []), x]);
    return [...m.entries()];
  }, [filtered]);

  const run = async (modules: string[]) => {
    if (!modules.length) return;
    setBusy(true);
    setErr("");
    try {
      const r = await fetch(`/api/investigations/${invId}/entities`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "run", ids: entities.map((e) => e.id), modules }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
      onDone(`✓ تم تشغيل ${d.ran ?? 0} مهمة على ${entities.length} عنصر — كيانات جديدة: ${d.found ?? 0}`);
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal onClose={onClose} wide>
      <div className="mb-3 flex items-start justify-between gap-3 border-b border-slate-800 pb-2.5">
        <div>
          <div className="text-sm font-black text-emerald-300">⚡ تشغيل مهمة يدوية تكتيكية</div>
          <div className="mt-1 text-[11px] text-slate-400">
            العناصر المحددة: <b className="text-cyan-300">{entities.length}</b> —{" "}
            {entities
              .slice(0, 4)
              .map((e) => e.value)
              .join("، ")}
            {entities.length > 4 ? "…" : ""}
          </div>
          <div className="text-[10px] text-slate-500">
            يشمل الوحدات الأساسية + الحزم القابلة للتنزيل (إن اخترت حزمة غير مثبّتة تُثبَّت وتعمل تلقائياً فوراً).
          </div>
        </div>
        <button onClick={onClose} className="rounded-lg border border-slate-700 px-2.5 py-1 text-xs hover:border-rose-400">
          ✕
        </button>
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="🔍 ابحث باسم الوحدة أو معرّفها…"
          className="min-w-[180px] flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-100"
        />
        <div className="flex gap-1 text-[11px]">
          <button
            type="button"
            onClick={() => setFilterMode("all")}
            className={`rounded-lg border px-2.5 py-1 ${filterMode === "all" ? "border-cyan-400 bg-cyan-500/15 text-cyan-200" : "border-slate-700 bg-slate-900 text-slate-400"}`}
          >
            الكل ({applicable.length})
          </button>
          <button
            type="button"
            onClick={() => setFilterMode("core")}
            className={`rounded-lg border px-2.5 py-1 ${filterMode === "core" ? "border-cyan-400 bg-cyan-500/15 text-cyan-200" : "border-slate-700 bg-slate-900 text-slate-400"}`}
          >
            الأساسية ({applicable.length - packsCount})
          </button>
          <button
            type="button"
            onClick={() => setFilterMode("packs")}
            className={`rounded-lg border px-2.5 py-1 ${filterMode === "packs" ? "border-emerald-400 bg-emerald-500/15 text-emerald-200" : "border-slate-700 bg-slate-900 text-slate-400"}`}
          >
            ⬇ الحزم القابلة للتنزيل ({packsCount})
          </button>
        </div>
      </div>

      {err && <div className="mb-2 rounded border border-rose-700/50 bg-rose-500/10 px-2 py-1 text-xs text-rose-300">{err}</div>}
      {!filtered.length && !err && (
        <div className="py-6 text-center text-sm text-slate-500">لا توجد وحدات مطابقة لنوع العناصر أو الفلتر المحدد.</div>
      )}

      <div className="max-h-[52vh] space-y-3 overflow-y-auto pl-1">
        {groups.map(([cat, list]) => (
          <div key={cat}>
            <div className="mb-1 text-[11px] font-bold uppercase text-slate-400">{cat}</div>
            <div className="grid gap-1.5 md:grid-cols-2">
              {list.map((m) => {
                const on = pick.includes(m.id);
                return (
                  <div
                    key={m.id}
                    className={`flex items-start gap-2 rounded-xl border p-2.5 text-xs transition ${
                      on
                        ? m.downloadable
                          ? "border-emerald-500 bg-emerald-500/10"
                          : "border-cyan-500 bg-cyan-500/10"
                        : "border-slate-800 bg-slate-900/50 hover:border-slate-700"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={on}
                      onChange={() => setPick((p) => (on ? p.filter((x) => x !== m.id) : [...p, m.id]))}
                      className="mt-1 accent-emerald-400"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1">
                        <span className="font-bold text-slate-100">{m.name}</span>
                        {m.downloadable && (
                          <span
                            className={`rounded px-1.5 py-0.5 text-[9px] font-bold ${
                              m.installed ? "bg-emerald-500/20 text-emerald-300" : "bg-amber-500/20 text-amber-300"
                            }`}
                          >
                            {m.installed ? "⬇ مثبّتة" : "⬇ تثبيت تلقائي"}
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 line-clamp-2 text-[10px] text-slate-400">{m.description}</div>
                    </div>
                    <button
                      disabled={busy}
                      onClick={() => void run([m.id])}
                      className="shrink-0 rounded-lg bg-emerald-500/20 px-2.5 py-1 text-[10px] font-bold text-emerald-300 hover:bg-emerald-500/30 disabled:opacity-40"
                    >
                      ▶ تشغيل
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-800 pt-3">
        <button
          disabled={busy || !pick.length}
          onClick={() => void run(pick)}
          className="rounded-xl bg-gradient-to-l from-emerald-400 to-cyan-400 px-4 py-2 text-xs font-black text-slate-950 disabled:opacity-40"
        >
          {busy ? "⏳ جارٍ التنفيذ…" : `▶ تشغيل المحدد (${pick.length})`}
        </button>
        <button
          disabled={busy || !filtered.length}
          onClick={() => setPick(filtered.map((m) => m.id))}
          className="rounded-xl border border-slate-700 px-3 py-2 text-xs text-slate-300 hover:border-cyan-500 disabled:opacity-40"
        >
          تحديد المعروض ({filtered.length})
        </button>
        <button
          disabled={busy || !applicable.length}
          onClick={() => void run(applicable.map((m) => m.id))}
          className="rounded-xl border border-emerald-500/40 px-3 py-2 text-xs text-emerald-300 hover:bg-emerald-500/10 disabled:opacity-40"
        >
          ⚡ تشغيل الكل ({applicable.length})
        </button>
      </div>
    </Modal>
  );
}

export default RunModal;

"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Modal } from "@/components/ui";
import {
  DEFAULT_REPORT_PRESET,
  DEFAULT_REPORT_SPEC,
  REPORT_CATEGORIES,
  REPORT_MODES,
  REPORT_PRESETS,
  REPORT_SECTIONS,
  SECTION_GROUPS,
  sanitizeReportSpec,
  type ReportCategory,
  type ReportMode,
  type ReportSectionId,
  type ReportSpec,
} from "@/lib/report-spec";

const LS_KEY = "nexus.reportSpec.v5";

type Done = { url: string; filename: string; size: number; pages: number; sections: number; images: { used: number; embedded: number; missing: number }; ms: { total: number } };
type SavedFile = { id: number; filename: string; size: number; pages: number; createdAt: string; createdBy: string; url: string };

/**
 * استوديو إنشاء التقارير الاستخباراتية المتقدم (v5.0):
 * يدعم 5 أنماط هيكلة (الموضوعي، التسلسل الزمني الشامل، نمط السِّيَر، تحليل الخطاب والردود، التنفيذي)
 * مع التحكم بالنصوص الكاملة غير المقتطعة وإخراج PDF / HTML التفاعلي / Markdown.
 */
export default function ReportBuilder({ invId, counts, onClose }: { invId: number; counts?: Partial<Record<ReportCategory, number>>; onClose: () => void }) {
  const [saved] = useState<ReportSpec | null>(() => {
    try {
      const raw = typeof window !== "undefined" ? localStorage.getItem(LS_KEY) : null;
      return raw ? { ...sanitizeReportSpec(JSON.parse(raw)), notes: "", title: "" } : null;
    } catch {
      return null;
    }
  });
  const [spec, setSpec] = useState<ReportSpec>(saved ?? DEFAULT_REPORT_SPEC);
  const [preset, setPreset] = useState<string>(saved ? "" : DEFAULT_REPORT_PRESET);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [done, setDone] = useState<Done | null>(null);
  const [files, setFiles] = useState<SavedFile[]>([]);
  const [listMsg, setListMsg] = useState("");

  const loadFiles = async () => {
    try {
      const r = await fetch(`/api/investigations/${invId}/report`, { cache: "no-store" });
      const j = await r.json().catch(() => ({}));
      if (r.ok && Array.isArray(j.files)) setFiles(j.files);
      else setListMsg(j?.error || `HTTP ${r.status}`);
    } catch (e) {
      setListMsg(e instanceof Error ? e.message : "تعذّر تحميل القائمة");
    }
  };
  useEffect(() => {
    const t = setTimeout(() => void loadFiles(), 0);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [elapsed, setElapsed] = useState(0);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearInterval(timer.current);
    },
    [],
  );

  const set = <K extends keyof ReportSpec>(k: K, v: ReportSpec[K]) => {
    setSpec((s) => ({ ...s, [k]: v }));
    setPreset("");
  };

  const selectMode = (m: ReportMode) => {
    const matchPreset = REPORT_PRESETS.find((p) => p.id === m || (m === "executive" && p.id === "exec") || (m === "standard" && p.id === "full"));
    if (matchPreset) {
      setSpec((s) => matchPreset.apply(s));
      setPreset(matchPreset.id);
    } else {
      set("reportMode", m);
    }
  };

  const toggleSec = (id: ReportSectionId) => set("sections", spec.sections.includes(id) ? spec.sections.filter((x) => x !== id) : [...spec.sections, id]);
  const toggleCat = (id: ReportCategory) => set("categories", spec.categories.includes(id) ? spec.categories.filter((x) => x !== id) : [...spec.categories, id]);
  const groups = useMemo(() => Object.keys(SECTION_GROUPS).map((g) => ({ g, items: REPORT_SECTIONS.filter((s) => s.group === g) })), []);

  async function generate() {
    setBusy(true);
    setErr("");
    setDone(null);
    setElapsed(0);
    const t0 = Date.now();
    timer.current = setInterval(() => setElapsed(Math.round((Date.now() - t0) / 1000)), 500);
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(spec));
      const r = await fetch(`/api/investigations/${invId}/report`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(spec) });
      const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
      if (!r.ok || !j.ok) throw new Error(j.error || j.message || `HTTP ${r.status}`);
      setDone(j as Done);
      void loadFiles();
      const a = document.createElement("a");
      a.href = j.url;
      a.download = j.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (timer.current) clearInterval(timer.current);
      setBusy(false);
    }
  }

  const chip = (on: boolean) => `rounded-md border px-2 py-1 text-[11px] transition ${on ? "border-cyan-500 bg-cyan-500/15 text-cyan-200" : "border-slate-700 text-slate-400 hover:border-slate-500"}`;
  const inp = "w-full rounded-md border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] text-slate-200 outline-none focus:border-cyan-500";
  const mdModeParam = spec.reportMode === "chronological" || spec.reportMode === "biographical" || spec.reportMode === "discourse" ? spec.reportMode : "standard";

  return (
    <Modal wide onClose={busy ? () => {} : onClose}>
      <div className="mb-3 flex items-center justify-between">
        <div>
          <h3 className="text-sm font-bold text-cyan-300">📄 استوديو إنشاء التقارير الاستخباراتية المتقدم (v5.0)</h3>
          <p className="text-[10px] text-slate-400">اختر نمط هيكلة التقرير (السِّيَر · التسلسل الزمني الشامل · تحليل الخطاب والردود · الموضوعي) مع النصوص الكاملة بلا اقتطاع</p>
        </div>
        <button onClick={onClose} disabled={busy} className="text-slate-500 hover:text-slate-200 disabled:opacity-30">
          ✕
        </button>
      </div>

      {/* أنماط التقرير الرئيسية الخمسة */}
      <div className="mb-3">
        <div className="mb-1.5 text-[10px] font-bold text-slate-300">1) نمط عرض وهيكلة التقرير</div>
        <div className="grid gap-2 sm:grid-cols-5">
          {REPORT_MODES.map((m) => {
            const active = spec.reportMode === m.id;
            return (
              <button
                key={m.id}
                type="button"
                onClick={() => selectMode(m.id)}
                className={`flex flex-col items-start rounded-lg border p-2 text-right transition ${
                  active
                    ? "border-cyan-400 bg-cyan-500/15 text-cyan-100 shadow-sm shadow-cyan-500/10"
                    : "border-slate-800 bg-slate-900/50 text-slate-300 hover:border-slate-600"
                }`}
              >
                <div className="flex w-full items-center justify-between text-xs font-bold">
                  <span>
                    {m.icon} {m.label}
                  </span>
                  {active && <span className="text-[10px] text-cyan-300">● نشط</span>}
                </div>
                <span className="mt-1 line-clamp-3 text-[10px] leading-relaxed text-slate-400">{m.desc}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* خصائص السرد الزمني وتحليل النصوص الكاملة */}
      <div className="mb-3 rounded-lg border border-cyan-900/40 bg-cyan-950/15 p-2.5">
        <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-200">
          <span className="font-bold text-cyan-300">⚙ خصائص الخطاب والتسلسل الزمني:</span>
          <label className="flex items-center gap-1.5">
            <span>اتجاه التسلسل الزمني:</span>
            <select
              value={spec.chronologicalOrder}
              onChange={(e) => set("chronologicalOrder", e.target.value as "asc" | "desc")}
              className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-[11px] text-cyan-200"
            >
              <option value="asc">⬆ تصاعدي: من الأقدم للأحدث (سرد نشأة وتطور الهدف)</option>
              <option value="desc">⬇ تنازلي: من الأحدث للأقدم (آخر التحركات أولاً)</option>
            </select>
          </label>
          <label className="flex cursor-pointer items-center gap-1">
            <input type="checkbox" checked={spec.fullTextPosts} onChange={(e) => set("fullTextPosts", e.target.checked)} />
            <span>النصوص الكاملة بلا اقتطاع</span>
          </label>
          <label className="flex cursor-pointer items-center gap-1">
            <input type="checkbox" checked={spec.includeDiscourseAnalysis} onChange={(e) => set("includeDiscourseAnalysis", e.target.checked)} />
            <span>تحليل «على من رد ولماذا ومتى»</span>
          </label>
          <label className="flex cursor-pointer items-center gap-1">
            <input type="checkbox" checked={spec.highlightClues} onChange={(e) => set("highlightClues", e.target.checked)} />
            <span>إبراز العناوين والأرقام المكتشفة</span>
          </label>
        </div>
      </div>

      {/* القوالب الجاهزة السريعة */}
      <div className="mb-3 flex flex-wrap gap-1.5">
        {REPORT_PRESETS.map((p) => (
          <button
            key={p.id}
            title={p.hint}
            onClick={() => {
              setSpec((s) => p.apply(s));
              setPreset(p.id);
            }}
            className={`rounded-lg border px-2.5 py-1 text-[11px] font-bold ${preset === p.id ? "border-cyan-400 bg-cyan-500/20 text-cyan-200" : "border-slate-700 text-slate-300 hover:border-cyan-600"}`}
          >
            {p.label}
          </button>
        ))}
        <span className="self-center text-[10px] text-slate-500">{preset ? REPORT_PRESETS.find((p) => p.id === preset)?.hint : "تخصيص يدوي للأقسام"}</span>
      </div>

      {/* الأقسام */}
      <div className="mb-3 grid gap-2 sm:grid-cols-2">
        {groups.map(({ g, items }) => {
          const all = items.every((s) => spec.sections.includes(s.id));
          return (
            <div key={g} className="rounded-lg border border-slate-800 p-2">
              <div className="mb-1.5 flex items-center justify-between text-[10px] text-slate-500">
                <span className="font-bold text-slate-300">{SECTION_GROUPS[g]}</span>
                <button
                  className="hover:text-cyan-300"
                  onClick={() => set("sections", all ? spec.sections.filter((x) => !items.some((s) => s.id === x)) : [...new Set([...spec.sections, ...items.map((s) => s.id)])])}
                >
                  {all ? "إلغاء الكل" : "تحديد الكل"}
                </button>
              </div>
              <div className="flex flex-wrap gap-1">
                {items.map((s) => (
                  <button key={s.id} onClick={() => toggleSec(s.id)} className={chip(spec.sections.includes(s.id))}>
                    {spec.sections.includes(s.id) ? "✓ " : ""}
                    {s.label}
                  </button>
                ))}
              </div>
            </div>
          );
        })}
      </div>

      {/* أنواع البيانات */}
      <div className="mb-3 rounded-lg border border-slate-800 p-2">
        <div className="mb-1.5 text-[10px] font-bold text-slate-300">البيانات المضمّنة</div>
        <div className="flex flex-wrap gap-1">
          {REPORT_CATEGORIES.map((c) => (
            <button key={c.id} onClick={() => toggleCat(c.id)} className={chip(spec.categories.includes(c.id))}>
              {spec.categories.includes(c.id) ? "✓ " : ""}
              {c.label}
              {counts?.[c.id] != null ? <span className="mr-1 text-slate-500">{counts[c.id]}</span> : null}
            </button>
          ))}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-3 text-[11px] text-slate-300">
          <label className="flex items-center gap-1">
            الثقة:
            <select value={spec.confidence} onChange={(e) => set("confidence", e.target.value as ReportSpec["confidence"])} className="rounded border border-slate-700 bg-slate-900 px-1 py-0.5">
              <option value="all">الكل</option>
              <option value="verified">المثبت فقط</option>
              <option value="min">حد أدنى…</option>
            </select>
          </label>
          {spec.confidence === "min" && (
            <label className="flex items-center gap-1">
              ≥
              <input type="number" min={0} max={100} value={spec.minConfidence} onChange={(e) => set("minConfidence", Number(e.target.value))} className="w-14 rounded border border-slate-700 bg-slate-900 px-1 py-0.5" />%
            </label>
          )}
          <label className="flex items-center gap-1">
            الصور:
            <select value={spec.images} onChange={(e) => set("images", e.target.value as ReportSpec["images"])} className="rounded border border-slate-700 bg-slate-900 px-1 py-0.5">
              <option value="none">بدون</option>
              <option value="small">صغيرة</option>
              <option value="medium">متوسطة</option>
              <option value="large">كبيرة</option>
            </select>
          </label>
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={spec.includeIgnored} onChange={(e) => set("includeIgnored", e.target.checked)} /> العناصر المُهملة
          </label>
        </div>
      </div>

      {/* إضافات المحلل */}
      <div className="mb-3 grid gap-2 sm:grid-cols-2">
        <input className={inp} placeholder="عنوان التقرير (اختياري)" value={spec.title} onChange={(e) => set("title", e.target.value)} />
        <input className={inp} placeholder="مقدَّم إلى (اختياري)" value={spec.recipient} onChange={(e) => set("recipient", e.target.value)} />
        <textarea className={`${inp} sm:col-span-2`} rows={2} placeholder="ملاحظات وتوصيات المحلل — تُضاف قسماً مستقلاً (اختياري)" value={spec.notes} onChange={(e) => set("notes", e.target.value)} />
      </div>

      {/* خيارات متقدمة */}
      <button onClick={() => setMore((v) => !v)} className="mb-2 text-[11px] text-slate-400 hover:text-cyan-300">
        {more ? "▾" : "▸"} خيارات الطباعة والصفحة المتقدمة
      </button>
      {more && (
        <div className="mb-3 grid gap-2 rounded-lg border border-slate-800 p-2 text-[11px] text-slate-300 sm:grid-cols-3">
          <label className="flex flex-col gap-0.5">
            الورق
            <select value={spec.paper} onChange={(e) => set("paper", e.target.value as ReportSpec["paper"])} className={inp}>
              <option>A4</option>
              <option>Letter</option>
              <option>A3</option>
            </select>
          </label>
          <label className="flex flex-col gap-0.5">
            الاتجاه
            <select value={spec.landscape ? "l" : "p"} onChange={(e) => set("landscape", e.target.value === "l")} className={inp}>
              <option value="p">عمودي</option>
              <option value="l">أفقي</option>
            </select>
          </label>
          <label className="flex flex-col gap-0.5">
            التصنيف الأمني
            <input className={inp} value={spec.classification} onChange={(e) => set("classification", e.target.value)} />
          </label>
          <label className="flex flex-col gap-0.5">
            أقصى عناصر لكل قائمة محتوى (0 = الكل)
            <input type="number" min={0} className={inp} value={spec.maxItemsPerList} onChange={(e) => set("maxItemsPerList", Number(e.target.value))} />
          </label>
          <label className="flex flex-col gap-0.5">
            أقصى صور في المعرض (0 = الكل)
            <input type="number" min={0} className={inp} value={spec.maxMedia} onChange={(e) => set("maxMedia", Number(e.target.value))} />
          </label>
          <label className="flex flex-col gap-0.5">
            صفوف المتابعين لكل حساب
            <input type="number" min={0} className={inp} value={spec.maxConnRows} onChange={(e) => set("maxConnRows", Number(e.target.value))} />
          </label>
          <label className="flex flex-col gap-0.5">
            أسطر السجل
            <input type="number" min={0} className={inp} value={spec.logLines} onChange={(e) => set("logLines", Number(e.target.value))} />
          </label>
          <label className="flex flex-col gap-0.5">
            اسم المحلل
            <input className={inp} value={spec.analyst} onChange={(e) => set("analyst", e.target.value)} />
          </label>
          <label className="flex flex-col gap-0.5">
            اسم المراجع
            <input className={inp} value={spec.reviewer} onChange={(e) => set("reviewer", e.target.value)} />
          </label>
        </div>
      )}

      {err && <div className="mb-2 rounded-md border border-rose-700/50 bg-rose-500/10 px-2 py-1.5 text-[11px] text-rose-300">⚠ {err}</div>}
      {done && (
        <div className="mb-2 rounded-md border border-emerald-700/50 bg-emerald-500/10 px-2 py-1.5 text-[11px] text-emerald-300">
          ✓ جاهز: {done.pages} صفحة · {done.sections} قسماً · {done.images.embedded}/{done.images.used} صورة · {(done.size / 1048576).toFixed(1)}MB · {Math.round(done.ms.total / 1000)}ث —{" "}
          <a href={done.url} download={done.filename} className="font-bold underline">
            تنزيل مرة أخرى
          </a>
        </div>
      )}

      {files.length > 0 && (
        <div className="mb-3 rounded-lg border border-slate-800 p-2">
          <div className="mb-1 flex items-center justify-between text-[10px] font-bold text-slate-300">
            <span>🗂 التقارير المحفوظة على الخادم — جاهزة للتحميل في أي وقت ({files.length})</span>
            <button onClick={() => void loadFiles()} className="text-slate-400 hover:text-cyan-300" title="تحديث القائمة">
              ↻ تحديث
            </button>
          </div>
          <div className="max-h-32 space-y-1 overflow-auto">
            {files.map((f) => (
              <div key={f.id} className="flex flex-wrap items-center gap-2 rounded border border-slate-800/70 bg-slate-950/40 px-2 py-1 text-[10px]">
                <span className="mono text-slate-300" dir="ltr">
                  {f.filename}
                </span>
                <span className="text-slate-500">
                  {f.pages} صفحة · {(f.size / 1048576).toFixed(1)}MB
                </span>
                <span className="text-slate-600">{new Date(f.createdAt).toLocaleString("ar", { dateStyle: "short", timeStyle: "short" })}</span>
                <span className="mr-auto flex gap-1">
                  <a href={f.url} download={f.filename} className="rounded bg-cyan-500/15 px-2 py-0.5 font-bold text-cyan-200 hover:bg-cyan-500/25">
                    ⬇ تحميل
                  </a>
                  <a href={f.url + "&inline=1"} target="_blank" rel="noreferrer" className="rounded border border-slate-700 px-2 py-0.5 text-slate-300 hover:border-cyan-500">
                    👁 عرض
                  </a>
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
      {listMsg && <div className="mb-2 text-[10px] text-slate-500">قائمة التقارير المحفوظة: {listMsg}</div>}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 pt-2.5">
        <span className="text-[10px] text-slate-400">
          النمط: <b className="text-cyan-300">{REPORT_MODES.find((x) => x.id === spec.reportMode)?.label}</b> · {spec.sections.length} قسماً
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          <a
            href={`/api/investigations/${invId}/pir?format=html&reportMode=${spec.reportMode}&order=${spec.chronologicalOrder}`}
            target="_blank"
            rel="noreferrer"
            className="rounded-lg border border-cyan-700/70 bg-cyan-950/40 px-3 py-2 text-[11px] font-bold text-cyan-200 hover:bg-cyan-900/50"
          >
            🌐 فتح تقرير HTML الرسمي بالنمط المختار
          </a>
          <a
            href={`/api/investigations/${invId}/export?format=md&mode=${mdModeParam}`}
            className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-[11px] font-bold text-slate-200 hover:border-cyan-500"
          >
            📝 تنزيل Markdown بالنمط المختار
          </a>
          <button
            onClick={generate}
            disabled={busy || !spec.sections.length}
            className="rounded-lg bg-cyan-500 px-5 py-2 text-xs font-bold text-slate-950 hover:bg-cyan-400 disabled:cursor-wait disabled:opacity-60"
          >
            {busy ? `⏳ جارٍ التوليد في الخادم… ${elapsed}ث` : "📄 توليد وتنزيل PDF"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

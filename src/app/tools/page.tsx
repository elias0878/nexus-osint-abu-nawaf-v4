"use client";
import { useCallback, useEffect, useState } from "react";
import { RoleBar } from "@/components/RoleBar";
import { TYPE_ICONS, TYPE_LABELS } from "@/lib/detect";

interface ToolJob {
  id: string;
  bin: string;
  kind: string;
  state: "running" | "ok" | "error";
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  lines: string[];
  error?: string;
  sandboxResult?: {
    ok: boolean;
    durationMs: number;
    input: string;
    entityType: string;
    candidatesCount: number;
    candidates: Array<{ type: string; value: string; label?: string; relation: string; confidence: number }>;
    data: unknown;
    error?: string;
  };
}

interface PackRow {
  id: string;
  bin: string;
  name: string;
  titleAr: string;
  badge: string;
  category: string;
  accepts: string[];
  sizeNote: string;
  description: string;
  sampleInput: string;
  sampleType: string;
  installed: boolean;
  enabled: boolean;
  version: string | null;
  rulesCount: number;
  installedAt: string | null;
  lastTestAt: string | null;
  lastTestOk: boolean | null;
  lastTestNote: string | null;
  lastJob: ToolJob | null;
}

interface EnvInfo {
  root: string;
  engine: string;
  node: string;
  platform: string;
  totalPacks: number;
  serverless: boolean;
}

export default function ToolsPage() {
  const [packs, setPacks] = useState<PackRow[]>([]);
  const [env, setEnv] = useState<EnvInfo | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [note, setNote] = useState("");
  const [err, setErr] = useState("");
  const [openSandbox, setOpenSandbox] = useState<string | null>(null);
  const [customInputs, setCustomInputs] = useState<Record<string, string>>({});
  const [customTypes, setCustomTypes] = useState<Record<string, string>>({});
  const [sandboxOutputs, setSandboxOutputs] = useState<Record<string, NonNullable<ToolJob["sandboxResult"]>>>({});

  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/tools");
      const j = await r.json();
      if (!r.ok) {
        setErr(j.error || `HTTP ${r.status}`);
        return;
      }
      setPacks(j.tools ?? []);
      setEnv(j.env ?? null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "فشل تحميل الحزم");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function act(bin: string, action: "install" | "reinstall" | "uninstall" | "toggle" | "test" | "verify", enabled?: boolean) {
    setBusyId(`${bin}:${action}`);
    setErr("");
    setNote("");
    try {
      const sampleInput = customInputs[bin];
      const sampleType = customTypes[bin];
      const r = await fetch("/api/tools", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ bin, action, sampleInput, sampleType, enabled }),
      });
      const j = await r.json();
      if (!r.ok) {
        setErr(j.error || `HTTP ${r.status}`);
      } else {
        const job = j.job as ToolJob | undefined;
        if (job?.sandboxResult) {
          setSandboxOutputs((prev) => ({ ...prev, [bin]: job.sandboxResult! }));
          setOpenSandbox(bin);
        }
        if (job?.error) setErr(job.error);
        else if (job?.lines?.length) setNote(job.lines[job.lines.length - 1]);
      }
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "خطأ في الشبكة");
    } finally {
      setBusyId(null);
    }
  }

  async function batchAct(action: "install" | "uninstall") {
    setBatchBusy(true);
    setErr("");
    setNote("");
    try {
      const r = await fetch("/api/tools", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ all: true, action }),
      });
      const j = await r.json();
      if (!r.ok) setErr(j.error || `HTTP ${r.status}`);
      else {
        setNote(
          action === "install"
            ? `✓ تم تثبيت وتفعيل جميع الحزم (${j.done}/${j.total}) — أصبحت متاحة الآن في جميع التحقيقات ونافذة تشغيل المهام!`
            : `تمت إزالة الحزم بنجاح`,
        );
      }
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "فشل تنفيذ الدفعة");
    } finally {
      setBatchBusy(false);
    }
  }

  const installedCount = packs.filter((p) => p.installed).length;
  const activeCount = packs.filter((p) => p.installed && p.enabled).length;

  return (
    <main className="mx-auto max-w-6xl space-y-5 px-4 py-6">
      <header className="nexus-glass flex flex-col gap-4 rounded-2xl px-5 py-4 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-black text-emerald-300">⬇ مركز الحزم والوحدات القابلة للتنزيل</h1>
            <span className="tactical-badge rounded-full px-2.5 py-0.5 text-[10px] font-bold">ZERO-BLOAT NATIVE & WASM v4</span>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            حزم استخبارات خفيفة وسريعة لا تستهلك مساحة الاستضافة، تُحفظ حالتها في قاعدة البيانات، وتظهر فور تثبيتها كوحدات مستقلة داخل التحقيقات ونافذة «تشغيل مهمة».
          </p>
        </div>
        <RoleBar />
      </header>

      <section className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <div className="nexus-kpi rounded-xl px-4 py-3">
          <div className="text-[11px] text-slate-400">إجمالي الحزم المتاحة</div>
          <div className="mono mt-0.5 text-xl font-black text-slate-100">{packs.length}</div>
        </div>
        <div className="nexus-kpi rounded-xl px-4 py-3">
          <div className="text-[11px] text-slate-400">مثبّتة حالياً</div>
          <div className="mono mt-0.5 text-xl font-black text-cyan-300">{installedCount}</div>
        </div>
        <div className="nexus-kpi rounded-xl px-4 py-3">
          <div className="text-[11px] text-slate-400">مفعّلة في العمليات</div>
          <div className="mono mt-0.5 text-xl font-black text-emerald-300">{activeCount}</div>
        </div>
        <div className="nexus-kpi rounded-xl px-4 py-3">
          <div className="text-[11px] text-slate-400">استهلاك الاستضافة</div>
          <div className="mono mt-0.5 text-sm font-black text-emerald-300">&lt; 1.5 MB · مستديم</div>
        </div>
      </section>

      <div className="nexus-glass flex flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-3">
        <div className="text-xs text-slate-300">
          {env && (
            <span>
              المحرّك: <b className="mono text-cyan-300">{env.engine}</b> · البيئة:{" "}
              <span className="mono text-slate-400">{env.serverless ? "Vercel Serverless" : env.platform}</span>
            </span>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            disabled={batchBusy}
            onClick={() => void batchAct("install")}
            className="rounded-xl bg-gradient-to-l from-emerald-400 to-cyan-400 px-4 py-1.5 text-xs font-black text-slate-950 transition hover:brightness-110 disabled:opacity-40"
          >
            {batchBusy ? "⏳ جارٍ تثبيت الحزم…" : "⬇ تثبيت وتفعيل جميع الحزم (10)"}
          </button>
          {installedCount > 0 && (
            <button
              disabled={batchBusy}
              onClick={() => void batchAct("uninstall")}
              className="rounded-xl border border-slate-700 bg-slate-900/80 px-3 py-1.5 text-xs text-slate-300 hover:border-rose-500/60 hover:text-rose-200 disabled:opacity-40"
            >
              إلغاء تثبيت الكل
            </button>
          )}
        </div>
      </div>

      {note && <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-200">{note}</div>}
      {err && <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-200">⚠ {err}</div>}

      <div className="grid gap-4 md:grid-cols-2">
        {packs.map((p) => {
          const isTesting = busyId === `${p.id}:test`;
          const isInstalling = busyId === `${p.id}:install` || busyId === `${p.id}:reinstall`;
          const sb = sandboxOutputs[p.id];
          const sbOpen = openSandbox === p.id;
          const inpVal = customInputs[p.id] ?? p.sampleInput;
          const typVal = customTypes[p.id] ?? p.sampleType;

          return (
            <div
              key={p.id}
              className={`nexus-glass flex flex-col justify-between rounded-2xl p-4 transition ${
                p.installed && p.enabled ? "border-emerald-500/40" : p.installed ? "border-amber-500/30" : ""
              }`}
            >
              <div className="space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="tactical-badge rounded px-1.5 py-0.5 text-[10px] font-bold">{p.badge}</span>
                      <span className="mono rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-[10px] text-slate-300">{p.id}</span>
                      <span className="mono text-[10px] text-slate-500">{p.sizeNote}</span>
                    </div>
                    <h2 className="mt-1.5 text-sm font-black text-slate-100">{p.titleAr}</h2>
                  </div>
                  <span
                    className={`shrink-0 rounded-full border px-2.5 py-0.5 text-[10px] font-bold ${
                      p.installed && p.enabled
                        ? "border-emerald-400/50 bg-emerald-500/15 text-emerald-300"
                        : p.installed
                          ? "border-amber-400/50 bg-amber-500/15 text-amber-300"
                          : "border-slate-700 bg-slate-900 text-slate-400"
                    }`}
                  >
                    {p.installed && p.enabled ? "● مثبّتة ومفعّلة" : p.installed ? "⏸ مثبّتة (معطّلة)" : "○ غير مثبّتة"}
                  </span>
                </div>

                <p className="text-xs leading-relaxed text-slate-400">{p.description}</p>

                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="text-slate-500">تعمل على:</span>
                  {p.accepts.map((a) => (
                    <span key={a} className="rounded border border-slate-800 bg-slate-950 px-1.5 py-0.5 text-[10px] text-cyan-200">
                      {TYPE_ICONS[a] ?? "•"} {TYPE_LABELS[a] ?? a}
                    </span>
                  ))}
                  {p.rulesCount > 0 && <span className="mono text-[10px] text-emerald-400">· {p.rulesCount} قاعدة نشطة</span>}
                </div>

                {p.lastTestNote && (
                  <div className={`mono rounded-lg border px-2.5 py-1 text-[11px] ${p.lastTestOk ? "border-emerald-500/30 bg-emerald-950/30 text-emerald-300" : "border-rose-500/30 bg-rose-950/30 text-rose-300"}`}>
                    آخر اختبار: {p.lastTestNote}
                  </div>
                )}
              </div>

              <div className="mt-4 space-y-2.5 border-t border-slate-800/80 pt-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  {!p.installed ? (
                    <button
                      disabled={Boolean(busyId)}
                      onClick={() => void act(p.id, "install")}
                      className="rounded-lg bg-gradient-to-l from-emerald-400 to-cyan-400 px-3.5 py-1.5 text-xs font-black text-slate-950 hover:brightness-110 disabled:opacity-40"
                    >
                      {isInstalling ? "⏳ جارٍ التثبيت…" : "⬇ تثبيت وتفعيل"}
                    </button>
                  ) : (
                    <>
                      <button
                        disabled={Boolean(busyId)}
                        onClick={() => void act(p.id, "toggle", !p.enabled)}
                        className={`rounded-lg border px-3 py-1 text-xs font-bold ${
                          p.enabled
                            ? "border-amber-500/40 bg-amber-500/10 text-amber-200 hover:bg-amber-500/20"
                            : "border-emerald-500/50 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25"
                        }`}
                      >
                        {p.enabled ? "⏸ تعطيل مؤقت" : "▶ تفعيل في العمليات"}
                      </button>
                      <button
                        disabled={Boolean(busyId)}
                        onClick={() => void act(p.id, "reinstall")}
                        className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-slate-300 hover:border-cyan-400"
                      >
                        ↻ تحديث البيان
                      </button>
                      <button
                        disabled={Boolean(busyId)}
                        onClick={() => void act(p.id, "uninstall")}
                        className="rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1 text-xs text-slate-400 hover:border-rose-500/60 hover:text-rose-300"
                      >
                        🗑 إزالة
                      </button>
                    </>
                  )}
                  <button
                    onClick={() => setOpenSandbox(sbOpen ? null : p.id)}
                    className="mr-auto rounded-lg border border-cyan-500/40 bg-cyan-500/10 px-3 py-1 text-xs font-bold text-cyan-200 hover:bg-cyan-500/20"
                  >
                    🧪 {sbOpen ? "إخفاء المختبر" : "تجربة حيّة"}
                  </button>
                </div>

                {sbOpen && (
                  <div className="space-y-2 rounded-xl border border-slate-800 bg-slate-950/90 p-3">
                    <div className="text-[11px] font-bold text-cyan-300">تشغيل تجريبي مباشر للوحدة على أي هدف:</div>
                    <div className="flex flex-wrap gap-1.5">
                      {p.accepts.length > 1 && (
                        <select
                          value={typVal}
                          onChange={(e) => setCustomTypes((prev) => ({ ...prev, [p.id]: e.target.value }))}
                          className="rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-200"
                        >
                          {p.accepts.map((a) => (
                            <option key={a} value={a}>
                              {TYPE_LABELS[a] ?? a}
                            </option>
                          ))}
                        </select>
                      )}
                      <input
                        value={inpVal}
                        onChange={(e) => setCustomInputs((prev) => ({ ...prev, [p.id]: e.target.value }))}
                        dir="ltr"
                        placeholder={p.sampleInput}
                        className="mono min-w-[160px] flex-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-slate-100"
                      />
                      <button
                        disabled={isTesting}
                        onClick={() => void act(p.id, "test")}
                        className="rounded-lg bg-cyan-400 px-3 py-1 text-xs font-black text-slate-950 hover:brightness-110 disabled:opacity-40"
                      >
                        {isTesting ? "⏳ يفحص…" : "⚡ شغّل الآن"}
                      </button>
                    </div>

                    {sb && (
                      <div className="space-y-1.5 pt-1 text-xs">
                        <div className="flex items-center justify-between text-[11px]">
                          <span className={sb.ok ? "font-bold text-emerald-300" : "font-bold text-rose-300"}>
                            {sb.ok ? `✓ اكتمل في ${sb.durationMs}ms · المرشّحات: ${sb.candidatesCount}` : `✗ ${sb.error}`}
                          </span>
                        </div>
                        {sb.candidates.length > 0 && (
                          <div className="max-h-36 space-y-1 overflow-y-auto rounded-lg border border-slate-800 bg-slate-900/80 p-2">
                            {sb.candidates.map((c, idx) => (
                              <div key={idx} className="flex items-center justify-between gap-2 text-[11px]">
                                <span className="mono truncate text-emerald-200" dir="ltr">
                                  [{c.type}] {c.value}
                                </span>
                                <span className="shrink-0 text-[10px] text-slate-400">{c.relation}</span>
                              </div>
                            ))}
                          </div>
                        )}
                        <details className="text-[11px] text-slate-400">
                          <summary className="cursor-pointer hover:text-cyan-300">عرض البيانات الخام (JSON)</summary>
                          <pre dir="ltr" className="mono mt-1 max-h-48 overflow-auto rounded-lg bg-black/70 p-2 text-[10px] text-slate-300">
                            {JSON.stringify(sb.data, null, 2)}
                          </pre>
                        </details>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </main>
  );
}

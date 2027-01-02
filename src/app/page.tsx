"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { fingerprint, flatDiff, fmtCountdown, fmtDuration, fmtTs } from "@/lib/format";
import { api } from "@/lib/client";
import { HELP, RETENTION, STATUS_HELP, type Retention } from "@/lib/roles";
import RoleBar from "@/components/RoleBar";
import { ENTITY_TYPES, TYPE_COLORS, TYPE_ICONS, TYPE_LABELS, detectType, parseSeeds } from "@/lib/detect";
import {
  COLLECT_ORIGIN,
  DEFAULT_COLLECT,
  DEFAULT_OPTIONS,
  DEFAULT_QUOTAS,
  FOCUS_ORIGIN_LIST,
  FOCUS_THRESHOLDS,
  resolveOptions,
  type Focus,
  type InvOptions,
  type InvestigationListItem,
  type ModuleInfo,
  type Scope,
} from "@/lib/types";
import SettingsModal from "@/components/SettingsModal";
import { Card, Check, ConfirmTyped, askConfirm, Help, NumField, StatusBadge } from "@/components/ui";

const FOCUS_CARDS: { id: Focus; icon: string; t: string; d: string }[] = [
  { id: "strict", icon: "🔒", t: "صارم — بيانات الهدف فقط (الافتراضي)", d: "لا أسماء من عناوين، لا نطاقات من نتائج بحث، لا IP، ولا أصدقاء عابرين. الأقل والأدق." },
  { id: "balanced", icon: "⚖️", t: "متوازن", d: "الهدف + منصاته + تفاعله المؤكَّد + وسائطه وأرشفته. يستبعد الصدى والنتائج العابرة." },
  { id: "wide", icon: "🌐", t: "واسع — توسّع كامل", d: "يضيف النطاقات وIP وكل ما ظهر في البحث. للاستكشاف لا للتقارير." },
];

const COLLECT_ITEMS: [keyof typeof DEFAULT_COLLECT, string][] = [
  ["tweets", "تغريدات/منشورات"],
  ["replies", "ردود"],
  ["comments", "تعليقات"],
  ["friends", "أصدقاء ومتابعات"],
  ["media", "وسائط (صور/فيديو)"],
  ["contacts", "بريد/هاتف/اسم/موقع"],
  ["archive", "أرشيف ومحذوف"],
  ["search", "بحث ويب"],
  ["infra", "نطاقات وIP (DNS/WHOIS)"],
];

const TEMPLATES: { t: string; focus: Focus; collect: Partial<typeof DEFAULT_COLLECT>; depth: number; quota: number }[] = [
  { t: "👤 شخص/حساب بسرعة", focus: "balanced", collect: { infra: false }, depth: 1, quota: 150 },
  { t: "🕵️ تحقيق عميق عن شخص", focus: "balanced", collect: { infra: false }, depth: 3, quota: 400 },
  { t: "🕸 شبكة الصلات والمتابعين", focus: "balanced", collect: { friends: true, archive: true, media: true }, depth: 2, quota: 400 },
  { t: "🧾 نطاق/شركة", focus: "wide", collect: { infra: true }, depth: 2, quota: 300 },
  { t: "🗄️ هدف محذوف فقط", focus: "strict", collect: { search: false, infra: false }, depth: 1, quota: 120 },
];

const STATUS_LABELS_LOCAL: Record<string, string> = { queued: "في الانتظار", running: "قيد التشغيل", paused: "موقوف مؤقتاً", stopped: "متوقف نهائياً", done: "مكتمل", error: "خطأ" };

const QUOTA_LABELS: [keyof typeof DEFAULT_QUOTAS, string][] = [
  ["accounts", "حسابات"],
  ["urls", "روابط"],
  ["images", "صور"],
  ["emails", "بريد"],
  ["phones", "هواتف"],
  ["domains", "نطاقات"],
  ["names", "أسماء"],
  ["ips", "IP"],
  ["connections", "الصلات (لكل قائمة)"],
];

/** P-08: تسميات مسارات الإعدادات لبطاقة «غيّر:» */
const PATH_LABELS: Record<string, string> = {
  maxDepth: "العمق",
  maxEntities: "حد الكيانات",
  concurrency: "التوازي",
  "scope.focus": "التركيز",
  "scope.minRelevance": "العتبة",
  verifiedThreshold: "حد الإثبات",
  excludedModules: "الوحدات المستبعدة",
  effectiveModules: "الوحدات الفعّالة",
  autoRun: "تلقائي",
};
const pathLabel = (p: string) => PATH_LABELS[p] ?? (p.startsWith("scope.collect.") ? `جمع «${COLLECT_ITEMS.find(([k]) => k === p.split(".")[2])?.[1] ?? p.split(".")[2]}»` : p.startsWith("scope.quotas.") ? `حصة ${p.split(".")[2]}` : p);
const fmtVal = (v: unknown) => (typeof v === "boolean" ? (v ? "✓" : "✕") : Array.isArray(v) ? `${v.length}` : v === undefined ? "—" : String(v));

/** P-21: مطابقة المحرك — علم الجمع يتفوّق على بوابة التركيز لمرشحَي البحث والبنية
 *  (وحدة «بحث ويب» مفعّلة في الجمع لا تُعدّ خاملة حتى لو منع التركيز أصلها) */
function focusBlocksIdle(m: ModuleInfo, f: Focus, collect: typeof DEFAULT_COLLECT): boolean {
  if (!m.collect) return false;
  const orig = COLLECT_ORIGIN[m.collect as keyof typeof DEFAULT_COLLECT];
  if (!orig || FOCUS_ORIGIN_LIST[f].includes(orig)) return false;
  if (orig === "search") return !collect.search;
  if (orig === "infra") return !collect.infra;
  return true;
}

interface DetectRow {
  input: string;
  type: string;
  confidence: number;
  reason: string;
  alternatives: string[];
  effectiveType: string;
  overridden: boolean;
  modules: { id: string; name: string }[];
  disabled: { id: string; name: string; why: string }[];
}

const csv = (s: string) => s.split(/[,،\n]/).map((x) => x.trim()).filter(Boolean);

export default function HomePage() {
  const router = useRouter();
  const [text, setText] = useState("");
  const [forced, setForced] = useState("auto");
  const [opts, setOpts] = useState<InvOptions & { scope: Scope }>(() => resolveOptions(DEFAULT_OPTIONS));
  const [showAdv, setShowAdv] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [list, setList] = useState<InvestigationListItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [note, setNote] = useState("");
  const [modules, setModules] = useState<ModuleInfo[]>([]);
  const [loaded, setLoaded] = useState(false);
  // P-07
  const [det, setDet] = useState<DetectRow[]>([]);
  const [showMods, setShowMods] = useState(false);
  // P-08
  const [tplDiff, setTplDiff] = useState<{ name: string; prev: InvOptions & { scope: Scope }; diff: { path: string; from: unknown; to: unknown }[] } | null>(null);
  const [customTpls, setCustomTpls] = useState<{ t: string; opts: InvOptions & { scope: Scope } }[]>([]);
  // P-04
  const [cleanup, setCleanup] = useState<{ expired: { id: number; seed: string }[]; expiredSaved: { id: number; seed: string }[]; logsToTrim: number } | null>(null);
  const [delTarget, setDelTarget] = useState<InvestigationListItem | null>(null);
  // P-25
  const [statusF, setStatusF] = useState("all");
  const [retF, setRetF] = useState("all");
  const [invQ, setInvQ] = useState("");
  const [invView, setInvView] = useState<"cards" | "rows">("cards");
  const [now, setNow] = useState(() => Date.now());

  const seeds = useMemo(() => parseSeeds(text), [text]);
  const detected = useMemo(() => seeds.map((s) => ({ s, t: forced !== "auto" ? forced : detectType(s) })), [seeds, forced]);

  // P-07: كشف النوع على الخادم مع الثقة والسبب والوحدات التي ستعمل
  useEffect(() => {
    const t = setTimeout(() => {
      if (!seeds.length) return setDet([]);
      api<{ rows: DetectRow[] }>("/api/detect", { body: { seeds, type: forced, options: opts } }).then((r) => r.ok && setDet(r.data.rows ?? []));
    }, 300);
    return () => clearTimeout(t);
  }, [seeds, forced, opts]);
  useEffect(() => {
    const t0 = setTimeout(() => {
      try {
        setCustomTpls(JSON.parse(localStorage.getItem("nexus_custom_tpls") ?? "[]"));
      } catch {
        /* ignore */
      }
    }, 0);
    const t = setInterval(() => setNow(Date.now()), 30000);
    return () => {
      clearTimeout(t0);
      clearInterval(t);
    };
  }, []);

  const refresh = useCallback(() => {
    if (typeof document !== "undefined" && document.hidden) return;
    fetch("/api/investigations", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        if (Array.isArray(d)) setList(d);
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  }, []);

  useEffect(() => {
    const t0 = setTimeout(() => {
      refresh();
      try {
        const raw = localStorage.getItem("nexus_opts");
        if (raw) setOpts(resolveOptions(JSON.parse(raw)));
      } catch {
        /* ignore */
      }
    }, 0);
    fetch("/api/modules").then((r) => r.json()).then((d) => setModules(d.modules ?? [])).catch(() => {});
    const t = setInterval(refresh, 6000);
    const onVis = () => {
      if (!document.hidden) refresh();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearTimeout(t0);
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [refresh]);

  const upd = (patch: Partial<InvOptions>) =>
    setOpts((p) => {
      const n = resolveOptions({ ...p, ...patch, scope: { ...p.scope, ...(patch.scope ?? {}) } });
      try {
        localStorage.setItem("nexus_opts", JSON.stringify(n));
      } catch {
        /* ignore */
      }
      return n;
    });
  const updScope = (patch: Partial<Scope>) => upd({ scope: { ...opts.scope, ...patch } });

  const start = async () => {
    if (!seeds.length || busy) return;
    setBusy(true);
    setErr("");
    try {
      const r = await api<{ id: number }>("/api/investigations", { body: { seeds, type: forced, options: opts } });
      if (!r.ok) throw new Error(r.data.error || "فشل");
      router.push(`/inv/${r.data.id}`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  // P-04: حذف بكتابة الاسم + بوابة الموافقة
  const del = async (i: InvestigationListItem) => {
    const r = await api(`/api/investigations/${i.id}?confirm=${encodeURIComponent(i.seed)}`, { method: "DELETE" });
    setNote(r.pendingApproval ? `⏳ ${r.data.message}` : r.ok ? `🗑 حُذف التحقيق #${i.id}` : `⚠ ${r.data.error}`);
    setDelTarget(null);
    refresh();
  };
  // P-15: الاحتفاظ بثلاث حالات
  const setRetention = async (id: number, retention: Retention) => {
    const r = await api(`/api/investigations/${id}`, { body: { action: "retention", retention } });
    setNote(r.pendingApproval ? `⏳ ${r.data.message}` : r.ok ? `${RETENTION[retention].icon} ${RETENTION[retention].label}: ${RETENTION[retention].desc}` : `⚠ ${r.data.error}`);
    refresh();
  };
  // P-04: التنظيف = معاينة أولاً ثم تأكيد مكتوب ثم بوابة موافقة
  const openCleanup = async () => {
    const r = await api<{ expired: { id: number; seed: string }[]; expiredSaved: { id: number; seed: string }[]; logsToTrim: number }>("/api/maintenance");
    if (r.ok) setCleanup(r.data);
  };
  const runCleanup = async () => {
    const r = await api<{ investigations: number; demoted: number; logs: number }>("/api/maintenance", { body: { confirm: "تنظيف" } });
    setNote(r.pendingApproval ? `⏳ ${r.data.message}` : r.ok ? `🧹 حُذف ${r.data.investigations} تحقيقاً مؤقتاً منتهياً، خُفّض ${r.data.demoted} محفوظاً منتهياً إلى مؤقت، وقُلّم ${r.data.logs} سطر سجل (للمؤقت فقط)` : `⚠ ${r.data.error}`);
    setCleanup(null);
    refresh();
  };
  // P-08: تطبيق قالب مع بطاقة «غيّر:» + تراجع
  const applyTemplate = (name: string, next: InvOptions & { scope: Scope }) => {
    const prev = opts;
    const diff = flatDiff(prev, next).filter((d) => d.path !== "forcedType");
    // P-08: «الوحدات 34→22» — عدد الوحدات الفعّالة فعلياً قبل/بعد (بنود الجمع + الاستبعاد + التركيز)
    const effCount = (o: InvOptions & { scope: Scope }) => {
      const active = modules.filter((m) => !m.post && !o.excludedModules.includes(m.id) && (!m.collect || o.scope.collect[m.collect as keyof typeof DEFAULT_COLLECT]));
      return active.filter((m) => !focusBlocksIdle(m, o.scope.focus, o.scope.collect)).length;
    };
    if (modules.length) {
      const a = effCount(prev as InvOptions & { scope: Scope });
      const b = effCount(next);
      if (a !== b) diff.unshift({ path: "effectiveModules", from: a, to: b });
    }
    upd(next);
    setTplDiff({ name, prev, diff });
  };
  const [applyTo, setApplyTo] = useState("");
  const applyToExisting = async () => {
    if (!applyTo || !(await askConfirm(`تطبيق الإعدادات الحالية (cfg ${fingerprint(opts)}) على التحقيق #${applyTo}؟ ستظهر كانحراف عن لقطته الأصلية في تبويب «الإعدادات المُستخدمة».`))) return;
    const r = await api(`/api/investigations/${applyTo}`, { body: { options: opts } });
    setErr(r.ok ? "" : String(r.data.error ?? "فشل"));
    if (r.ok) alert(`✓ طُبّقت على #${applyTo}`);
    setApplyTo("");
  };
  const saveCustomTpl = () => {
    const t = prompt("اسم القالب المخصص:");
    if (!t) return;
    const list = [...customTpls.filter((x) => x.t !== t), { t, opts }];
    setCustomTpls(list);
    localStorage.setItem("nexus_custom_tpls", JSON.stringify(list));
  };
  const delCustomTpl = (t: string) => {
    const list = customTpls.filter((x) => x.t !== t);
    setCustomTpls(list);
    localStorage.setItem("nexus_custom_tpls", JSON.stringify(list));
  };
  const listF = list.filter(
    (i) =>
      (statusF === "all" || i.status === statusF) &&
      (retF === "all" || (i.retention ?? "temporary") === retF) &&
      (!invQ.trim() || i.seed.toLowerCase().includes(invQ.trim().toLowerCase()) || String(i.id) === invQ.trim()),
  );

  const focusEffect = (f: Focus) => {
    const active = modules.filter((m) => !m.post && !opts.excludedModules.includes(m.id) && (!m.collect || opts.scope.collect[m.collect as keyof typeof DEFAULT_COLLECT]));
    const idle = active.filter((m) => focusBlocksIdle(m, f, opts.scope.collect)).map((m) => m.id);
    return { effective: active.length - idle.length, idle };
  };
  const toggleModule = (id: string) => upd({ excludedModules: opts.excludedModules.includes(id) ? opts.excludedModules.filter((x) => x !== id) : [...opts.excludedModules, id] });

  const liveCount = list.filter((i) => i.status === "running" || i.status === "queued").length;
  const doneCount = list.filter((i) => i.status === "done").length;
  const totalEntities = list.reduce((acc, i) => acc + (i.entityCount ?? 0), 0);

  return (
    <main className="mx-auto max-w-7xl px-4 py-6">
      <header className="nexus-glass mb-6 flex flex-col gap-4 rounded-2xl px-5 py-4 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex items-center gap-3.5">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/brand/nexus-logo.svg" alt="NEXUS OSINT" className="h-12 w-12 rounded-xl border border-cyan-400/40 bg-slate-950/80 p-1 shadow-[0_0_24px_-4px_rgba(6,182,212,0.45)]" />
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-2xl font-black tracking-tight">
                <span className="bg-gradient-to-l from-emerald-300 via-cyan-300 to-violet-400 bg-clip-text text-transparent">NEXUS</span>{" "}
                <span className="text-slate-100">OSINT</span>
              </h1>
              <span className="tactical-badge mono rounded-full px-2.5 py-0.5 text-[10px] font-bold">v6.0 · COMMAND OS</span>
            </div>
            <p className="text-[11px] text-slate-400">
              منصّة الاستخبارات السيبرانية المتقدمة · الخريطة التفاعلية بالصور المصغّرة · الإجراءات الفورية ⚡ · تحليل الخطاب والسِّيَر والتسلسل الزمني
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <RoleBar />
          <button onClick={openCleanup} title="معاينة ثم تأكيد: حذف المؤقت المنتهي وتقليم سجلات المؤقت فقط (بوابة موافقة)" className="rounded-xl border border-slate-700/80 bg-slate-900/60 px-3 py-1.5 text-xs transition hover:border-rose-400/70 hover:text-rose-200">🧹 تنظيف…</button>
          <button onClick={() => setShowSettings(true)} className="rounded-xl border border-cyan-500/50 bg-cyan-500/12 px-3 py-1.5 text-xs font-bold text-cyan-200 transition hover:border-cyan-400 hover:bg-cyan-500/22">🔑 API والمحركات</button>
        </div>
      </header>

      <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-5">
        <div className="nexus-kpi rounded-xl px-4 py-3">
          <div className="text-[11px] text-slate-400">إجمالي التحقيقات</div>
          <div className="mono mt-0.5 text-xl font-black text-slate-100">{list.length}</div>
        </div>
        <div className="nexus-kpi rounded-xl px-4 py-3">
          <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
            {liveCount > 0 && <span className="live-dot inline-block h-2 w-2 rounded-full bg-cyan-400" />}
            نشط الآن
          </div>
          <div className={`mono mt-0.5 text-xl font-black ${liveCount > 0 ? "text-cyan-300" : "text-slate-300"}`}>{liveCount}</div>
        </div>
        <div className="nexus-kpi rounded-xl px-4 py-3">
          <div className="text-[11px] text-slate-400">مكتمل</div>
          <div className="mono mt-0.5 text-xl font-black text-emerald-300">{doneCount}</div>
        </div>
        <div className="nexus-kpi rounded-xl px-4 py-3">
          <div className="text-[11px] text-slate-400">الكيانات المرصودة</div>
          <div className="mono mt-0.5 text-xl font-black text-cyan-200">{totalEntities.toLocaleString("en")}</div>
        </div>
        <div className="nexus-kpi col-span-2 rounded-xl px-4 py-3 md:col-span-1">
          <div className="text-[11px] text-slate-400">وحدات الاستخبارات</div>
          <div className="mono mt-0.5 text-xl font-black text-violet-300">{modules.length || "60"}</div>
        </div>
      </div>

      {note && <div className="mb-4 rounded-xl border border-slate-700 bg-slate-900/70 px-3.5 py-2.5 text-sm text-slate-200">{note}</div>}

      <section className="nexus-glass space-y-3 rounded-2xl p-4 sm:p-5">
        <div className="flex flex-col gap-2 md:flex-row">
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter") void start();
            }}
            dir="auto"
            rows={3}
            placeholder={"أدخل هدفاً: اسم مستخدم · بريد · هاتف · نطاق · IP · رابط حساب · اسم شخص · عنوان محفظة…\nأهداف متعددة: كل هدف في سطر (Ctrl+Enter للبدء)"}
            className="mono min-h-[84px] flex-1 resize-y rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm"
          />
          <div className="flex flex-row gap-2 md:w-52 md:flex-col">
            <select value={forced} onChange={(e) => setForced(e.target.value)} className="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-2 py-2 text-sm">
              <option value="auto">🔍 كشف تلقائي للنوع</option>
              {ENTITY_TYPES.map((t) => (
                <option key={t} value={t}>{TYPE_ICONS[t]} {TYPE_LABELS[t]}</option>
              ))}
            </select>
            <button onClick={start} disabled={!seeds.length || busy} className="flex-1 rounded-xl bg-gradient-to-l from-emerald-400 to-cyan-400 px-4 py-2 font-black text-slate-950 transition hover:brightness-110 disabled:opacity-40">
              {busy ? "جارٍ البدء…" : "🚀 ابدأ التحقيق"}
            </button>
          </div>
        </div>
        {detected.length > 0 && (
          <div className="space-y-1.5">
            {/* P-07: «النوع المُكتشف: X (ثقة Y%) + [تعديل]» + لماذا + الوحدات التي ستعمل */}
            <div className="flex flex-wrap gap-1.5">
              {detected.map((d, idx) => {
                const r = det[idx];
                const t = r?.effectiveType ?? d.t;
                return (
                  <span key={d.s} className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-950 px-2 py-0.5 text-xs" title={r ? `لماذا؟ ${r.reason}` : ""}>
                    <span style={{ color: TYPE_COLORS[t] }}>{TYPE_ICONS[t]}</span>
                    <span className="text-slate-400">النوع المُكتشف:</span>
                    <b className="text-slate-200">{TYPE_LABELS[t] ?? t}</b>
                    {r && (
                      <span className={`mono rounded px-1 text-[10px] ${r.overridden ? "bg-violet-500/20 text-violet-300" : r.confidence >= 85 ? "bg-emerald-500/15 text-emerald-300" : r.confidence >= 65 ? "bg-amber-500/15 text-amber-300" : "bg-rose-500/15 text-rose-300"}`}>
                        {r.overridden ? "يدوي" : `ثقة ${r.confidence}%`}
                      </span>
                    )}
                    <span className="mono max-w-[200px] truncate text-slate-300" dir="ltr">{d.s}</span>
                    {r && r.alternatives.length > 0 && !r.overridden && (
                      <select value="" onChange={(e) => e.target.value && setForced(e.target.value)} className="rounded border border-slate-700 bg-slate-900 px-1 text-[10px] text-cyan-300" title="تعديل النوع (يُطبَّق على كل الأهداف)">
                        <option value="">✎ تعديل</option>
                        {r.alternatives.map((a) => (
                          <option key={a} value={a}>{TYPE_ICONS[a]} {TYPE_LABELS[a] ?? a}</option>
                        ))}
                      </select>
                    )}
                    {r?.overridden && <button onClick={() => setForced("auto")} className="text-[10px] text-slate-500 hover:text-cyan-300" title="العودة للكشف التلقائي">↺</button>}
                  </span>
                );
              })}
            </div>
            {det.length > 0 && (
              <div className="text-[11px] text-slate-500">
                <button onClick={() => setShowMods((v) => !v)} className="text-cyan-400 hover:underline">
                  🧩 {showMods ? "إخفاء" : "عرض"} الوحدات التي ستعمل قبل التشغيل ({Array.from(new Set(det.flatMap((r) => r.modules.map((m) => m.id)))).length})
                </button>
                {det[0] && <span className="mr-2">لماذا؟ {det[0].reason}</span>}
                {showMods && (
                  <div className="mt-1 space-y-1 rounded-lg border border-slate-800 bg-slate-950/60 p-2">
                    {det.map((r) => (
                      <div key={r.input}>
                        <span className="mono text-slate-300" dir="ltr">{r.input}</span> ←{" "}
                        {r.modules.map((m) => (
                          <span key={m.id} title={m.name} className="mono ml-1 inline-block rounded bg-cyan-500/10 px-1 text-[10px] text-cyan-300">{m.id}</span>
                        ))}
                        {r.disabled.map((m) => (
                          <span key={m.id} title={`${m.name} — ${m.why}`} className="mono ml-1 inline-block rounded bg-slate-800 px-1 text-[10px] text-slate-500 line-through">{m.id}</span>
                        ))}
                        {!r.modules.length && <span className="text-rose-300">لا وحدات تقبل هذا النوع — صحّح النوع</span>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
        {err && <div className="rounded-lg border border-rose-700/50 bg-rose-500/10 px-3 py-2 text-sm text-rose-300">⚠ {err}</div>}

        <div>
          <div className="mb-2 flex items-center gap-2">
            <b className="text-sm text-slate-200">🎯 مستوى التركيز <Help text={HELP.focus} /></b>
            <span className="text-[11px] text-slate-500">كل ما هو أضعف من هذا الحد لا يدخل التحقيق إطلاقاً</span>
          </div>
          <div className="grid gap-2 md:grid-cols-3">
            {FOCUS_CARDS.map((f) => {
              const a = opts.scope.focus === f.id;
              return (
                <button key={f.id} onClick={() => updScope({ focus: f.id, minRelevance: FOCUS_THRESHOLDS[f.id] })} className={`rounded-xl border p-3 text-right transition ${a ? "border-cyan-500 bg-cyan-500/10" : "border-slate-700 bg-slate-900/40 hover:border-slate-500"}`}>
                  <div className={`text-sm font-bold ${a ? "text-cyan-300" : "text-slate-200"}`}>{f.icon} {f.t}</div>
                  <div className="mt-1 text-[11px] leading-relaxed text-slate-400">{f.d}</div>
                  <div className="mono mt-1 text-[10px] text-slate-600">حد الصلة ≥ {FOCUS_THRESHOLDS[f.id]}</div>
                  {/* واجهة «بطاقات التركيز»: معاينة «ستعمل N وحدة» لكل مستوى */}
                  {(() => {
                    const fx = focusEffect(f.id);
                    return (
                      <div className="mt-1 text-[10px] text-slate-400" title={fx.idle.length ? `وحدات تعمل لكن يُسقط هذا المستوى مخرجاتها: ${fx.idle.join("، ")}` : ""}>
                        🧩 ستعمل فعلياً <b className="text-slate-200">{fx.effective}</b> وحدة{fx.idle.length ? <span className="text-amber-400"> · {fx.idle.length} تُهدر مخرجاتها</span> : null}
                      </div>
                    );
                  })()}
                </button>
              );
            })}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/30 p-3">
          <div className="mb-2 flex items-center justify-between">
            <b className="text-sm text-slate-200">🧲 ماذا تُجمع؟ <Help text={HELP.collect} /></b>
            <span className="text-[11px] text-slate-500">إيقاف أي بند يُلغي الوحدات التي تُنتجه</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {COLLECT_ITEMS.map(([k, label]) => {
              const on = opts.scope.collect[k];
              const affected = modules.filter((m) => m.collect === k);
              return (
                <button key={k} title={affected.length ? `${on ? "إيقافه يُلغي" : "مُلغاة"}: ${affected.map((m) => m.name).join("، ")}` : "لا وحدات مخصّصة — يُطبَّق كفلتر على المخرجات"} onClick={() => updScope({ collect: { ...opts.scope.collect, [k]: !on } })} className={`rounded-lg border px-2.5 py-1 text-xs transition ${on ? "border-emerald-600/60 bg-emerald-500/15 text-emerald-300" : "border-slate-700 text-slate-500 hover:border-slate-500"}`}>
                  {on ? "✓" : "✕"} {label}
                  {affected.length > 0 && <span className="mr-1 text-[9px] opacity-60">({affected.length}و)</span>}
                </button>
              );
            })}
          </div>
        </div>

        {(() => {
          const off = COLLECT_ITEMS.filter(([k]) => !opts.scope.collect[k]).flatMap(([k, l]) => modules.filter((m) => m.collect === k).map((m) => ({ m, l })));
          return off.length ? (
            <div className="-mt-2 rounded-lg border border-slate-800 bg-slate-950/40 px-3 py-1.5 text-[11px] text-slate-500">
              ⛔ وحدات ستُلغى فعلياً بسبب البنود الموقوفة ({off.length}): {off.map(({ m, l }) => <span key={m.id} className="mono ml-1 inline-block rounded bg-slate-800 px-1 text-[10px] line-through" title={`${m.name} — بند «${l}»`}>{m.id}</span>)}
            </div>
          ) : null;
        })()}
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-slate-500">قوالب سريعة:</span>
          {TEMPLATES.map((t) => (
            <button
              key={t.t}
              title={`عمق ${t.depth} · حد ${t.quota} · تركيز ${t.focus} ≥${FOCUS_THRESHOLDS[t.focus]}`}
              onClick={() => applyTemplate(t.t, resolveOptions({ ...opts, maxDepth: t.depth, maxEntities: t.quota, scope: { ...opts.scope, focus: t.focus, minRelevance: FOCUS_THRESHOLDS[t.focus], collect: { ...DEFAULT_COLLECT, ...t.collect } } }))}
              className="rounded-lg border border-violet-700/50 bg-violet-500/10 px-2.5 py-1 text-xs text-violet-300 hover:bg-violet-500/20"
            >
              {t.t}
            </button>
          ))}
          {customTpls.map((t) => (
            <span key={t.t} className="inline-flex items-center rounded-lg border border-cyan-700/50 bg-cyan-500/10 text-xs text-cyan-300">
              <button onClick={() => applyTemplate(t.t, resolveOptions(t.opts))} className="px-2.5 py-1">⭐ {t.t}</button>
              <button onClick={() => delCustomTpl(t.t)} className="px-1 text-slate-500 hover:text-rose-300" title="حذف القالب">×</button>
            </span>
          ))}
          <button onClick={saveCustomTpl} className="rounded-lg border border-dashed border-slate-600 px-2.5 py-1 text-xs text-slate-400 hover:border-cyan-500" title="حفظ الإعدادات الحالية كقالب مخصص">＋ حفظ كقالب</button>
          <span className="mono text-[10px] text-slate-600" title="بصمة الإعدادات الحالية (P-09)">cfg {fingerprint(opts)}</span>
          {/* واجهة «الإعدادات الدقيقة»: تطبيق الإعدادات الحالية على تحقيق قائم */}
          {list.length > 0 && (
            <span className="inline-flex items-center gap-1 text-xs">
              <select value={applyTo} onChange={(e) => setApplyTo(e.target.value)} className="rounded border border-slate-700 bg-slate-950 px-1 py-0.5 text-[11px]" title="تطبيق الإعدادات الحالية على تحقيق قائم (تُسجَّل كانحراف عن اللقطة الأصلية)">
                <option value="">تطبيق على تحقيق…</option>
                {list.slice(0, 50).map((i) => (
                  <option key={i.id} value={i.id}>#{i.id} {i.seed.slice(0, 24)}</option>
                ))}
              </select>
              {applyTo && (
                <button onClick={applyToExisting} className="rounded border border-cyan-700 px-2 py-0.5 text-cyan-300 hover:bg-cyan-500/10">
                  ⤵ تطبيق
                </button>
              )}
            </span>
          )}
        </div>
        {tplDiff && (
          <div className="rounded-xl border border-violet-700/40 bg-violet-500/5 px-3 py-2 text-xs">
            <div className="flex items-center justify-between">
              <b className="text-violet-300">طُبّق «{tplDiff.name}» — غيّر:</b>
              <div className="flex gap-2">
                <button onClick={() => { upd(tplDiff.prev); setTplDiff(null); }} className="rounded border border-slate-600 px-2 py-0.5 hover:border-amber-400">↶ تراجع</button>
                <button onClick={() => setTplDiff(null)} className="text-slate-500">×</button>
              </div>
            </div>
            <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-slate-300">
              {tplDiff.diff.length ? tplDiff.diff.map((d) => (
                <span key={d.path}>{pathLabel(d.path)} <span className="mono text-rose-300">{fmtVal(d.from)}</span>→<span className="mono text-emerald-300">{fmtVal(d.to)}</span></span>
              )) : <span className="text-slate-500">لا تغيير — الإعدادات مطابقة للقالب</span>}
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-3">
          <button onClick={() => setShowAdv((v) => !v)} className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:border-cyan-500">
            ⚙ {showAdv ? "إخفاء" : "إعدادات متقدمة"}
          </button>
          <span className="text-[11px] text-slate-500">
            عمق {opts.maxDepth} · حد {opts.maxEntities} كيان · توازي {opts.concurrency}
          </span>
        </div>

        {showAdv && (
          <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
            <Card title="📏 الحدود">
              <NumField label={<>أقصى عمق <Help text={HELP.maxDepth} /></>} v={opts.maxDepth} min={0} max={5} on={(n) => upd({ maxDepth: n })} />
              <NumField label={<>أقصى عدد كيانات <Help text={HELP.maxEntities} /></>} v={opts.maxEntities} min={1} max={2000} on={(n) => upd({ maxEntities: n })} />
              <NumField label={<>التوازي <Help text={HELP.concurrency} /></>} v={opts.concurrency} min={1} max={12} on={(n) => upd({ concurrency: n })} />
              <NumField label={<>مهلة الوحدة (ث) <Help text={HELP.moduleTimeoutSec} /></>} v={opts.moduleTimeoutSec} min={10} max={600} on={(n) => upd({ moduleTimeoutSec: n })} />
              <NumField label={<>صفحات البحث <Help text={HELP.searchPages} /></>} v={opts.searchPages} min={1} max={5} on={(n) => upd({ searchPages: n })} />
              <NumField label={<>أقصى صور <Help text={HELP.maxImages} /></>} v={opts.maxImages} min={0} max={300} on={(n) => upd({ maxImages: n })} />
            </Card>
            <Card title="🔀 السلوك">
              <Check label="التشغيل التلقائي" v={opts.autoRun} on={(b) => upd({ autoRun: b })} hint={HELP.autoRun} />
              <Check label="محورة المعرّفات" v={opts.pivotHandles} on={(b) => upd({ pivotHandles: b })} hint={HELP.pivotHandles} />
              <Check label="توسيع الإشارات (@mentions)" v={opts.expandMentions} on={(b) => upd({ expandMentions: b })} hint={HELP.expandMentions} />
              <NumField label={<>أقصى إشارات <Help text={HELP.maxMentions} /></>} v={opts.maxMentions} min={0} max={50} on={(n) => upd({ maxMentions: n })} />
              <Check label="روابط البحث ككيانات" v={opts.searchLinksAsEntities} on={(b) => upd({ searchLinksAsEntities: b })} hint={HELP.searchLinksAsEntities} />
              <Check label="التحقق من النتائج" v={opts.verifyResults} on={(b) => upd({ verifyResults: b })} hint={HELP.verifyResults} />
              <Check label="تمريرة الإنقاذ" v={opts.rescuePass} on={(b) => upd({ rescuePass: b })} hint={HELP.rescuePass} />
              <Check label="أرشفة عميقة" v={opts.deepArchive} on={(b) => upd({ deepArchive: b })} hint={HELP.deepArchive} />
              <Check label="المحركات المحلية والبعيدة" v={opts.useLocalEngines} on={(b) => upd({ useLocalEngines: b })} hint={HELP.useLocalEngines} />
              <Check label="تضمين الوسائط في ZIP" v={opts.includeMediaInZip} on={(b) => upd({ includeMediaInZip: b })} hint={HELP.includeMediaInZip} />
            </Card>
            <Card title={<>🎚 الحصص (لكل نوع) <Help text={HELP.quotas} /></>}>
              {QUOTA_LABELS.map(([k, l]) => (
                <NumField key={k} label={l} v={opts.scope.quotas[k]} min={0} max={500} on={(n) => updScope({ quotas: { ...opts.scope.quotas, [k]: n } })} />
              ))}
              <NumField label={<>حد الصلة الأدنى <Help text={HELP.minRelevance} /></>} v={opts.scope.minRelevance} min={0} max={100} on={(n) => updScope({ minRelevance: n })} />
              <NumField label={<>🎯 حد الإثبات «بيانات مثبتة» % <Help text={HELP.verifiedThreshold} /></>} v={opts.verifiedThreshold} min={0} max={100} on={(n) => upd({ verifiedThreshold: n })} />
            </Card>
            <Card title={<>🚫 مرشّحات <Help text={HELP.filters} /></>} hint="مفصولة بفواصل">
              <label className="block text-xs">كلمات مستبعدة
                <input value={opts.scope.excludeWords.join(", ")} onChange={(e) => updScope({ excludeWords: csv(e.target.value) })} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1" />
              </label>
              <label className="block text-xs">نطاقات مستبعدة
                <input dir="ltr" value={opts.scope.excludeDomains.join(", ")} onChange={(e) => updScope({ excludeDomains: csv(e.target.value) })} className="mono mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1" />
              </label>
              <label className="block text-xs">أنواع محظورة
                <input dir="ltr" value={opts.scope.blockTypes.join(", ")} onChange={(e) => updScope({ blockTypes: csv(e.target.value) })} placeholder="ip, domain" className="mono mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1" />
              </label>
              <label className="block text-xs">أنواع مسموحة فقط (فارغ = الكل)
                <input dir="ltr" value={opts.scope.allowTypes.join(", ")} onChange={(e) => updScope({ allowTypes: csv(e.target.value) })} className="mono mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1" />
              </label>
            </Card>
            <Card title={<>🧩 الوحدات والحزم القابلة للتنزيل <Help text={HELP.modules} /></>} hint="أوقف ما لا تريد تشغيله" className="md:col-span-2">
              <div className="flex flex-wrap gap-1.5">
                {modules.map((m) => {
                  const off = opts.excludedModules.includes(m.id);
                  return (
                    <button
                      key={m.id}
                      title={`${m.name} — ${m.description}`}
                      onClick={() => toggleModule(m.id)}
                      className={`rounded-lg border px-2 py-1 text-[11px] ${
                        off
                          ? "border-slate-700 text-slate-600 line-through"
                          : m.downloadable
                            ? "border-emerald-500/50 bg-emerald-500/10 text-emerald-300"
                            : "border-cyan-700/50 bg-cyan-500/10 text-cyan-300"
                      }`}
                    >
                      {m.downloadable ? `⬇ ${m.id}` : m.id}
                    </button>
                  );
                })}
              </div>
              <button onClick={() => { upd({ ...DEFAULT_OPTIONS, scope: resolveOptions(DEFAULT_OPTIONS).scope }); }} className="mt-2 rounded border border-slate-700 px-2 py-1 text-[11px] text-slate-400 hover:border-amber-500">↺ استعادة الافتراضي</button>
            </Card>
          </div>
        )}

        <div className={`rounded-xl border px-3 py-2 text-xs ${opts.autoRun ? "border-emerald-700/40 bg-emerald-500/5 text-emerald-300" : "border-amber-700/40 bg-amber-500/5 text-amber-300"}`}>
          <p className="font-bold">{opts.autoRun ? "🔁 التشغيل التلقائي مُفعّل" : "🖐 الوضع اليدوي: لن يعمل شيء حتى تختار الوحدات"}</p>
          <p className="mt-0.5 opacity-80">يبدأ من العنصر الأول ويتوسّع حسب مستوى التركيز والحصص أعلاه — بلا تجاوزها.</p>
        </div>
      </section>

      <section className="mt-8">
        <div className="mb-3 flex flex-wrap items-center gap-2.5">
          <h2 className="text-lg font-black text-slate-100">🛰 سجلّ العمليات والتحقيقات</h2>
          <span className="mono rounded-lg border border-cyan-500/30 bg-cyan-500/10 px-2 py-0.5 text-xs font-bold text-cyan-200">{listF.length}/{list.length}</span>
          <input
            value={invQ}
            onChange={(e) => setInvQ(e.target.value)}
            placeholder="🔎 ابحث باسم الهدف أو رقم التحقيق…"
            className="w-52 rounded-xl border border-slate-700/90 bg-slate-950/90 px-3 py-1.5 text-xs text-slate-200 placeholder:text-slate-500 focus:border-cyan-400 focus:outline-none sm:w-64"
          />
          {/* P-25: الحالات الست مع تعريفاتها */}
          <select value={statusF} onChange={(e) => setStatusF(e.target.value)} className="rounded-xl border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs" title={statusF !== "all" ? `${STATUS_HELP[statusF]?.def} — ${STATUS_HELP[statusF]?.resume}` : "كل الحالات"}>
            <option value="all">كل الحالات</option>
            {Object.entries(STATUS_HELP).map(([k, h]) => (
              <option key={k} value={k} title={h.def}>{STATUS_LABELS_LOCAL[k] ?? k}</option>
            ))}
          </select>
          <select value={retF} onChange={(e) => setRetF(e.target.value)} className="rounded-xl border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs">
            <option value="all">كل سياسات الاحتفاظ</option>
            {Object.entries(RETENTION).map(([k, r]) => (
              <option key={k} value={k}>{r.icon} {r.label}</option>
            ))}
          </select>
          <Help text={HELP.retention} />
          <div className="mr-auto flex overflow-hidden rounded-xl border border-slate-700/90 bg-slate-950/80 text-xs">
            <button
              type="button"
              onClick={() => setInvView("cards")}
              className={`px-2.5 py-1 font-semibold ${invView === "cards" ? "bg-cyan-500/20 text-cyan-200" : "text-slate-400 hover:text-slate-200"}`}
            >
              ▦ بطاقات
            </button>
            <button
              type="button"
              onClick={() => setInvView("rows")}
              className={`px-2.5 py-1 font-semibold ${invView === "rows" ? "bg-cyan-500/20 text-cyan-200" : "text-slate-400 hover:text-slate-200"}`}
            >
              ☰ جدول مدمج
            </button>
          </div>
        </div>
        {statusF !== "all" && STATUS_HELP[statusF] && (
          <div className="mb-2 rounded-xl border border-slate-800 bg-slate-900/40 px-3 py-1.5 text-[11px] text-slate-400">
            <b className="text-slate-200">{STATUS_LABELS_LOCAL[statusF]}:</b> {STATUS_HELP[statusF].def} · <b>متى:</b> {STATUS_HELP[statusF].when} · <b>الاستئناف:</b> {STATUS_HELP[statusF].resume}
          </div>
        )}
        {list.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-slate-800 p-10 text-center text-sm text-slate-500">
            {loaded ? "لا تحقيقات بعد — ابدأ بكتابة هدف في الأعلى" : "جارٍ التحميل…"}
          </div>
        ) : invView === "cards" ? (
          <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
            {listF.map((i) => {
              const ret = (i.retention ?? "temporary") as Retention;
              const R = RETENTION[ret];
              return (
                <div key={i.id} className="nexus-card-interactive flex flex-col justify-between rounded-2xl p-3.5">
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <Link href={`/inv/${i.id}`} className="flex min-w-0 flex-1 items-center gap-2">
                        <span
                          className="grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-slate-700/80 bg-slate-950 text-base"
                          style={{ color: TYPE_COLORS[i.seedType] }}
                          title={TYPE_LABELS[i.seedType]}
                        >
                          {TYPE_ICONS[i.seedType]}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 text-[10px] text-slate-400">
                            <span className="mono font-bold text-slate-500">#{i.id}</span>
                            <span>·</span>
                            <span>{TYPE_LABELS[i.seedType] ?? i.seedType}</span>
                          </div>
                          <div className="mono truncate text-sm font-bold text-slate-100 hover:text-cyan-300" dir="ltr" title={i.seed}>
                            {i.seed}
                          </div>
                        </div>
                      </Link>
                      <StatusBadge s={i.status} size="sm" />
                    </div>

                    <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                      <span className="rounded-md bg-slate-900/90 px-2 py-0.5">
                        🗂 <b className="mono text-slate-200">{i.entityCount}</b> كيان
                      </span>
                      {i.pending ? (
                        <span className="rounded-md bg-cyan-950/50 px-2 py-0.5 text-cyan-300">
                          ⏳ {i.pending} متبقٍ
                        </span>
                      ) : null}
                      <span className={`rounded-md px-1.5 py-0.5 text-[10px] ring-1 ${R.style}`}>
                        {R.icon} {R.label}
                      </span>
                      <span className="mono mr-auto text-[10px] text-slate-500">{fmtTs(i.createdAt, { seconds: false })}</span>
                    </div>

                    {i.live && i.pct != null && (
                      <div className="mt-2">
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-900">
                          <div className="h-full bg-gradient-to-l from-emerald-400 to-cyan-400 transition-all" style={{ width: `${Math.max(5, i.pct)}%` }} />
                        </div>
                      </div>
                    )}
                  </div>

                  {/* شريط الاختصارات الفورية للتحقيق */}
                  <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-slate-800/80 pt-2.5 text-[11px]">
                    <Link
                      href={`/inv/${i.id}`}
                      className="rounded-lg border border-cyan-500/40 bg-cyan-500/15 px-2.5 py-1 font-bold text-cyan-200 hover:bg-cyan-500/25"
                    >
                      🕵️ فتح
                    </Link>
                    <Link
                      href={`/inv/${i.id}?tab=graph`}
                      className="rounded-lg border border-slate-700 bg-slate-900/80 px-2 py-1 text-slate-200 hover:border-emerald-400 hover:text-emerald-200"
                      title="فتح الخريطة التفاعلية مباشرة"
                    >
                      🗺 الخريطة
                    </Link>
                    <a
                      href={`/api/investigations/${i.id}/pir?format=html&reportMode=biographical`}
                      target="_blank"
                      rel="noreferrer"
                      className="rounded-lg border border-slate-700 bg-slate-900/80 px-2 py-1 text-violet-200 hover:border-violet-400"
                      title="فتح تقرير السِّيَر والملف السردي"
                    >
                      📖 السيرة
                    </a>
                    <a
                      href={`/api/investigations/${i.id}/pir?format=html&reportMode=chronological`}
                      target="_blank"
                      rel="noreferrer"
                      className="rounded-lg border border-slate-700 bg-slate-900/80 px-2 py-1 text-amber-200 hover:border-amber-400"
                      title="فتح تقرير التسلسل الزمني الشامل"
                    >
                      ⏱ زمني
                    </a>
                    <div className="mr-auto flex items-center gap-1">
                      <select
                        value={i.retention ?? "temporary"}
                        onChange={(e) => setRetention(i.id, e.target.value as Retention)}
                        title="سياسة الاحتفاظ"
                        className="rounded-lg border border-slate-700 bg-slate-950 px-1 py-0.5 text-[10px] text-slate-300"
                      >
                        {Object.entries(RETENTION).map(([k, r]) => (
                          <option key={k} value={k}>{r.icon}</option>
                        ))}
                      </select>
                      <button
                        onClick={() => setDelTarget(i)}
                        title="حذف التحقيق"
                        className="rounded-lg border border-slate-800 px-1.5 py-0.5 text-slate-500 hover:border-rose-500 hover:text-rose-300"
                      >
                        🗑
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="grid gap-2">
            {listF.map((i) => (
              <div key={i.id} className="group flex items-center gap-3 rounded-xl border border-slate-800 bg-slate-900/40 px-3 py-2.5 transition hover:border-cyan-700/60">
                <Link href={`/inv/${i.id}`} className="flex min-w-0 flex-1 items-center gap-3">
                  <span className="mono w-10 text-xs text-slate-600">#{i.id}</span>
                  <span style={{ color: TYPE_COLORS[i.seedType] }} title={TYPE_LABELS[i.seedType]}>{TYPE_ICONS[i.seedType]}</span>
                  <span className="mono min-w-0 flex-1 truncate font-bold" dir="ltr" title={i.seed}>{i.seed}</span>
                  <StatusBadge s={i.status} size="sm" />
                  <span className="mono hidden text-xs text-slate-500 sm:inline">{i.entityCount} كيان{i.pending ? ` · ${i.pending} متبقٍ` : ""}</span>
                  <span className="mono hidden text-[10px] text-slate-500 xl:inline" title={`لقطة الإعدادات (P-09) · بصمة ${i.configHash}`}>⚙ {i.configBrief}</span>
                  <span className="hidden text-[10px] text-slate-500 lg:inline" title="المالك">👤 {i.owner}</span>
                  {i.live && i.pending ? (
                    <span className="mono hidden text-[10px] text-cyan-400 md:inline" title="نسبة الإنجاز والوقت المتبقي التقديري">
                      {i.pct}% · ETA {i.etaMs != null ? fmtDuration(i.etaMs) : "…"}
                    </span>
                  ) : null}
                  {(i.timelineCount ?? 0) > 0 && <span className="hidden text-[10px] text-slate-600 xl:inline" title="أحداث الخط الزمني (P-26)">🕰 {i.timelineCount}</span>}
                  <span className="mono hidden text-[11px] text-slate-600 md:inline">{fmtTs(i.createdAt, { seconds: false })}</span>
                </Link>
                {(() => {
                  const ret = (i.retention ?? "temporary") as Retention;
                  const R = RETENTION[ret];
                  return (
                    <span className={`hidden rounded px-1.5 py-0.5 text-[10px] ring-1 lg:inline ${R.style}`} title={`${R.desc}${i.expiresAt ? ` — ينتهي ${fmtTs(i.expiresAt)}` : ""}`}>
                      {R.icon} {R.label}
                      {i.expiresAt ? ` · ${fmtCountdown(i.expiresAt, now)}` : ret === "archive" ? " · دائم" : " · بعد الاكتمال"}
                    </span>
                  );
                })()}
                <select
                  value={i.retention ?? "temporary"}
                  onChange={(e) => setRetention(i.id, e.target.value as Retention)}
                  title="سياسة الاحتفاظ (الأرشيفي يتطلب موافقة)"
                  className="rounded-md border border-slate-700 bg-slate-950 px-1 py-1 text-[10px] text-slate-300"
                >
                  {Object.entries(RETENTION).map(([k, r]) => (
                    <option key={k} value={k}>{r.icon} {r.label}</option>
                  ))}
                </select>
                <button onClick={() => setDelTarget(i)} title="حذف (تأكيد بزر)" className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-500 hover:border-rose-500 hover:text-rose-300">🗑</button>
              </div>
            ))}
          </div>
        )}
      </section>

      <footer className="mt-10 border-t border-slate-900 pt-4 text-center text-[11px] text-slate-600">
        مصادر عامة فقط — لا بيانات دخول ولا اختراق. استخدمها ضمن القانون ولأغراض مشروعة.
      </footer>

      {showSettings && <SettingsModal onClose={() => setShowSettings(false)} />}
      {delTarget && (
        <ConfirmTyped
          title={`حذف التحقيق #${delTarget.id} نهائياً`}
          body={<>سيُحذف التحقيق وكل كياناته ونتائجه وسجله. لمن لا يملك صلاحية القرار يُرسَل الطلب إلى طابور الموافقات.</>}
          phrase={delTarget.seed}
          confirmLabel="🗑 حذف"
          onConfirm={() => del(delTarget)}
          onClose={() => setDelTarget(null)}
        />
      )}
      {cleanup && (
        <ConfirmTyped
          title="🧹 تنظيف شامل — معاينة الأثر"
          phrase="تنظيف"
          confirmLabel="تنفيذ التنظيف"
          onConfirm={runCleanup}
          onClose={() => setCleanup(null)}
          body={
            <div className="space-y-1 text-xs">
              <p>• سيُحذف <b className="text-rose-300">{cleanup.expired.length}</b> تحقيقاً «مؤقتاً» منتهياً{cleanup.expired.length ? `: ${cleanup.expired.slice(0, 8).map((x) => `#${x.id} ${x.seed}`).join("، ")}${cleanup.expired.length > 8 ? "…" : ""}` : ""}</p>
              <p>• سيُخفَّض <b className="text-amber-300">{cleanup.expiredSaved.length}</b> تحقيقاً «محفوظاً» انتهت مهلته إلى «مؤقت 24س» (لا حذف صامت)</p>
              <p>• سيُقلَّم <b>{cleanup.logsToTrim}</b> سطر سجل من التحقيقات المؤقتة فقط (المحفوظ/الأرشيفي لا يُقلَّم)</p>
              <p className="text-slate-500">إجراء حدّي: يتطلب صلاحية T3 أو يُرسَل لطابور الموافقات.</p>
            </div>
          }
        />
      )}
    </main>
  );
}

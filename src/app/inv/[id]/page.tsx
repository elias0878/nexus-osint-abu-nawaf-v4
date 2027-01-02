"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { fmtCountdown, fmtTs } from "@/lib/format";
import { api } from "@/lib/client";
import { isMediaEnt } from "@/lib/metrics";
import { ACTION_LABELS, HELP, RETENTION, type ActionId, type Retention } from "@/lib/roles";
import { AddPreview, ConfigSnapshotPanel, DataTree, ProfileLinks, HealthPanel, KpiPanel, LogsPanel, OrphansPanel, PirModal, ProgressStrip, TimelinePanel, type AddPreviewRow } from "@/components/InvPanels";
import RoleBar from "@/components/RoleBar";
import { useParams, useRouter } from "next/navigation";
import { ACCOUNT_TYPES, ENTITY_TYPES, TYPE_COLORS, TYPE_ICONS, TYPE_LABELS, entityUrl } from "@/lib/detect";
import { DEFAULT_VERIFIED_THRESHOLD, isLiveStatus, isVerifiedEntity, type EntityDTO, type InvestigationDetail, type ResultDTO } from "@/lib/types";
import Graph from "@/components/Graph";
import { AliasesPanel, ArchivePanel, ConnectionsPanel } from "@/components/IntelPanels";
import type { AliasRow, ArchiveProfileRow, BiographicalDossierDTO, BreachIntelItem, ChronoEventDTO, ConnectionItem, ConnectionsSummary, DiscourseIntelSummary, EmailIntelItem, ExtractedIntelSummary } from "@/lib/intel-types";
import { DiscourseAndChronoPanels } from "@/components/DiscourseAndChronoPanels";
import RunModal from "@/components/RunModal";
import ReportBuilder from "@/components/ReportBuilder";
import { categoryOf, type ReportCategory } from "@/lib/report-spec";
import { ContentFeed } from "@/components/ContentFeed";
import WebSearchView from "@/components/WebSearchView";
import { EvidenceBox, ReverseImageView, TextIntelView } from "@/components/IntelViews";
import { ConnectionsTable, type ConnAction } from "@/components/ConnectionsTable";
import { FaceModal } from "@/components/FaceModal";
import { Card, Modal, ConfirmTyped, askConfirm, CopyButton, Help, JsonBlock, RelBadge, StatusBadge, StatusHelpLine, fmtNum, relBand } from "@/components/ui";
import {
  EntityQuickPopover,
  MediaLightboxModal,
  QuickTriggerButton,
  buildThumbMap,
  type QuickActionCallbacks,
  type QuickMenuState,
} from "@/components/QuickActionMenu";
import type { PaletteCommand } from "@/components/CommandPalette";

type Tab = "summary" | "connections" | "graph" | "entities" | "results" | "media" | "logs" | "health" | "settings" | "timeline";

interface PlatformRow {
  id: number;
  type: string;
  platform: string;
  handle: string;
  url: string | null;
  name: string;
  followers: number | null;
  following: number | null;
  posts: number | null;
  created: string | null;
  lastActive: string | null;
  avatar: string | null;
  relevance: number;
  corroborated?: boolean;
  reasons?: string[];
  collisionWarning?: string | null;
}

interface SummaryT {
  target: {
    seed: string;
    type: string;
    names: { value: string; relevance: number }[];
    locations: { value: string; relevance: number }[];
    emails: { value: string; relevance: number }[];
    phones: { value: string; relevance: number }[];
    cryptos?: { value: string; label?: string | null; relevance: number }[];
    bios: { platform: string; handle: string; bio: string }[];
  };
  platforms: PlatformRow[];
  friends: { id: number; type: string; value: string; relation: string; relevance: number }[];
  content: { tweets: number; replies: number; comments: number; media: number; archived: number };
  links: { domains: string[]; ips: string[]; urls: number };
  quality: { total: number; confirmed?: number; unverifiedHandles?: number; high: number; medium: number; low: number; dropped: number };
  verifiedThreshold?: number;
  unverified: { id: number; type: string; value: string; relevance: number; source: string }[];
  limits: string[];
  connections?: ConnectionsSummary;
  aliases?: AliasRow[];
  archive?: ArchiveProfileRow[];
  emailIntel?: EmailIntelItem[];
  breachIntel?: BreachIntelItem[];
  extractedIntel?: ExtractedIntelSummary;
  discourseIntel?: DiscourseIntelSummary;
  masterChronology?: ChronoEventDTO[];
  biographicalDossier?: BiographicalDossierDTO;
}

const rel = (e: EntityDTO) => Number(e.data?.relevance ?? e.confidence);

const HIDDEN_KEYS = new Set(["relevance", "relevance_band", "relevance_reason", "origin", "corroborated", "corroboration_reasons", "collision_warning", "orphan", "suggested_by_platform", "retyped", "evidence", "image_match", "text_facts"]);

function Stat({ label, value, tone }: { label: string; value: number | string; tone?: "cyan" | "rose" | "amber" | "emerald" }) {
  const c =
    tone === "cyan"
      ? "text-cyan-300"
      : tone === "rose"
        ? "text-rose-300"
        : tone === "amber"
          ? "text-amber-300"
          : tone === "emerald"
            ? "text-emerald-300"
            : "text-slate-200";
  return (
    <div className="rounded-lg border border-slate-800 bg-slate-900/50 px-2.5 py-1 text-center">
      <div className={`mono text-sm font-bold ${c}`}>{value}</div>
      <div className="text-[10px] text-slate-500">{label}</div>
    </div>
  );
}

/** حد الإثبات لكل تحقيق: يحفظ verifiedThreshold في إعدادات التحقيق ويعيد حساب «المثبت/غير المثبت» فوراً */
function ThresholdControl({ value, onSave }: { value: number; onSave: (n: number) => Promise<void> }) {
  const [v, setV] = useState(value);
  const [busy, setBusy] = useState(false);
  const [prev, setPrev] = useState(value);
  if (prev !== value) {
    setPrev(value);
    setV(value);
  }
  return (
    <div className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-emerald-800/40 bg-emerald-950/20 p-2 text-[11px]">
      <span className="font-bold text-emerald-300">🎯 حد الإثبات</span>
      <input type="range" min={0} max={100} step={1} value={v} onChange={(e) => setV(Number(e.target.value))} className="accent-emerald-400" />
      <input type="number" min={0} max={100} value={v} onChange={(e) => setV(Math.max(0, Math.min(100, Number(e.target.value) || 0)))} className="w-14 rounded border border-slate-700 bg-slate-950 px-1 py-0.5 text-center" />
      <span>%</span>
      <button
        disabled={busy || v === value}
        onClick={async () => {
          setBusy(true);
          try {
            await onSave(v);
          } finally {
            setBusy(false);
          }
        }}
        className="rounded bg-emerald-600 px-2 py-0.5 font-bold text-white disabled:opacity-40"
      >
        {busy ? "…" : "حفظ"}
      </button>
      <span className="text-slate-400">ما تبلغ ثقته {v}% فأعلى يُدرج «بيانات مثبتة»، وما دونه في «غير مثبت».</span>
    </div>
  );
}

function ValueLink({ type, value }: { type: string; value: string }) {
  const url = entityUrl(type, value);
  if (url && !url.startsWith("mailto:")) {
    return (
      <a href={url} target="_blank" rel="noreferrer noopener" className="text-cyan-300 hover:underline" dir="ltr">
        {value}
      </a>
    );
  }
  return <span dir="ltr">{value}</span>;
}

/* ----------------------------- بطاقة الملف المنظّمة (2026-12-21) ----------------------------- */
// ترتيب وعرض الحقول المستخرجة (إحصاءات/تواريخ/إشارات/رؤى) بدل الـ dump الخام فقط

function ProfileCard({ data }: { data: Record<string, unknown> }) {
  const d = data;
  const stats = (d.stats ?? d.profile ?? {}) as Record<string, unknown>;
  const sig = (d.account_signals ?? {}) as Record<string, unknown>;
  const insights = Array.isArray(d.insights) ? (d.insights as string[]).slice(0, 6) : [];
  const STAT_LABELS: Record<string, string> = {
    followerCount: "متابِعون", followers: "متابِعون", followingCount: "متابَعون", following: "متابَعون",
    heartCount: "إعجابات", heart: "إعجابات", likes: "إعجابات", diggCount: "إعجابات مسبقة",
    videoCount: "فيديوهات", videos: "فيديوهات", posts: "منشورات", friendCount: "أصدقاء",
  };
  const statRows = Object.entries(stats).filter(([k, v]) => typeof v === "number" && STAT_LABELS[k]);
  const idRows: [string, string][] = [];
  if (typeof d.nickname === "string" && d.nickname) idRows.push(["الاسم الظاهر", d.nickname]);
  else if (typeof d.name === "string" && d.name) idRows.push(["الاسم", d.name]);
  if (typeof d.bio === "string" && d.bio) idRows.push(["السيرة", d.bio]);
  if (typeof d.created === "string" && d.created) idRows.push(["تاريخ الإنشاء", d.created.slice(0, 19).replace("T", " ")]);
  if (typeof d.id === "string" && d.id) idRows.push(["المعرّف الداخلي", d.id]);
  if (typeof d.secUid === "string" && d.secUid) idRows.push(["secUid", `${d.secUid.slice(0, 22)}…`]);
  if (typeof d.language === "string" && d.language) idRows.push(["اللغة", d.language]);
  if (d.private === true) idRows.push(["الخصوصية", "🔒 خاص"]);
  if (d.verified === true) idRows.push(["التوثيق", "✓ موثّق"]);
  const sigRows: [string, string][] = [];
  if (sig.handle_never_changed === true) sigRows.push(["المعرّف", "لم يتغيّر قط"]);
  if (typeof sig.handle_changed_at === "string") sigRows.push(["تغيّر المعرّف", String(sig.handle_changed_at).slice(0, 10)]);
  if (typeof sig.nickname_changed_at === "string") sigRows.push(["تغيّر الاسم الظاهر", String(sig.nickname_changed_at).slice(0, 10)]);
  if (typeof sig.following_list === "string") sigRows.push(["قائمة المتابَعين", String(sig.following_list)]);
  if (!idRows.length && !statRows.length && !insights.length && !sigRows.length) return null;
  return (
    <div className="rounded-lg border border-slate-700/70 bg-slate-950/50 p-2">
      <div className="mb-1.5 font-bold text-slate-300">📋 بطاقة الملف</div>
      {idRows.length > 0 && (
        <div className="mb-1.5 space-y-0.5">
          {idRows.map(([k, v]) => (
            <div key={k} className="flex gap-2 text-[11px]">
              <span className="shrink-0 text-slate-500">{k}:</span>
              <span className="text-slate-200" dir="auto">{v}</span>
            </div>
          ))}
        </div>
      )}
      {statRows.length > 0 && (
        <div className="mb-1.5 flex flex-wrap gap-1">
          {statRows.map(([k, v]) => (
            <span key={k} className="rounded bg-slate-800/80 px-1.5 py-0.5 text-[10px] text-slate-300 ring-1 ring-slate-700">
              {STAT_LABELS[k]}: <b className="mono text-cyan-300">{typeof v === "number" ? v.toLocaleString("en") : String(v)}</b>
            </span>
          ))}
        </div>
      )}
      {sigRows.length > 0 && (
        <div className="mb-1.5 flex flex-wrap gap-1">
          {sigRows.map(([k, v]) => (
            <span key={k} className="rounded bg-indigo-950/50 px-1.5 py-0.5 text-[10px] text-indigo-300 ring-1 ring-indigo-800/40">🕐 {k}: {v}</span>
          ))}
        </div>
      )}
      {insights.length > 0 && (
        <div className="space-y-1 border-t border-slate-800 pt-1.5">
          {insights.map((s, i) => (
            <div key={i} className={`rounded px-1.5 py-1 text-[10px] leading-relaxed ${s.startsWith("⚠") ? "bg-amber-950/30 text-amber-200 ring-1 ring-amber-800/40" : "bg-slate-900/80 text-slate-300"}`}>
              💡 {s}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function InvestigationPage() {
  const params = useParams<{ id: string }>();
  const id = Number(params.id);
  const router = useRouter();
  const [data, setData] = useState<InvestigationDetail | null>(null);
  const [error, setError] = useState("");
  const [tab, setTab] = useState<Tab>("summary");
  const [selected, setSelected] = useState<number[]>([]);
  const [toast, setToast] = useState("");
  const [showRun, setShowRun] = useState(false);
  const [connModal, setConnModal] = useState<{ id: number; title: string } | null>(null);
  const [mode, setMode] = useState<"map" | "tree">("map");
  const [summary, setSummary] = useState<SummaryT | null>(null);
  const [intelV3, setIntelV3] = useState<{
    total_trackers_found?: number;
    shared_tracker_clusters?: { kind: string; id: string; hosts: string[]; host_count: number }[];
    admiralty_matrix?: { total_entities: number; high_confidence_ab12: number; by_code: Record<string, number> };
    negative_findings?: { module: string; target: string; engine: string | null; reason: string; checkedAt: string }[];
  } | null>(null);
  const etagRef = useRef<string | null>(null);
  const [typeF, setTypeF] = useState("all");
  const [statusF, setStatusF] = useState("all");
  const [onlyConfirmed, setOnlyConfirmed] = useState(false);
  const [q, setQ] = useState("");
  const [minRel, setMinRel] = useState(0);
  const [addText, setAddText] = useState("");
  const [addType, setAddType] = useState("auto");
  const [modF, setModF] = useState("all");
  const [openRes, setOpenRes] = useState<ResultDTO | null>(null);
  const [entRes, setEntRes] = useState<ResultDTO[] | null>(null);
  const [showIgnored, setShowIgnored] = useState(false);
  const [prov, setProv] = useState<{
    url: string;
    matches: {
      entity: { id: number; type: string; value: string; sourceModule: string; data: Record<string, unknown> };
      parents: { id: number; type: string; value: string; relation: string; module: string }[];
    }[];
  } | null>(null);
  const [simModal, setSimModal] = useState<{
    url: string;
    matches: { entityId: number; url: string; reason: string }[];
    reverse_search: Record<string, string>;
    web?: Record<string, unknown> | null;
    web_error?: string;
    loading?: boolean;
  } | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  // تقارير PDF المحفوظة على الخادم لهذا التحقيق (تظهر بعد التوليد وتُحمَّل في أي وقت)
  const [pdfFiles, setPdfFiles] = useState<{ id: number; filename: string; size: number; pages: number; createdAt: string; url: string }[]>([]);
  // ملفات PDF الجاهزة (المحفوظة على الخادم) — تُحدَّث عند فتح قائمة التصدير
  useEffect(() => {
    let alive = true;
    fetch(`/api/investigations/${id}/report`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { files: [] }))
      .then((j) => alive && setPdfFiles(Array.isArray(j.files) ? j.files : []))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [id, reportOpen]);
  const [pirOpen, setPirOpen] = useState(false);
  const [delOpen, setDelOpen] = useState(false);
  const [delBranch, setDelBranch] = useState<number[] | null>(null);
  const [faceModalUrl, setFaceModalUrl] = useState<string | null>(null);
  const [addPrev, setAddPrev] = useState<{ rows: AddPreviewRow[]; groups: Record<string, number> } | null>(null);
  // v6.0: حالات مساحة العمل التفاعلية المتقدمة
  const [splitGraph, setSplitGraph] = useState(false);
  const [entityView, setEntityView] = useState<"cards" | "table">("cards");
  const [mediaFilter, setMediaFilter] = useState<"all" | "avatar" | "post" | "faces">("all");
  const [mediaSize, setMediaSize] = useState<"lg" | "md" | "sm">("md");
  const [quickMenu, setQuickMenu] = useState<QuickMenuState | null>(null);
  const [lightboxEnt, setLightboxEnt] = useState<EntityDTO | null>(null);
  const [inspectModalEnt, setInspectModalEnt] = useState<EntityDTO | null>(null);
  const [focusReq, setFocusReq] = useState<{ id: number; seq: number } | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const t = new URLSearchParams(window.location.search).get("tab") as Tab | null;
    if (t && ["summary", "connections", "graph", "entities", "results", "media", "logs", "health", "settings", "timeline"].includes(t)) {
      setTab(t);
    }
  }, []);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(t);
  }, []);
  const toastT = useRef<ReturnType<typeof setTimeout> | null>(null);

  const say = useCallback((m: string) => {
    setToast(m);
    if (toastT.current) clearTimeout(toastT.current);
    toastT.current = setTimeout(() => setToast(""), 5000);
  }, []);

  const load = useCallback(async (force = false) => {
    if (!force && typeof document !== "undefined" && document.hidden) return;
    try {
      const headers: Record<string, string> = {};
      if (!force && etagRef.current) headers["if-none-match"] = etagRef.current;
      const r = await fetch(`/api/investigations/${id}`, { cache: "no-store", headers });
      if (r.status === 304) return;
      if (r.status === 404) throw new Error("التحقيق غير موجود (ربما حُذف)");
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const nextTag = r.headers.get("etag");
      if (nextTag) etagRef.current = nextTag;
      setData(await r.json());
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [id]);

  const inv = data?.investigation;
  // حد الإثبات القابل للتخصيص: ما يبلغه «مثبت» وما دونه «غير مثبت» (نفس قاعدة الخادم isVerifiedEntity)
  const verifiedThreshold = Number((inv?.options as { verifiedThreshold?: number } | undefined)?.verifiedThreshold ?? DEFAULT_VERIFIED_THRESHOLD);
  const isEntityConfirmed = useCallback((e: EntityDTO) => isVerifiedEntity(e, verifiedThreshold), [verifiedThreshold]);
  const live = isLiveStatus(inv?.status) || inv?.status === "paused";
  useEffect(() => {
    const t0 = setTimeout(() => void load(true), 0);
    const t = setInterval(() => void load(false), live ? 3500 : 16000);
    let es: EventSource | null = null;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    if (live && typeof EventSource !== "undefined") {
      try {
        es = new EventSource(`/api/investigations/${id}/stream`);
        const onPush = () => {
          if (debounceTimer) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(() => void load(false), 320);
        };
        es.addEventListener("update", onPush);
        es.addEventListener("done", () => void load(true));
      } catch {
        /* fallback to interval */
      }
    }
    const onVis = () => {
      if (!document.hidden) void load(false);
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearTimeout(t0);
      clearInterval(t);
      if (debounceTimer) clearTimeout(debounceTimer);
      es?.close();
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [id, load, live]);

  const entities = useMemo(() => data?.entities ?? [], [data]);
  const visible = useMemo(() => entities.filter((e) => !e.ignored), [entities]);
  const catCounts = useMemo(() => {
    const c: Partial<Record<ReportCategory, number>> = {};
    for (const e of visible) {
      if ((e.data as Record<string, unknown> | null)?.origin === "friend") continue;
      const k = categoryOf(e.type);
      c[k] = (c[k] ?? 0) + 1;
    }
    return c;
  }, [visible]);
  const byId = useMemo(() => new Map(entities.map((e) => [e.id, e])), [entities]);
  const selEntities = useMemo(() => selected.map((s) => byId.get(s)).filter(Boolean) as EntityDTO[], [selected, byId]);
  const one = selEntities.length === 1 ? selEntities[0] : null;
  const pending = entities.filter((e) => e.status === "pending" && !e.ignored).length;
  const running = entities.filter((e) => e.status === "running").length;
  const errors = (data?.results ?? []).filter((r) => !r.ok).length;
  const resCount = data?.results.length ?? 0;
  const status = inv?.status ?? "queued";

  useEffect(() => {
    if (tab !== "summary" && tab !== "connections") return;
    fetch(`/api/investigations/${id}/summary`, { cache: "no-store" })
      .then((r) => r.json())
      .then((s) => !s.error && setSummary(s))
      .catch(() => {});
    fetch(`/api/investigations/${id}/results?module=tracker_correlator`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : []))
      .then((rows) => {
        if (Array.isArray(rows) && rows[0]?.data && typeof rows[0].data === "object") {
          setIntelV3(rows[0].data);
        }
      })
      .catch(() => {});
  }, [tab, id, resCount, entities.length, status, verifiedThreshold]);

  const liveAdmiralty = useMemo(() => {
    const codes = new Map<string, number>();
    let highAB12 = 0;
    let total = 0;
    for (const e of visible) {
      const code = typeof (e.data as Record<string, unknown> | null)?.admiralty === "string" ? String((e.data as Record<string, unknown>).admiralty) : null;
      if (!code || !/^[A-F][1-6]$/.test(code)) continue;
      total++;
      codes.set(code, (codes.get(code) ?? 0) + 1);
      if ((code[0] === "A" || code[0] === "B") && (code[1] === "1" || code[1] === "2")) highAB12++;
    }
    return { total, highAB12, codes: [...codes.entries()].sort((a, b) => a[0].localeCompare(b[0])) };
  }, [visible]);

  const inspectTarget = inspectModalEnt ?? one;

  useEffect(() => {
    let alive = true;
    const t0 = setTimeout(() => {
      setEntRes(null);
      if (!inspectTarget) return;
      fetch(`/api/investigations/${id}/results?entityId=${inspectTarget.id}`)
        .then((r) => r.json())
        .then((d) => alive && setEntRes(Array.isArray(d) ? d : []))
        .catch(() => alive && setEntRes([]));
    }, 0);
    return () => {
      alive = false;
      clearTimeout(t0);
    };
  }, [inspectTarget?.id, id, resCount]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSelected([]);
        setOpenRes(null);
        setProv(null);
        setSimModal(null);
      }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, []);

  // P-10: كل الطلبات تحمل الدور، و202 = أُرسل إلى طابور الموافقات
  const post = async (url: string, body: unknown): Promise<any> => {
    const r = await api(url, { body });
    if (!r.ok) throw new Error(r.data.error ?? `HTTP ${r.status}`);
    if (r.pendingApproval) say(`⏳ ${r.data.message}`);
    return { ...r.data, _pending: r.pendingApproval };
  };
  const act = async (action: string, extra: object = {}) => {
    try {
      await post(`/api/investigations/${id}`, { action, ...extra });
      await load();
    } catch (e) {
      say(e instanceof Error ? e.message : "فشل");
    }
  };
  const entAct = async (action: string, ids: number[], extra: object = {}): Promise<any> => {
    try {
      const d = await post(`/api/investigations/${id}/entities`, { action, ids, ...extra });
      await load();
      return d;
    } catch (e) {
      say(e instanceof Error ? e.message : "فشل");
      return null;
    }
  };
  const onSelect = (eid: number, multi: boolean) =>
    setSelected((p) => (multi ? (p.includes(eid) ? p.filter((x) => x !== eid) : [...p, eid]) : p.length === 1 && p[0] === eid ? [] : [eid]));
  const toggleSel = (eid: number) => setSelected((p) => (p.includes(eid) ? p.filter((x) => x !== eid) : [...p, eid]));

  const searchBlobMap = useMemo(() => {
    const m = new Map<number, string>();
    for (const e of entities) {
      const d = e.data ?? {};
      const parts = [
        e.value,
        e.label ?? "",
        typeof d.name === "string" ? d.name : "",
        typeof d.bio === "string" ? d.bio : "",
        typeof d.platform === "string" ? d.platform : "",
        typeof d.location === "string" ? d.location : "",
      ];
      m.set(e.id, parts.join(" ").toLowerCase());
    }
    return m;
  }, [entities]);

  const filtered = useMemo(() => {
    const ql = q.trim().toLowerCase();
    return (showIgnored ? entities : visible)
      .filter(
        (e) =>
          (typeF === "all" || e.type === typeF) &&
          (statusF === "all" || e.status === statusF) &&
          (!onlyConfirmed || isEntityConfirmed(e)) &&
          rel(e) >= minRel &&
          (!ql || (searchBlobMap.get(e.id) ?? "").includes(ql)),
      )
      .sort((a, b) => Number(isEntityConfirmed(b)) - Number(isEntityConfirmed(a)) || rel(b) - rel(a) || a.id - b.id);
  }, [entities, visible, typeF, statusF, onlyConfirmed, q, minRel, showIgnored, isEntityConfirmed, searchBlobMap]);

  const typeCounts = useMemo(() => {
    const m: Record<string, number> = {};
    for (const e of visible) if (e.data?.origin !== "friend") m[e.type] = (m[e.type] ?? 0) + 1;
    return m;
  }, [visible]);

  // P-17: تعريف «الوسائط» نفسه في الخلاصة والتبويب (صور غير مُهملة وليست صور صلات)
  const images = useMemo(() => visible.filter(isMediaEnt), [visible]);
  const orphans = useMemo(() => visible.filter((e) => Boolean(e.data?.orphan)), [visible]);
  const connCount = summary?.connections
    ? summary.connections.totals.followers + summary.connections.totals.following + (summary.connections.totals.others ?? 0)
    : visible.filter((e) => e.data?.origin === "friend").length;
  // المتابِعون/المتابَعون جداول داخل معلومات الحساب — لا تُرسم في الخريطة إطلاقاً (إلا ما رقّاه المحقق يدوياً)
  const graphEnts = useMemo(() => visible.filter((e) => e.data?.origin !== "friend"), [visible]);
  const modulesUsed = useMemo(() => [...new Set((data?.results ?? []).map((r) => r.module))].sort(), [data]);
  const resultsFiltered = useMemo(() => (data?.results ?? []).filter((r) => modF === "all" || r.module === modF).slice(0, 300), [data, modF]);

  // إجراءات صفوف جدول المتابِعين/المتابَعين: ترقية · تشغيل وحدات · إضافة كهدف · تحقيق جديد · تحديد
  const connAction = async (a: ConnAction, rows: ConnectionItem[]) => {
    if (!rows.length) return;
    try {
      if (a === "select") {
        const eid = rows[0].entityId;
        if (eid) {
          setConnModal(null);
          setSelected([eid]);
        }
        return;
      }
      if (a === "promote" || a === "run") {
        const d = (await post(`/api/investigations/${id}/connections`, {
          action: "promote",
          items: rows.map((r) => ({ type: r.type, value: r.value, kind: r.kind, name: r.name, avatar: r.avatar, parentId: r.parents[0]?.id })),
        })) as { ids?: number[]; created?: number };
        await load();
        const ids = d?.ids ?? [];
        if (a === "run" && ids.length) {
          setConnModal(null);
          setSelected(ids);
          setShowRun(true);
        } else {
          say(`⬆ رُقّي ${ids.length} حساب لكيانات (${d?.created ?? 0} جديد) — تظهر الآن في الخريطة`);
        }
        return;
      }
      if (a === "seed") {
        const d = (await post(`/api/investigations/${id}/entities`, { action: "add", items: rows.map((r) => ({ type: r.type, value: r.value })) })) as { added?: number };
        await load();
        say(`🌱 أُضيف ${d?.added ?? 0} هدف جديد للتحقيق وسيُعالَج كاملاً`);
        return;
      }
      if (a === "newinv") {
        const r = rows[0];
        const d = (await post(`/api/investigations`, { seeds: [r.url ?? r.value], options: inv?.options ?? {} })) as { id?: number };
        if (d?.id) {
          say(`🆕 أُنشئ تحقيق #${d.id} للحساب ${r.value}`);
          window.open(`/inv/${d.id}`, "_blank", "noopener");
        }
      }
    } catch (e) {
      say(e instanceof Error ? e.message : "فشل الإجراء");
    }
  };

  const openResult = async (entityId: number, module: string, rid: number) => {
    try {
      const rows: ResultDTO[] = await fetch(`/api/investigations/${id}/results?entityId=${entityId}&module=${module}`).then((r) => r.json());
      setOpenRes(rows.find((x) => x.id === rid) ?? rows[0] ?? null);
    } catch {
      say("تعذّر تحميل النتيجة");
    }
  };

  const showProvenance = async (url: string) => {
    try {
      setProv(await fetch(`/api/investigations/${id}/provenance?url=${encodeURIComponent(url)}`).then((r) => r.json()));
    } catch {
      say("تعذّر تحديد المصدر");
    }
  };

  const findSimilarImages = async (url: string) => {
    setSimModal({ url, matches: [], reverse_search: {}, loading: true });
    try {
      const d = await post("/api/images/similar", { investigationId: id, url });
      setSimModal((m) => (m?.url === url ? d : m));
    } catch {
      setSimModal(null);
      say("تعذّر البحث عن مطابقات الصورة");
    }
  };

  const analyzeImage = async (e: EntityDTO) => {
    try {
      const d = await post(`/api/investigations/${id}/entities`, { action: "run", ids: [e.id], modules: ["image_osint", "image_reverse"] });
      say(`حُلّلت الصورة وبُحث عنها على الويب (${d.ran})`);
      await load();
      setSelected([e.id]);
    } catch (er) {
      say(er instanceof Error ? er.message : "فشل");
    }
  };

  // P-24: معاينة الفرز أولاً ثم الإضافة
  const previewAdd = async () => {
    const items = addText
      .split(/\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((value) => ({ value, type: addType }));
    if (!items.length) return;
    try {
      const d = await post(`/api/investigations/${id}/entities`, { action: "preview", items });
      setAddPrev({ rows: d.rows, groups: d.groups });
    } catch (e) {
      say(e instanceof Error ? e.message : "فشل");
    }
  };
  const addEntities = async () => {
    if (!addPrev) return;
    try {
      const d = await post(`/api/investigations/${id}/entities`, { action: "add", items: addPrev.rows.map((r) => ({ value: r.input, type: r.type })) });
      if (!d._pending) say(`أُضيف ${d.added} عنصر`);
      setAddText("");
      setAddPrev(null);
      await load();
    } catch (e) {
      say(e instanceof Error ? e.message : "فشل");
    }
  };
  const retypePreview = async (input: string, type: string) => {
    if (!addPrev) return;
    const items = addPrev.rows.map((r) => ({ value: r.input, type: r.input === input ? type : r.type }));
    const d = await post(`/api/investigations/${id}/entities`, { action: "preview", items }).catch(() => null);
    if (d) setAddPrev({ rows: d.rows, groups: d.groups });
  };

  // P-04: حذف التحقيق بكتابة اسمه + بوابة الموافقة
  const del = async () => {
    const r = await api(`/api/investigations/${id}?confirm=${encodeURIComponent(inv?.seed ?? "")}`, { method: "DELETE" });
    setDelOpen(false);
    if (r.pendingApproval) return say(`⏳ ${r.data.message}`);
    if (!r.ok) return say(r.data.error ?? "فشل");
    router.push("/");
  };
  const retry = async (kind: "transient" | "all", ids: number[] = []) => {
    const d = await entAct("retry", ids, { kind });
    if (d && !d._pending) say(d.message ?? `↻ أُعيد ${d.ran} تشغيل — ${d.found} جديد`);
  };

  // v6.0: خريطة الصور المصغّرة الموحّدة لكل الكيانات + أفعال النوافذ السريعة الشاملة
  const thumbMap = useMemo(() => buildThumbMap(entities, data?.edges ?? []), [entities, data?.edges]);

  const primaryAvatar = useMemo(() => {
    for (const e of visible) {
      if (e.depth === 0 && thumbMap.has(e.id)) return thumbMap.get(e.id)!;
    }
    for (const e of visible) {
      if (isEntityConfirmed(e) && ACCOUNT_TYPES.has(e.type) && thumbMap.has(e.id)) return thumbMap.get(e.id)!;
    }
    const av = images.find((im) => im.data?.kind === "avatar");
    return av?.value ?? null;
  }, [visible, thumbMap, isEntityConfirmed, images]);

  const filteredImages = useMemo(() => {
    if (mediaFilter === "all") return images;
    if (mediaFilter === "avatar") return images.filter((e) => e.data?.kind === "avatar" || /avatar|profile/i.test(`${e.label ?? ""} ${e.value}`));
    if (mediaFilter === "faces") return images.filter((e) => Boolean(e.data?.face_verified || Number(e.data?.faces_detected ?? 0) > 0 || e.data?.dhash));
    return images.filter((e) => e.data?.kind !== "avatar");
  }, [images, mediaFilter]);

  const openQuick = useCallback(
    (e: EntityDTO, coords: { x: number; y: number }, customThumb?: string) => {
      setQuickMenu({
        entity: e,
        x: coords.x,
        y: coords.y,
        thumb: customThumb ?? thumbMap.get(e.id),
      });
    },
    [thumbMap],
  );

  const openQuickMouse = useCallback(
    (e: EntityDTO, ev: React.MouseEvent) => {
      ev.preventDefault();
      ev.stopPropagation();
      openQuick(e, { x: ev.clientX, y: ev.clientY });
    },
    [openQuick],
  );

  const openQuickById = useCallback(
    (eid: number, ev: React.MouseEvent) => {
      const ent = byId.get(eid);
      if (ent) openQuickMouse(ent, ev);
    },
    [byId, openQuickMouse],
  );

  const openQuickByValue = useCallback(
    (value: string, fallbackType: string, ev: React.MouseEvent) => {
      ev.preventDefault();
      ev.stopPropagation();
      const found =
        entities.find((x) => x.value.toLowerCase() === value.toLowerCase()) ??
        ({
          id: -1,
          investigationId: id,
          type: fallbackType,
          value,
          label: value,
          confidence: 80,
          status: "done",
          depth: 1,
          ignored: false,
          sourceModule: "summary",
          createdAt: new Date().toISOString(),
          data: { relevance: 80, corroborated: true },
        } as unknown as EntityDTO);
      openQuick(found, { x: ev.clientX, y: ev.clientY });
    },
    [entities, id, openQuick],
  );

  const quickActions: QuickActionCallbacks = useMemo(
    () => ({
      onInspect: (e) => {
        if (e.id > 0) setSelected([e.id]);
        setInspectModalEnt(e.id > 0 ? byId.get(e.id) ?? e : e);
      },
      onRunModules: (e) => {
        if (e.id > 0) {
          setSelected([e.id]);
          setShowRun(true);
        } else {
          setAddText(e.value);
          setTab("entities");
        }
      },
      onFocusGraph: (e) => {
        if (e.id <= 0) return;
        setSelected([e.id]);
        if (tab !== "graph" && !splitGraph) setTab("graph");
        setFocusReq({ id: e.id, seq: Date.now() });
      },
      onNewInvestigation: async (seedVal) => {
        try {
          const d = (await post(`/api/investigations`, { seeds: [seedVal], options: inv?.options ?? {} })) as { id?: number };
          if (d?.id) {
            say(`🆕 أُنشئ تحقيق جديد #${d.id} للهدف ${seedVal}`);
            window.open(`/inv/${d.id}`, "_blank", "noopener");
          }
        } catch (er) {
          say(er instanceof Error ? er.message : "تعذّر إنشاء التحقيق");
        }
      },
      onFace128: (url) => setFaceModalUrl(url),
      onVisualSimilar: (url) => void findSimilarImages(url),
      onAnalyzeImage: (e) => e.id > 0 && void analyzeImage(e),
      onProvenance: (url) => void showProvenance(url),
      onOpenLightbox: (e) => setLightboxEnt(e),
      onOpenConnections: (e) => {
        if (e.id > 0) {
          setConnModal({ id: e.id, title: `${String(e.data?.platform ?? TYPE_LABELS[e.type] ?? e.type)} · ${e.value}` });
        }
      },
      onToggleIgnore: (e) => e.id > 0 && void entAct("ignore", [e.id], { ignored: !e.ignored }),
      onRetry: (e) => e.id > 0 && void retry("transient", [e.id]),
      onDeleteBranch: (e) => e.id > 0 && e.depth > 0 && setDelBranch([e.id]),
      onCopy: () => say("📋 نُسخت القيمة إلى الحافظة"),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [byId, tab, splitGraph, inv?.options, id],
  );

  const paletteCommands: PaletteCommand[] = useMemo(
    () => [
      { id: "act:split", icon: "🖥", title: splitGraph ? "إيقاف وضع الشاشة المقسومة" : "تفعيل وضع الشاشة المقسومة (الخريطة + التبويب معاً)", group: "أوامر التحقيق الحالي", run: () => setSplitGraph((v) => !v) },
      { id: "act:report", icon: "📄", title: "فتح استوديو التقارير المتقدم (PDF / أنماط متعددة)", group: "أوامر التحقيق الحالي", run: () => setReportOpen(true) },
      { id: "act:rep-bio", icon: "📖", title: "فتح تقرير السِّيَر والملف السردي (HTML رسمي)", group: "التقارير الفورية", run: () => window.open(`/api/investigations/${id}/pir?format=html&reportMode=biographical`, "_blank") },
      { id: "act:rep-chrono", icon: "⏱", title: "فتح تقرير التسلسل الزمني الشامل (HTML رسمي)", group: "التقارير الفورية", run: () => window.open(`/api/investigations/${id}/pir?format=html&reportMode=chronological&order=asc`, "_blank") },
      { id: "act:rep-disc", icon: "💬", title: "فتح تقرير تحليل الخطاب والردود الكاملة (HTML رسمي)", group: "التقارير الفورية", run: () => window.open(`/api/investigations/${id}/pir?format=html&reportMode=discourse`, "_blank") },
      { id: "tab:summary", icon: "📋", title: "الانتقال إلى تبويب الخلاصة الذكية", group: "التبويبات", run: () => setTab("summary") },
      { id: "tab:graph", icon: "🗺", title: "الانتقال إلى الخريطة التفاعلية بالصور المصغّرة", group: "التبويبات", run: () => setTab("graph") },
      { id: "tab:entities", icon: "🗂", title: "الانتقال إلى مستكشف الكيانات", group: "التبويبات", run: () => setTab("entities") },
      { id: "tab:media", icon: "🖼", title: "الانتقال إلى معرض واستوديو الوسائط", group: "التبويبات", run: () => setTab("media") },
      { id: "tab:connections", icon: "👥", title: "الانتقال إلى شبكة الصلات والمتابعين", group: "التبويبات", run: () => setTab("connections") },
      { id: "tab:results", icon: "🧩", title: "الانتقال إلى نتائج الوحدات الخام", group: "التبويبات", run: () => setTab("results") },
    ],
    [id, splitGraph],
  );

  if (error && !data) {
    return (
      <main className="mx-auto max-w-3xl px-4 py-16 text-center">
        <div className="text-4xl">⚠</div>
        <p className="mt-3 text-rose-300">{error}</p>
        <Link href="/" className="mt-4 inline-block rounded-lg border border-slate-700 px-4 py-2 text-sm hover:border-cyan-400">
          ← الرئيسية
        </Link>
      </main>
    );
  }
  if (!data || !inv) return <main className="grid min-h-screen place-items-center text-slate-500">جارٍ التحميل…</main>;

  const tabs: [Tab, string, string, number][] = [
    ["summary", "📋", "الخلاصة", visible.length],
    ["graph", "🗺", "الخريطة والشجرة", visible.length],
    ["entities", "🗂", "الكيانات", visible.length],
    ["results", "🧩", "نتائج الوحدات", data.results.length],
    ["connections", "👥", "الصلات والمتابعون", connCount],
    ["media", "🖼", "الوسائط", data.counts?.media ?? images.length],
    ["health", "🩺", "أداء الوحدات والأخطاء", errors],
    ["timeline", "🕰", "الخط الزمني", inv.timeline?.length ?? 0],
    ["settings", "🔒", "الإعدادات المُستخدمة", 0],
    ["logs", "🕒", "السجل", data.logsTotal ?? data.logs.length],
  ];
  const retention = (inv.retention ?? (inv.keep ? "saved" : "temporary")) as Retention;
  const R = RETENTION[retention];
  const isPartial = !(status === "done" && pending === 0 && running === 0);

  const autoOff = inv.options?.autoRun === false;
  const isRunning: boolean = isLiveStatus(status);
  const confirmedPlatforms = summary?.platforms.filter((p) => p.corroborated !== false) ?? [];
  const unverifiedPlatforms = summary?.platforms.filter((p) => p.corroborated === false) ?? [];

  const primaryName = summary?.target?.names?.[0]?.value ?? null;

  return (
    <main className="mx-auto max-w-[1600px] px-3 py-3 sm:px-4">
      <header className="nexus-glass sticky top-0 z-30 -mx-3 mb-3 border-b border-cyan-500/20 px-3 py-2.5 sm:-mx-4 sm:px-4">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <Link
              href="/"
              title="العودة إلى مركز العمليات"
              className="flex items-center gap-1.5 rounded-xl border border-cyan-500/30 bg-slate-950/80 px-2.5 py-1 text-xs font-black hover:border-cyan-400"
            >
              <span className="bg-gradient-to-l from-emerald-300 via-cyan-300 to-violet-400 bg-clip-text text-transparent">NEXUS</span>
              <span className="mono text-[9px] text-slate-400">v6</span>
            </Link>

            {/* الصورة المصغّرة الرئيسية للهدف مع قائمة سريعة عند الضغط */}
            {primaryAvatar ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={primaryAvatar}
                alt=""
                referrerPolicy="no-referrer"
                onClick={() => {
                  const seedEnt = visible.find((e) => e.depth === 0) ?? visible[0];
                  if (seedEnt) setLightboxEnt(seedEnt);
                }}
                title="اضغط لفتح استوديو الوسائط الجنائي للصورة"
                className="h-9 w-9 shrink-0 cursor-pointer rounded-xl border border-emerald-400/50 bg-slate-950 object-cover shadow-[0_0_14px_rgba(16,185,129,0.3)] transition hover:scale-105"
              />
            ) : (
              <span
                className="grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-slate-700/80 bg-slate-950 text-base"
                style={{ color: TYPE_COLORS[inv.seedType] }}
              >
                {TYPE_ICONS[inv.seedType]}
              </span>
            )}

            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                {primaryName && (
                  <span className="max-w-[200px] truncate text-sm font-black text-emerald-300">{primaryName}</span>
                )}
                <span className="mono max-w-[32vw] truncate text-sm font-bold text-slate-100" dir="ltr" title={inv.seed}>
                  {inv.seed}
                </span>
                <StatusBadge s={status} size="sm" />
                <span className={`rounded-md px-1.5 py-0.5 text-[10px] ring-1 ${R.style}`} title={`${R.desc}${inv.expiresAt ? ` — يُحذف ${fmtTs(inv.expiresAt)}` : ""}`}>
                  {R.icon} {R.label}
                  {inv.expiresAt ? ` · ${fmtCountdown(inv.expiresAt, now)}` : retention === "archive" ? " · دائم" : ""}
                </span>
              </div>
              {!isRunning && pending > 0 && !autoOff && (
                <button
                  onClick={() => act("resume")}
                  className="mt-0.5 rounded-md bg-amber-500/15 px-2 py-0.5 text-[10px] text-amber-300 ring-1 ring-amber-700/50 hover:bg-amber-500/25"
                >
                  ⏳ {pending} عنصر بانتظار المعالجة — استئناف الفحص
                </button>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <RoleBar
              extraCommands={paletteCommands}
              entities={visible}
              onPickEntity={(e) => {
                setSelected([e.id]);
                setInspectModalEnt(e);
              }}
            />

            {/* زر الشاشة المقسومة التفاعلية */}
            <button
              type="button"
              onClick={() => setSplitGraph((v) => !v)}
              title="عرض الخريطة التفاعلية جنباً إلى جنب مع أي تبويب مفتوح"
              className={`rounded-xl border px-2.5 py-1.5 font-bold transition ${
                splitGraph
                  ? "border-emerald-400/70 bg-emerald-500/20 text-emerald-200 shadow-[0_0_14px_rgba(16,185,129,0.25)]"
                  : "border-slate-700/90 bg-slate-900/80 text-slate-300 hover:border-cyan-400 hover:text-cyan-200"
              }`}
            >
              🖥 {splitGraph ? "إغلاق التقسيم" : "شاشة مقسومة"}
            </button>

            {/* زر استوديو التقارير المباشر */}
            <button
              type="button"
              onClick={() => setReportOpen(true)}
              className="rounded-xl border border-cyan-400/50 bg-gradient-to-l from-cyan-500/20 to-violet-500/15 px-2.5 py-1.5 font-bold text-cyan-100 hover:border-cyan-300 hover:brightness-110"
            >
              📄 استوديو التقارير
            </button>

            {selected.length > 0 && (
              <button onClick={() => setShowRun(true)} className="rounded-xl bg-cyan-400 px-3 py-1.5 font-black text-slate-950 hover:brightness-110">
                ⚙ تشغيل ({selected.length})
              </button>
            )}
            {isRunning && status !== "paused" && (
              <button onClick={() => act("pause")} className="rounded-xl border border-slate-700 bg-slate-900/80 px-2.5 py-1.5 hover:border-amber-400">
                ⏸ إيقاف مؤقت
              </button>
            )}
            {status === "paused" && !autoOff && (
              <button onClick={() => act("resume")} className="rounded-xl border border-emerald-700 px-2.5 py-1.5 text-emerald-300 hover:bg-emerald-500/10">
                ▶ استئناف
              </button>
            )}
            {(isRunning || status === "paused") && (
              <button
                onClick={async () => (await askConfirm("تُلغى كل الطلبات الجارية. (إجراء حدّي — قد يتطلب موافقة المشرف). للتجميد المؤقت استخدم ⏸.", { title: "⏹ إيقاف نهائي", danger: true, confirmLabel: "⏹ إيقاف" })) && act("stop")}
                title="إيقاف نهائي"
                className="rounded-xl border border-slate-700 bg-slate-900/80 px-2.5 py-1.5 hover:border-rose-400"
              >
                ⏹
              </button>
            )}
            {!isRunning && (
              <button
                onClick={async () => (await askConfirm("إعادة التشغيل تمسح النتائج الحالية وتبدأ من الهدف.", { title: "↻ إعادة التشغيل", danger: true, confirmLabel: "↻ إعادة" })) && act("rerun")}
                className="rounded-xl border border-slate-700 bg-slate-900/80 px-2.5 py-1.5 hover:border-cyan-400"
                title="إعادة تشغيل الفحص"
              >
                ↻
              </button>
            )}
            <select
              value={retention}
              onChange={(e) => act("retention", { retention: e.target.value })}
              title={HELP.retention}
              className="rounded-xl border border-slate-700 bg-slate-950 px-1.5 py-1.5"
            >
              {Object.entries(RETENTION).map(([k, r]) => (
                <option key={k} value={k}>{r.icon} {r.label}</option>
              ))}
            </select>
            {retention === "saved" && (
              <button onClick={() => act("extend")} className="rounded-xl border border-slate-700 px-2 py-1.5 hover:border-cyan-400" title="تمديد الحفظ 30 يوماً من الآن">
                ⏩
              </button>
            )}
            <button onClick={() => setPirOpen(true)} className="rounded-xl border border-slate-700 bg-slate-900/80 px-2.5 py-1.5 hover:border-cyan-400" title={HELP.pir}>
              📝 PIR
            </button>
            <div className="relative">
              <button onClick={() => setExportOpen((v) => !v)} className="rounded-xl border border-slate-700 bg-slate-900/80 px-2.5 py-1.5 hover:border-cyan-400">
                ⬇ تصدير ▾
              </button>
              {exportOpen && (
                <div
                  className="nx-pop nexus-hud absolute left-0 top-full z-40 mt-1 w-72 overflow-hidden rounded-2xl border border-cyan-500/30 text-right shadow-2xl"
                  onMouseLeave={() => setExportOpen(false)}
                >
                  <div className={`px-3 py-1.5 text-[10px] ${isPartial ? "bg-amber-500/10 text-amber-300" : "bg-emerald-500/10 text-emerald-300"}`}>
                    {isPartial ? `⚠ غير مكتمل (partial) — ${data.progress?.pct ?? 0}%` : "✅ نهائي (final)"}
                    {inv.expiresAt ? ` · حذف تلقائي ${fmtTs(inv.expiresAt, { seconds: false })}` : ""}
                  </div>
                  <button
                    onClick={() => {
                      setExportOpen(false);
                      setReportOpen(true);
                    }}
                    className="block w-full border-b border-slate-800 bg-cyan-500/15 px-3 py-2 text-right text-[11px] font-bold text-cyan-200 hover:bg-cyan-500/25"
                  >
                    📄 استوديو التقارير المتقدم (PDF + تخصيص الأنماط)
                  </button>
                  <div className="grid grid-cols-2 gap-1 border-b border-slate-800 bg-slate-950/60 p-2 text-[10px]">
                    <a href={`/api/investigations/${id}/pir?format=html&reportMode=biographical`} target="_blank" rel="noreferrer" className="rounded-lg border border-violet-500/35 bg-violet-500/10 px-2 py-1 text-center font-bold text-violet-200 hover:border-violet-400">
                      📖 نمط السِّيَر
                    </a>
                    <a href={`/api/investigations/${id}/pir?format=html&reportMode=chronological&order=asc`} target="_blank" rel="noreferrer" className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-center font-bold text-amber-200 hover:border-amber-400">
                      ⏱ تسلسل زمني
                    </a>
                    <a href={`/api/investigations/${id}/pir?format=html&reportMode=discourse`} target="_blank" rel="noreferrer" className="rounded-lg border border-cyan-500/35 bg-cyan-500/10 px-2 py-1 text-center font-bold text-cyan-200 hover:border-cyan-400">
                      💬 تحليل الخطاب
                    </a>
                    <a href={`/api/investigations/${id}/pir?format=html`} target="_blank" rel="noreferrer" className="rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-2 py-1 text-center font-bold text-emerald-200 hover:border-emerald-400">
                      📋 شامل قياسي
                    </a>
                  </div>
                  {pdfFiles.length > 0 && (
                    <div className="border-b border-slate-800 bg-slate-950/60 px-3 py-1.5">
                      <div className="mb-1 text-[10px] font-bold text-slate-400">🗂 تقارير PDF محفوظة</div>
                      {pdfFiles.map((f) => (
                        <div key={f.id} className="flex items-center gap-1.5 py-0.5 text-[10px]">
                          <span className="mono text-cyan-300" dir="ltr" title={f.filename}>
                            {f.filename}
                          </span>
                          <span className="text-slate-500">{f.pages}p · {(f.size / 1048576).toFixed(1)}MB</span>
                          <span className="mr-auto flex gap-1">
                            <a href={f.url} download={f.filename} className="rounded bg-cyan-500/15 px-1.5 py-0.5 font-bold text-cyan-200 hover:bg-cyan-500/25">⬇</a>
                            <a href={`${f.url}&inline=1`} target="_blank" rel="noreferrer" className="rounded border border-slate-700 px-1.5 py-0.5 text-slate-300 hover:border-cyan-500">👁</a>
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                  {[
                    ["zip", "📦 حزمة ZIP الكاملة (بجميع أنماط التقارير)"],
                    ["json", "{ } JSON (مع الوسم واللقطة)"],
                    ["csv", "📊 CSV كيانات"],
                    ["md", "📝 تقرير Markdown موسوم"],
                    ["graphml", "🕸 GraphML (NetworkX/Gephi)"],
                  ].map(([f, l]) => (
                    <a key={f} href={`/api/investigations/${id}/export?format=${f}`} className="block px-3 py-1.5 text-[11px] hover:bg-slate-800/80">
                      {l}
                    </a>
                  ))}
                  <a href={`/api/investigations/${id}/pir?format=html&autodownload=1`} target="_blank" rel="noreferrer" className="block px-3 py-1.5 text-[11px] hover:bg-slate-800/80">
                    ⬇ تنزيل التقرير كملف HTML مستقل (صور مضمّنة)
                  </a>
                  <a href={`/api/investigations/${id}/logs?format=ndjson`} className="block px-3 py-1.5 text-[11px] hover:bg-slate-800/80">
                    🗄 أرشيف السجل الكامل NDJSON
                  </a>
                </div>
              )}
            </div>
            <button onClick={() => setDelOpen(true)} title="حذف (تأكيد بزر)" className="rounded-xl border border-slate-700 bg-slate-900/80 px-2.5 py-1.5 text-slate-400 hover:border-rose-500 hover:text-rose-300">
              🗑
            </button>
          </div>
        </div>

        {autoOff && (
          <div className="mt-2 flex flex-wrap items-center gap-2 rounded-xl border border-amber-600/40 bg-amber-500/5 px-3 py-2 text-[11px] text-amber-300">
            <span className="font-bold">🖐 الوضع اليدوي</span>
            <span className="text-amber-200/80">
              {selected.length ? `${selected.length} عنصر محدّد — اضغط «⚙ تشغيل» أو زر ⚡ على أي عنصر` : "اضغط على أي عنصر أو زر ⚡ لفتح الخيارات الفورية وتشغيل المهام."}
            </span>
            <button
              onClick={() => act("resume", { options: { autoRun: true } })}
              className="mr-auto rounded-lg border border-emerald-600/60 bg-emerald-500/10 px-2 py-1 font-bold text-emerald-300 hover:bg-emerald-500/20"
            >
              🔁 تفعيل التلقائي
            </button>
          </div>
        )}
        {(data.approvals?.length ?? 0) > 0 && (
          <div className="mt-2 rounded-lg border border-amber-600/40 bg-amber-500/5 px-3 py-1.5 text-[11px] text-amber-300">
            ⏳ {data.approvals!.length} طلب موافقة معلّق لهذا التحقيق: {data.approvals!.map((a) => `#${a.id} ${ACTION_LABELS[a.action as ActionId] ?? a.action} (${a.requestedBy})`).join(" · ")} — <Link href="/approvals" className="underline">طابور الموافقات</Link>
          </div>
        )}

        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <Stat label="كيانات" value={visible.length} />
          <Stat label={`مثبتة ≥${verifiedThreshold}%`} value={visible.filter(isEntityConfirmed).length} tone="emerald" />
          <Stat label="روابط" value={data.edges.length} />
          <Stat label="وسائط" value={images.length} tone="cyan" />
          <Stat label="نتائج" value={data.results.length} />
          {pending > 0 && <Stat label="متبقٍ" value={pending} tone="cyan" />}
          {running > 0 && <Stat label="قيد التنفيذ" value={running} tone="cyan" />}
          {errors > 0 && <Stat label="أخطاء" value={errors} tone="rose" />}
          {orphans.length > 0 && <Stat label="يتيمة" value={orphans.length} tone="amber" />}
          <span className="mr-auto text-[10px] text-slate-500">
            💡 تلميح: اضغط <b className="text-cyan-300">⚡</b> أو <b className="text-cyan-300">زر الفأرة الأيمن</b> على أي عنصر في أي مكان للإجراءات السريعة ·{" "}
            <button
              onClick={() => {
                const o = prompt("نقل ملكية التحقيق إلى (JML — الانتقال):", inv.owner ?? "");
                if (o && o.trim() && o !== inv.owner) void act("owner", { note: o.trim() });
              }}
              className="hover:text-cyan-300"
              title="المالك — اضغط لنقل الملكية"
            >
              👤 {inv.owner}
            </button>
          </span>
        </div>

        <ProgressStrip p={data.progress} depth={data.depth} live={isRunning} focus={(inv.options as { scope?: { focus?: string } })?.scope?.focus ?? "strict"} />

        {/* شريط التبويبات التكتيكي المقطّع */}
        <nav className="scroll-thin mt-2 flex gap-1 overflow-x-auto rounded-xl border border-slate-800/80 bg-slate-950/70 p-1">
          {tabs.map(([k, ic, label, n]) => {
            const active = tab === k;
            return (
              <button
                key={k}
                onClick={() => setTab(k)}
                className={`flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-all ${
                  active
                    ? "bg-gradient-to-l from-emerald-500/20 to-cyan-500/20 text-cyan-200 shadow-[0_0_14px_-4px_rgba(6,182,212,0.45)] ring-1 ring-cyan-400/45"
                    : "text-slate-400 hover:bg-slate-900/90 hover:text-slate-200"
                }`}
              >
                <span>{ic}</span>
                <span>{label}</span>
                <span className={`mono rounded-md px-1.5 text-[10px] ${active ? "bg-cyan-500/20 text-cyan-200" : "bg-slate-900 text-slate-500"}`}>
                  {n}
                </span>
              </button>
            );
          })}
        </nav>
      </header>

      {toast && (
        <div className="nx-pop fixed bottom-5 left-1/2 z-[70] -translate-x-1/2 rounded-2xl border border-cyan-400/50 bg-slate-950/95 px-4 py-2.5 text-sm font-semibold text-cyan-200 shadow-2xl">
          {toast}
        </div>
      )}
      {error && <div className="mb-2 rounded-xl border border-amber-700/40 bg-amber-500/5 px-3 py-1.5 text-xs text-amber-300">⚠ انقطع التحديث: {error}</div>}

      <div
        className={`grid gap-3 ${
          splitGraph && tab !== "graph"
            ? one && tab !== "results"
              ? "xl:grid-cols-[minmax(0,1fr)_minmax(420px,44%)_340px]"
              : "lg:grid-cols-[minmax(0,1fr)_minmax(440px,46%)]"
            : one && tab !== "results"
              ? "lg:grid-cols-[minmax(0,1fr)_370px]"
              : ""
        }`}
      >
        <div className="min-w-0">
          {/* ---------- الخلاصة ---------- */}
          {tab === "summary" && (
            <div className="space-y-3">
              {!summary ? (
                <div className="py-10 text-center text-sm text-slate-500">جارٍ إعداد الخلاصة…</div>
              ) : (
                <>
                  <KpiPanel k={data.kpis} />
                  <OrphansPanel
                    orphans={orphans}
                    onSelect={(eid) => setSelected([eid])}
                    onPurge={(ids) => entAct("purge_orphans", ids ?? []).then((d) => d && !d._pending && say(`🧽 أُزيلت ${d.purged}`))}
                    onKeep={(ids) => entAct("keep_orphans", ids)}
                    onSweep={() => entAct("sweep_dangling", []).then((d) => d && !d._pending && say(`🧹 كُنس التعليق: ${d.staleResults ?? 0} نتيجة معلّقة · ${d.staleEdges ?? 0} حافة · ${d.orphans ?? 0} يتيم أُزيل`))}
                  />
                  <div className="grid grid-cols-3 gap-2 md:grid-cols-6">
                    <Stat label="حسابات مؤكّدة" value={confirmedPlatforms.length} tone="emerald" />
                    <Stat label="متابعون (أعلى)" value={fmtNum(Math.max(0, ...confirmedPlatforms.map((p) => p.followers ?? 0)))} />
                    <Stat label="أصدقاء/متفاعلون" value={summary.friends.length} />
                    <Stat label="منشورات/فيديوهات" value={summary.content.tweets} />
                    <Stat label="وسائط" value={summary.content.media} />
                    <Stat label="أدلة مؤرشفة" value={summary.content.archived} />
                  </div>
                  <div className="grid gap-3 md:grid-cols-2">
                    <Card title={`🎯 البيانات المثبتة للهدف (ثقة ≥ ${verifiedThreshold}%)`} hint="ما بلغت ثقته حد الإثبات القابل للتعديل؛ وما دونه في قسم «غير مثبت»">
                      <div className="mono text-xs text-slate-400" dir="ltr">
                        {TYPE_ICONS[summary.target.type]} {summary.target.seed}
                      </div>
                      {[
                        ["🪪 أسماء", "name", summary.target.names],
                        ["📍 مواقع", "location", summary.target.locations],
                        ["✉ بريد", "email", summary.target.emails],
                        ["☎ هواتف", "phone", summary.target.phones],
                        ["₿ محافظ/Web3", "crypto", summary.target.cryptos ?? []],
                      ].map(([t, fType, list]) => {
                        const l = list as { value: string; relevance: number }[];
                        return l.length ? (
                          <div key={t as string}>
                            <div className="text-[11px] text-slate-500">{t as string}</div>
                            <div className="flex flex-wrap gap-1.5">
                              {l.map((x) => (
                                <button
                                  key={x.value}
                                  type="button"
                                  onClick={(ev) => openQuickByValue(x.value, fType as string, ev)}
                                  onContextMenu={(ev) => openQuickByValue(x.value, fType as string, ev)}
                                  title="اضغط للخيارات السريعة (فحص، تتبع في الخريطة، تحقيق جديد، نسخ)"
                                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/90 bg-slate-950/90 px-2.5 py-1 text-xs transition hover:border-cyan-400 hover:bg-slate-900"
                                >
                                  <span dir="auto">{x.value}</span>
                                  <RelBadge r={x.relevance} />
                                  <span className="text-[10px] text-cyan-400">⚡</span>
                                </button>
                              ))}
                            </div>
                          </div>
                        ) : null;
                      })}
                      {(summary.extractedIntel?.kunyas?.length ?? 0) > 0 && (
                        <div>
                          <div className="text-[11px] text-slate-500">🏷 الكُنى والألقاب</div>
                          <div className="flex flex-wrap gap-1">
                            {summary.extractedIntel!.kunyas.map((k) => (
                              <span key={k} className="inline-flex items-center gap-1 rounded-md border border-cyan-500/40 bg-cyan-950/30 px-2 py-0.5 text-xs text-cyan-200">
                                {k}
                              </span>
                            ))}
                          </div>
                        </div>
                      )}
                      {(summary.extractedIntel?.roles?.length ?? 0) > 0 && (
                        <div>
                          <div className="text-[11px] text-slate-500">💼 الصفة/التخصص المعلن</div>
                          <div className="flex flex-wrap gap-1">
                            {summary.extractedIntel!.roles.map((rl) => (
                              <span key={rl} className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2 py-0.5 text-xs text-slate-300">
                                {rl}
                              </span>
                            ))}
                          </div>
                        </div>
                      )}
                      {!summary.target.names.length &&
                        !summary.target.emails.length &&
                        !summary.target.locations.length &&
                        !summary.target.phones.length &&
                        !(summary.extractedIntel?.kunyas?.length ?? 0) &&
                        !(summary.target.cryptos?.length ?? 0) && <div className="text-xs text-slate-500">لا سمات هوية شخصية مؤكّدة بعد.</div>}
                    </Card>
                    <Card title="📊 جودة الأدلة وعزل الضجيج">
                      <ThresholdControl value={verifiedThreshold} onSave={async (n) => { await post(`/api/investigations/${id}`, { options: { verifiedThreshold: n } }); await load(); say(`حد الإثبات الآن ${n}%`); }} />
                      <div className="flex flex-wrap gap-2 text-xs">
                        <Stat label={`مثبتة ≥${verifiedThreshold}%`} value={summary.quality.confirmed ?? 0} tone="emerald" />
                        <Stat label="غير مثبتة" value={summary.unverified?.length ?? 0} tone="amber" />
                        <Stat label="عالية ≥70" value={summary.quality.high} tone="emerald" />
                        <Stat label="متوسطة" value={summary.quality.medium} />
                        <Stat label="تشابه معرّف معزول" value={unverifiedPlatforms.length} tone="amber" />
                        <Stat label="ضجيج مُسقط" value={summary.quality.dropped} tone="rose" />
                        {(inv.stats?._suggestions ?? 0) > 0 && <Stat label="اقتراحات منصة مُفلترة" value={inv.stats._suggestions} tone="amber" />}
                      </div>
                      <div className="text-[11px] text-slate-500">
                        روابط: {summary.links.urls} · نطاقات: {summary.links.domains.length} · IP: {summary.links.ips.length}
                      </div>
                      {(summary.links.domains.length > 0 || summary.links.ips.length > 0) && (
                        <div className="mono flex flex-wrap gap-1 text-[11px]" dir="ltr">
                          {[...summary.links.domains, ...summary.links.ips].slice(0, 14).map((d) => (
                            <span key={d} className="rounded bg-slate-800 px-1.5 py-0.5 text-slate-300">
                              {d}
                            </span>
                          ))}
                        </div>
                      )}
                    </Card>
                  </div>

                  {((summary.emailIntel?.length ?? 0) > 0 || (summary.breachIntel?.length ?? 0) > 0) && (
                    <div className="grid gap-3 md:grid-cols-2">
                      <Card
                        title={`✉ استخبارات البريد الإلكتروني والمنصات المسجّل بها (${summary.emailIntel?.length ?? 0})`}
                        hint="فحص مباشر للقراءة فقط (Holehe 22+ خدمة · Gravatar · التزامات GitHub · مفاتيح PGP)"
                      >
                        {!(summary.emailIntel?.length ?? 0) ? (
                          <div className="text-xs text-slate-500">لم يُكتشف بريد إلكتروني مرتبط بالهدف بعد.</div>
                        ) : (
                          <div className="space-y-3">
                            {summary.emailIntel!.map((em) => (
                              <div
                                key={em.email}
                                onClick={() => setSelected([em.entityId])}
                                className="cursor-pointer rounded-xl border border-slate-800 bg-slate-950/75 p-2.5 hover:border-cyan-500/40"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <span className="mono text-xs font-bold text-cyan-300" dir="ltr">
                                    ✉ {em.email}
                                  </span>
                                  <div className="flex items-center gap-1.5 text-[10px]">
                                    {em.provider && <span className="rounded bg-slate-800 px-1.5 py-0.5 text-slate-300">{em.provider}</span>}
                                    {em.checkedSites > 0 && <span className="text-slate-400">فُحص {em.checkedSites} موقعاً</span>}
                                    <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-bold text-emerald-300">
                                      {em.registeredSites.length} مسجّل
                                    </span>
                                  </div>
                                </div>
                                {em.gravatar?.exists && (
                                  <div className="mt-2 flex items-center gap-2 rounded-lg border border-slate-800/80 bg-slate-900/60 p-1.5 text-[11px]">
                                    {em.gravatar.avatar && (
                                      // eslint-disable-next-line @next/next/no-img-element
                                      <img src={em.gravatar.avatar} alt="" className="h-8 w-8 rounded-full object-cover" />
                                    )}
                                    <div className="min-w-0 flex-1">
                                      <div className="font-semibold text-slate-200">
                                        Gravatar: {em.gravatar.displayName || em.gravatar.username || "ملف نشط"}
                                      </div>
                                      {em.gravatar.bio && <div className="truncate text-[10px] text-slate-400">{em.gravatar.bio}</div>}
                                    </div>
                                  </div>
                                )}
                                {em.registeredSites.length > 0 ? (
                                  <div className="mt-2 flex flex-wrap gap-1.5">
                                    {em.registeredSites.map((rs) => (
                                      <span
                                        key={rs.site}
                                        className="inline-flex items-center gap-1 rounded-md border border-emerald-500/35 bg-emerald-950/25 px-2 py-0.5 text-[11px] text-emerald-200"
                                        title={[rs.category, rs.note, rs.displayName].filter(Boolean).join(" · ")}
                                      >
                                        <span>✓ {rs.site}</span>
                                        {rs.username && (
                                          <span className="mono text-[10px] text-cyan-300" dir="ltr">
                                            @{rs.username}
                                          </span>
                                        )}
                                        {rs.url && (
                                          <a
                                            href={rs.url}
                                            target="_blank"
                                            rel="noreferrer noopener"
                                            onClick={(ev) => ev.stopPropagation()}
                                            className="text-[10px] text-cyan-300 underline hover:text-cyan-200"
                                          >
                                            ↗
                                          </a>
                                        )}
                                      </span>
                                    ))}
                                  </div>
                                ) : (
                                  <div className="mt-1.5 text-[11px] text-slate-500">لم يثبت تسجيل هذا البريد في المنصات المفحوصة مباشرةً.</div>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </Card>

                      <Card
                        title={`🚨 التسريبات وقواعد البيانات المخترقة و Infostealers (${summary.breachIntel?.length ?? 0})`}
                        hint="HudsonRock Cavalier · LeakCheck Public · XposedOrNot · GitHub Gists"
                      >
                        {!(summary.breachIntel?.length ?? 0) ? (
                          <div className="rounded-xl border border-emerald-500/25 bg-emerald-950/15 p-3 text-xs text-emerald-300">
                            ✓ لم يُرصد أي تسريب عام أو إصابة ببرمجيات سارقة (Infostealers) للإيميلات والمعرّفات المفحوصة في قواعد HudsonRock وLeakCheck وXposedOrNot.
                          </div>
                        ) : (
                          <div className="space-y-2.5">
                            {summary.breachIntel!.map((b) => (
                              <div
                                key={`${b.targetType}:${b.target}`}
                                onClick={() => setSelected([b.entityId])}
                                className={`cursor-pointer rounded-xl border p-2.5 text-xs ${
                                  b.infostealerCompromised
                                    ? "border-rose-500/50 bg-rose-950/20 hover:border-rose-400"
                                    : "border-amber-500/40 bg-amber-950/15 hover:border-amber-400"
                                }`}
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <span className="mono font-bold text-slate-100" dir="ltr">
                                    {b.target}
                                  </span>
                                  <div className="flex flex-wrap gap-1 text-[10px]">
                                    {b.infostealerCompromised && (
                                      <span className="rounded bg-rose-500/25 px-1.5 py-0.5 font-bold text-rose-200">
                                        🦠 جهاز مصاب بـ Infostealer ({b.stealerRecords || 1})
                                      </span>
                                    )}
                                    {b.leakcheckCount > 0 && (
                                      <span className="rounded bg-amber-500/20 px-1.5 py-0.5 font-bold text-amber-200">
                                        🔓 LeakCheck: {b.leakcheckCount} سجل
                                      </span>
                                    )}
                                    {b.xonBreaches.length > 0 && (
                                      <span className="rounded bg-amber-500/20 px-1.5 py-0.5 font-bold text-amber-200">
                                        🗄 {b.xonBreaches.length} تسريب
                                      </span>
                                    )}
                                  </div>
                                </div>

                                {b.infostealerCompromised && (
                                  <div className="mt-2 space-y-1 rounded-lg border border-rose-500/25 bg-slate-950/70 p-2 text-[11px]">
                                    <div className="text-rose-200">
                                      خدمات المستخدم المسروقة من الجهاز: <b className="mono">{b.totalUserServices}</b>
                                      {b.totalCorporateServices > 0 ? ` · خدمات مؤسسية: ${b.totalCorporateServices}` : ""}
                                    </div>
                                    {b.stealerSamples.slice(0, 3).map((sm, idx) => (
                                      <div key={idx} className="border-t border-slate-800/80 pt-1 text-[10px] text-slate-300">
                                        <div>
                                          📅 تاريخ الاختراق: <span className="mono text-rose-300">{sm.date?.slice(0, 10) || "غير محدد"}</span>
                                          {sm.os ? ` · 🖥 ${sm.os}` : ""}
                                          {sm.ip ? ` · 🌐 IP: ${sm.ip}` : ""}
                                        </div>
                                        {(sm.topPasswords?.length ?? 0) > 0 && (
                                          <div className="mt-0.5">
                                            🔑 كلمات مرور مقنّعة:{" "}
                                            <span className="mono text-amber-200" dir="ltr">
                                              {sm.topPasswords!.slice(0, 5).join(" · ")}
                                            </span>
                                          </div>
                                        )}
                                        {(sm.topLogins?.length ?? 0) > 0 && (
                                          <div className="mt-0.5">
                                            👤 معرّفات دخول مسجّلة:{" "}
                                            <span className="mono text-cyan-200" dir="ltr">
                                              {sm.topLogins!.slice(0, 5).join(" · ")}
                                            </span>
                                          </div>
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                )}

                                {b.leakcheckCount > 0 && (
                                  <div className="mt-1.5 text-[11px] text-slate-300">
                                    <span className="text-amber-300">الحقول المسرّبة:</span>{" "}
                                    <span className="mono text-[10px]" dir="ltr">
                                      {b.leakcheckFields.join(", ") || "email/password"}
                                    </span>
                                    {b.leakcheckSources.length > 0 && (
                                      <span className="text-slate-400">
                                        {" "}
                                        · المصادر: {b.leakcheckSources.map((s) => `${s.name ?? "Stealer/Breach"}${s.date ? ` (${s.date})` : ""}`).join("، ")}
                                      </span>
                                    )}
                                  </div>
                                )}

                                {b.xonBreaches.length > 0 && (
                                  <div className="mt-1.5 flex flex-wrap gap-1">
                                    {b.xonBreaches.slice(0, 12).map((xb) => (
                                      <span
                                        key={xb.name}
                                        className="rounded border border-amber-500/30 bg-slate-950 px-1.5 py-0.5 text-[10px] text-amber-200"
                                        title={xb.dataClasses?.join("، ")}
                                      >
                                        {xb.name} {xb.date ? `(${xb.date})` : ""}
                                      </span>
                                    ))}
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </Card>
                    </div>
                  )}

                  <DiscourseAndChronoPanels
                    invId={id}
                    discourse={summary.discourseIntel}
                    chronology={summary.masterChronology}
                    biography={summary.biographicalDossier}
                  />

                  {((summary.extractedIntel?.gitAuthors?.length ?? 0) > 0 ||
                    (summary.extractedIntel?.facts?.length ?? 0) > 0 ||
                    (summary.extractedIntel?.recentPosts?.length ?? 0) > 0) && (
                    <Card
                      title="📑 استخبارات الحسابات والمنشورات وسجل التزامات البرمجة (Git / Posts)"
                      hint="إيميلات وأسماء مستخرجة من ملفات .patch، وحقائق سلوكية، وعينات من المنشورات والتغريدات المرصودة"
                    >
                      <div className="space-y-3">
                        {(summary.extractedIntel?.gitAuthors?.length ?? 0) > 0 && (
                          <div>
                            <div className="mb-1 text-[11px] font-bold text-cyan-300">💻 البريد والأسماء المستخرجة من التزامات Git (.patch):</div>
                            <div className="flex flex-wrap gap-1.5">
                              {summary.extractedIntel!.gitAuthors.map((ga) => (
                                <span
                                  key={`${ga.user}:${ga.email}`}
                                  className="mono inline-flex items-center gap-1.5 rounded-lg border border-cyan-500/35 bg-cyan-950/20 px-2.5 py-1 text-[11px] text-cyan-100"
                                  dir="ltr"
                                >
                                  <b>@{ga.user}</b> → <span className="text-emerald-300">{ga.email}</span>
                                  {ga.name && <span className="text-slate-400">({ga.name})</span>}
                                  <span className="rounded bg-slate-800 px-1 text-[10px] text-slate-300">{ga.commits}×</span>
                                </span>
                              ))}
                            </div>
                          </div>
                        )}

                        {(summary.extractedIntel?.facts?.length ?? 0) > 0 && (
                          <div>
                            <div className="mb-1 text-[11px] font-bold text-slate-300">🔍 حقائق ومؤشرات مستخرجة من النصوص والسِّيَر:</div>
                            <div className="flex flex-wrap gap-1.5">
                              {summary.extractedIntel!.facts.slice(0, 18).map((fc, idx) => (
                                <span
                                  key={`${fc.kind}:${fc.value}:${idx}`}
                                  className="rounded-md border border-slate-700 bg-slate-950 px-2 py-0.5 text-[11px] text-slate-200"
                                  title={fc.quote || fc.source}
                                >
                                  <span className="text-slate-400">{fc.label || fc.kind}:</span> {fc.value}
                                </span>
                              ))}
                            </div>
                          </div>
                        )}

                        {(summary.extractedIntel?.recentPosts?.length ?? 0) > 0 && (
                          <div>
                            <div className="mb-1.5 text-[11px] font-bold text-slate-300">
                              🗣 أحدث المنشورات والتغريدات المرصودة ({summary.extractedIntel!.recentPosts.length}):
                            </div>
                            <div className="grid gap-2 md:grid-cols-2">
                              {summary.extractedIntel!.recentPosts.slice(0, 10).map((p, idx) => (
                                <div key={idx} className="rounded-lg border border-slate-800 bg-slate-950/70 p-2 text-xs">
                                  <div className="flex items-center justify-between gap-2 text-[10px] text-slate-400">
                                    <span>
                                      <b className="text-cyan-300">{p.platform}</b> · <span className="mono" dir="ltr">@{p.handle}</span>
                                    </span>
                                    <span className="flex items-center gap-2">
                                      {p.at && <span>{p.at.slice(0, 10)}</span>}
                                      {p.url && (
                                        <a href={p.url} target="_blank" rel="noreferrer noopener" className="text-cyan-300 hover:underline">
                                          المصدر ↗
                                        </a>
                                      )}
                                    </span>
                                  </div>
                                  {p.replyTo && (
                                    <div className="mt-1 text-[10px] text-violet-300" dir="ltr">
                                      ↩️ Reply to @{p.replyTo}
                                    </div>
                                  )}
                                  {p.whyReason && <div className="mt-0.5 text-[10px] text-amber-200/90">🎯 {p.whyReason}</div>}
                                  <div className="mt-1 whitespace-pre-wrap break-words leading-relaxed text-slate-200" dir="auto">
                                    {p.text}
                                  </div>
                                  {(p.likes != null || p.replies != null || p.views != null) && (
                                    <div className="mt-1 flex gap-3 text-[10px] text-slate-500">
                                      {p.likes != null && <span>♥ {fmtNum(p.likes)}</span>}
                                      {p.replies != null && <span>💬 {fmtNum(p.replies)}</span>}
                                      {p.views != null && <span>👁 {fmtNum(p.views)}</span>}
                                    </div>
                                  )}
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    </Card>
                  )}

                  {(liveAdmiralty.total > 0 || (intelV3?.shared_tracker_clusters?.length ?? 0) > 0 || (intelV3?.negative_findings?.length ?? 0) > 0) && (
                    <div className="grid gap-3 md:grid-cols-2">
                      <Card title="🎖 تقييم الموثوقية Admiralty / NATO (A–F · 1–6)">
                        {liveAdmiralty.total === 0 ? (
                          <div className="text-xs text-slate-500">يُحسب التقييم الثنائي تلقائياً للكيانات المكتشفة في التحقيقات الجديدة (v3).</div>
                        ) : (
                          <div className="space-y-2.5">
                            <div className="flex flex-wrap items-center gap-2 text-xs">
                              <span className="adm-pill adm-a">A/B · 1/2</span>
                              <span className="text-slate-300">مرتفع الموثوقية والمصداقية:</span>
                              <b className="mono text-emerald-300">{liveAdmiralty.highAB12}</b>
                              <span className="text-slate-500">/ {liveAdmiralty.total}</span>
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                              {liveAdmiralty.codes.map(([code, n]) => {
                                const cls = code[0] === "A" ? "adm-a" : code[0] === "B" ? "adm-b" : code[0] === "C" ? "adm-c" : "adm-d";
                                return (
                                  <span key={code} className={`adm-pill ${cls} gap-1.5`} title={`الرمز ${code} — ${n} كيان`}>
                                    <span>{code}</span>
                                    <span className="opacity-75">×{n}</span>
                                  </span>
                                );
                              })}
                            </div>
                            <div className="text-[10px] leading-relaxed text-slate-500">
                              المحور الأول (المصدر): A رسمي/موثوق · B شبه رسمي/أرشيف · C مسح/بحث · D مرآة. المحور الثاني (المعلومة): 1 مؤكدة بتقاطع مصادر · 2 مرجّحة · 3 ممكنة · 4 تطابق معرّف فقط.
                            </div>
                          </div>
                        )}
                      </Card>

                      <Card title="🔗 ارتباط المتتبّعات · النتائج السلبية الموثّقة">
                        <div className="space-y-2.5 text-xs">
                          {(intelV3?.shared_tracker_clusters?.length ?? 0) > 0 ? (
                            <div className="space-y-1.5">
                              <div className="text-[11px] font-bold text-cyan-300">معرّفات تتبع/إعلانات مشتركة عبر عدة نطاقات:</div>
                              {intelV3!.shared_tracker_clusters!.slice(0, 6).map((c) => (
                                <div key={`${c.kind}-${c.id}`} className="rounded-lg border border-cyan-500/30 bg-cyan-500/8 px-2.5 py-1.5">
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="mono text-[11px] font-bold text-cyan-200" dir="ltr">{c.id}</span>
                                    <span className="text-[10px] text-slate-400">{c.kind} · {c.host_count} نطاقات</span>
                                  </div>
                                  <div className="mono mt-0.5 truncate text-[10px] text-slate-300" dir="ltr">{c.hosts.join(" · ")}</div>
                                </div>
                              ))}
                            </div>
                          ) : (
                            <div className="text-[11px] text-slate-500">لا معرّفات تتبع مشتركة مكتشفة بين عدة نطاقات ({intelV3?.total_trackers_found ?? 0} معرّف مفرد مفحوص).</div>
                          )}

                          {(intelV3?.negative_findings?.length ?? 0) > 0 && (
                            <details className="rounded-lg border border-slate-800 bg-slate-950/60 p-2">
                              <summary className="cursor-pointer text-[11px] font-semibold text-slate-300">
                                ∅ نتائج سلبية موثّقة ({intelV3!.negative_findings!.length} فحصاً أُجري بلا أثر)
                              </summary>
                              <div className="scroll-thin mt-2 max-h-40 space-y-1 overflow-y-auto text-[10px]">
                                {intelV3!.negative_findings!.slice(0, 30).map((nf, idx) => (
                                  <div key={`${nf.module}-${nf.target}-${idx}`} className="flex flex-wrap items-center justify-between gap-1 border-b border-slate-900 pb-1">
                                    <span className="mono text-slate-300" dir="ltr">{nf.module}: {nf.target}</span>
                                    <span className="text-slate-500">{nf.reason}</span>
                                  </div>
                                ))}
                              </div>
                            </details>
                          )}
                        </div>
                      </Card>
                    </div>
                  )}

                  <Card title={`✓ الحسابات المثبتة — ثقة ≥ ${verifiedThreshold}% (${confirmedPlatforms.length})`}>
                    {confirmedPlatforms.length === 0 ? (
                      <div className="text-xs text-slate-500">لم تتأكد حسابات مرتبطة بعد.</div>
                    ) : (
                      <div className="scroll-thin overflow-x-auto">
                        <table className="w-full min-w-[740px] table-auto border-collapse text-[11px]">
                          <thead>
                            <tr className="border-b border-slate-800 text-slate-500">
                              <th className="p-1.5 text-right">المنصة</th>
                              <th className="p-1.5 text-right">المعرّف</th>
                              <th className="p-1.5 text-right">الاسم</th>
                              <th className="p-1.5">متابعون</th>
                              <th className="p-1.5">منشورات</th>
                              <th className="p-1.5">الإنشاء</th>
                              <th className="p-1.5 text-right">قرينة التأكيد</th>
                              <th className="p-1.5">الصلة</th>
                              <th className="p-1.5 text-center">إجراءات</th>
                            </tr>
                          </thead>
                          <tbody>
                            {confirmedPlatforms.map((p) => {
                              const th = thumbMap.get(p.id);
                              return (
                                <tr
                                  key={p.id}
                                  className="cursor-pointer border-b border-slate-900/90 transition hover:bg-slate-900/70"
                                  onClick={() => setSelected([p.id])}
                                  onContextMenu={(ev) => openQuickById(p.id, ev)}
                                >
                                  <td className="p-1.5">
                                    <div className="flex items-center gap-2">
                                      {th ? (
                                        // eslint-disable-next-line @next/next/no-img-element
                                        <img src={th} alt="" referrerPolicy="no-referrer" className="h-7 w-7 shrink-0 rounded-full border border-emerald-500/40 bg-slate-950 object-cover" />
                                      ) : (
                                        <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full border border-slate-800 bg-slate-950 text-xs" style={{ color: TYPE_COLORS[p.type] }}>
                                          {TYPE_ICONS[p.type]}
                                        </span>
                                      )}
                                      <span className="font-semibold text-slate-200">{p.platform}</span>
                                    </div>
                                  </td>
                                  <td className="mono p-1.5" dir="ltr">
                                    {p.url ? (
                                      <a href={p.url} target="_blank" rel="noreferrer noopener" onClick={(e) => e.stopPropagation()} className="text-cyan-300 hover:underline">
                                        {p.handle.length > 36 ? `${p.handle.slice(0, 35)}…` : p.handle}
                                      </a>
                                    ) : (
                                      p.handle
                                    )}
                                  </td>
                                  <td className="p-1.5">{p.name || "—"}</td>
                                  <td className="mono p-1.5 text-center">{fmtNum(p.followers)}</td>
                                  <td className="mono p-1.5 text-center">{fmtNum(p.posts)}</td>
                                  <td className="p-1.5 text-center">{fmtTs(p.created, { time: false })}</td>
                                  <td className="p-1.5 text-[10px] text-emerald-300">{p.reasons?.length ? p.reasons.slice(0, 2).join(" + ") : "✓ هدف / ربط مباشر"}</td>
                                  <td className="p-1.5 text-center">
                                    <RelBadge r={p.relevance} />
                                  </td>
                                  <td className="p-1.5 text-center">
                                    <QuickTriggerButton compact onClick={(ev) => openQuickById(p.id, ev)} />
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </Card>

                  {summary.aliases && summary.aliases.length > 0 && <AliasesPanel rows={summary.aliases} />}
                  {summary.archive && summary.archive.length > 0 && <ArchivePanel rows={summary.archive} />}

                  {(summary.unverified?.length ?? 0) > 0 && (
                    <details className="rounded-xl border border-amber-800/40 bg-amber-950/10 p-3">
                      <summary className="cursor-pointer text-xs font-bold text-amber-300">
                        ⚠ بيانات غير مثبتة — ثقتها دون {verifiedThreshold}% ({summary.unverified.length}) — لا تُعدّ «بيانات مثبتة» حتى ترتفع ثقتها أو يُخفَّض الحد
                      </summary>
                      <div className="scroll-thin mt-2 max-h-80 overflow-auto">
                        <table className="w-full table-auto border-collapse text-[11px]">
                          <thead>
                            <tr className="border-b border-slate-800 text-slate-500">
                              <th className="p-1.5 text-right">النوع</th>
                              <th className="p-1.5 text-right">القيمة</th>
                              <th className="p-1.5">الثقة</th>
                              <th className="p-1.5 text-right">المصدر</th>
                              <th className="p-1.5 text-center">إجراءات</th>
                            </tr>
                          </thead>
                          <tbody>
                            {summary.unverified.map((u) => (
                              <tr
                                key={u.id}
                                onClick={() => setSelected([u.id])}
                                onContextMenu={(ev) => openQuickById(u.id, ev)}
                                className="cursor-pointer border-b border-slate-900 hover:bg-slate-900/60"
                              >
                                <td className="p-1.5">
                                  <span style={{ color: TYPE_COLORS[u.type] }}>{TYPE_ICONS[u.type]}</span> {TYPE_LABELS[u.type] ?? u.type}
                                </td>
                                <td className="mono max-w-[340px] truncate p-1.5" dir="ltr">{u.value}</td>
                                <td className="p-1.5 text-center"><RelBadge r={u.relevance} /></td>
                                <td className="mono p-1.5 text-slate-500">{u.source}</td>
                                <td className="p-1.5 text-center">
                                  <QuickTriggerButton compact onClick={(ev) => openQuickById(u.id, ev)} />
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </details>
                  )}

                  {unverifiedPlatforms.length > 0 && (
                    <details className="rounded-xl border border-amber-800/40 bg-amber-950/10 p-3">
                      <summary className="cursor-pointer text-xs font-bold text-amber-300">
                        ⚠ حسابات غير مثبتة — دون {verifiedThreshold}% ({unverifiedPlatforms.length}) — معزولة تلقائياً لمنع خلط تشابه الأسماء
                      </summary>
                      <p className="mt-1 text-[11px] text-slate-400">
                        هذه الحسابات موجودة فعلياً بنفس المعرّف، لكن لم يظهر بعد رابط متبادل أو تطابق بصري بالصورة أو البريد أو مفتاح SSH يثبت أنها لنفس الشخص.
                      </p>
                      <div className="mt-2 grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                        {unverifiedPlatforms.map((p) => (
                          <div
                            key={p.id}
                            onClick={() => setSelected([p.id])}
                            onContextMenu={(ev) => openQuickById(p.id, ev)}
                            className="cursor-pointer rounded-xl border border-slate-800 bg-slate-950/70 p-2.5 text-[11px] transition hover:border-amber-500/60"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <b>
                                <span style={{ color: TYPE_COLORS[p.type] }}>{TYPE_ICONS[p.type]}</span> {p.platform}
                              </b>
                              <div className="flex items-center gap-1">
                                <RelBadge r={p.relevance} />
                                <QuickTriggerButton compact onClick={(ev) => openQuickById(p.id, ev)} />
                              </div>
                            </div>
                            <div className="mono truncate text-cyan-300" dir="ltr">
                              {p.url ? (
                                <a href={p.url} target="_blank" rel="noreferrer noopener" onClick={(e) => e.stopPropagation()} className="hover:underline">
                                  {p.handle}
                                </a>
                              ) : (
                                p.handle
                              )}
                            </div>
                            {p.name && <div className="text-slate-400">الاسم: {p.name}</div>}
                            {p.collisionWarning && <div className="mt-0.5 text-[10px] text-amber-400/90">{p.collisionWarning}</div>}
                          </div>
                        ))}
                      </div>
                    </details>
                  )}

                  {summary.target.bios.length > 0 && (
                    <Card title="📝 السِّيَر المؤكّدة">
                      {summary.target.bios.map((b) => (
                        <div key={b.platform + b.handle} className="rounded-lg bg-slate-950/60 p-2 text-xs">
                          <b className="text-slate-300">{b.platform}</b> <span className="mono text-slate-500">@{b.handle}</span>
                          <div className="mt-1 text-slate-400">{b.bio}</div>
                        </div>
                      ))}
                    </Card>
                  )}
                  {summary.friends.length > 0 && (
                    <Card title={`👥 الأصدقاء والمتفاعلون (${summary.friends.length})`}>
                      <div className="flex flex-wrap gap-1.5">
                        {summary.friends.slice(0, 40).map((f) => (
                          <button
                            key={f.id}
                            onClick={(ev) => openQuickById(f.id, ev)}
                            onContextMenu={(ev) => openQuickById(f.id, ev)}
                            className="mono inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-[11px] transition hover:border-cyan-500"
                            dir="ltr"
                            title={`${f.relation} — اضغط للإجراءات السريعة`}
                          >
                            {TYPE_ICONS[f.type]} {f.value}
                            <RelBadge r={f.relevance} />
                            <span className="text-[10px] text-cyan-400">⚡</span>
                          </button>
                        ))}
                      </div>
                    </Card>
                  )}
                  <Card title="⚠ حدود وملاحظات منهجية">
                    <ul className="list-disc space-y-1 pr-4 text-xs text-slate-400">
                      {summary.limits.map((l) => (
                        <li key={l}>{l}</li>
                      ))}
                    </ul>
                  </Card>
                  <div className="flex gap-2">
                    <a href={`/api/investigations/${id}/summary?format=md`} className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs hover:border-cyan-400">
                      📝 تنزيل التقرير الجنائي (Markdown)
                    </a>
                  </div>
                </>
              )}
            </div>
          )}

          {/* ---------- الصلات والمتابعون ---------- */}
          {tab === "connections" &&
            (summary?.connections ? (
              <ConnectionsPanel data={summary.connections} onAction={connAction} />
            ) : (
              <div className="py-10 text-center text-sm text-slate-500">جارٍ تحميل شبكة الصلات…</div>
            ))}

          {/* ---------- الخريطة التفاعلية بالصور المصغّرة ---------- */}
          {tab === "graph" && (
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <button onClick={() => setSelected(graphEnts.map((e) => e.id))} className="rounded-xl border border-slate-700 bg-slate-900/80 px-2.5 py-1 hover:border-cyan-500">
                  ☑ تحديد الكل
                </button>
                <button onClick={() => setSelected([])} className="rounded-xl border border-slate-700 bg-slate-900/80 px-2.5 py-1 hover:border-cyan-500">
                  مسح التحديد
                </button>
                <div className="mr-auto flex flex-wrap gap-1.5 text-[10px] text-slate-400">
                  {Object.entries(typeCounts)
                    .slice(0, 10)
                    .map(([t, n]) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => {
                          setTypeF(t);
                          setTab("entities");
                        }}
                        className="rounded-lg border border-slate-800 bg-slate-900/70 px-2 py-0.5 hover:border-cyan-500/60"
                        title="اضغط لعرض هذا النوع في الكيانات"
                      >
                        <span style={{ color: TYPE_COLORS[t] }}>{TYPE_ICONS[t]}</span> {TYPE_LABELS[t]} <b className="mono text-slate-200">{n}</b>
                      </button>
                    ))}
                </div>
              </div>
              <Graph
                entities={graphEnts}
                edges={data.edges}
                selected={selected}
                onSelect={onSelect}
                mode={mode}
                height={680}
                verifiedThreshold={verifiedThreshold}
                focusRequest={focusReq}
                onQuickMenu={openQuick}
                actions={quickActions}
              />
            </div>
          )}

          {/* ---------- الكيانات (بطاقات بصرية بالصور المصغرة + جدول تفاعلي) ---------- */}
          {tab === "entities" && (
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <input
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  placeholder="🔎 بحث في القيمة، الاسم، السيرة، الموقع…"
                  className="w-56 rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5"
                />
                <select value={typeF} onChange={(e) => setTypeF(e.target.value)} className="rounded-xl border border-slate-700 bg-slate-950 px-2.5 py-1.5">
                  <option value="all">كل الأنواع</option>
                  {Object.keys(typeCounts).map((t) => (
                    <option key={t} value={t}>
                      {TYPE_LABELS[t]} ({typeCounts[t]})
                    </option>
                  ))}
                </select>
                <select value={statusF} onChange={(e) => setStatusF(e.target.value)} className="rounded-xl border border-slate-700 bg-slate-950 px-2.5 py-1.5">
                  <option value="all">كل الحالات</option>
                  {["pending", "running", "done", "leaf", "skipped", "error"].map((s) => (
                    <option key={s} value={s}>
                      {({ pending: "بانتظار المعالجة", running: "قيد التشغيل", done: "مكتمل", leaf: "حد العمق", skipped: "متخطّى", error: "خطأ" } as Record<string, string>)[s]}
                    </option>
                  ))}
                </select>
                <label className="flex items-center gap-1 rounded-xl border border-emerald-800/50 bg-emerald-500/5 px-2.5 py-1 text-emerald-300">
                  <input type="checkbox" checked={onlyConfirmed} onChange={(e) => setOnlyConfirmed(e.target.checked)} className="accent-emerald-400" /> ✓ المثبتة (≥ {verifiedThreshold}%)
                </label>
                <label className="flex items-center gap-1 text-slate-400">
                  صلة ≥{" "}
                  <input
                    type="number"
                    min={0}
                    max={100}
                    value={minRel}
                    onChange={(e) => setMinRel(Number(e.target.value))}
                    className="w-14 rounded-lg border border-slate-700 bg-slate-950 px-1.5 py-1"
                  />
                </label>
                <label className="flex items-center gap-1 text-slate-400">
                  <input type="checkbox" checked={showIgnored} onChange={(e) => setShowIgnored(e.target.checked)} className="accent-cyan-400" /> المُهمَلة
                </label>
                <div className="mr-auto flex items-center gap-2">
                  <span className="mono text-slate-400">
                    {filtered.length} / {entities.length}
                  </span>
                  <div className="flex overflow-hidden rounded-xl border border-slate-700 bg-slate-950">
                    <button
                      type="button"
                      onClick={() => setEntityView("cards")}
                      className={`px-2.5 py-1 font-semibold ${entityView === "cards" ? "bg-cyan-500/20 text-cyan-200" : "text-slate-400 hover:text-slate-200"}`}
                    >
                      ▦ بطاقات
                    </button>
                    <button
                      type="button"
                      onClick={() => setEntityView("table")}
                      className={`px-2.5 py-1 font-semibold ${entityView === "table" ? "bg-cyan-500/20 text-cyan-200" : "text-slate-400 hover:text-slate-200"}`}
                    >
                      ☰ جدول
                    </button>
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-slate-800 bg-slate-900/35 p-2.5 text-xs">
                <textarea
                  value={addText}
                  onChange={(e) => setAddText(e.target.value)}
                  rows={1}
                  dir="auto"
                  placeholder="➕ إضافة عناصر يدوياً (سطر لكل عنصر)"
                  className="mono min-w-[200px] flex-1 rounded-xl border border-slate-700 bg-slate-950 px-2.5 py-1.5"
                />
                <select value={addType} onChange={(e) => setAddType(e.target.value)} className="rounded-xl border border-slate-700 bg-slate-950 px-2.5 py-1.5">
                  <option value="auto">تلقائي</option>
                  {ENTITY_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {TYPE_LABELS[t]}
                    </option>
                  ))}
                </select>
                <button onClick={previewAdd} disabled={!addText.trim()} className="rounded-xl bg-cyan-400 px-3 py-1.5 font-black text-slate-950 disabled:opacity-40" title="معاينة الفرز والوحدات قبل الإضافة">
                  معاينة ثم إضافة
                </button>
              </div>

              {entityView === "cards" ? (
                !filtered.length ? (
                  <div className="rounded-2xl border border-dashed border-slate-800 p-10 text-center text-sm text-slate-500">لا عناصر مطابقة</div>
                ) : (
                  <div className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
                    {filtered.slice(0, 240).map((e) => {
                      const confirmed = isEntityConfirmed(e);
                      const th = thumbMap.get(e.id);
                      const isSel = selected.includes(e.id);
                      return (
                        <div
                          key={e.id}
                          onClick={() => toggleSel(e.id)}
                          onContextMenu={(ev) => openQuickMouse(e, ev)}
                          className={`nexus-card-interactive cursor-pointer rounded-2xl p-3 text-xs ${
                            isSel ? "border-cyan-400 bg-cyan-500/10 ring-1 ring-cyan-400/40" : ""
                          } ${e.ignored ? "opacity-45" : ""}`}
                        >
                          <div className="flex items-start gap-2.5">
                            {th ? (
                              // eslint-disable-next-line @next/next/no-img-element
                              <img
                                src={th}
                                alt=""
                                referrerPolicy="no-referrer"
                                loading="lazy"
                                onClick={(ev) => {
                                  ev.stopPropagation();
                                  setLightboxEnt(e);
                                }}
                                className="h-11 w-11 shrink-0 rounded-xl border border-cyan-500/35 bg-slate-950 object-cover transition hover:scale-105"
                              />
                            ) : (
                              <div
                                className="grid h-11 w-11 shrink-0 place-items-center rounded-xl border border-slate-800 bg-slate-950 text-base"
                                style={{ color: TYPE_COLORS[e.type] }}
                              >
                                {TYPE_ICONS[e.type]}
                              </div>
                            )}

                            <div className="min-w-0 flex-1">
                              <div className="flex items-center justify-between gap-1 text-[10px] text-slate-400">
                                <span>
                                  {TYPE_LABELS[e.type]} · عمق {e.depth}
                                </span>
                                <div className="flex items-center gap-1">
                                  <RelBadge r={rel(e)} />
                                  <QuickTriggerButton compact onClick={(ev) => openQuickMouse(e, ev)} />
                                </div>
                              </div>
                              <div className="mono mt-0.5 truncate font-bold text-slate-100" dir="ltr" title={e.value}>
                                <ValueLink type={e.type} value={e.value} />
                              </div>
                              {e.label && e.label !== e.value && <div className="truncate text-[11px] text-slate-400">{e.label}</div>}
                            </div>
                          </div>

                          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-1.5 border-t border-slate-800/80 pt-2 text-[10px]">
                            <div className="flex items-center gap-1.5">
                              {confirmed ? (
                                <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-semibold text-emerald-300">✓ مثبت</span>
                              ) : (
                                <span className="rounded bg-slate-800 px-1.5 py-0.5 text-slate-400">غير مثبت</span>
                              )}
                              <StatusBadge s={e.ignored ? "ignored" : e.status} size="sm" />
                            </div>
                            <div className="flex items-center gap-1" onClick={(ev) => ev.stopPropagation()}>
                              <button
                                type="button"
                                onClick={() => quickActions.onInspect(e)}
                                className="rounded-md border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-slate-200 hover:border-cyan-400"
                                title="الفحص العميق"
                              >
                                🔍
                              </button>
                              <button
                                type="button"
                                onClick={() => quickActions.onRunModules(e)}
                                className="rounded-md border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-emerald-300 hover:border-emerald-400"
                                title="تشغيل وحدات"
                              >
                                ⚙
                              </button>
                              <button
                                type="button"
                                onClick={() => quickActions.onFocusGraph(e)}
                                className="rounded-md border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-cyan-300 hover:border-cyan-400"
                                title="تتبع في الخريطة"
                              >
                                🗺
                              </button>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )
              ) : (
                <div className="scroll-thin overflow-x-auto rounded-2xl border border-slate-800">
                  <table className="w-full min-w-[820px] table-auto border-collapse text-[11px]">
                    <thead className="bg-slate-900/80 text-slate-400">
                      <tr>
                        <th className="w-8 p-1.5">
                          <input
                            type="checkbox"
                            className="accent-cyan-400"
                            checked={filtered.length > 0 && filtered.every((e) => selected.includes(e.id))}
                            onChange={(e) => setSelected(e.target.checked ? filtered.map((x) => x.id) : [])}
                          />
                        </th>
                        <th className="p-1.5 text-right">النوع</th>
                        <th className="p-1.5 text-right">القيمة</th>
                        <th className="p-1.5">التحقق</th>
                        <th className="p-1.5">الصلة</th>
                        <th className="p-1.5">عمق</th>
                        <th className="p-1.5">الحالة</th>
                        <th className="p-1.5 text-right">المصدر</th>
                        <th className="p-1.5 text-center">إجراءات</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filtered.slice(0, 500).map((e) => {
                        const confirmed = isEntityConfirmed(e);
                        const th = thumbMap.get(e.id);
                        return (
                          <tr
                            key={e.id}
                            onClick={() => toggleSel(e.id)}
                            onContextMenu={(ev) => openQuickMouse(e, ev)}
                            className={`cursor-pointer border-t border-slate-900 hover:bg-slate-900/60 ${selected.includes(e.id) ? "bg-cyan-500/10" : ""} ${e.ignored ? "opacity-40" : ""}`}
                          >
                            <td className="p-1.5 text-center">
                              <input type="checkbox" className="accent-cyan-400" readOnly checked={selected.includes(e.id)} />
                            </td>
                            <td className="whitespace-nowrap p-1.5">
                              <div className="flex items-center gap-1.5">
                                {th ? (
                                  // eslint-disable-next-line @next/next/no-img-element
                                  <img src={th} alt="" referrerPolicy="no-referrer" className="h-6 w-6 shrink-0 rounded-full object-cover" />
                                ) : (
                                  <span style={{ color: TYPE_COLORS[e.type] }}>{TYPE_ICONS[e.type]}</span>
                                )}
                                <span>{TYPE_LABELS[e.type]}</span>
                              </div>
                            </td>
                            <td className="mono max-w-[340px] truncate p-1.5" dir="ltr" title={e.value}>
                              {e.label && e.label.length < 40 ? <span className="mr-1 text-slate-500">{e.label} ·</span> : null}
                              <ValueLink type={e.type} value={e.value} />
                            </td>
                            <td className="p-1.5 text-center">
                              {confirmed ? (
                                <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-300 ring-1 ring-emerald-600/30">✓ مثبت</span>
                              ) : e.data?.suggested_by_platform ? (
                                <span className="text-[10px] text-amber-300" title={HELP.suggested}>💡 اقتراح منصة</span>
                              ) : e.data?.origin === "friend" ? (
                                <span className="text-[10px] text-violet-300">🔗 صلة شبكية</span>
                              ) : (
                                <span className="text-[10px] text-slate-500">غير مثبت</span>
                              )}
                            </td>
                            <td className="p-1.5 text-center">
                              <RelBadge r={rel(e)} />
                            </td>
                            <td className="mono p-1.5 text-center text-slate-500">{e.depth}</td>
                            <td className="p-1.5 text-center">
                              <StatusBadge s={e.ignored ? "ignored" : e.status} size="sm" />
                            </td>
                            <td className="mono p-1.5 text-slate-500" dir="ltr">
                              {e.sourceModule}
                            </td>
                            <td className="p-1.5 text-center">
                              <QuickTriggerButton compact onClick={(ev) => openQuickMouse(e, ev)} />
                            </td>
                          </tr>
                        );
                      })}
                      {!filtered.length && (
                        <tr>
                          <td colSpan={9} className="p-6 text-center text-slate-600">
                            لا عناصر مطابقة
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* ---------- نتائج الوحدات ---------- */}
          {tab === "results" && (
            <div className="grid gap-3 lg:grid-cols-[360px_minmax(0,1fr)]">
              <div className="space-y-2">
                <select value={modF} onChange={(e) => setModF(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2 py-1.5 text-xs">
                  <option value="all">كل الوحدات ({data.results.length})</option>
                  {modulesUsed.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
                <div className="scroll-thin max-h-[70vh] space-y-1 overflow-auto">
                  {resultsFiltered.map((r) => {
                    const e = byId.get(r.entityId);
                    return (
                      <button
                        key={r.id}
                        onClick={() => openResult(r.entityId, r.module, r.id)}
                        className={`block w-full rounded-lg border p-2 text-right text-[11px] transition hover:border-cyan-600 ${
                          openRes?.id === r.id ? "border-cyan-500 bg-cyan-500/10" : "border-slate-800 bg-slate-900/40"
                        }`}
                      >
                        <div className="flex items-center gap-2">
                          <span className={r.ok ? "text-emerald-400" : "text-rose-400"}>{r.ok ? "✓" : "✗"}</span>
                          <b className="mono text-slate-200">{r.module}</b>
                          <span className="mr-auto text-[10px] text-slate-600">{r.durationMs}ms</span>
                        </div>
                        <div className="mono mt-0.5 truncate text-slate-500" dir="ltr">
                          {e ? `${TYPE_ICONS[e.type]} ${e.value}` : `#${r.entityId}`}
                        </div>
                        {r.error && <div className="mt-0.5 truncate text-rose-400/80">{r.error}</div>}
                      </button>
                    );
                  })}
                  {!resultsFiltered.length && <div className="p-6 text-center text-xs text-slate-600">لا نتائج بعد</div>}
                </div>
              </div>
              <div className="min-w-0">
                {openRes ? (
                  <ResultView r={openRes} />
                ) : (
                  <div className="grid h-60 place-items-center rounded-xl border border-dashed border-slate-800 text-sm text-slate-600">اختر نتيجة لعرض تفاصيلها</div>
                )}
              </div>
            </div>
          )}

          {/* ---------- معرض واستوديو الوسائط الجنائي ---------- */}
          {tab === "media" && (
            <div className="space-y-3">
              {images.length > 0 && (
                <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-slate-800 bg-slate-900/45 p-2.5 text-xs">
                  <div className="flex flex-wrap items-center gap-1">
                    {(
                      [
                        ["all", `الكل (${images.length})`],
                        ["avatar", "👤 صور الحسابات"],
                        ["post", "📝 صور المنشورات"],
                        ["faces", "🧑 وجوه وبصمات"],
                      ] as const
                    ).map(([mf, lbl]) => (
                      <button
                        key={mf}
                        type="button"
                        onClick={() => setMediaFilter(mf)}
                        className={`rounded-xl border px-2.5 py-1 font-semibold transition ${
                          mediaFilter === mf
                            ? "border-cyan-400/60 bg-cyan-500/20 text-cyan-200"
                            : "border-slate-800 bg-slate-950 text-slate-400 hover:text-slate-200"
                        }`}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>

                  <div className="mr-auto flex items-center gap-2">
                    <div className="flex overflow-hidden rounded-xl border border-slate-700 bg-slate-950 text-[11px]">
                      {(
                        [
                          ["lg", "كبير"],
                          ["md", "متوسط"],
                          ["sm", "مدمج"],
                        ] as const
                      ).map(([sz, lbl]) => (
                        <button
                          key={sz}
                          type="button"
                          onClick={() => setMediaSize(sz)}
                          className={`px-2 py-1 ${mediaSize === sz ? "bg-cyan-500/20 text-cyan-200" : "text-slate-400"}`}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                    <a href={`/api/investigations/${id}/export?format=media`} className="rounded-xl border border-slate-700 bg-slate-950 px-2.5 py-1 text-cyan-300 hover:border-cyan-400">
                      📦 تحميل ZIP
                    </a>
                  </div>
                </div>
              )}
              {!filteredImages.length ? (
                <div className="rounded-2xl border border-dashed border-slate-800 p-10 text-center text-sm text-slate-500">
                  {images.length ? "لا وسائط تطابق هذا الفلتر." : "لا وسائط بعد — فعّل «وسائط» في نطاق الجمع."}
                </div>
              ) : (
                <div
                  className={`grid gap-2.5 ${
                    mediaSize === "lg"
                      ? "grid-cols-1 sm:grid-cols-2 md:grid-cols-3"
                      : mediaSize === "sm"
                        ? "grid-cols-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-7"
                        : "grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5"
                  }`}
                >
                  {filteredImages.map((e) => (
                    <div
                      key={e.id}
                      onContextMenu={(ev) => openQuickMouse(e, ev)}
                      className={`nexus-card-interactive group relative overflow-hidden rounded-2xl ${
                        selected.includes(e.id) ? "border-cyan-400 ring-1 ring-cyan-400/50" : ""
                      }`}
                    >
                      <div
                        onClick={() => setLightboxEnt(e)}
                        className="relative aspect-square cursor-pointer overflow-hidden bg-slate-950"
                        title="اضغط لفتح الصورة في استوديو الوسائط التفاعلي"
                      >
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={e.value}
                          alt={e.label ?? "image"}
                          loading="lazy"
                          referrerPolicy="no-referrer"
                          className="h-full w-full object-cover transition duration-300 group-hover:scale-105"
                          onError={(ev) => {
                            (ev.currentTarget as HTMLImageElement).style.opacity = "0.15";
                          }}
                        />
                        <div className="absolute left-1.5 top-1.5" onClick={(ev) => ev.stopPropagation()}>
                          <QuickTriggerButton compact onClick={(ev) => openQuickMouse(e, ev)} />
                        </div>
                        {e.data?.kind === "avatar" && (
                          <span className="absolute right-1.5 top-1.5 rounded-md bg-slate-950/85 px-1.5 py-0.5 text-[9px] font-bold text-emerald-300 ring-1 ring-emerald-500/40">
                            👤 صورة حساب
                          </span>
                        )}
                      </div>
                      <div className="space-y-1.5 p-2 text-[10px]">
                        <div className="flex items-center justify-between gap-1">
                          <span className="truncate font-semibold text-slate-300">{e.label ?? "صورة"}</span>
                          <RelBadge r={rel(e)} />
                        </div>
                        <div className="flex flex-wrap gap-1">
                          <button onClick={() => setFaceModalUrl(e.value)} className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-1.5 py-0.5 font-bold text-emerald-200 hover:border-emerald-400">
                            🧑 128D
                          </button>
                          <button onClick={() => analyzeImage(e)} className="rounded-md border border-slate-700 px-1.5 py-0.5 hover:border-violet-500">
                            🔬 EXIF
                          </button>
                          <button onClick={() => findSimilarImages(e.value)} className="rounded-md border border-slate-700 px-1.5 py-0.5 hover:border-emerald-500">
                            🔎 مطابقات
                          </button>
                          <button onClick={() => showProvenance(e.value)} className="rounded-md border border-slate-700 px-1.5 py-0.5 hover:border-amber-500">
                            🧭 مصدر
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* ---------- السجل (P-05/P-23) ---------- */}
          {tab === "logs" && <LogsPanel invId={id} liveLogs={data.logs} total={data.logsTotal ?? data.logs.length} retention={retention} entities={entities} />}

          {/* ---------- أداء الوحدات والأخطاء (P-11/P-06) ---------- */}
          {tab === "health" && (
            <HealthPanel
              modules={data.modules ?? []}
              results={data.results}
              entities={byId}
              onRetry={(k) => retry(k)}
              onRerunModule={(m, ids) => post(`/api/investigations/${id}/entities`, { action: "run", ids, modules: [m] }).then((d) => { say(`↻ ${m}: ${d.ran} تشغيل · ${d.found} جديد`); void load(); }).catch((e) => say(e.message))}
            />
          )}

          {/* ---------- الخط الزمني (P-26) ---------- */}
          {tab === "timeline" && <TimelinePanel events={inv.timeline ?? []} />}

          {/* ---------- الإعدادات المُستخدمة (P-09) ---------- */}
          {tab === "settings" && <ConfigSnapshotPanel inv={inv} />}
        </div>

        {/* ---------- اللوحة التفاعلية للخريطة في وضع الشاشة المقسومة ---------- */}
        {splitGraph && tab !== "graph" && (
          <div className="min-w-0 lg:sticky lg:top-[155px] lg:h-fit">
            <Graph
              entities={graphEnts}
              edges={data.edges}
              selected={selected}
              onSelect={onSelect}
              mode={mode}
              height={660}
              verifiedThreshold={verifiedThreshold}
              focusRequest={focusReq}
              onQuickMenu={openQuick}
              actions={quickActions}
            />
          </div>
        )}

        {/* ---------- لوحة تفاصيل الكيان الجانبية ---------- */}
        {one && tab !== "results" && (
          <aside className="nx-slide nexus-glass scroll-thin h-fit max-h-[calc(100vh-155px)] space-y-2.5 overflow-auto rounded-2xl p-3 text-xs lg:sticky lg:top-[155px]">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[10px] text-slate-400">
                  <span style={{ color: TYPE_COLORS[one.type] }}>{TYPE_ICONS[one.type]}</span> {TYPE_LABELS[one.type]} · عمق {one.depth} · {one.sourceModule}
                </div>
                <div className="mono mt-1 break-all text-sm font-bold" dir="ltr">
                  <ValueLink type={one.type} value={one.value} />
                </div>
                {one.label && <div className="text-slate-400">{one.label}</div>}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <QuickTriggerButton compact onClick={(ev) => openQuickMouse(one, ev)} />
                <button
                  type="button"
                  onClick={() => setInspectModalEnt(one)}
                  title="فتح في نافذة فحص موسّعة"
                  className="rounded-lg border border-slate-700 px-1.5 py-0.5 text-slate-300 hover:border-cyan-400"
                >
                  ⛶
                </button>
                <button onClick={() => setSelected([])} className="rounded-lg border border-slate-700 px-1.5 py-0.5 text-slate-400 hover:border-rose-400">
                  ✕
                </button>
              </div>
            </div>
            {one.type === "image" && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={one.value} alt="" referrerPolicy="no-referrer" className="max-h-56 w-full rounded-lg bg-slate-950 object-contain" />
            )}
            {typeof one.data.avatar === "string" && one.type !== "image" && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={one.data.avatar} alt="" referrerPolicy="no-referrer" className="h-20 w-20 rounded-xl object-cover" />
            )}
            {/* بطاقة الملف المنظّمة: إحصاءات/تواريخ/إشارات/رؤى مرتّبة */}
            <ProfileCard data={one.data} />
            <div className="flex flex-wrap items-center gap-1.5">
              <StatusBadge s={one.ignored ? "ignored" : one.status} />
              <RelBadge r={rel(one)} />
              <span className={`rounded px-1.5 py-0.5 text-[10px] ring-1 ${relBand(rel(one)).c}`}>{relBand(rel(one)).t}</span>
              {isEntityConfirmed(one) ? (
                <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-300 ring-1 ring-emerald-500/30">✓ بيانات مثبتة (≥ {verifiedThreshold}%)</span>
              ) : (
                <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-300 ring-1 ring-amber-500/30">⚠ غير مثبت (دون {verifiedThreshold}%)</span>
              )}
              <CopyButton text={one.value} />
            </div>
            {ACCOUNT_TYPES.has(one.type) && (
              <AccountConnections
                invId={id}
                entity={one}
                refreshKey={resCount}
                onAction={connAction}
                onOpen={() => setConnModal({ id: one.id, title: `${String(one.data.platform ?? TYPE_LABELS[one.type] ?? one.type)} · ${one.value}` })}
              />
            )}
            {Array.isArray(one.data.corroboration_reasons) && (one.data.corroboration_reasons as string[]).length > 0 && (
              <div className="rounded-lg border border-emerald-800/40 bg-emerald-950/30 p-2 text-[11px] text-emerald-300">
                ✓ قرائن التأكيد: {(one.data.corroboration_reasons as string[]).join(" · ")}
              </div>
            )}
            {typeof one.data.collision_warning === "string" && (
              <div className="rounded-lg border border-amber-800/40 bg-amber-950/30 p-2 text-[11px] text-amber-300">⚠ {one.data.collision_warning}</div>
            )}
            <EvidenceBox data={one.data} />
            {typeof one.data.relevance_reason === "string" && (
              <div className="rounded-lg bg-slate-950/60 p-2 text-[11px] text-slate-400">📌 {one.data.relevance_reason}</div>
            )}
            {Boolean(one.data.suggested_by_platform) && <div className="rounded-lg border border-amber-800/40 bg-amber-950/30 p-2 text-[11px] text-amber-300">💡 {HELP.suggested}</div>}
            {Boolean(one.data.orphan) && (() => {
              const o = one.data.orphan as { at?: string; by?: string; cause?: string };
              return <div className="rounded-lg border border-amber-800/40 bg-amber-950/30 p-2 text-[11px] text-amber-300">🧩 عقدة يتيمة — {o.cause} · بواسطة {o.by} · {fmtTs(o.at, { seconds: false })} · أنشأتها {one.sourceModule} في {fmtTs(one.createdAt, { seconds: false })}</div>;
            })()}
            {/* P-07: تصحيح النوع وإعادة الفرز */}
            <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
              النوع:
              <select
                value={one.type}
                onChange={async (e) => { const t = e.target.value; if (t !== one.type && (await askConfirm(`تصحيح النوع ${TYPE_LABELS[one.type]} → ${TYPE_LABELS[t]} وإعادة العنصر إلى الطابور؟`))) entAct("retype", [one.id], { type: t }); }}
                className="rounded border border-slate-700 bg-slate-950 px-1 py-0.5"
              >
                {ENTITY_TYPES.map((t) => (
                  <option key={t} value={t}>{TYPE_ICONS[t]} {TYPE_LABELS[t]}</option>
                ))}
              </select>
              <Help text="خطأ تصنيف واحد يُفسد التوسع لأن الوحدات تُختار حسب النوع — صحّحه هنا ليُعاد فرزه." />
              {Boolean(one.data.retyped) && <span className="text-violet-300">✎ صُحّح يدوياً</span>}
            </div>
            {/* P-18: كل الحقول بما فيها المتداخلة، مع عدّ حقيقي للقيم */}
            <DataTree data={one.data} hidden={HIDDEN_KEYS} />
            <div className="flex flex-wrap gap-1.5">
              <button onClick={() => setShowRun(true)} className="rounded bg-cyan-500/20 px-2 py-1 text-cyan-300 hover:bg-cyan-500/30">
                ⚙ تشغيل مهمة
              </button>
              {(one.type === "image" || typeof one.data.avatar === "string") && (
                <button
                  onClick={() => setFaceModalUrl(one.type === "image" ? one.value : String(one.data.avatar))}
                  className="rounded border border-emerald-500/50 bg-emerald-500/15 px-2 py-1 font-bold text-emerald-300 hover:bg-emerald-500/25"
                >
                  🧑 بصمة الوجه 128D
                </button>
              )}
              {one.type === "image" && (
                <>
                  <button onClick={() => findSimilarImages(one.value)} className="rounded border border-slate-700 px-2 py-1 hover:border-emerald-500">
                    🔍 مطابقات بصرية
                  </button>
                  <button onClick={() => showProvenance(one.value)} className="rounded border border-slate-700 px-2 py-1 hover:border-amber-500">
                    من أين؟
                  </button>
                </>
              )}
              <button onClick={() => entAct("ignore", [one.id], { ignored: !one.ignored })} className="rounded border border-slate-700 px-2 py-1 hover:border-amber-500">
                {one.ignored ? "↩ استعادة" : "🚫 إهمال"}
              </button>
              <button onClick={() => retry("transient", [one.id])} className="rounded border border-slate-700 px-2 py-1 hover:border-cyan-500" title="إعادة أخطائه المؤقتة">
                ↻ إعادة المؤقتات
              </button>
              {one.depth > 0 && (
                <button onClick={() => setDelBranch([one.id])} className="rounded border border-rose-800/60 px-2 py-1 text-rose-300 hover:border-rose-500" title="يحذف هذا الكيان وكل ما نتج عنه: فروعه وروابطه ونتائج وحداته — ولا يُعاد اكتشافه">
                  🗑 حذف مع كل ما نتج عنه
                </button>
              )}
            </div>
            <div>
              <div className="mb-1 font-bold text-slate-300">🧩 نتائج الوحدات ({entRes?.length ?? "…"})</div>
              <div className="space-y-1">
                {entRes?.map((r) => (
                  <details key={r.id} className="rounded-lg border border-slate-800 bg-slate-950/50">
                    <summary className="flex cursor-pointer items-center gap-2 p-1.5">
                      <span className={r.ok ? "text-emerald-400" : "text-rose-400"}>{r.ok ? "✓" : "✗"}</span>
                      <b className="mono">{r.module}</b>
                      <span className="mr-auto text-[10px] text-slate-600">{r.durationMs}ms</span>
                    </summary>
                    <div className="p-1.5">
                      {r.error && <div className="mb-1 text-rose-400">{r.error}</div>}
                      <ResultView r={r} compact />
                    </div>
                  </details>
                ))}
              </div>
            </div>
            {byIdEdges(data, one.id).length > 0 && (
              <div>
                <div className="mb-1 font-bold text-slate-300">🔗 الروابط</div>
                <div className="space-y-0.5">
                  {byIdEdges(data, one.id)
                    .slice(0, 25)
                    .map((x) => {
                      const o = byId.get(x.other);
                      return o ? (
                        <button key={x.id} onClick={() => setSelected([o.id])} className="flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-right hover:bg-slate-800">
                          <span>{x.out ? "←" : "→"}</span>
                          <span style={{ color: TYPE_COLORS[o.type] }}>{TYPE_ICONS[o.type]}</span>
                          <span className="mono min-w-0 flex-1 truncate" dir="ltr">
                            {o.value}
                          </span>
                          <span className="text-[10px] text-slate-600">{x.relation}</span>
                        </button>
                      ) : null;
                    })}
                </div>
              </div>
            )}
          </aside>
        )}
      </div>

      {selected.length > 1 && (
        <div className="nx-pop nexus-hud fixed bottom-4 left-1/2 z-40 flex -translate-x-1/2 flex-wrap items-center gap-2 rounded-2xl border border-cyan-400/50 px-4 py-2.5 text-xs shadow-2xl">
          <b className="text-cyan-300">☑ {selected.length} عنصر محدّد</b>
          <button onClick={() => setShowRun(true)} className="rounded-xl bg-cyan-400 px-3 py-1 font-black text-slate-950 hover:brightness-110">
            ⚙ تشغيل وحدات
          </button>
          <button onClick={() => entAct("ignore", selected, { ignored: true }).then(() => setSelected([]))} className="rounded-xl border border-slate-700 bg-slate-900 px-2.5 py-1 hover:border-amber-400">
            🚫 إهمال
          </button>
          <button onClick={() => retry("transient", selected)} className="rounded-xl border border-slate-700 bg-slate-900 px-2.5 py-1 hover:border-cyan-400">
            ↻ إعادة المؤقتات
          </button>
          <button onClick={() => setDelBranch(selected)} className="rounded-xl border border-rose-800/60 bg-rose-950/30 px-2.5 py-1 text-rose-300 hover:border-rose-500">
            🗑 حذف الفروع
          </button>
          <button onClick={() => setSelected([])} className="rounded-lg px-2 py-1 text-slate-400 hover:text-slate-100">
            ✕ إلغاء
          </button>
        </div>
      )}

      {/* النوافذ السريعة الفورية (Quick-Action Popover) + استوديو الوسائط الجنائي + نافذة الفحص العميق المنبثقة */}
      <EntityQuickPopover
        state={quickMenu}
        onClose={() => setQuickMenu(null)}
        actions={quickActions}
        verifiedThreshold={verifiedThreshold}
      />

      <MediaLightboxModal
        items={images}
        activeEntity={lightboxEnt}
        thumbMap={thumbMap}
        onSelectEntity={(e) => setLightboxEnt(e)}
        onClose={() => setLightboxEnt(null)}
        actions={quickActions}
      />

      {inspectModalEnt && (
        <Modal wide onClose={() => setInspectModalEnt(null)}>
          <div className="space-y-3 text-xs">
            <div className="flex items-start justify-between gap-3 border-b border-slate-800 pb-3">
              <div className="flex min-w-0 items-center gap-3">
                {thumbMap.get(inspectModalEnt.id) ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={thumbMap.get(inspectModalEnt.id)}
                    alt=""
                    referrerPolicy="no-referrer"
                    onClick={() => {
                      const target = inspectModalEnt;
                      setInspectModalEnt(null);
                      setLightboxEnt(target);
                    }}
                    className="h-16 w-16 shrink-0 cursor-pointer rounded-2xl border border-cyan-400/40 bg-slate-950 object-cover"
                  />
                ) : (
                  <div
                    className="grid h-16 w-16 shrink-0 place-items-center rounded-2xl border border-slate-700 bg-slate-950 text-2xl"
                    style={{ color: TYPE_COLORS[inspectModalEnt.type] }}
                  >
                    {TYPE_ICONS[inspectModalEnt.type]}
                  </div>
                )}
                <div className="min-w-0">
                  <div className="text-[11px] text-slate-400">
                    {TYPE_LABELS[inspectModalEnt.type] ?? inspectModalEnt.type} · عمق {inspectModalEnt.depth} · المصدر: <span className="mono text-cyan-300">{inspectModalEnt.sourceModule}</span>
                  </div>
                  <div className="mono mt-0.5 break-all text-base font-black text-slate-100" dir="ltr">
                    <ValueLink type={inspectModalEnt.type} value={inspectModalEnt.value} />
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5">
                    <StatusBadge s={inspectModalEnt.ignored ? "ignored" : inspectModalEnt.status} />
                    <RelBadge r={rel(inspectModalEnt)} />
                    <CopyButton text={inspectModalEnt.value} />
                  </div>
                </div>
              </div>
              <button onClick={() => setInspectModalEnt(null)} className="rounded-xl border border-slate-700 px-2.5 py-1 text-slate-400 hover:border-rose-400 hover:text-rose-200">
                ✕ إغلاق
              </button>
            </div>

            {/* شريط إجراءات فورية أعلى النافذة */}
            <div className="flex flex-wrap gap-1.5">
              {inspectModalEnt.id > 0 && (
                <button
                  onClick={() => {
                    setSelected([inspectModalEnt.id]);
                    setInspectModalEnt(null);
                    setShowRun(true);
                  }}
                  className="rounded-xl bg-cyan-400 px-3 py-1.5 font-black text-slate-950 hover:brightness-110"
                >
                  ⚙ تشغيل مهام استخباراتية
                </button>
              )}
              {inspectModalEnt.id > 0 && (
                <button
                  onClick={() => {
                    const target = inspectModalEnt;
                    setInspectModalEnt(null);
                    quickActions.onFocusGraph(target);
                  }}
                  className="rounded-xl border border-cyan-500/40 bg-cyan-500/12 px-3 py-1.5 font-bold text-cyan-200 hover:border-cyan-400"
                >
                  🗺 تتبّع في الخريطة
                </button>
              )}
              {(inspectModalEnt.type === "image" || thumbMap.has(inspectModalEnt.id)) && (
                <button
                  onClick={() => {
                    const u = inspectModalEnt.type === "image" ? inspectModalEnt.value : thumbMap.get(inspectModalEnt.id)!;
                    setInspectModalEnt(null);
                    setFaceModalUrl(u);
                  }}
                  className="rounded-xl border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 font-bold text-emerald-200 hover:border-emerald-400"
                >
                  🧑 بصمة الوجه 128D
                </button>
              )}
              <button
                onClick={() => {
                  const v = inspectModalEnt.value;
                  setInspectModalEnt(null);
                  quickActions.onNewInvestigation(v);
                }}
                className="rounded-xl border border-violet-500/40 bg-violet-500/15 px-3 py-1.5 font-bold text-violet-200 hover:border-violet-400"
              >
                🚀 تحقيق مستقل جديد ↗
              </button>
            </div>

            <ProfileCard data={inspectModalEnt.data} />
            <EvidenceBox data={inspectModalEnt.data} />
            <DataTree data={inspectModalEnt.data} hidden={HIDDEN_KEYS} />

            {inspectModalEnt.id > 0 && (
              <div>
                <div className="mb-1.5 font-bold text-slate-200">🧩 نتائج الوحدات ({entRes?.length ?? "…"})</div>
                <div className="space-y-1.5">
                  {entRes?.map((r) => (
                    <details key={r.id} className="rounded-xl border border-slate-800 bg-slate-950/60">
                      <summary className="flex cursor-pointer items-center gap-2 p-2">
                        <span className={r.ok ? "text-emerald-400" : "text-rose-400"}>{r.ok ? "✓" : "✗"}</span>
                        <b className="mono">{r.module}</b>
                        <span className="mr-auto text-[10px] text-slate-500">{r.durationMs}ms</span>
                      </summary>
                      <div className="p-2">
                        {r.error && <div className="mb-1 text-rose-400">{r.error}</div>}
                        <ResultView r={r} compact />
                      </div>
                    </details>
                  ))}
                </div>
              </div>
            )}
          </div>
        </Modal>
      )}

      {pirOpen && <PirModal invId={id} onClose={() => setPirOpen(false)} onSaved={(m) => { say(m); void load(); }} />}
      {addPrev && <AddPreview rows={addPrev.rows} groups={addPrev.groups} onConfirm={addEntities} onCancel={() => setAddPrev(null)} onRetype={retypePreview} />}
      {delOpen && (
        <ConfirmTyped
          title={`حذف التحقيق #${id} نهائياً`}
          body="سيُحذف التحقيق وكل كياناته ونتائجه وسجله. لمن لا يملك صلاحية القرار يُرسَل الطلب إلى طابور الموافقات."
          phrase={inv.seed}
          confirmLabel="🗑 حذف"
          onConfirm={del}
          onClose={() => setDelOpen(false)}
        />
      )}
      {delBranch && (
        <CascadeDeleteModal
          invId={id}
          ids={delBranch}
          labelOf={(x) => byId.get(x)?.value ?? `#${x}`}
          onConfirm={async (opts) => {
            const d = await entAct("delete", delBranch, opts);
            if (d && !d._pending) say(`🗑 حُذف ${d.deleted} كيان و${d.results ?? 0} نتيجة${d.keptShared ? ` — أُبقي ${d.keptShared} مشترك` : ""}${d.orphans ? ` — ${d.orphans} عقدة يتيمة مُعلَّمة` : ""}`);
            setDelBranch(null);
            setSelected([]);
          }}
          onClose={() => setDelBranch(null)}
        />
      )}
      {reportOpen && <ReportBuilder invId={Number(id)} counts={catCounts} onClose={() => setReportOpen(false)} />}
      {connModal && (
        <Modal wide xl onClose={() => setConnModal(null)}>
          <div className="mb-2 flex items-center justify-between gap-2">
            <b className="text-sm text-cyan-300">👥 المتابِعون والمتابَعون — <span className="mono" dir="ltr">{connModal.title}</span></b>
            <button onClick={() => setConnModal(null)} className="rounded border border-slate-700 px-2 py-0.5 text-xs hover:border-rose-400">✕</button>
          </div>
          <AccountConnectionsTable invId={id} entityId={connModal.id} refreshKey={resCount} onAction={connAction} />
        </Modal>
      )}
      {showRun && selEntities.length > 0 && (
        <RunModal
          invId={id}
          entities={selEntities}
          onDone={(m) => {
            say(m);
            void load();
          }}
          onClose={() => setShowRun(false)}
        />
      )}
      {faceModalUrl && <FaceModal imageUrl={faceModalUrl} investigationId={id} onClose={() => setFaceModalUrl(null)} />}

      {prov && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/70 p-4" onClick={() => setProv(null)}>
          <div className="scroll-thin max-h-[85vh] w-full max-w-xl overflow-auto rounded-2xl border border-slate-700 bg-slate-950 p-4 text-xs" onClick={(e) => e.stopPropagation()}>
            <div className="mb-2 flex items-center justify-between">
              <b className="text-amber-300">🧭 مصدر العنصر وسلسلة الدليل</b>
              <button onClick={() => setProv(null)} className="rounded border border-slate-700 px-2 hover:border-rose-400">
                ✕
              </button>
            </div>
            <div className="mono mb-2 break-all text-slate-500" dir="ltr">
              {prov.url}
            </div>
            {!prov.matches?.length && <div className="text-slate-500">لا مطابقات في التحقيق.</div>}
            {prov.matches?.map((m) => (
              <div key={m.entity.id} className="mb-2 rounded-lg border border-slate-800 p-2">
                <div>
                  الوحدة المنتجة: <b className="mono text-cyan-300">{m.entity.sourceModule}</b>
                </div>
                {typeof m.entity.data.source === "string" && (
                  <div>
                    الصفحة المصدر:{" "}
                    <a className="mono break-all text-cyan-300 hover:underline" dir="ltr" href={m.entity.data.source} target="_blank" rel="noreferrer noopener">
                      {m.entity.data.source}
                    </a>
                  </div>
                )}
                {m.parents.map((p) => (
                  <div key={p.id} className="text-slate-400">
                    ← من <span style={{ color: TYPE_COLORS[p.type] }}>{TYPE_ICONS[p.type]}</span>{" "}
                    <span className="mono" dir="ltr">
                      {p.value}
                    </span>{" "}
                    ({p.relation} · {p.module})
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}

      {simModal && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/70 p-4" onClick={() => setSimModal(null)}>
          <div className="scroll-thin max-h-[85vh] w-full max-w-3xl overflow-auto rounded-2xl border border-slate-700 bg-slate-950 p-4 text-xs" onClick={(e) => e.stopPropagation()}>
            <div className="mb-2 flex items-center justify-between">
              <b className="text-emerald-300">أين ظهرت هذه الصورة</b>
              <button onClick={() => setSimModal(null)} className="rounded border border-slate-700 px-2 hover:border-rose-400">
                ✕
              </button>
            </div>
            {simModal.loading ? (
              <div role="status" className="mb-3 text-slate-400">يُبحث عن الصورة نفسها على الويب وتُقارن النتائج بها. قد يستغرق ذلك نحو نصف دقيقة.</div>
            ) : simModal.web ? (
              <div className="mb-3"><ReverseImageView d={simModal.web} /></div>
            ) : (
              <div className="mb-3 text-amber-300">تعذّر البحث على الويب: {simModal.web_error ?? "لم يستجب محرك الصور"}. جرّب الروابط أدناه.</div>
            )}
            <div className="mb-2 font-bold text-slate-300">المطابقات داخل التحقيق ({simModal.matches.length}):</div>
            {simModal.loading ? null : !simModal.matches.length ? (
              <div className="mb-3 text-slate-500">لم يُعثر على صور أخرى بنفس البصمة البصرية داخل هذا التحقيق.</div>
            ) : (
              <div className="mb-3 space-y-1.5">
                {simModal.matches.map((m) => (
                  <div key={m.entityId} className="flex items-center gap-2 rounded-lg border border-emerald-800/40 bg-emerald-950/20 p-2">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={m.url} alt="" referrerPolicy="no-referrer" className="h-10 w-10 rounded object-cover" />
                    <div className="min-w-0 flex-1">
                      <div className="text-emerald-300">{m.reason}</div>
                      <a href={m.url} target="_blank" rel="noreferrer noopener" className="mono block truncate text-[10px] text-cyan-300 hover:underline" dir="ltr">
                        {m.url}
                      </a>
                    </div>
                  </div>
                ))}
              </div>
            )}
            <div className="mb-1 font-bold text-slate-300">محركات البحث العكسي الخارجية:</div>
            <div className="grid grid-cols-2 gap-1.5">
              {Object.entries(simModal.reverse_search).map(([k, v]) => (
                <a key={k} href={v} target="_blank" rel="noreferrer noopener" className="rounded border border-slate-800 px-2.5 py-1.5 text-cyan-300 hover:border-cyan-500">
                  🔎 {k}
                </a>
              ))}
            </div>
          </div>
        </div>
      )}
    </main>
  );
}

/** حالة الحصاد التدريجي داخلية (قوائم الانتظار والكائنات الخام) — لا تُعرض في JSON */
function stripState(data: unknown): unknown {
  if (!data || typeof data !== "object" || Array.isArray(data) || !("harvest_state" in (data as Record<string, unknown>))) return data;
  const { harvest_state: _hs, ...rest } = data as Record<string, unknown>;
  void _hs;
  return rest;
}

function byIdEdges(d: InvestigationDetail, id: number) {
  return d.edges
    .filter((e) => e.source === id || e.target === id)
    .map((e) => ({ id: e.id, other: e.source === id ? e.target : e.source, out: e.source === id, relation: e.relation }));
}

/* ----------------------------- عرض نتيجة وحدة ----------------------------- */

function ResultView({ r, compact = false }: { r: ResultDTO; compact?: boolean }) {
  const d = r.data as Record<string, unknown> | null;
  if (!d || typeof d !== "object") return <JsonBlock data={r.data} max={300} />;
  const shodan = d.shodan_internetdb as { open_ports?: number[]; vulns_cve?: string[]; cpes?: string[]; tags?: string[] } | undefined;
  const entityTerm = (Array.isArray(d.queries) ? String(d.queries[0] ?? "").match(/"([^"]+)"/)?.[1] : "") ?? "";

  return (
    <div className="min-w-0 max-w-full space-y-2 overflow-hidden">
      {!compact && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <b className="mono text-cyan-300">{r.module}</b>
          <span className={r.ok ? "text-emerald-400" : "text-rose-400"}>{r.ok ? "نجحت" : "فشلت"}</span>
          {r.engine && <span className="mono rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">{r.engine}</span>}
          <span className="text-[10px] text-slate-600">
            {r.durationMs}ms · {fmtTs(r.createdAt)}
          </span>
          {r.error && <span className="text-rose-400">{r.error}</span>}
        </div>
      )}

      {r.module === "username_enum" && Array.isArray(d.hits) && (
        <div>
          <div className="mb-1.5 flex flex-wrap gap-2 text-[11px] text-slate-400">
            <span>
              فُحصت {String(d.platforms_checked)}/{String(d.platforms_total)} منصة — وُجد <b>{String(d.found)}</b>
            </span>
            {d.handle_entropy != null && (
              <span className="rounded bg-slate-800 px-1.5 py-0.5 text-cyan-300">
                تفرّد المعرّف: {String(d.handle_entropy)}/100 ({String(d.uniqueness_band ?? "")})
              </span>
            )}
          </div>
          <div className="grid gap-1 sm:grid-cols-2">
            {(d.hits as { platform: string; url: string; category: string; verifiedMethod?: string; corroborated?: boolean; displayName?: string }[]).map((h) => (
              <a
                key={h.url}
                href={h.url}
                target="_blank"
                rel="noreferrer noopener"
                className={`flex items-center gap-2 rounded-lg border px-2 py-1 text-[11px] hover:border-cyan-600 ${
                  h.corroborated ? "border-emerald-700/60 bg-emerald-500/10" : "border-slate-800 bg-slate-900/50"
                }`}
              >
                <span className={h.corroborated ? "text-emerald-400" : "text-cyan-400"}>{h.corroborated ? "✓" : "●"}</span>
                <b>{h.platform}</b>
                {h.displayName && <span className="truncate text-slate-400">({h.displayName})</span>}
                <span className="mono mr-auto text-[10px] text-slate-500">{h.verifiedMethod?.toUpperCase()}</span>
              </a>
            ))}
          </div>
        </div>
      )}

      {r.module === "ip_intel" && shodan && (
        <div className="space-y-1.5 rounded-lg border border-slate-800 bg-slate-950/60 p-2 text-[11px]">
          <div className="font-bold text-cyan-300">🛡 Shodan InternetDB</div>
          <div>
            المنافذ المفتوحة:{" "}
            {shodan.open_ports?.length ? (
              <span className="mono text-amber-300">{shodan.open_ports.join(", ")}</span>
            ) : (
              <span className="text-slate-500">لا منافذ مكشوفة</span>
            )}
          </div>
          {Boolean(shodan.vulns_cve?.length) && (
            <div>
              الثغرات المرصودة (CVE): <span className="mono text-rose-400">{shodan.vulns_cve!.join(", ")}</span>
            </div>
          )}
          {Boolean(shodan.tags?.length) && <div>الوسوم: {shodan.tags!.join(" · ")}</div>}
        </div>
      )}

      {r.module === "identity_report" && Array.isArray(d.pairs) && (
        <div className="space-y-2 text-[11px]">
          <div className="rounded-lg border border-cyan-800/40 bg-cyan-950/20 p-2 font-bold text-cyan-300">{String(d.verdict ?? "")}</div>
          {(d.pairs as { a: string; b: string; score: number; reasons: string[] }[]).slice(0, 15).map((p, idx) => (
            <div key={idx} className="rounded-lg border border-slate-800 bg-slate-900/50 p-2">
              <div className="flex items-center justify-between">
                <span className="mono font-bold text-slate-200" dir="ltr">
                  {p.a} ↔ {p.b}
                </span>
                <RelBadge r={p.score} />
              </div>
              <div className="mt-1 text-emerald-300">{p.reasons.join(" · ")}</div>
            </div>
          ))}
        </div>
      )}

      {r.module === "archive_deep" &&
        (() => {
          const ad = d as {
            wayback?: { total_snapshots?: number; unique_urls?: number };
            commoncrawl?: { records?: number };
            urlscan?: { scans?: unknown[] };
            archive_today?: unknown;
            mined?: { unique_urls?: number; handles_found?: string[]; interesting_paths?: string[]; media_urls?: string[] };
            robots_txt?: { disallow_paths?: unknown[]; archived_hidden_paths?: string[] };
            deep_harvest?: { diff?: { emails_added?: string[]; emails_removed?: string[]; accounts_added?: string[] } };
            media_mining?: { archived_images?: number };
          };
          return (
            <div className="space-y-2 text-[11px]">
              <div className="flex flex-wrap gap-1.5">
                {ad.wayback && (
                  <span className="rounded bg-slate-800 px-1.5 py-0.5 text-cyan-300">
                    Wayback: {String(ad.wayback.total_snapshots ?? 0)} لقطة · {String(ad.wayback.unique_urls ?? 0)} رابط فريد
                  </span>
                )}
                {ad.commoncrawl && <span className="rounded bg-slate-800 px-1.5 py-0.5 text-cyan-300">CommonCrawl: {String(ad.commoncrawl.records ?? 0)} سجل</span>}
                {ad.urlscan && <span className="rounded bg-slate-800 px-1.5 py-0.5 text-cyan-300">URLScan: {String(ad.urlscan.scans?.length ?? 0)} فحص</span>}
                {Boolean(ad.archive_today) && <span className="rounded bg-slate-800 px-1.5 py-0.5 text-cyan-300">Archive.today ✓</span>}
              </div>
              {ad.mined && (
                <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2">
                  <div className="font-bold text-slate-300">⛏ التنقيب في الروابط المؤرشفة ({String(ad.mined.unique_urls ?? 0)} رابط)</div>
                  {ad.mined.handles_found && ad.mined.handles_found.length > 0 && (
                    <div className="mt-1">معرّفات: <span className="mono text-violet-300">{ad.mined.handles_found.slice(0, 12).join(" · ")}</span></div>
                  )}
                  {ad.mined.interesting_paths && ad.mined.interesting_paths.length > 0 && (
                    <div className="mt-1 space-y-0.5">
                      {ad.mined.interesting_paths.slice(0, 8).map((p) => (
                        <a key={p} href={p} target="_blank" rel="noreferrer noopener" className="mono block truncate text-amber-300 hover:underline" dir="ltr">{p}</a>
                      ))}
                    </div>
                  )}
                  {ad.mined.media_urls && ad.mined.media_urls.length > 0 && (
                    <div className="mt-1 text-slate-400">وسائط مؤرشفة: {String(ad.mined.media_urls.length)}</div>
                  )}
                </div>
              )}
              {ad.robots_txt && (
                <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2">
                  <div className="font-bold text-slate-300">🤖 robots.txt التاريخي</div>
                  <div className="text-slate-400">
                    مسارات محظورة: {String(ad.robots_txt.disallow_paths?.length ?? 0)}
                    {ad.robots_txt.archived_hidden_paths && ad.robots_txt.archived_hidden_paths.length > 0 && (
                      <span className="text-amber-300"> · مؤرشفة منها: {ad.robots_txt.archived_hidden_paths.join("، ")}</span>
                    )}
                  </div>
                </div>
              )}
              {ad.deep_harvest?.diff && (
                <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2">
                  <div className="font-bold text-slate-300">🔄 ما تغيّر عبر الزمن (الأقدم → الأحدث)</div>
                  {ad.deep_harvest.diff.emails_added && ad.deep_harvest.diff.emails_added.length > 0 && (
                    <div className="text-slate-400">بريد أُضيف: <span className="mono text-emerald-300">{ad.deep_harvest.diff.emails_added.join(" · ")}</span></div>
                  )}
                  {ad.deep_harvest.diff.emails_removed && ad.deep_harvest.diff.emails_removed.length > 0 && (
                    <div className="text-slate-400">بريد أُزيل: <span className="mono text-rose-300">{ad.deep_harvest.diff.emails_removed.join(" · ")}</span></div>
                  )}
                  {ad.deep_harvest.diff.accounts_added && ad.deep_harvest.diff.accounts_added.length > 0 && (
                    <div className="text-slate-400">حسابات أُضيفت: <span className="mono text-cyan-300">{ad.deep_harvest.diff.accounts_added.join(" · ")}</span></div>
                  )}
                </div>
              )}
              {ad.media_mining && (
                <div className="text-slate-400">صور مؤرشفة للنطاق: {String(ad.media_mining.archived_images ?? 0)}</div>
              )}
            </div>
          );
        })()}

      {r.module === "web_search" && (Array.isArray(d.results) || Array.isArray(d.engine_stats)) && <WebSearchView d={d} term={entityTerm} compact={compact} />}

      {r.module === "image_reverse" && <ReverseImageView d={d} compact={compact} />}

      {!!d.text_intel && <TextIntelView intel={d.text_intel} compact={compact} />}

      {r.module === "image_osint" && typeof d.url === "string" && (
        <div className="grid gap-2 sm:grid-cols-2">
          {d.reachable ? (
            <div className="space-y-0.5 text-[11px]">
              {[
                ["الأبعاد", d.dimensions],
                ["الصيغة", d.format],
                ["الحجم (بايت)", d.bytes],
                ["البصمة البصرية dHash", d.dhash],
                ["SHA-256", d.sha256],
                ["MIME", d.mime],
              ].map(([k, v]) =>
                v ? (
                  <div key={k as string} className="flex gap-2">
                    <span className="w-28 shrink-0 text-slate-500">{k as string}</span>
                    <span className="mono break-all">{String(v)}</span>
                  </div>
                ) : null,
              )}
              {!!d.exif && Object.keys(d.exif as object).length > 0 && <JsonBlock data={d.exif} max={160} />}
            </div>
          ) : (
            <div className="text-[11px] text-amber-300">
              الصورة غير متاحة الآن{d.archive ? " — توجد نسخة في الأرشيف" : ""}
            </div>
          )}
          {!!d.reverse_search && (
            <div className="space-y-1 text-[11px]">
              <div className="font-bold text-slate-300">🔎 بحث عكسي</div>
              {Object.entries(d.reverse_search as Record<string, string>).map(([k, v]) => (
                <a key={k} href={v} target="_blank" rel="noreferrer noopener" className="block rounded border border-slate-800 px-2 py-1 text-cyan-300 hover:border-cyan-600">
                  {k}
                </a>
              ))}
            </div>
          )}
        </div>
      )}

      {(r.module === "profile_card" || r.module === "youtube_deep") && <ProfileLinks d={d} />}

      {/* محتوى الحساب: منشورات/فيديوهات/قصص/تعليقات/رسائل + نمط النشاط + إشارات الحساب */}
      {r.module !== "web_search" && r.module !== "username_enum" && <ContentFeed d={d} />}

      {!compact && (
        <details open={!["username_enum", "web_search", "image_osint", "image_reverse", "identity_report"].includes(r.module)}>
          <summary className="cursor-pointer text-[11px] text-slate-500">البيانات التفصيلية (JSON)</summary>
          <div className="mt-1">
            <JsonBlock data={stripState(r.data)} max={500} />
          </div>
        </details>
      )}
      {compact && !["username_enum", "web_search", "image_osint", "image_reverse", "identity_report"].includes(r.module) && <JsonBlock data={stripState(r.data)} max={220} />}
    </div>
  );
}

/** حذف متسلسل: معاينة حقيقية من الخادم لما سيُحذف (الكيان + فروعه الناتجة عنه) قبل التأكيد */
/** جلب جدول صلات حساب واحد من نتائج وحداته (لا من الخريطة) */
function useAccountConnections(invId: number, entityId: number, refreshKey: number) {
  const [state, setState] = useState<{ rows: ConnectionItem[]; account: { followers: number; following: number; connection: number } | null; loading: boolean }>({ rows: [], account: null, loading: true });
  useEffect(() => {
    let alive = true;
    fetch(`/api/investigations/${invId}/connections?entity=${entityId}`, { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => alive && setState({ rows: Array.isArray(d.rows) ? d.rows : [], account: d.account ?? null, loading: false }))
      .catch(() => alive && setState((s) => ({ ...s, loading: false })));
    return () => {
      alive = false;
    };
  }, [invId, entityId, refreshKey]);
  return state;
}

/** بطاقة الصلات داخل لوحة تفاصيل الحساب: الأعداد المعلنة/المسرودة + معاينة + فتح الجدول الكامل */
function AccountConnections({ invId, entity, refreshKey, onAction, onOpen }: { invId: number; entity: EntityDTO; refreshKey: number; onAction: (a: ConnAction, rows: ConnectionItem[]) => Promise<void>; onOpen: () => void }) {
  const { rows, loading } = useAccountConnections(invId, entity.id, refreshKey);
  const fl = rows.filter((r) => r.kind === "follower").length;
  const fg = rows.filter((r) => r.kind !== "follower").length;
  const declaredF = entity.data.followers != null ? Number(entity.data.followers) : null;
  const declaredG = entity.data.following != null ? Number(entity.data.following) : null;
  return (
    <div className="space-y-1.5 rounded-lg border border-cyan-900/50 bg-cyan-950/10 p-2 text-[11px]">
      <div className="flex flex-wrap items-center gap-2">
        <b className="text-cyan-300">👥 المتابِعون والمتابَعون</b>
        <span className="text-slate-400">
          متابِعون: <b className="mono text-slate-200">{fmtNum(fl)}</b>
          {declaredF != null && <span className="text-slate-500"> / معلن {fmtNum(declaredF)}</span>}
        </span>
        <span className="text-slate-400">
          يتابع: <b className="mono text-slate-200">{fmtNum(fg)}</b>
          {declaredG != null && <span className="text-slate-500"> / معلن {fmtNum(declaredG)}</span>}
        </span>
        <button onClick={onOpen} className="mr-auto rounded bg-cyan-500/20 px-2 py-0.5 text-cyan-300 hover:bg-cyan-500/30" disabled={loading}>
          📋 الجدول الكامل ({rows.length})
        </button>
      </div>
      {loading ? (
        <div className="text-slate-500">جارٍ تحميل القوائم…</div>
      ) : rows.length === 0 ? (
        <div className="text-slate-500">
          {declaredF != null || declaredG != null
            ? "المنصة تعرض الأعداد فقط — القوائم الاسمية غير متاحة علناً بلا تسجيل دخول (أو لم تُشغَّل وحدة «شبكة المتابعين» بعد)."
            : "لا قوائم متابعين لهذا الحساب بعد — شغّل وحدة «شبكة المتابعين والمتابَعين» إن كانت المنصة مدعومة."}
        </div>
      ) : (
        <div className="space-y-0.5">
          {rows.slice(0, 6).map((r) => (
            <div key={r.key} className="flex items-center gap-1.5">
              <span className={r.kind === "follower" ? "text-cyan-400" : "text-violet-400"}>{r.kind === "follower" ? "←" : "→"}</span>
              <span className="mono truncate text-slate-200" dir="ltr">{r.value}</span>
              {r.name && <span className="truncate text-slate-500">{r.name}</span>}
              <button onClick={() => onAction("promote", [r])} className="mr-auto shrink-0 rounded border border-slate-700 px-1 text-[10px] hover:border-cyan-500" title="ترقية لكيان">⬆</button>
              <button onClick={() => onAction("run", [r])} className="shrink-0 rounded border border-slate-700 px-1 text-[10px] hover:border-cyan-500" title="تشغيل وحدات">▶</button>
            </div>
          ))}
          {rows.length > 6 && (
            <button onClick={onOpen} className="text-cyan-400 hover:underline">
              + {rows.length - 6} أخرى — بحث وفرز وإجراءات في الجدول الكامل
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function AccountConnectionsTable({ invId, entityId, refreshKey, onAction }: { invId: number; entityId: number; refreshKey: number; onAction: (a: ConnAction, rows: ConnectionItem[]) => Promise<void> }) {
  const { rows, loading } = useAccountConnections(invId, entityId, refreshKey);
  if (loading) return <div className="py-8 text-center text-xs text-slate-500">جارٍ تحميل القوائم…</div>;
  return <ConnectionsTable rows={rows} onAction={onAction} defaultPageSize={50} />;
}

function CascadeDeleteModal({
  invId,
  ids,
  labelOf,
  onConfirm,
  onClose,
}: {
  invId: number;
  ids: number[];
  labelOf: (id: number) => string;
  onConfirm: (opts: { cascade: boolean; block: boolean }) => Promise<void>;
  onClose: () => void;
}) {
  const [cascade, setCascade] = useState(true);
  const [block, setBlock] = useState(true);
  const [plan, setPlan] = useState<{ count: number; keptShared: number; byType: Record<string, number>; sample: { id: number; type: string; value: string; root: boolean }[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    api<{ count: number; keptShared: number; byType: Record<string, number>; sample: { id: number; type: string; value: string; root: boolean }[] }>(`/api/investigations/${invId}/entities`, { body: { action: "delete_preview", ids } })
      .then((r) => {
        if (!alive) return;
        if (r.ok) setPlan(r.data);
        else setErr(r.data.error ?? `HTTP ${r.status}`);
      })
      .catch((e) => alive && setErr(String(e)));
    return () => {
      alive = false;
    };
  }, [invId, ids]);
  const total = cascade ? (plan?.count ?? ids.length) : ids.length;
  return (
    <ConfirmTyped
      title={cascade ? `🗑 حذف ${ids.length} كيان مع كل ما نتج عنه` : `🗑 حذف ${ids.length} كيان فقط`}
      body={
        <>
          {cascade ? (
            <>
              يُحذف الكيان المحدد <b>وكل الكيانات التي اكتُشفت عبره</b> (فروعه بكل أعماقها) مع روابطها ونتائج وحداتها. الكيان الذي يصل إليه مسار آخر سليم من البذرة يبقى وتُزال حافته فقط. البذرة لا تُحذف. إجراء حدّي — قد يُرسَل للموافقة.
            </>
          ) : (
            <>تُحذف العناصر المحددة وحوافها فقط؛ فروعها تُعلَّم «يتيمة» مع سياق الحذف.</>
          )}
          <div className="mt-2 rounded-lg border border-rose-900/50 bg-rose-950/20 p-2 text-[12px]">
            {err ? (
              <span className="text-rose-300">تعذّرت المعاينة: {err}</span>
            ) : !plan ? (
              <span className="text-slate-400">⏳ حساب الفروع…</span>
            ) : (
              <>
                <div className="font-bold text-rose-200">
                  سيُحذف {total} كيان{cascade && plan.count > ids.length ? ` (${ids.length} محدد + ${plan.count - ids.length} فرعاً ناتجاً)` : ""}
                  {cascade && plan.keptShared ? ` · يُبقى ${plan.keptShared} مشترك` : ""}
                </div>
                {cascade && (
                  <div className="mt-1 flex flex-wrap gap-1">
                    {Object.entries(plan.byType).sort((a, b) => b[1] - a[1]).map(([t, n]) => (
                      <span key={t} className="rounded bg-slate-900 px-1.5 py-0.5 text-[10px]" style={{ color: TYPE_COLORS[t] }}>
                        {TYPE_ICONS[t]} {TYPE_LABELS[t] ?? t} ×{n}
                      </span>
                    ))}
                  </div>
                )}
                <div className="mono mt-1 max-h-28 overflow-auto text-[11px] text-slate-500" dir="ltr">
                  {(cascade ? plan.sample.map((s) => `${s.root ? "● " : "  └ "}${s.value}`) : ids.slice(0, 20).map((x) => `● ${labelOf(x)}`)).join("\n")}
                  {cascade && plan.count > plan.sample.length ? `\n… +${plan.count - plan.sample.length}` : ""}
                </div>
              </>
            )}
          </div>
          <label className="mt-2 flex items-center gap-2 text-xs text-slate-300">
            <input type="checkbox" checked={cascade} onChange={(e) => setCascade(e.target.checked)} /> حذف متسلسل (الكيان + فروعه وكل ارتباطاته)
          </label>
          <label className="mt-1 flex items-center gap-2 text-xs text-slate-300">
            <input type="checkbox" checked={block} onChange={(e) => setBlock(e.target.checked)} /> منع إعادة اكتشاف المحذوف في التشغيلات اللاحقة
          </label>
        </>
      }
      phrase={`حذف ${total}`}
      confirmLabel="🗑 حذف نهائي"
      onConfirm={() => onConfirm({ cascade, block })}
      onClose={onClose}
    />
  );
}

// أنواع وإعدادات مشتركة بين الواجهة والمحرّك.

export type Focus = "strict" | "balanced" | "wide";

export const FOCUS_THRESHOLDS: Record<Focus, number> = { strict: 62, balanced: 48, wide: 28 };

export interface Quotas {
  names: number;
  domains: number;
  ips: number;
  urls: number;
  accounts: number;
  images: number;
  emails: number;
  phones: number;
  connections: number;
}

export interface CollectFlags {
  tweets: boolean;
  replies: boolean;
  comments: boolean;
  friends: boolean;
  media: boolean;
  contacts: boolean;
  archive: boolean;
  search: boolean;
  infra: boolean;
}

export interface Scope {
  focus: Focus;
  minRelevance: number;
  quotas: Quotas;
  collect: CollectFlags;
  allowTypes: string[];
  blockTypes: string[];
  excludeWords: string[];
  excludeDomains: string[];
}

export interface InvOptions {
  maxDepth: number;
  maxEntities: number;
  concurrency: number;
  excludedModules: string[];
  useLocalEngines: boolean;
  searchPages: number;
  expandMentions: boolean;
  maxMentions: number;
  pivotHandles: boolean;
  searchLinksAsEntities: boolean;
  moduleTimeoutSec: number;
  includeMediaInZip: boolean;
  autoRun: boolean;
  verifyResults: boolean;
  rescuePass: boolean;
  maxImages: number;
  deepArchive: boolean;
  forcedType: string;
  /** حد الإثبات: الكيان الذي تبلغ ثقته/صلته هذه النسبة يُدرج «بيانات مثبتة»، وما دونها «غير مثبت» */
  verifiedThreshold: number;
  scope?: Scope;
}

export const DEFAULT_VERIFIED_THRESHOLD = 68;
/** مصدر واحد لقاعدة الإثبات (المُشغّل/الخلاصة/التقرير/الواجهة): البذرة مثبتة دائماً، وغيرها بحسب الحد */
export function entityScore(e: { confidence?: number | null; data?: Record<string, unknown> | null }): number {
  const r = Number(e.data?.relevance ?? e.confidence ?? 0);
  return Number.isFinite(r) ? r : 0;
}
export function isVerifiedEntity(e: { depth: number; confidence?: number | null; data?: Record<string, unknown> | null }, threshold: number = DEFAULT_VERIFIED_THRESHOLD): boolean {
  if (e.depth === 0) return true;
  // المتابِعون/المتابَعون جداول صلات لا بيانات هوية — لا تُحسب «مثبتة» مهما كانت ثقتها
  if (e.data?.origin === "friend" || e.data?.connection) return false;
  return entityScore(e) >= threshold;
}

export const DEFAULT_QUOTAS: Quotas = {
  names: 10,
  domains: 25,
  ips: 12,
  urls: 50,
  accounts: 60,
  images: 40,
  emails: 24,
  phones: 15,
  connections: 400,
};

/** P-02: الأصول المقبولة لكل مستوى تركيز — مصدر واحد للمُشغّل والواجهة */
export const FOCUS_ORIGIN_LIST: Record<"strict" | "balanced" | "wide", string[]> = {
  strict: ["self", "link", "handle_match", "media"],
  balanced: ["self", "link", "handle_match", "media", "engage", "archive"],
  wide: ["self", "link", "handle_match", "media", "engage", "archive", "friend", "search", "infra"],
};
/** الأصل الذي تُنتجه وحدات كل بند جمع (لحساب «ستعمل فعلياً N وحدة» لكل مستوى) */
export const COLLECT_ORIGIN: Record<string, string | null> = {
  tweets: null, replies: "engage", comments: "engage", friends: "friend", media: "media", contacts: null, archive: "archive", search: "search", infra: "infra",
};

export const DEFAULT_COLLECT: CollectFlags = {
  tweets: true,
  replies: true,
  comments: true,
  friends: true,
  media: true,
  contacts: true,
  archive: true,
  search: true,
  infra: false,
};

export const DEFAULT_SCOPE: Scope = {
  // الافتراضي «متوازن» (2026-12-21): يجمع بين استخراج أوسع (أصل engage/archive) وضوابط الضجيج —
  // الوضع الصارم كان يُسقط معلّقين/مشاركات/إصابات موثّقة تحت العتبة 62 فتبدو الشجرة فقيرة
  focus: "balanced",
  minRelevance: FOCUS_THRESHOLDS.balanced,
  quotas: DEFAULT_QUOTAS,
  collect: DEFAULT_COLLECT,
  allowTypes: [],
  blockTypes: [],
  excludeWords: [],
  excludeDomains: [],
};

export const DEFAULT_OPTIONS: InvOptions = {
  maxDepth: 2,
  maxEntities: 250,
  concurrency: 4,
  excludedModules: [],
  useLocalEngines: true,
  searchPages: 2,
  expandMentions: false,
  maxMentions: 5,
  pivotHandles: true,
  searchLinksAsEntities: false,
  moduleTimeoutSec: 150,
  includeMediaInZip: true,
  autoRun: true,
  verifyResults: true,
  rescuePass: true,
  maxImages: 60,
  deepArchive: true,
  forcedType: "auto",
  verifiedThreshold: DEFAULT_VERIFIED_THRESHOLD,
};

export function resolveOptions(input: Partial<InvOptions> | undefined | null): InvOptions & { scope: Scope } {
  const o = { ...DEFAULT_OPTIONS, ...(input ?? {}) } as InvOptions;
  const sc = (input?.scope ?? {}) as Partial<Scope>;
  // الافتراضي من DEFAULT_SCOPE (متوازن) — كان مُصلَّباً على "strict" فتُسقط المرشّحات المقبولة بصمت
  const focus: Focus = (sc.focus as Focus) ?? DEFAULT_SCOPE.focus;
  const scope: Scope = {
    focus,
    minRelevance: Number.isFinite(sc.minRelevance) ? Number(sc.minRelevance) : FOCUS_THRESHOLDS[focus],
    quotas: { ...DEFAULT_QUOTAS, ...(sc.quotas ?? {}) },
    collect: { ...DEFAULT_COLLECT, ...(sc.collect ?? {}) },
    allowTypes: sc.allowTypes ?? [],
    blockTypes: sc.blockTypes ?? [],
    excludeWords: sc.excludeWords ?? [],
    excludeDomains: sc.excludeDomains ?? [],
  };
  const clamp = (n: number, a: number, b: number) => Math.max(a, Math.min(b, Math.round(Number(n) || a)));
  o.maxDepth = clamp(o.maxDepth, 0, 5);
  o.maxEntities = clamp(o.maxEntities, 1, 2000);
  o.concurrency = clamp(o.concurrency, 1, 12);
  o.searchPages = clamp(o.searchPages, 1, 5);
  o.maxMentions = clamp(o.maxMentions, 0, 50);
  o.moduleTimeoutSec = clamp(o.moduleTimeoutSec, 10, 600);
  o.maxImages = clamp(o.maxImages, 0, 300);
  o.verifiedThreshold = clamp(o.verifiedThreshold ?? DEFAULT_VERIFIED_THRESHOLD, 0, 100);
  return { ...o, scope };
}

export const STATUS_LABELS: Record<string, string> = {
  queued: "في الانتظار",
  running: "قيد التشغيل",
  paused: "موقوف مؤقتاً",
  done: "مكتمل",
  stopped: "متوقف نهائياً",
  error: "خطأ",
  pending: "بانتظار المعالجة",
  leaf: "حد العمق",
  skipped: "متخطّى",
  ignored: "مُهمل",
};

export const STATUS_STYLES: Record<string, string> = {
  queued: "text-cyan-300 bg-cyan-500/10 ring-cyan-500/30",
  running: "text-cyan-300 bg-cyan-500/10 ring-cyan-500/30",
  paused: "text-amber-300 bg-amber-500/10 ring-amber-500/30",
  done: "text-emerald-300 bg-emerald-500/10 ring-emerald-500/30",
  stopped: "text-slate-300 bg-slate-500/10 ring-slate-500/30",
  error: "text-rose-300 bg-rose-500/10 ring-rose-500/30",
  pending: "text-slate-400 bg-slate-500/10 ring-slate-500/20",
  leaf: "text-slate-500 bg-slate-500/10 ring-slate-500/20",
  skipped: "text-slate-500 bg-slate-500/10 ring-slate-500/20",
  ignored: "text-slate-500 bg-slate-500/10 ring-slate-500/20",
};

export const STATUS_DOTS: Record<string, string> = {
  queued: "bg-cyan-400",
  running: "bg-cyan-400",
  paused: "bg-amber-400",
  done: "bg-emerald-400",
  stopped: "bg-slate-400",
  error: "bg-rose-400",
  pending: "bg-slate-500",
  leaf: "bg-slate-600",
  skipped: "bg-slate-600",
  ignored: "bg-slate-600",
};

export function isLiveStatus(s?: string | null) {
  return s === "running" || s === "queued";
}

export interface ModuleInfo {
  id: string;
  name: string;
  category: string;
  accepts: string[];
  description: string;
  post?: boolean;
  collect?: string | null;
  downloadable?: boolean;
  installed?: boolean;
  enabled?: boolean;
  sizeEstimate?: string;
  badge?: string;
}

export interface EntityDTO {
  id: number;
  investigationId: number;
  type: string;
  value: string;
  label: string | null;
  depth: number;
  status: string;
  sourceModule: string;
  confidence: number;
  ignored: boolean;
  data: Record<string, unknown>;
  createdAt: string;
}

export interface EdgeDTO {
  id: number;
  source: number;
  target: number;
  relation: string;
  module: string | null;
}

export interface ResultSummaryDTO {
  id: number;
  entityId: number;
  module: string;
  engine: string | null;
  ok: number;
  durationMs: number;
  createdAt: string;
  error?: string | null;
  /** P-06 */
  errorKind?: string | null;
  /** الإنتاجية الفعلية: productive | empty | blocked | unavailable | failed */
  outcome?: "productive" | "empty" | "blocked" | "unavailable" | "failed" | null;
  retries?: number;
}

export interface ResultDTO extends ResultSummaryDTO {
  data: unknown;
}

export interface LogDTO {
  id: number;
  level: string;
  message: string;
  unit?: string | null;
  createdAt: string;
}

export interface TimelineEvent {
  at: string;
  event: string;
  detail?: string;
}

export interface InvestigationDTO {
  id: number;
  seed: string;
  seedType: string;
  status: string;
  options: Partial<InvOptions>;
  stats: Record<string, number>;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  keep: boolean;
  expiresAt: string | null;
  live: boolean;
  configSnapshot?: Record<string, unknown>;
  retention?: "temporary" | "saved" | "archive";
  owner?: string;
  timeline?: TimelineEvent[];
}

export interface ApprovalDTO {
  id: number;
  investigationId: number | null;
  action: string;
  requestedBy: string;
  payload: Record<string, unknown>;
  reason: string;
  status: string;
  resolvedBy?: string | null;
  result?: string | null;
  createdAt: string;
  resolvedAt?: string | null;
  seed?: string | null;
}

export interface InvestigationDetail {
  investigation: InvestigationDTO;
  entities: EntityDTO[];
  edges: EdgeDTO[];
  results: ResultSummaryDTO[];
  resultsTotal?: number;
  logs: LogDTO[];
  logsTotal?: number;
  counts?: import("./metrics").InvCounts;
  depth?: { configured: number; reached: number; remaining: number };
  progress?: import("./format").ProgressInfo;
  modules?: import("./metrics").ModuleHealth[];
  kpis?: import("./metrics").Kpis;
  approvals?: ApprovalDTO[];
}

export interface InvestigationListItem {
  id: number;
  seed: string;
  seedType: string;
  status: string;
  createdAt: string;
  finishedAt: string | null;
  entityCount: number;
  keep: boolean;
  expiresAt: string | null;
  retention?: "temporary" | "saved" | "archive";
  owner?: string;
  /** ملخّص الإعدادات المختصر (P-09) */
  configBrief?: string;
  configHash?: string;
  pending?: number;
  done?: number;
  live?: boolean;
  timelineCount?: number;
  /** ETA تقديري بالمللي ثانية للتحقيقات الحيّة (معدّل الاستهلاك منذ البدء) */
  etaMs?: number | null;
  pct?: number;
}

/** P-13: كل مفتاح بحصته وفترتها لتنبيه 80% */
export const SETTING_KEYS = [
  { key: "SERPAPI_KEY", label: "SerpAPI (Google)", quota: 100, period: "month", secret: true },
  { key: "GOOGLE_CSE_KEY", label: "Google CSE API Key", quota: 100, period: "day", secret: true },
  { key: "GOOGLE_CSE_CX", label: "Google CSE CX", quota: 0, period: "", secret: false },
  { key: "X_BEARER_TOKEN", label: "X/Twitter API Bearer (اختياري — استقرار وحدات X)", quota: 0, period: "", secret: true },
  { key: "GITHUB_TOKEN", label: "GitHub Token", quota: 5000, period: "hour", secret: true },
  { key: "HIBP_KEY", label: "HaveIBeenPwned", quota: 0, period: "", secret: true },
  { key: "IPINFO_TOKEN", label: "ipinfo.io", quota: 50000, period: "month", secret: true },
  { key: "SEARXNG_URL", label: "SearXNG (عنوان مثيلك — #27/#59)", quota: 0, period: "", secret: false },
  { key: "COMPREFACE_URL", label: "CompreFace URL (#79)", quota: 0, period: "", secret: false },
  { key: "COMPREFACE_KEY", label: "CompreFace Detection Key (#79)", quota: 0, period: "", secret: true },
] as const;

/** ملخّص الإعدادات المختصر لعمود القائمة (P-09) */
export function configBrief(o: Partial<InvOptions> | null | undefined): string {
  const r = resolveOptions(o ?? {});
  const focusLbl = { strict: "صارم", balanced: "متوازن", wide: "واسع" }[r.scope.focus];
  return `ع${r.maxDepth} · ${focusLbl}≥${r.scope.minRelevance} · حد${r.maxEntities} · ×${r.concurrency}${r.excludedModules.length ? ` · −${r.excludedModules.length}و` : ""}${r.autoRun ? "" : " · يدوي"}`;
}

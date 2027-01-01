import type { CollectFlags, InvOptions, Scope } from "@/lib/types";

export type Origin =
  | "self" // سمة ذاتية مؤكدة للهدف أو حساب موثّق بالربط المتبادل
  | "link" // رابط أعلنه الهدف مباشرة في سيرته/ملفه
  | "handle_match" // حساب يحمل نفس اسم المستخدم فقط (لم يُؤكَّد بعد بأدلة متقاطعة)
  | "engage" // حساب يتفاعل معه الهدف بشكل متكرر
  | "friend" // متابَع/صديق
  | "media" // وسائط منشورة
  | "archive" // مستخرج من أرشيف الويب
  | "search" // ظهر في نتائج البحث
  | "infra"; // بنية تحتية (DNS/IP/شهادات/جهات اتصال مؤسسية)

export interface Candidate {
  type: string;
  value: string;
  label?: string;
  relation?: string;
  /** 0-100: مدى الثقة بأن الكيان يخص الهدف */
  confidence: number;
  origin: Origin;
  /** هل الارتباط بالهدف مؤكّد بدليل صريح (ربط متبادل / مفتاح تشفيري / نفس البريد / نفس البصمة البصرية)؟ */
  corroborated?: boolean;
  /** كيان نهائي لا يُعالَج بوحدات أخرى (مثل لقطات الأرشيف) */
  terminal?: boolean;
  data?: Record<string, unknown>;
}

/** الدلالة الإنتاجية لتشغيل الوحدة؛ «ok» التقني وحده لا يعني أنها أنتجت دليلاً. */
export type ModuleOutcome = "productive" | "empty" | "blocked" | "unavailable" | "failed";

export interface ModuleOutput {
  ok: boolean;
  engine?: string;
  data: unknown;
  candidates: Candidate[];
  error?: string;
  /** بيانات تُدمج في كيان المدخل (اسم/بايو/صورة..) */
  entityPatch?: Record<string, unknown>;
}

export interface CtxEntity {
  id: number;
  type: string;
  value: string;
  label: string | null;
  depth: number;
  confidence?: number;
  sourceModule?: string;
  /** الوحدات التي جرى تشغيلها فعلاً على هذا الكيان (للتعلم والاختيار الذكي) */
  modulesRuns?: string[];
  data: Record<string, unknown>;
}

/** البصمة المرجعية للهدف المؤكّد — تُستخدم لمنع اختلاط تشابه الأسماء */
export interface AnchorProfile {
  isOrgSeed: boolean;
  handles: Set<string>;
  names: Set<string>;
  emails: Set<string>;
  domains: Set<string>;
  avatarDhashes: Set<string>;
  sshFingerprints: Set<string>;
  bioTokens: Set<string>;
}

export interface ModuleCtx {
  investigationId?: number;
  entity: CtxEntity;
  opts: InvOptions & { scope: Scope };
  keys: Record<string, string>;
  signal: AbortSignal;
  log: (level: "info" | "success" | "warn" | "error", msg: string) => void;
  seedHandles: Set<string>;
  seedValues: string[];
  anchor: AnchorProfile;
  allEntities: () => Promise<CtxEntity[]>;
  resultsOf: (module: string) => Promise<{ entityId: number; data: unknown }[]>;
}

export interface ModuleDef {
  id: string;
  name: string;
  category: string;
  accepts: string[];
  /** شرط إضافي على القيمة (مثلاً: نوع «account» العام لمنصات محددة فقط) — للتشغيل التلقائي */
  acceptsValue?: (value: string, type: string) => boolean;
  description: string;
  /** وحدة تتطلب تفعيل هذا البند في «ماذا تُجمع؟» */
  collect?: keyof CollectFlags;
  /** وحدة تحليلية تُشغَّل مرة واحدة في النهاية */
  post?: boolean;
  run: (ctx: ModuleCtx) => Promise<ModuleOutput>;
}

export const ok = (data: unknown, candidates: Candidate[] = [], extra: Partial<ModuleOutput> = {}): ModuleOutput => ({
  ok: true,
  data,
  candidates,
  ...extra,
});
export const fail = (error: string, data: unknown = {}): ModuleOutput => ({ ok: false, data, candidates: [], error });

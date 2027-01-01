import {
  bigint,
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

export const investigations = pgTable("investigations", {
  id: serial("id").primaryKey(),
  seed: text("seed").notNull(),
  seedType: text("seed_type").notNull(),
  status: text("status").notNull().default("queued"),
  options: jsonb("options").$type<Record<string, unknown>>().notNull().default({}),
  stats: jsonb("stats").$type<Record<string, number>>().notNull().default({}),
  keep: boolean("keep").notNull().default(false),
  /** P-09: لقطة الإعدادات المثبّتة وقت الإنشاء — للإعادة الإنتاجية */
  configSnapshot: jsonb("config_snapshot").$type<Record<string, unknown>>().notNull().default({}),
  /** P-15: سياسة الاحتفاظ: temporary(24س) | saved(30 يوم قابل للتمديد) | archive(دائم بموافقة) */
  retention: text("retention").notNull().default("temporary"),
  /** P-10: مالك التحقيق (دور إجرائي) */
  owner: text("owner").notNull().default("operator"),
  /** P-26: خط زمني للأحداث المُعلَنة (بدأ/أُوقف/اكتمل/حُفظ/…) */
  timeline: jsonb("timeline").$type<{ at: string; event: string; detail?: string }[]>().notNull().default([]),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  /** عقد تشغيل (lease) يمنع تشغيل نفس التحقيق من نسختين خادم في آنٍ واحد (بيئة serverless) */
  runnerId: text("runner_id"),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  /** مفاتيح كيانات حذفها المحقق مع فروعها — لا يُعيد المشغّل اكتشافها تلقائياً */
  blockedKeys: jsonb("blocked_keys").$type<string[]>().notNull().default([]),
});

export const entities = pgTable(
  "entities",
  {
    id: serial("id").primaryKey(),
    investigationId: integer("investigation_id")
      .notNull()
      .references(() => investigations.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    value: text("value").notNull(),
    key: text("key").notNull(),
    label: text("label"),
    depth: integer("depth").notNull().default(0),
    status: text("status").notNull().default("pending"),
    sourceModule: text("source_module").notNull().default("seed"),
    confidence: integer("confidence").notNull().default(50),
    ignored: boolean("ignored").notNull().default(false),
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("entities_inv_key_uq").on(t.investigationId, t.key),
    index("entities_inv_idx").on(t.investigationId),
    index("entities_inv_status_depth_idx").on(t.investigationId, t.status, t.depth),
  ],
);

export const edges = pgTable(
  "edges",
  {
    id: serial("id").primaryKey(),
    investigationId: integer("investigation_id")
      .notNull()
      .references(() => investigations.id, { onDelete: "cascade" }),
    source: integer("source").notNull(),
    target: integer("target").notNull(),
    relation: text("relation").notNull().default("related"),
    module: text("module"),
  },
  (t) => [
    uniqueIndex("edges_uq").on(t.investigationId, t.source, t.target, t.relation),
    index("edges_inv_idx").on(t.investigationId),
  ],
);

export const results = pgTable(
  "results",
  {
    id: serial("id").primaryKey(),
    investigationId: integer("investigation_id")
      .notNull()
      .references(() => investigations.id, { onDelete: "cascade" }),
    entityId: integer("entity_id").notNull(),
    module: text("module").notNull(),
    engine: text("engine"),
    ok: integer("ok").notNull().default(1),
    durationMs: integer("duration_ms").notNull().default(0),
    data: jsonb("data").$type<unknown>().notNull().default({}),
    error: text("error"),
    /** P-06: تصنيف الخطأ: transient(مؤقت×إعادة) | final(نهائي) | policy(سياسة استبعاد) */
    errorKind: text("error_kind"),
    /** P-06: عدد محاولات الإعادة التلقائية للمؤقت */
    retries: integer("retries").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("results_inv_idx").on(t.investigationId, t.entityId),
    index("results_inv_module_idx").on(t.investigationId, t.module),
    index("results_inv_id_idx").on(t.investigationId, t.id),
    index("results_inv_created_idx").on(t.investigationId, t.createdAt),
  ],
);

export const logs = pgTable(
  "logs",
  {
    id: serial("id").primaryKey(),
    investigationId: integer("investigation_id")
      .notNull()
      .references(() => investigations.id, { onDelete: "cascade" }),
    level: text("level").notNull().default("info"),
    message: text("message").notNull().default(""),
    /** P-23: وحدة مصدر السطر للفلترة */
    unit: text("unit"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("logs_inv_idx").on(t.investigationId),
    index("logs_inv_id_idx").on(t.investigationId, t.id),
  ],
);

export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

/** P-13: دورة حياة مفاتيح API — حالة الاختبار والاستخدام */
export const apiStatus = pgTable("api_status", {
  key: text("key").primaryKey(),
  ok: boolean("ok").notNull().default(false),
  message: text("message").notNull().default(""),
  uses: integer("uses").notNull().default(0),
  /** استخدامات الفترة الحالية (يوم/شهر/ساعة حسب المزوّد) لتنبيه 80% */
  periodUses: integer("period_uses").notNull().default(0),
  periodStart: timestamp("period_start", { withTimezone: true }),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  /** تاريخ انتهاء يُدخله المشرف (اختياري) */
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  lastTestedAt: timestamp("last_tested_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** إحصاءات أداء كل وحدة OSINT (تُحدَّث بعد كل تشغيل — التحديث 2026-12-20) */
export const moduleStats = pgTable("module_stats", {
  module: text("module").primaryKey(),
  runs: integer("runs").notNull().default(0),
  ok: integer("ok").notNull().default(0),
  err: integer("err").notNull().default(0),
  empty: integer("empty").notNull().default(0),
  productive: integer("productive").notNull().default(0),
  blocked: integer("blocked").notNull().default(0),
  unavailable: integer("unavailable").notNull().default(0),
  failed: integer("failed").notNull().default(0),
  totalMs: bigint("total_ms", { mode: "number" }).notNull().default(0),
  maxMs: integer("max_ms").notNull().default(0),
  totalCands: integer("total_cands").notNull().default(0),
  /** آخر 50 زمن تشغيل (ملي ثانية) لاحتساب p95 */
  recentMs: jsonb("recent_ms").$type<number[]>().notNull().default([]),
  lastRunAt: timestamp("last_run_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** P-10: طابور الموافقات للإجراءات الحدّية (gated tools) */
export const approvals = pgTable(
  "approvals",
  {
    id: serial("id").primaryKey(),
    investigationId: integer("investigation_id"),
    action: text("action").notNull(),
    requestedBy: text("requested_by").notNull().default("operator"),
    /** حمولة الإجراء لتنفيذه بعد الاعتماد */
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    reason: text("reason").notNull().default(""),
    status: text("status").notNull().default("pending"),
    resolvedBy: text("resolved_by"),
    result: text("result"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (t) => [index("approvals_inv_idx").on(t.investigationId)],
);

/** K-#89/#90/#91: لقطات المراقبة المستمرة (changedetection/github_monitor/Vacato) — عبر التحقيقات */
export const watchSnapshots = pgTable(
  "watch_snapshots",
  {
    id: serial("id").primaryKey(),
    key: text("key").notNull(),
    hash: text("hash").notNull(),
    excerpt: text("excerpt").notNull().default(""),
    meta: jsonb("meta").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("watch_key_idx").on(t.key)],
);

/** المصادقة: المستخدمون — يُنشئهم المالك أو من يملك صلاحية «إدارة المستخدمين» فقط (لا تسجيل ذاتي) */
export const users = pgTable(
  "users",
  {
    id: serial("id").primaryKey(),
    email: text("email").notNull(),
    name: text("name").notNull().default(""),
    passwordHash: text("password_hash").notNull(),
    /** الدور الإجرائي (operator|senior|supervisor|leadership|admin) */
    role: text("role").notNull().default("operator"),
    /** المالك: كل الصلاحيات، لا يُعدَّل ولا يُحذف من غيره */
    isOwner: boolean("is_owner").notNull().default(false),
    /** استثناءات فردية فوق الدور: grant = منح إضافي · deny = سحب */
    permissions: jsonb("permissions").$type<{ grant?: string[]; deny?: string[] }>().notNull().default({}),
    active: boolean("active").notNull().default(true),
    mustChangePassword: boolean("must_change_password").notNull().default(false),
    /** رفعه يُبطل كل الجلسات القائمة فوراً (تسجيل خروج قسري/تغيير كلمة المرور/تعطيل) */
    sessionVersion: integer("session_version").notNull().default(1),
    failedLogins: integer("failed_logins").notNull().default(0),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    note: text("note").notNull().default(""),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
    lastLoginIp: text("last_login_ip"),
  },
  (t) => [uniqueIndex("users_email_uq").on(t.email)],
);

/** سجل تدقيق المصادقة والإدارة (دخول/فشل/قفل/إنشاء/تعديل صلاحيات/حذف…) */
export const authEvents = pgTable(
  "auth_events",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id"),
    email: text("email").notNull().default(""),
    event: text("event").notNull(),
    detail: text("detail").notNull().default(""),
    actor: text("actor").notNull().default(""),
    ip: text("ip").notNull().default(""),
    ua: text("ua").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("auth_events_created_idx").on(t.createdAt), index("auth_events_email_idx").on(t.email)],
);

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

/**
 * ذاكرة الوسائط: كل صورة في التحقيق تُجلب مرة واحدة وتُحفظ (قبل انتهاء روابط CDN الموقّعة) —
 * يقرأ منها التقرير الرسمي والـ ZIP وأرشيف الوسائط فوراً بدل إعادة جلب العشرات من المصدر في كل تصدير.
 * bytes = null ⇒ فشل الجلب (ذاكرة سلبية تُعاد محاولتها لاحقاً).
 */
export const mediaCache = pgTable(
  "media_cache",
  {
    id: serial("id").primaryKey(),
    investigationId: integer("investigation_id")
      .notNull()
      .references(() => investigations.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    url: text("url").notNull(),
    contentType: text("content_type").notNull().default(""),
    bytes: bytea("bytes"),
    size: integer("size").notNull().default(0),
    status: integer("status").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("media_cache_inv_key_uq").on(t.investigationId, t.key)],
);

/** ملفات التقارير المولّدة (PDF) — تُحفظ على الخادم 90 يوماً (تُجدَّد مع كل توليد) وقابلة للتنزيل في أي وقت؛ تُحذف مع حذف التحقيق (cascade) */
export const reportFiles = pgTable(
  "report_files",
  {
    id: serial("id").primaryKey(),
    investigationId: integer("investigation_id")
      .notNull()
      .references(() => investigations.id, { onDelete: "cascade" }),
    token: text("token").notNull(),
    filename: text("filename").notNull(),
    bytes: bytea("bytes").notNull(),
    size: integer("size").notNull().default(0),
    pages: integer("pages").notNull().default(0),
    spec: jsonb("spec"),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("report_files_inv_idx").on(t.investigationId)],
);

/** البصمات البيومترية للوجوه (128D Neural Face Embeddings) للمطابقة عبر المنصات والتحقيقات */
export const faceEmbeddings = pgTable(
  "face_embeddings",
  {
    id: serial("id").primaryKey(),
    investigationId: integer("investigation_id")
      .notNull()
      .references(() => investigations.id, { onDelete: "cascade" }),
    entityId: integer("entity_id").notNull(),
    imageUrl: text("image_url").notNull(),
    faceIndex: integer("face_index").notNull().default(0),
    box: jsonb("box").$type<{ x: number; y: number; w: number; h: number }>().notNull(),
    age: integer("age"),
    gender: text("gender"),
    confidence: integer("confidence").notNull().default(80),
    descriptor: jsonb("descriptor").$type<number[]>().notNull(),
    cropDataUrl: text("crop_data_url"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("face_embeddings_inv_img_idx_uq").on(t.investigationId, t.imageUrl, t.faceIndex),
    index("face_embeddings_inv_idx").on(t.investigationId),
    index("face_embeddings_ent_idx").on(t.entityId),
  ],
);


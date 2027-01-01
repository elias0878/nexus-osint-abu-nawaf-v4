-- NEXUS OSINT — مخطط قاعدة البيانات الكامل (PostgreSQL 15+)
-- بديل يدوي لـ: npm run db:push   (مولَّد من src/db/schema.ts عبر drizzle-kit export)
-- التنفيذ: psql "$DATABASE_URL_DIRECT" -f db/schema.sql   أو الصقه في Supabase → SQL Editor

CREATE TABLE "api_status" (
	"key" text PRIMARY KEY NOT NULL,
	"ok" boolean DEFAULT false NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"uses" integer DEFAULT 0 NOT NULL,
	"period_uses" integer DEFAULT 0 NOT NULL,
	"period_start" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"last_tested_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "approvals" (
	"id" serial PRIMARY KEY NOT NULL,
	"investigation_id" integer,
	"action" text NOT NULL,
	"requested_by" text DEFAULT 'operator' NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"resolved_by" text,
	"result" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone
);

CREATE TABLE "auth_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"email" text DEFAULT '' NOT NULL,
	"event" text NOT NULL,
	"detail" text DEFAULT '' NOT NULL,
	"actor" text DEFAULT '' NOT NULL,
	"ip" text DEFAULT '' NOT NULL,
	"ua" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "edges" (
	"id" serial PRIMARY KEY NOT NULL,
	"investigation_id" integer NOT NULL,
	"source" integer NOT NULL,
	"target" integer NOT NULL,
	"relation" text DEFAULT 'related' NOT NULL,
	"module" text
);

CREATE TABLE "entities" (
	"id" serial PRIMARY KEY NOT NULL,
	"investigation_id" integer NOT NULL,
	"type" text NOT NULL,
	"value" text NOT NULL,
	"key" text NOT NULL,
	"label" text,
	"depth" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"source_module" text DEFAULT 'seed' NOT NULL,
	"confidence" integer DEFAULT 50 NOT NULL,
	"ignored" boolean DEFAULT false NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "investigations" (
	"id" serial PRIMARY KEY NOT NULL,
	"seed" text NOT NULL,
	"seed_type" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"options" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"stats" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"keep" boolean DEFAULT false NOT NULL,
	"config_snapshot" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"retention" text DEFAULT 'temporary' NOT NULL,
	"owner" text DEFAULT 'operator' NOT NULL,
	"timeline" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"runner_id" text,
	"lease_until" timestamp with time zone,
	"blocked_keys" jsonb DEFAULT '[]'::jsonb NOT NULL
);

CREATE TABLE "logs" (
	"id" serial PRIMARY KEY NOT NULL,
	"investigation_id" integer NOT NULL,
	"level" text DEFAULT 'info' NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"unit" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "media_cache" (
	"id" serial PRIMARY KEY NOT NULL,
	"investigation_id" integer NOT NULL,
	"key" text NOT NULL,
	"url" text NOT NULL,
	"content_type" text DEFAULT '' NOT NULL,
	"bytes" "bytea",
	"size" integer DEFAULT 0 NOT NULL,
	"status" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "module_stats" (
	"module" text PRIMARY KEY NOT NULL,
	"runs" integer DEFAULT 0 NOT NULL,
	"ok" integer DEFAULT 0 NOT NULL,
	"err" integer DEFAULT 0 NOT NULL,
	"empty" integer DEFAULT 0 NOT NULL,
	"productive" integer DEFAULT 0 NOT NULL,
	"blocked" integer DEFAULT 0 NOT NULL,
	"unavailable" integer DEFAULT 0 NOT NULL,
	"failed" integer DEFAULT 0 NOT NULL,
	"total_ms" bigint DEFAULT 0 NOT NULL,
	"max_ms" integer DEFAULT 0 NOT NULL,
	"total_cands" integer DEFAULT 0 NOT NULL,
	"recent_ms" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"last_run_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "report_files" (
	"id" serial PRIMARY KEY NOT NULL,
	"investigation_id" integer NOT NULL,
	"token" text NOT NULL,
	"filename" text NOT NULL,
	"bytes" "bytea" NOT NULL,
	"size" integer DEFAULT 0 NOT NULL,
	"pages" integer DEFAULT 0 NOT NULL,
	"spec" jsonb,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "results" (
	"id" serial PRIMARY KEY NOT NULL,
	"investigation_id" integer NOT NULL,
	"entity_id" integer NOT NULL,
	"module" text NOT NULL,
	"engine" text,
	"ok" integer DEFAULT 1 NOT NULL,
	"duration_ms" integer DEFAULT 0 NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error" text,
	"error_kind" text,
	"retries" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" text NOT NULL
);

CREATE TABLE "users" (
	"id" serial PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"name" text DEFAULT '' NOT NULL,
	"password_hash" text NOT NULL,
	"role" text DEFAULT 'operator' NOT NULL,
	"is_owner" boolean DEFAULT false NOT NULL,
	"permissions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"must_change_password" boolean DEFAULT false NOT NULL,
	"session_version" integer DEFAULT 1 NOT NULL,
	"failed_logins" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamp with time zone,
	"note" text DEFAULT '' NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_login_at" timestamp with time zone,
	"last_login_ip" text
);

CREATE TABLE "watch_snapshots" (
	"id" serial PRIMARY KEY NOT NULL,
	"key" text NOT NULL,
	"hash" text NOT NULL,
	"excerpt" text DEFAULT '' NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE "edges" ADD CONSTRAINT "edges_investigation_id_investigations_id_fk" FOREIGN KEY ("investigation_id") REFERENCES "public"."investigations"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "entities" ADD CONSTRAINT "entities_investigation_id_investigations_id_fk" FOREIGN KEY ("investigation_id") REFERENCES "public"."investigations"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "logs" ADD CONSTRAINT "logs_investigation_id_investigations_id_fk" FOREIGN KEY ("investigation_id") REFERENCES "public"."investigations"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "media_cache" ADD CONSTRAINT "media_cache_investigation_id_investigations_id_fk" FOREIGN KEY ("investigation_id") REFERENCES "public"."investigations"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "report_files" ADD CONSTRAINT "report_files_investigation_id_investigations_id_fk" FOREIGN KEY ("investigation_id") REFERENCES "public"."investigations"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "results" ADD CONSTRAINT "results_investigation_id_investigations_id_fk" FOREIGN KEY ("investigation_id") REFERENCES "public"."investigations"("id") ON DELETE cascade ON UPDATE no action;
CREATE INDEX "approvals_inv_idx" ON "approvals" USING btree ("investigation_id");
CREATE INDEX "auth_events_created_idx" ON "auth_events" USING btree ("created_at");
CREATE INDEX "auth_events_email_idx" ON "auth_events" USING btree ("email");
CREATE UNIQUE INDEX "edges_uq" ON "edges" USING btree ("investigation_id","source","target","relation");
CREATE INDEX "edges_inv_idx" ON "edges" USING btree ("investigation_id");
CREATE UNIQUE INDEX "entities_inv_key_uq" ON "entities" USING btree ("investigation_id","key");
CREATE INDEX "entities_inv_idx" ON "entities" USING btree ("investigation_id");
CREATE INDEX "entities_inv_status_depth_idx" ON "entities" USING btree ("investigation_id","status","depth");
CREATE INDEX "logs_inv_idx" ON "logs" USING btree ("investigation_id");
CREATE INDEX "logs_inv_id_idx" ON "logs" USING btree ("investigation_id","id");
CREATE UNIQUE INDEX "media_cache_inv_key_uq" ON "media_cache" USING btree ("investigation_id","key");
CREATE INDEX "report_files_inv_idx" ON "report_files" USING btree ("investigation_id");
CREATE TABLE "face_embeddings" (
	"id" serial PRIMARY KEY NOT NULL,
	"investigation_id" integer NOT NULL,
	"entity_id" integer NOT NULL,
	"image_url" text NOT NULL,
	"face_index" integer DEFAULT 0 NOT NULL,
	"box" jsonb NOT NULL,
	"age" integer,
	"gender" text,
	"confidence" integer DEFAULT 80 NOT NULL,
	"descriptor" jsonb NOT NULL,
	"crop_data_url" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE "face_embeddings" ADD CONSTRAINT "face_embeddings_investigation_id_investigations_id_fk" FOREIGN KEY ("investigation_id") REFERENCES "public"."investigations"("id") ON DELETE cascade ON UPDATE no action;
CREATE UNIQUE INDEX "face_embeddings_inv_img_idx_uq" ON "face_embeddings" USING btree ("investigation_id","image_url","face_index");
CREATE INDEX "face_embeddings_inv_idx" ON "face_embeddings" USING btree ("investigation_id");
CREATE INDEX "face_embeddings_ent_idx" ON "face_embeddings" USING btree ("entity_id");
CREATE INDEX "results_inv_idx" ON "results" USING btree ("investigation_id","entity_id");
CREATE INDEX "results_inv_module_idx" ON "results" USING btree ("investigation_id","module");
CREATE INDEX "results_inv_id_idx" ON "results" USING btree ("investigation_id","id");
CREATE INDEX "results_inv_created_idx" ON "results" USING btree ("investigation_id","created_at");
CREATE UNIQUE INDEX "users_email_uq" ON "users" USING btree ("email");
CREATE INDEX "watch_key_idx" ON "watch_snapshots" USING btree ("key");

-- Supabase: حجب الجداول عن Data API (التطبيق يتصل بالدور postgres فلا يتأثر)
ALTER TABLE "api_status" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "approvals" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "auth_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "edges" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "entities" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "face_embeddings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "investigations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "logs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "media_cache" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "module_stats" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "report_files" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "results" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "settings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "users" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "watch_snapshots" ENABLE ROW LEVEL SECURITY;

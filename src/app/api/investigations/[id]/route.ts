import { NextResponse } from "next/server";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { approvals, edges, entities, investigations, logs, results } from "@/db/schema";
import { actorOf, canReq, gate } from "@/lib/authz";
import { deleteWholeInvestigation } from "@/lib/engine/actions";
import { addLog, controlRun, ensureRecovery, isLive, kickIfStale, pushTimeline, setOptions, setRetention } from "@/lib/engine/runner";
import { computeProgress } from "@/lib/format";
import { computeCounts, computeKpis, computeModuleHealth, rates } from "@/lib/metrics";
import { RETENTION, type Retention } from "@/lib/roles";
import { resolveOptions, type InvOptions } from "@/lib/types";

export const dynamic = "force-dynamic";
// المشغّل يعمل بعد الاستجابة عبر after() حتى هذا السقف (Vercel Fluid: 300ث)
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string }> };

/** سقف السجل الحيّ في الواجهة (P-05: الأرشيف الكامل عبر /logs?format=ndjson) */
const LIVE_LOGS = 400;
const LIVE_RESULTS = 1500;

export async function GET(req: Request, { params }: Ctx) {
  await ensureRecovery();
  const id = Number((await params).id);
  if (!Number.isInteger(id)) return NextResponse.json({ error: "معرّف غير صالح" }, { status: 400 });
  // serverless: الاستطلاع نفسه يستكمل التحقيق إن انتهت ميزانية الاستدعاء السابق (العقد يمنع التكرار)
  const kicked = await kickIfStale(id).catch(() => false);
  const inv = await db.select().from(investigations).where(eq(investigations.id, id)).limit(1);
  if (!inv.length) return NextResponse.json({ error: "غير موجود" }, { status: 404 });

  const live = isLive(id);
  // فحص ETag سريع يعمل حتى أثناء التشغيل الحيّ (HTTP 304 بـ 0 بايت عند ثبات الحالة)
  const stampRows = await db.execute(sql`
    SELECT
      (SELECT COALESCE(max(id), 0)::int FROM results WHERE investigation_id = ${id}) AS max_res,
      (SELECT count(*)::int FROM results WHERE investigation_id = ${id}) AS res_total,
      (SELECT count(*)::int FROM entities WHERE investigation_id = ${id}) AS ent_total,
      (SELECT count(*)::int FROM entities WHERE investigation_id = ${id} AND status IN ('pending', 'running')) AS ent_active,
      (SELECT COALESCE(max(id), 0)::int FROM logs WHERE investigation_id = ${id}) AS max_log,
      (SELECT count(*)::int FROM approvals WHERE investigation_id = ${id} AND status = 'pending') AS app_pending,
      jsonb_array_length(COALESCE((SELECT timeline FROM investigations WHERE id = ${id}), '[]'::jsonb))::int AS tl_len
  `);
  const st = (stampRows.rows[0] ?? {}) as { max_res?: number; res_total?: number; ent_total?: number; ent_active?: number; max_log?: number; app_pending?: number; tl_len?: number };
  const etag = `W/"inv-${id}-${inv[0].status}-${inv[0].updatedAt?.getTime?.() ?? 0}-${st.ent_total ?? 0}-${st.ent_active ?? 0}-${st.max_res ?? 0}-${st.res_total ?? 0}-${st.max_log ?? 0}-${st.app_pending ?? 0}-${st.tl_len ?? 0}-${live ? 1 : 0}"`;
  if (!kicked && req.headers.get("if-none-match") === etag) {
    return new NextResponse(null, { status: 304, headers: { ETag: etag, "Cache-Control": "no-cache" } });
  }

  const [ents, eds, res, lg, logTotal, pendingApprovals] = await Promise.all([
    db.select().from(entities).where(eq(entities.investigationId, id)).orderBy(asc(entities.id)),
    db.select({ id: edges.id, source: edges.source, target: edges.target, relation: edges.relation, module: edges.module }).from(edges).where(eq(edges.investigationId, id)),
    db
      .select({
        id: results.id,
        entityId: results.entityId,
        module: results.module,
        engine: results.engine,
        ok: results.ok,
        durationMs: results.durationMs,
        createdAt: results.createdAt,
        error: results.error,
        errorKind: results.errorKind,
        outcome: sql<string | null>`coalesce(${results.data}->>'outcome', case when ${results.ok} = 0 then case when ${results.errorKind} = 'policy' then 'blocked' else 'failed' end when coalesce(${results.data}->>'unavailable', 'false') = 'true' or (${results.data}->>'skipped') is not null then 'unavailable' when coalesce(${results.data}->>'empty', 'false') = 'true' then 'empty' else 'productive' end)`,
        retries: results.retries,
      })
      .from(results)
      .where(eq(results.investigationId, id))
      .orderBy(desc(results.id))
      .limit(LIVE_RESULTS),
    db.select({ id: logs.id, level: logs.level, message: logs.message, unit: logs.unit, createdAt: logs.createdAt }).from(logs).where(eq(logs.investigationId, id)).orderBy(desc(logs.id)).limit(LIVE_LOGS),
    db.select({ c: sql<number>`count(*)::int` }).from(logs).where(eq(logs.investigationId, id)),
    db.select().from(approvals).where(and(eq(approvals.investigationId, id), eq(approvals.status, "pending"))).orderBy(desc(approvals.id)),
  ]);
  const opts = resolveOptions(inv[0].options as Partial<InvOptions>);
  const counts = computeCounts(ents);
  const r = rates(ents, res);
  const progress = computeProgress({
    done: counts.done + counts.leaf + counts.skipped + counts.error,
    remaining: counts.pending,
    running: counts.running,
    avgEntityMs: r.avgEntityMs,
    concurrency: opts.concurrency,
    genPerMin: r.genPerMin,
    consPerMin: r.consPerMin,
  });
  return NextResponse.json(
    {
      investigation: { ...inv[0], live },
      entities: ents.map(({ key: _key, ...e }) => {
        void _key;
        return e;
      }),
      edges: eds,
      results: res,
      resultsTotal: Number(st.res_total ?? res.length),
      logs: lg.reverse(),
      logsTotal: logTotal[0]?.c ?? 0,
      // P-17: الأرقام من مصدر واحد
      counts,
      // P-01: العمق الفعلي/المتبقي
      depth: { configured: opts.maxDepth, reached: counts.maxDepthReached, remaining: Math.max(0, opts.maxDepth - counts.maxDepthReached) },
      progress,
      modules: computeModuleHealth(res),
      kpis: computeKpis(inv[0], ents, res, opts.verifiedThreshold),
      approvals: pendingApprovals,
    },
    { headers: { ETag: etag, "Cache-Control": "no-cache" } },
  );
}

export async function POST(req: Request, { params }: Ctx) {
  const id = Number((await params).id);
  const inv = await db.select().from(investigations).where(eq(investigations.id, id)).limit(1);
  if (!inv.length) return NextResponse.json({ error: "غير موجود" }, { status: 404 });
  let body: { action?: string; options?: Partial<InvOptions>; keep?: boolean; retention?: Retention; note?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "طلب غير صالح" }, { status: 400 });
  }
  const a = body.action;
  const by = actorOf(req);
  if (body.options) {
    if (!canReq(req, "edit_settings") && !canReq(req, "pause_resume")) return NextResponse.json({ error: "صلاحية غير كافية لتعديل الإعدادات" }, { status: 403 });
    await setOptions(id, body.options);
  }
  if (a === "pause" || a === "resume") {
    const g = await gate(req, "pause_resume", { investigationId: id });
    if (g) return g;
    await controlRun(id, a);
  } else if (a === "stop") {
    // P-04: الإيقاف النهائي بوابة موافقة لمن لا يملك صلاحية القرار
    const g = await gate(req, "final_stop", { investigationId: id, reason: body.note });
    if (g) return g;
    await controlRun(id, "stop");
  } else if (a === "rerun") {
    const g = await gate(req, "rerun", { investigationId: id });
    if (g) return g;
    await controlRun(id, "rerun");
  } else if (a === "keep" || a === "retention") {
    // P-15: 3 حالات صريحة — الأرشيفي يتطلب موافقة
    const target: Retention = a === "retention" && body.retention && RETENTION[body.retention] ? body.retention : (body.keep ?? inv[0].retention === "temporary") ? "saved" : "temporary";
    if (target === "archive") {
      const g = await gate(req, "retention_change", { investigationId: id, payload: { retention: target }, reason: body.note });
      if (g) return g;
    }
    await setRetention(id, target, by);
  } else if (a === "extend") {
    // تمديد «المحفوظ» 30 يوماً أخرى
    if (inv[0].retention !== "saved") return NextResponse.json({ error: "التمديد للمحفوظ فقط" }, { status: 400 });
    await setRetention(id, "saved", by);
  } else if (a === "owner") {
    await db.update(investigations).set({ owner: String(body.note ?? by).slice(0, 60) }).where(eq(investigations.id, id));
    await pushTimeline(id, "owner", String(body.note ?? by));
  } else if (a === "note") {
    await addLog(id, "info", `📝 ملاحظة ${by}: ${String(body.note ?? "").slice(0, 500)}`, "note");
    await pushTimeline(id, "note", String(body.note ?? "").slice(0, 200));
  } else if (!body.options) {
    return NextResponse.json({ error: "إجراء غير معروف" }, { status: 400 });
  }
  return NextResponse.json({ ok: true });
}

/** P-04: حذف التحقيق يتطلب كتابة اسمه (البذرة) حرفياً + بوابة الموافقة */
export async function DELETE(req: Request, { params }: Ctx) {
  const id = Number((await params).id);
  const inv = await db.select({ seed: investigations.seed }).from(investigations).where(eq(investigations.id, id)).limit(1);
  if (!inv.length) return NextResponse.json({ error: "غير موجود" }, { status: 404 });
  const confirm = new URL(req.url).searchParams.get("confirm") ?? "";
  if (confirm.trim() !== inv[0].seed.trim()) return NextResponse.json({ error: "اكتب اسم التحقيق حرفياً للتأكيد" }, { status: 400 });
  const g = await gate(req, "delete_branches", { investigationId: id, payload: { kind: "investigation" }, reason: `حذف التحقيق «${inv[0].seed}» كاملاً` });
  if (g) return g;
  await deleteWholeInvestigation(id, actorOf(req));
  return NextResponse.json({ ok: true });
}

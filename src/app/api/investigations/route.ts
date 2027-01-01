import { NextResponse } from "next/server";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { entities, investigations } from "@/db/schema";
import { parseSeeds } from "@/lib/detect";
import { actorOf, gate, roleOf } from "@/lib/authz";
import { ROLE_MAP } from "@/lib/roles";
import { createInvestigation, ensureRecovery, isLive } from "@/lib/engine/runner";
import { fingerprint } from "@/lib/format";
import { configBrief, type InvOptions } from "@/lib/types";

export const dynamic = "force-dynamic";
// المشغّل يعمل بعد الاستجابة عبر after() حتى هذا السقف (Vercel Fluid: 300ث)
export const maxDuration = 300;

export async function GET() {
  await ensureRecovery();
  const baseRows = await db
    .select({
      id: investigations.id,
      seed: investigations.seed,
      seedType: investigations.seedType,
      status: investigations.status,
      createdAt: investigations.createdAt,
      finishedAt: investigations.finishedAt,
      keep: investigations.keep,
      expiresAt: investigations.expiresAt,
      retention: investigations.retention,
      owner: investigations.owner,
      options: investigations.options,
      timelineCount: sql<number>`jsonb_array_length(COALESCE(${investigations.timeline}, '[]'::jsonb))`,
    })
    .from(investigations)
    .orderBy(desc(investigations.id))
    .limit(300);

  const ids = baseRows.map((r) => r.id);
  const aggMap = new Map<number, { entityCount: number; pending: number; done: number }>();
  if (ids.length) {
    const aggRows = await db
      .select({
        investigationId: entities.investigationId,
        entityCount: sql<number>`count(*)::int`,
        pending: sql<number>`count(*) filter (where ${entities.status} in ('pending','running'))::int`,
        done: sql<number>`count(*) filter (where ${entities.status} not in ('pending','running'))::int`,
      })
      .from(entities)
      .where(and(inArray(entities.investigationId, ids), eq(entities.ignored, false)))
      .groupBy(entities.investigationId);
    for (const a of aggRows) aggMap.set(a.investigationId, a);
  }

  // P-09: ملخّص الإعدادات + بصمتها في القائمة (استعلام تجميعي واحد بدل 900 استعلام فرعي)
  return NextResponse.json(
    baseRows.map(({ options, ...r }) => {
      const a = aggMap.get(r.id) ?? { entityCount: 0, pending: 0, done: 0 };
      const live = isLive(r.id);
      const total = a.done + a.pending;
      const elapsed = Date.now() - new Date(r.createdAt).getTime();
      // P-03 في القائمة: ETA تقديري = المتبقي ÷ معدّل الإنجاز منذ البدء
      const rate = a.done && elapsed > 0 ? a.done / elapsed : 0;
      const etaMs = live && a.pending ? (rate ? Math.round(a.pending / rate) : null) : a.pending ? null : 0;
      return {
        ...r,
        entityCount: a.entityCount,
        pending: a.pending,
        done: a.done,
        configBrief: configBrief(options as Partial<InvOptions>),
        configHash: fingerprint(options),
        live,
        etaMs,
        pct: total ? Math.round((a.done / total) * 100) : 0,
      };
    }),
  );
}

export async function POST(req: Request) {
  let body: { seeds?: string[] | string; type?: string; options?: Partial<InvOptions> };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "طلب غير صالح" }, { status: 400 });
  }
  const seeds = Array.isArray(body.seeds) ? body.seeds.map((s) => String(s).trim()).filter(Boolean) : parseSeeds(String(body.seeds ?? ""));
  if (!seeds.length) return NextResponse.json({ error: "أدخل هدفاً واحداً على الأقل" }, { status: 400 });
  if (seeds.some((s) => s.length > 300)) return NextResponse.json({ error: "الهدف أطول من المسموح" }, { status: 400 });
  const g = await gate(req, "create_investigation");
  if (g) return g;
  // ملف الوكيل (4.3): max_concurrent_investigations لكل دور
  const role = ROLE_MAP.get(roleOf(req));
  const actor = actorOf(req);
  if (role) {
    const mine = await db
      .select({ id: investigations.id })
      .from(investigations)
      .where(and(eq(investigations.owner, actor), inArray(investigations.status, ["queued", "running"])));
    const liveMine = mine.length;
    // صلاحية الإنشاء تحققت عبر gate (قد تكون منحاً فردياً لدور لا يُنشئ افتراضياً → حد 3)
    const limit = role.max_concurrent_investigations || 3;
    if (liveMine >= limit) return NextResponse.json({ error: `بلغت الحد الأقصى للتحقيقات المتزامنة لدورك (${limit}) — أوقف أو انتظر اكتمال أحدها` }, { status: 429 });
  }
  try {
    const id = await createInvestigation(seeds.slice(0, 20), body.type ?? "auto", body.options ?? {}, actorOf(req));
    return NextResponse.json({ id });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "فشل إنشاء التحقيق" }, { status: 500 });
  }
}

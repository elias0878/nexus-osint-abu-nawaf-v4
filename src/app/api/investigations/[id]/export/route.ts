import { NextResponse } from "next/server";
import { asc, eq } from "drizzle-orm";
import { strToU8, zipSync } from "fflate";
import { db } from "@/db";
import { edges, entities, investigations, logs, results } from "@/db/schema";
import { resolveOptions, type InvOptions } from "@/lib/types";
import { buildSummary, summaryToMarkdown } from "@/lib/engine/summary";
import { loadMediaMap, warmMedia } from "@/lib/engine/media-cache";
import { buildPir, buildWatermark, loadInvBundle, pirToMarkdown, watermarkBanner } from "@/lib/engine/report";
import { toGraphML } from "@/lib/engine/modules-analytics";
import { fmtIsoUtc } from "@/lib/format";
import { isMediaEnt } from "@/lib/metrics";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string }> };

const csvCell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""').replace(/\r?\n/g, " ")}"`;

export async function GET(req: Request, { params }: Ctx) {
  const id = Number((await params).id);
  const format = new URL(req.url).searchParams.get("format") ?? "zip";
  const inv = await db.select().from(investigations).where(eq(investigations.id, id)).limit(1);
  if (!inv.length) return NextResponse.json({ error: "غير موجود" }, { status: 404 });
  const [ents, eds, res, lg] = await Promise.all([
    db.select().from(entities).where(eq(entities.investigationId, id)).orderBy(asc(entities.id)),
    db.select().from(edges).where(eq(edges.investigationId, id)),
    db.select().from(results).where(eq(results.investigationId, id)).orderBy(asc(results.id)),
    db.select().from(logs).where(eq(logs.investigationId, id)).orderBy(asc(logs.id)),
  ]);
  const summary = await buildSummary(id);
  const bundle = await loadInvBundle(id);
  // P-14: وسم partial|final + نسبة + ختم + إخطار حذف · P-09: بصمة الإعدادات
  const watermark = buildWatermark(bundle!);
  const pir = buildPir(bundle!);
  const payload = {
    _export: watermark,
    config_snapshot: inv[0].configSnapshot,
    investigation: inv[0],
    summary,
    entities: ents.map(({ key: _k, ...e }) => { void _k; return e; }),
    edges: eds,
    results: res,
    logs: lg,
    pir,
  };
  if (format === "graphml") {
    return new NextResponse(toGraphML(ents.filter((e) => !e.ignored), eds), { headers: { "content-type": "application/xml; charset=utf-8", "content-disposition": `attachment; filename="nexus-${id}.graphml"` } });
  }
  if (format === "md") {
    const mdModeRaw = new URL(req.url).searchParams.get("mode");
    const mdMode = mdModeRaw === "chronological" || mdModeRaw === "biographical" || mdModeRaw === "discourse" ? mdModeRaw : "standard";
    return new NextResponse(watermarkBanner(watermark) + (summary ? summaryToMarkdown(summary, mdMode) : ""), {
      headers: {
        "content-type": "text/markdown; charset=utf-8",
        "content-disposition": `attachment; filename="nexus-${id}-${mdMode}-${watermark.status}.md"`,
      },
    });
  }
  if (format === "json") {
    return new NextResponse(JSON.stringify(payload, null, 2), { headers: { "content-type": "application/json; charset=utf-8", "content-disposition": `attachment; filename="nexus-${id}.json"` } });
  }
  const csv = [`\ufeff# NEXUS export: ${watermark.status} ${watermark.completion_pct}% @ ${watermark.exported_at_utc} · cfg ${watermark.config_fingerprint}`, "id,type,value,label,depth,status,relevance,source_module,created_at", ...ents.map((e) => [e.id, e.type, e.value, e.label, e.depth, e.status, e.data?.relevance ?? e.confidence, e.sourceModule, e.createdAt.toISOString()].map(csvCell).join(","))].join("\n");
  if (format === "csv") {
    return new NextResponse(csv, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="nexus-${id}-entities.csv"` } });
  }
  // واجهة «الوسائط»: تحميل مجمّع — نفس تعريف الوسائط في الخلاصة والتبويب (P-17)
  if (format === "media") {
    const mf: Record<string, Uint8Array> = { "EXPORT_STATUS.json": strToU8(JSON.stringify(watermark, null, 2)) };
    const n = await addMedia(id, mf, ents, 150);
    if (!n) return NextResponse.json({ error: "لا وسائط قابلة للتنزيل" }, { status: 404 });
    return new NextResponse(Buffer.from(zipSync(mf, { level: 0 })), { headers: { "content-type": "application/zip", "content-disposition": `attachment; filename="nexus-${id}-media-${watermark.status}.zip"` } });
  }
  const files: Record<string, Uint8Array> = {
    "investigation.json": strToU8(JSON.stringify(payload, null, 2)),
    "entities.csv": strToU8(csv),
    "EXPORT_STATUS.json": strToU8(JSON.stringify(watermark, null, 2)),
    "README_STATUS.txt": strToU8(`${watermark.status === "final" ? "FINAL" : "PARTIAL / غير مكتمل"} — ${watermark.completion_pct}%\nexported: ${watermark.exported_at_utc}\nconfig fingerprint: ${watermark.config_fingerprint}\n${watermark.auto_delete_notice}\n`),
    "config_snapshot.json": strToU8(JSON.stringify(inv[0].configSnapshot ?? {}, null, 2)),
    "report.md": strToU8(watermarkBanner(watermark) + (summary ? summaryToMarkdown(summary, "standard") : "")),
    "report-chronological.md": strToU8(watermarkBanner(watermark) + (summary ? summaryToMarkdown(summary, "chronological") : "")),
    "report-biographical.md": strToU8(watermarkBanner(watermark) + (summary ? summaryToMarkdown(summary, "biographical") : "")),
    "report-discourse.md": strToU8(watermarkBanner(watermark) + (summary ? summaryToMarkdown(summary, "discourse") : "")),
    "pir.md": strToU8(pirToMarkdown(pir)),
    "timeline.json": strToU8(JSON.stringify(inv[0].timeline ?? [], null, 2)),
    "graph.graphml": strToU8(toGraphML(ents.filter((e) => !e.ignored), eds)),
    "evidence_graph.json": strToU8(JSON.stringify({ nodes: ents.filter((e) => !e.ignored).map((e) => ({ id: e.id, type: e.type, value: e.value, relevance: e.confidence, corroborated: e.data?.corroborated === true, source: e.sourceModule })), edges: eds.map((x) => ({ from: x.source, to: x.target, relation: x.relation, module: x.module })) }, null, 2)),
    "log.ndjson": strToU8(lg.map((l) => JSON.stringify({ at: l.createdAt.toISOString(), level: l.level, unit: l.unit, message: l.message })).join("\n")),
    "log.txt": strToU8(lg.map((l) => `${fmtIsoUtc(l.createdAt)} [${l.level}]${l.unit ? ` {${l.unit}}` : ""} ${l.message}`).join("\n")),
  };
  const opts = resolveOptions(inv[0].options as Partial<InvOptions>);
  if (opts.includeMediaInZip) await addMedia(id, files, ents, Math.min(opts.maxImages, 40));
  const zip = zipSync(files, { level: 6 });
  const tag = watermark.status === "final" ? "final" : "partial";
  return new NextResponse(Buffer.from(zip), { headers: { "content-type": "application/zip", "content-disposition": `attachment; filename="nexus-${id}-${tag}.zip"` } });
}

/**
 * الوسائط من ذاكرة التحقيق (تُحفظ عند الاكتمال) — ما لم يُحفظ بعد يُجلب بالتوازي ضمن ميزانية آمنة
 * ثم يُكتب كل شيء من الذاكرة. لا إعادة جلب للصور نفسها في كل تصدير، ولا تجاوز لمهلة الخادم.
 */
async function addMedia(invId: number, files: Record<string, Uint8Array>, ents: (typeof entities.$inferSelect)[], cap: number): Promise<number> {
  const imgs = ents.filter((e) => isMediaEnt({ ...e, data: (e.data ?? {}) as Record<string, unknown> })).slice(0, cap);
  const urls = imgs.map((e) => e.value);
  const t0 = Date.now();
  const w = await warmMedia(invId, urls, 120_000, 12).catch(() => null);
  // ما أُجّل بسبب حدّ معدّل المصدر: تمريرة ثانية متمهّلة ضمن الوقت المتبقي
  if (w?.pending) {
    await new Promise((r) => setTimeout(r, 5000));
    await warmMedia(invId, urls, Math.max(0, 200_000 - (Date.now() - t0)), 3).catch(() => null);
  }
  const blobs = await loadMediaMap(invId, urls);
  const manifest: string[] = [];
  const missing: string[] = [];
  imgs.forEach((e, i) => {
    const b = blobs.get(e.value);
    if (!b) {
      missing.push(`${e.id}\t${e.sourceModule ?? ""}\t${e.value}`);
      return;
    }
    const ct = b.contentType;
    const ext = /png/.test(ct) ? "png" : /gif/.test(ct) ? "gif" : /webp/.test(ct) ? "webp" : "jpg";
    const name = `media/${String(i + 1).padStart(3, "0")}.${ext}`;
    files[name] = new Uint8Array(b.bytes);
    manifest.push(`${name}\t${e.id}\t${e.sourceModule ?? ""}\t${e.value}`);
  });
  if (manifest.length) files["media/manifest.tsv"] = strToU8(["file\tentity_id\tsource_module\turl", ...manifest.sort()].join("\n"));
  // ما تعذّر جلبه يُذكر صراحة (رابطه الأصلي) بدل أن يختفي بصمت
  if (missing.length) files["media/unavailable.tsv"] = strToU8(["entity_id\tsource_module\turl", ...missing].join("\n"));
  return manifest.length;
}

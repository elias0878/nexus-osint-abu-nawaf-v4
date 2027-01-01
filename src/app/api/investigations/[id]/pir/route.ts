import { NextResponse } from "next/server";
import { gate } from "@/lib/authz";
import { buildPir, buildPrintableReport, loadInvBundle, pirToMarkdown } from "@/lib/engine/report";
import { buildFormalReport } from "@/lib/engine/report-full";
import { pushTimeline } from "@/lib/engine/runner";
import { FULL_REPORT_SPEC, REPORT_PRESETS, sanitizeReportSpec, type ReportMode } from "@/lib/report-spec";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string }> };

/** P-28: مراجعة ما بعد التشغيل — JSON / Markdown / تقرير HTML قابل للطباعة */
export async function GET(req: Request, { params }: Ctx) {
  const id = Number((await params).id);
  const format = new URL(req.url).searchParams.get("format") ?? "json";
  // التقرير الرسمي الكامل (كل البيانات والوسائط) — ?embed=0 لتعطيل تضمين الصور · ?download=1 للتنزيل كملف
  if (format === "html" || format === "report") {
    const sp = new URL(req.url).searchParams;
    // الافتراضي: صور بروابط موقّعة تُحمَّل بالتوازي (ذاكرة الوسائط) — الصفحة تُبنى في ثوانٍ مهما كثرت الصور.
    // ?embed=0 روابط المصدر · ?embed=inline تضمين داخل الخادم (من الذاكرة) · ?download=1 / ?autodownload=1 حفظ نسخة مستقلة من المتصفح
    const em = sp.get("embed");
    const mode = em === "0" ? "original" : em === "inline" ? "inline" : "linked";
    const presetId = sp.get("preset");
    const reqMode = sp.get("reportMode") as ReportMode | null;
    const reqOrder = sp.get("order") === "desc" ? "desc" : "asc";
    let customSpec = presetId ? REPORT_PRESETS.find((p) => p.id === presetId)?.apply(FULL_REPORT_SPEC) : undefined;
    if (reqMode) {
      customSpec = sanitizeReportSpec({
        ...(customSpec ?? FULL_REPORT_SPEC),
        reportMode: reqMode,
        chronologicalOrder: reqOrder,
      });
    }
    const html = await buildFormalReport(id, {
      mode,
      spec: customSpec,
      maxEmbed: Math.min(400, Number(sp.get("max") ?? 300) || 300),
      inlineBudgetMs: 70_000,
    });
    if (!html) return NextResponse.json({ error: "غير موجود" }, { status: 404 });
    return new NextResponse(html, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "private, no-store",
        ...(mode === "inline" && sp.get("download") === "1" ? { "content-disposition": `attachment; filename="nexus-${id}-official-report.html"` } : {}),
      },
    });
  }
  if (format === "brief") {
    const html = await buildPrintableReport(id);
    if (!html) return NextResponse.json({ error: "غير موجود" }, { status: 404 });
    return new NextResponse(html, { headers: { "content-type": "text/html; charset=utf-8" } });
  }
  const b = await loadInvBundle(id);
  if (!b) return NextResponse.json({ error: "غير موجود" }, { status: 404 });
  const pir = buildPir(b);
  if (format === "md") {
    return new NextResponse(pirToMarkdown(pir), { headers: { "content-type": "text/markdown; charset=utf-8", "content-disposition": `attachment; filename="nexus-${id}-pir.md"` } });
  }
  return NextResponse.json(pir);
}

/** تسجيل إجراء المراجعة في الخط الزمني (صلاحية pir_review) */
export async function POST(req: Request, { params }: Ctx) {
  const id = Number((await params).id);
  const g = await gate(req, "pir_review", { investigationId: id });
  if (g) return g;
  let body: { notes?: string } = {};
  try {
    body = await req.json();
  } catch {
    /* empty */
  }
  await pushTimeline(id, "pir", (body.notes ?? "مراجعة ما بعد التشغيل").slice(0, 300));
  return NextResponse.json({ ok: true });
}

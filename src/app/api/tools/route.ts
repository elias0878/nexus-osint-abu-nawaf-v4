import { NextResponse } from "next/server";
import { actorOf, gate } from "@/lib/authz";
import { DOWNLOADABLE_PACKS, findPack } from "@/lib/engine/downloadable-packs";
import { getJob, listJobs, runBatch, runJob, toolsEnvSnapshot, toolsStatus, type JobKind } from "@/lib/engine/tool-jobs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 120;

const KINDS: JobKind[] = ["install", "reinstall", "uninstall", "toggle", "test", "verify"];

export async function GET(req: Request) {
  const sp = new URL(req.url).searchParams;
  if (sp.get("job")) {
    const g = await gate(req, "export");
    if (g) return g;
    return NextResponse.json({ job: getJob(sp.get("job")!) ?? null });
  }
  const g = await gate(req, "export");
  if (g) return g;
  const tools = await toolsStatus();
  return NextResponse.json({
    tools,
    jobs: listJobs(),
    env: { ...toolsEnvSnapshot(), serverless: Boolean(process.env.VERCEL) },
  });
}

export async function POST(req: Request) {
  let body: {
    bin?: string;
    bins?: string[];
    all?: boolean;
    action?: JobKind;
    sampleInput?: string;
    sampleType?: string;
    enabled?: boolean;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "طلب غير صالح" }, { status: 400 });
  }
  const action = body.action as JobKind;
  if (!KINDS.includes(action)) return NextResponse.json({ error: "إجراء غير معروف" }, { status: 400 });
  const isWrite = action === "install" || action === "reinstall" || action === "uninstall" || action === "toggle";
  const g = await gate(req, isWrite ? "edit_settings" : "export", {
    payload: { bin: body.bin ?? body.bins ?? "all", action },
    reason: `إدارة حزم الاستخبارات: ${action}`,
  });
  if (g) return g;

  if (body.all || Array.isArray(body.bins)) {
    const targets = body.all
      ? DOWNLOADABLE_PACKS.map((p) => p.id)
      : (body.bins ?? []).map(String).filter((b) => Boolean(findPack(b)));
    if (!targets.length) return NextResponse.json({ error: "لا حزم صالحة" }, { status: 400 });
    const batchKind = action === "uninstall" ? "uninstall" : action === "reinstall" ? "reinstall" : "install";
    const r = await runBatch(targets, batchKind, actorOf(req));
    return NextResponse.json({ ok: r.ok, results: r.results, rest: [], done: targets.length, total: targets.length });
  }

  const bin = String(body.bin ?? "");
  if (!findPack(bin)) return NextResponse.json({ error: "حزمة غير معروفة" }, { status: 400 });
  try {
    const job = await runJob(bin, action, actorOf(req), {
      sampleInput: body.sampleInput,
      sampleType: body.sampleType,
      enabled: body.enabled,
    });
    return NextResponse.json({ ok: job.state === "ok", job });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}

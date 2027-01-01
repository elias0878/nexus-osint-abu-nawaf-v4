// مدير حزم الاستخبارات القابلة للتنزيل (ترقية v4):
// استُبدلت حزم Python/Perl الثقيلة (350MB في /tmp) بـ 10 حزم استخبارات خفيفة وسريعة (<2MB إجمالاً)،
// تُحفظ حالتها في قاعدة البيانات وتظهر مباشرة كوحدات مستقلة في التحقيقات و RunModal والصفحة الرئيسية.
import { randomUUID } from "node:crypto";
import {
  DOWNLOADABLE_PACKS,
  PACKS_CACHE_DIR,
  findPack,
  installPack,
  loadPacksState,
  runPackSandboxTest,
  togglePack,
  uninstallPack,
} from "./downloadable-packs";

export type JobKind = "install" | "reinstall" | "uninstall" | "toggle" | "test" | "verify";
export type JobState = "running" | "ok" | "error";

export interface ToolJob {
  id: string;
  bin: string;
  kind: JobKind;
  state: JobState;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  actor: string;
  lines: string[];
  error?: string;
  sandboxResult?: unknown;
}

const g = globalThis as typeof globalThis & { __nexusToolJobs?: Map<string, ToolJob> };
const JOBS = (g.__nexusToolJobs ??= new Map());

export function getJob(id: string): ToolJob | undefined {
  return JOBS.get(id);
}

export function listJobs(bin?: string): ToolJob[] {
  const all = [...JOBS.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return bin ? all.filter((j) => j.bin === bin).slice(0, 8) : all.slice(0, 40);
}

export async function runJob(
  idOrBin: string,
  kind: JobKind,
  actor: string,
  extra?: { sampleInput?: string; sampleType?: string; enabled?: boolean },
): Promise<ToolJob> {
  const pack = findPack(idOrBin);
  if (!pack) throw new Error(`حزمة غير معروفة: ${idOrBin}`);

  const job: ToolJob = {
    id: randomUUID(),
    bin: pack.id,
    kind,
    state: "running",
    startedAt: new Date().toISOString(),
    actor,
    lines: [],
  };
  JOBS.set(job.id, job);
  if (JOBS.size > 80) {
    const oldest = [...JOBS.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt))[0];
    if (oldest && oldest.state !== "running") JOBS.delete(oldest.id);
  }

  const push = (m: string) => {
    job.lines.push(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
  };
  const t0 = Date.now();
  try {
    if (kind === "install" || kind === "reinstall") {
      push(`بدء ${kind === "reinstall" ? "إعادة تثبيت" : "تثبيت"} «${pack.titleAr}»…`);
      const res = await installPack(pack.id);
      push(res.detail);
      push(`تم تسجيل الوحدة (${pack.id}) في محرك العمليات و RunModal والصفحة الرئيسية.`);
      job.state = "ok";
    } else if (kind === "uninstall") {
      push(`إزالة حزمة «${pack.titleAr}»…`);
      await uninstallPack(pack.id);
      push(`أُزيلت الحزمة وأُلغي تفعيلها من العمليات التلقائية.`);
      job.state = "ok";
    } else if (kind === "toggle") {
      const res = await togglePack(pack.id, extra?.enabled);
      push(res.entry.enabled ? `✓ فُعّلت الوحدة (${pack.id}) للعمل في التحقيقات` : `⏸ عُطّلت الوحدة (${pack.id}) مؤقتاً`);
      job.state = "ok";
    } else if (kind === "verify") {
      const st = await loadPacksState(true);
      const entry = st[pack.id];
      if (!entry?.installed) throw new Error("الحزمة غير مثبّتة بعد — اضغط «تثبيت» أولاً");
      push(`✓ الحزمة مثبّتة (${entry.version ?? "4.0.0"}) · عدد القواعد: ${entry.rulesCount ?? 1} · الحالة: ${entry.enabled !== false ? "مفعّلة" : "معطّلة"}`);
      job.state = "ok";
    } else if (kind === "test") {
      const inp = extra?.sampleInput?.trim() || pack.sampleInput;
      push(`اختبار تشغيلي حيّ لوحدة (${pack.id}) على الهدف التجريبي: «${inp}»…`);
      const res = await runPackSandboxTest(pack.id, extra?.sampleInput, extra?.sampleType);
      job.sandboxResult = res;
      if (!res.ok) throw new Error(res.error ?? "فشل الاختبار الحي");
      push(`✓ نجح الفحص خلال ${(res.durationMs / 1000).toFixed(2)}ث — استُخرج ${res.candidatesCount} مرشّح.`);
      job.state = "ok";
    }
  } catch (e) {
    job.state = "error";
    job.error = e instanceof Error ? e.message : String(e);
    push(`✗ خطأ: ${job.error}`);
  } finally {
    job.finishedAt = new Date().toISOString();
    job.durationMs = Date.now() - t0;
  }
  return job;
}

export async function runBatch(
  targets: string[],
  kind: "install" | "reinstall" | "uninstall",
  actor: string,
): Promise<{ ok: boolean; results: { bin: string; ok: boolean; error?: string; durationMs?: number }[] }> {
  const results: { bin: string; ok: boolean; error?: string; durationMs?: number }[] = [];
  for (const b of targets) {
    const j = await runJob(b, kind, actor);
    results.push({ bin: b, ok: j.state === "ok", error: j.error, durationMs: j.durationMs });
  }
  return { ok: results.every((r) => r.ok), results };
}

export interface ToolStatusRow {
  id: string;
  bin: string;
  name: string;
  titleAr: string;
  badge: string;
  category: string;
  catalog: number[];
  accepts: string[];
  method: string;
  sizeNote: string;
  description: string;
  sampleInput: string;
  sampleType: string;
  installed: boolean;
  enabled: boolean;
  managed: boolean;
  path: string | null;
  source: "pack" | "none";
  version: string | null;
  rulesCount: number;
  installedAt: string | null;
  lastTestAt: string | null;
  lastTestOk: boolean | null;
  lastTestNote: string | null;
  installable: boolean;
  running: ToolJob | null;
  lastJob: ToolJob | null;
}

export async function toolsStatus(): Promise<ToolStatusRow[]> {
  const st = await loadPacksState();
  return DOWNLOADABLE_PACKS.map((p) => {
    const e = st[p.id];
    const jobs = listJobs(p.id);
    const running = jobs.find((j) => j.state === "running") ?? null;
    const installed = Boolean(e?.installed);
    const enabled = Boolean(e?.installed && e.enabled !== false);
    return {
      id: p.id,
      bin: p.id,
      name: p.name,
      titleAr: p.titleAr,
      badge: p.badge,
      category: p.category,
      catalog: p.catalogIds,
      accepts: p.accepts,
      method: "native-pack",
      sizeNote: p.sizeEstimate,
      description: p.description,
      sampleInput: p.sampleInput,
      sampleType: p.sampleType,
      installed,
      enabled,
      managed: installed,
      path: installed ? `nexus-pack://${p.id}` : null,
      source: installed ? "pack" : "none",
      version: e?.version ?? null,
      rulesCount: e?.rulesCount ?? 0,
      installedAt: e?.installedAt ?? null,
      lastTestAt: e?.lastTestAt ?? null,
      lastTestOk: e?.lastTestOk ?? null,
      lastTestNote: e?.lastTestNote ?? null,
      installable: true,
      running,
      lastJob: jobs[0] ?? null,
    };
  });
}

export function toolsEnvSnapshot() {
  return {
    root: PACKS_CACHE_DIR,
    engine: "NEXUS Native & WASM Packs v4 (Zero Hosting Bloat)",
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    totalPacks: DOWNLOADABLE_PACKS.length,
  };
}

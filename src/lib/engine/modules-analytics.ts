// وحدات التحليل والمحركات الخارجية
// #92-95/#99 NetworkX·pyvis·pnat·evidence-graph · #1 OsintHunter alias families · جسر CLI (#2/#3/#6/#10/#29/#37/#38/#43-45/#50/#51/#61/#70/#75) · #5/#96 MCP
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { edges as edgesT, entities as entitiesT } from "@/db/schema";
import { ACCOUNT_TYPES } from "@/lib/detect";
import { EXTERNAL_TOOLS, detectTools, loadEngines, mcpClient, runCli } from "./external";
import { dedupeCandidates, urlToCandidate } from "./helpers";
import { ensureSpace, ensureToolsReady } from "./runtime-tools";
import { fail, ok, type Candidate, type ModuleDef } from "./types";
import { dHashDistance, handleEntropy, http } from "./util";

/* =============================== تحليلات الرسم (NetworkX-style) =============================== */

export interface GraphMetrics {
  nodes: number;
  edges: number;
  components: number;
  giant_component_ratio: number;
  density: number;
  degree: Map<number, number>;
  betweenness: Map<number, number>;
  pagerank: Map<number, number>;
  community: Map<number, number>;
}

export function computeGraphMetrics(nodeIds: number[], links: { source: number; target: number }[]): GraphMetrics {
  const adj = new Map<number, Set<number>>();
  for (const n of nodeIds) adj.set(n, new Set());
  let m = 0;
  for (const l of links) {
    if (!adj.has(l.source) || !adj.has(l.target) || l.source === l.target) continue;
    if (!adj.get(l.source)!.has(l.target)) m++;
    adj.get(l.source)!.add(l.target);
    adj.get(l.target)!.add(l.source);
  }
  const N = nodeIds.length;
  const degree = new Map<number, number>();
  for (const [k, v] of adj) degree.set(k, N > 1 ? v.size / (N - 1) : 0);

  // المكوّنات المتصلة
  const comp = new Map<number, number>();
  let cIdx = 0;
  let giant = 0;
  for (const n of nodeIds) {
    if (comp.has(n)) continue;
    const stack = [n];
    comp.set(n, cIdx);
    let size = 0;
    while (stack.length) {
      const x = stack.pop()!;
      size++;
      for (const y of adj.get(x) ?? []) if (!comp.has(y)) {
        comp.set(y, cIdx);
        stack.push(y);
      }
    }
    giant = Math.max(giant, size);
    cIdx++;
  }

  // Betweenness (Brandes) — مع عيّنة مصادر للرسوم الكبيرة
  const bc = new Map<number, number>(nodeIds.map((n) => [n, 0]));
  const sources = N > 600 ? nodeIds.filter((_, i) => i % Math.ceil(N / 600) === 0) : nodeIds;
  for (const s of sources) {
    const S: number[] = [];
    const P = new Map<number, number[]>();
    const sigma = new Map<number, number>();
    const dist = new Map<number, number>();
    for (const n of nodeIds) {
      P.set(n, []);
      sigma.set(n, 0);
      dist.set(n, -1);
    }
    sigma.set(s, 1);
    dist.set(s, 0);
    const Q = [s];
    let qi = 0;
    while (qi < Q.length) {
      const v = Q[qi++];
      S.push(v);
      for (const w of adj.get(v) ?? []) {
        if (dist.get(w)! < 0) {
          Q.push(w);
          dist.set(w, dist.get(v)! + 1);
        }
        if (dist.get(w) === dist.get(v)! + 1) {
          sigma.set(w, sigma.get(w)! + sigma.get(v)!);
          P.get(w)!.push(v);
        }
      }
    }
    const delta = new Map<number, number>(nodeIds.map((n) => [n, 0]));
    while (S.length) {
      const w = S.pop()!;
      for (const v of P.get(w)!) delta.set(v, delta.get(v)! + (sigma.get(v)! / sigma.get(w)!) * (1 + delta.get(w)!));
      if (w !== s) bc.set(w, bc.get(w)! + delta.get(w)!);
    }
  }
  const scale = N > 2 ? 1 / (((N - 1) * (N - 2)) / 2) : 1;
  const sampleFix = N / sources.length;
  for (const [k, v] of bc) bc.set(k, (v / 2) * scale * sampleFix);

  // PageRank (مؤشر تمركز من عائلة eigenvector)
  const pr = new Map<number, number>(nodeIds.map((n) => [n, 1 / Math.max(1, N)]));
  for (let it = 0; it < 30; it++) {
    const nx = new Map<number, number>(nodeIds.map((n) => [n, (1 - 0.85) / Math.max(1, N)]));
    for (const [v, nbrs] of adj) {
      if (!nbrs.size) continue;
      const share = (0.85 * pr.get(v)!) / nbrs.size;
      for (const w of nbrs) nx.set(w, nx.get(w)! + share);
    }
    for (const [k, v] of nx) pr.set(k, v);
  }

  // المجتمعات (Label Propagation)
  const label = new Map<number, number>(nodeIds.map((n) => [n, n]));
  for (let it = 0; it < 12; it++) {
    let changed = false;
    for (const n of nodeIds) {
      const counts = new Map<number, number>();
      for (const w of adj.get(n) ?? []) counts.set(label.get(w)!, (counts.get(label.get(w)!) ?? 0) + 1);
      if (!counts.size) continue;
      let best = label.get(n)!;
      let bestC = -1;
      for (const [l, c] of counts) if (c > bestC || (c === bestC && l < best)) {
        best = l;
        bestC = c;
      }
      if (best !== label.get(n)) {
        label.set(n, best);
        changed = true;
      }
    }
    if (!changed) break;
  }
  const remap = new Map<number, number>();
  const community = new Map<number, number>();
  for (const [n, l] of label) {
    if (!remap.has(l)) remap.set(l, remap.size);
    community.set(n, remap.get(l)!);
  }
  return {
    nodes: N,
    edges: m,
    components: cIdx,
    giant_component_ratio: N ? Math.round((giant / N) * 1000) / 1000 : 0,
    density: N > 1 ? Math.round(((2 * m) / (N * (N - 1))) * 10000) / 10000 : 0,
    degree,
    betweenness: bc,
    pagerank: pr,
    community,
  };
}

/** تصدير GraphML (متوافق NetworkX/Gephi) */
export function toGraphML(
  ents: { id: number; type: string; value: string; label: string | null; confidence: number }[],
  links: { source: number; target: number; relation: string; module: string | null }[],
): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const out = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<graphml xmlns="http://graphml.graphdrawing.org/xmlns">',
    '  <key id="type" for="node" attr.name="type" attr.type="string"/>',
    '  <key id="value" for="node" attr.name="value" attr.type="string"/>',
    '  <key id="label" for="node" attr.name="label" attr.type="string"/>',
    '  <key id="relevance" for="node" attr.name="relevance" attr.type="int"/>',
    '  <key id="relation" for="edge" attr.name="relation" attr.type="string"/>',
    '  <key id="module" for="edge" attr.name="module" attr.type="string"/>',
    '  <graph id="nexus" edgedefault="directed">',
  ];
  for (const e of ents) {
    out.push(`    <node id="n${e.id}"><data key="type">${esc(e.type)}</data><data key="value">${esc(e.value)}</data><data key="label">${esc(e.label ?? "")}</data><data key="relevance">${e.confidence}</data></node>`);
  }
  links.forEach((l, i) => out.push(`    <edge id="e${i}" source="n${l.source}" target="n${l.target}"><data key="relation">${esc(l.relation)}</data><data key="module">${esc(l.module ?? "")}</data></edge>`));
  out.push("  </graph>", "</graphml>");
  return out.join("\n");
}

async function invIdOf(entityId: number): Promise<number | null> {
  const r = await db.select({ inv: entitiesT.investigationId }).from(entitiesT).where(eq(entitiesT.id, entityId)).limit(1);
  return r[0]?.inv ?? null;
}

const graphAnalytics: ModuleDef = {
  id: "graph_analytics",
  name: "تحليل شبكة الأدلة (NetworkX-style: تمركز · مجتمعات · مكوّنات)",
  category: "analysis",
  accepts: [],
  post: true,
  description:
    "يحسب على رسم التحقيق: تمركز الدرجة، البينية Betweenness (Brandes)، PageRank (عائلة Eigenvector)، المجتمعات (Label Propagation)، المكوّنات المتصلة ونسبة المكوّن العملاق، ويكتب مؤشر التمركز في كل كيان كإشارة ارتباط إضافية لبوابة الصلة (E-04/P-11)، ويُصدَّر الرسم GraphML ومخطط أدلة (n5za).",
  async run(ctx) {
    const inv = await invIdOf(ctx.entity.id);
    if (!inv) return fail("تعذّر تحديد التحقيق");
    const ents = await db.select({ id: entitiesT.id, type: entitiesT.type, value: entitiesT.value, label: entitiesT.label, data: entitiesT.data, ignored: entitiesT.ignored }).from(entitiesT).where(eq(entitiesT.investigationId, inv));
    const live = ents.filter((e) => !e.ignored && e.data?.origin !== "friend");
    const links = await db.select({ source: edgesT.source, target: edgesT.target }).from(edgesT).where(eq(edgesT.investigationId, inv));
    const g = computeGraphMetrics(live.map((e) => e.id), links);
    const byId = new Map(live.map((e) => [e.id, e]));
    const top = (m: Map<number, number>, n = 10) =>
      Array.from(m.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, n)
        .map(([id, v]) => ({ id, type: byId.get(id)?.type, value: byId.get(id)?.value, label: byId.get(id)?.label, score: Math.round(v * 10000) / 10000 }));
    const communities: Record<number, number> = {};
    for (const c of g.community.values()) communities[c] = (communities[c] ?? 0) + 1;
    // كتابة مؤشر التمركز لأعلى 150 كياناً
    const ranked = Array.from(g.pagerank.entries()).sort((a, b) => b[1] - a[1]).slice(0, 150);
    const maxPr = ranked[0]?.[1] ?? 1;
    for (const [id, v] of ranked) {
      const patch = { centrality: { pagerank: Math.round((v / maxPr) * 100), betweenness: Math.round((g.betweenness.get(id) ?? 0) * 10000) / 10000, degree: Math.round((g.degree.get(id) ?? 0) * 1000) / 1000, community: g.community.get(id) } };
      await db.update(entitiesT).set({ data: sql`${entitiesT.data} || ${JSON.stringify(patch)}::jsonb` }).where(eq(entitiesT.id, id));
    }
    return ok(
      {
        nodes: g.nodes,
        edges: g.edges,
        density: g.density,
        components: g.components,
        giant_component_ratio: g.giant_component_ratio,
        communities_count: Object.keys(communities).length,
        community_sizes: Object.values(communities).sort((a, b) => b - a).slice(0, 15),
        top_degree: top(g.degree),
        top_betweenness: top(g.betweenness),
        top_pagerank: top(g.pagerank),
        exports: ["graph.graphml (NetworkX/Gephi)", "evidence_graph.json (n5za-style)"],
      },
      [],
      { engine: "networkx-ts" },
    );
  },
};

/* =============================== #1 OsintHunter alias families =============================== */

const LEET: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b", "@": "a", $: "s" };
export function handleRoot(h: string): string {
  return h
    .toLowerCase()
    .replace(/^@/, "")
    .split("@")[0]
    .replace(/[0-9@$]/g, (c) => (/[0-9]$/.test(h) && /\d/.test(c) ? c : LEET[c] ?? c))
    .replace(/[._\-]/g, "")
    .replace(/(official|real|the|its|iam|hq|tv|yt)$/g, "")
    .replace(/^(the|real|iam|its)/g, "")
    .replace(/\d+$/g, "");
}

/** مسافة Damerau-Levenshtein المقيّدة (تبديل حرفين متجاورين = خطوة واحدة) */
export function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const d: number[][] = Array.from({ length: m + 1 }, (_, i) => Array.from({ length: n + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++) {
      const c = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + c);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  return d[m][n];
}

/** معرّفان متقاربان: نفس البادئة (≥3) وفرق تحرير صغير — مثل o2xt7 / o2xvt / o2xv0 */
function nearHandles(a: string, b: string): number | null {
  const x = a.toLowerCase().replace(/[._\-]/g, "");
  const y = b.toLowerCase().replace(/[._\-]/g, "");
  if (x === y || Math.min(x.length, y.length) < 5) return null;
  let p = 0;
  while (p < x.length && p < y.length && x[p] === y[p]) p++;
  if (p < 3) return null;
  const dist = editDistance(x, y);
  const limit = Math.min(x.length, y.length) >= 8 ? 2 : Math.min(x.length, y.length) >= 5 && p >= 3 ? 2 : 1;
  return dist <= limit ? dist : null;
}

function handleOf(type: string, value: string, data: Record<string, unknown>): string {
  if (type === "account") {
    try {
      const u = new URL(value);
      const seg = u.pathname.split("/").filter(Boolean).pop() ?? "";
      return seg.replace(/^@/, "") || u.hostname.split(".")[0];
    } catch {
      return value;
    }
  }
  return String(data?.handle ?? value).replace(/^@/, "");
}

const aliasFamilies: ModuleDef = {
  id: "alias_families",
  name: "عائلات الأسماء المستعارة (OsintHunter) + درجة ثقة 0-100",
  category: "analysis",
  accepts: [],
  post: true,
  description:
    "يجمّع الحسابات المكتشفة في «عائلات هوية» بجذر المعرّف (إزالة الأرقام/الفواصل/leet) والبصمة البصرية للصورة واسم العرض، ويعطي كل عائلة درجة ثقة 0-100 من التأكيدات المتقاطعة — لفصل الهوية الحقيقية عن الضجيج (E-04).",
  async run(ctx) {
    const ents = (await ctx.allEntities()).filter((e) => (ACCOUNT_TYPES.has(e.type) || e.type === "username") && e.data?.origin !== "friend" && !e.data?.suggested_by_platform);
    const parent = new Map<number, number>(ents.map((e) => [e.id, e.id]));
    const find = (x: number): number => (parent.get(x) === x ? x : (parent.set(x, find(parent.get(x)!)), parent.get(x)!));
    const union = (a: number, b: number) => parent.set(find(a), find(b));
    const roots = new Map<string, number>();
    const names = new Map<string, number>();
    const info = ents.map((e) => ({ e, h: handleOf(e.type, e.value, e.data), root: handleRoot(handleOf(e.type, e.value, e.data)), dh: String(e.data?.avatarDhash ?? ""), name: String(e.data?.displayName ?? e.label ?? "").toLowerCase().trim() }));
    for (const x of info) {
      if (x.root.length >= 3) {
        if (roots.has(x.root)) union(x.e.id, roots.get(x.root)!);
        else roots.set(x.root, x.e.id);
      }
      if (x.name.length >= 5 && x.name.includes(" ")) {
        if (names.has(x.name)) union(x.e.id, names.get(x.name)!);
        else names.set(x.name, x.e.id);
      }
    }
    const nearPairs: { a: string; b: string; dist: number }[] = [];
    for (let i = 0; i < info.length; i++)
      for (let j = i + 1; j < info.length; j++) {
        if (info[i].dh && info[j].dh && dHashDistance(info[i].dh, info[j].dh) <= 6) union(info[i].e.id, info[j].e.id);
        // معرّفات متقاربة جداً: تُجمع فقط إن كان أحدهما مؤكّداً/بذرة (لمنع ضم غرباء بمعرّفات متشابهة)
        const nd = nearHandles(info[i].h, info[j].h);
        const anchored = info[i].e.depth === 0 || info[j].e.depth === 0 || info[i].e.data?.corroborated === true || info[j].e.data?.corroborated === true;
        if (nd != null && anchored) {
          union(info[i].e.id, info[j].e.id);
          nearPairs.push({ a: info[i].h, b: info[j].h, dist: nd });
        }
      }
    // البذور المُدخلة معاً في تحقيق واحد يقرّ المحقق بأنها للهدف نفسه
    const seedIds = info.filter((x) => x.e.depth === 0).map((x) => x.e.id);
    for (let k = 1; k < seedIds.length; k++) union(seedIds[0], seedIds[k]);
    const groups = new Map<number, typeof info>();
    for (const x of info) {
      const r = find(x.e.id);
      if (!groups.has(r)) groups.set(r, []);
      groups.get(r)!.push(x);
    }
    const families = Array.from(groups.values())
      .filter((g) => g.length >= 2)
      .map((g) => {
        const corr = g.filter((x) => x.e.data?.corroborated).length;
        const unconfirmed = g.length - corr;
        // الثقة تقيس الأدلة المتقاطعة لا الحجم: تطابق المعرّف وحده (حسابات غير مؤكّدة) لا يرفع العائلة إلى «عالية»
        const avgConf = g.reduce((s, x) => s + Number(x.e.data?.corroborated ? (x.e.confidence ?? 50) : Math.min(50, Number(x.e.confidence ?? 50))), 0) / g.length;
        const sameAvatar = g.some((a) => g.some((b) => a !== b && a.dh && b.dh && dHashDistance(a.dh, b.dh) <= 6));
        const sameName = new Set(g.map((x) => x.name).filter(Boolean)).size === 1 && g[0].name;
        const entropy = Math.max(...g.map((x) => handleEntropy(x.h)));
        const score = Math.min(100, Math.round(avgConf * 0.5 + (corr / g.length) * 30 + Math.min(corr, 3) * 4 + (sameAvatar ? 15 : 0) + (sameName ? 8 : 0) + (entropy >= 70 ? 8 : 0) - Math.min(20, unconfirmed * 3)));
        return {
          root: g[0].root,
          size: g.length,
          score,
          band: score >= 75 ? "عالية" : score >= 50 ? "متوسطة" : "ضعيفة",
          corroborated: corr,
          signals: [
            corr ? `${corr} مؤكّد` : null,
            unconfirmed ? `${unconfirmed} تطابق معرّف غير مؤكّد — راجعها` : null,
            sameAvatar ? "نفس الصورة" : null,
            sameName ? "نفس الاسم" : null,
            entropy >= 70 ? "معرّف نادر" : null,
            g.filter((x) => x.e.depth === 0).length >= 2 ? `${g.filter((x) => x.e.depth === 0).length} بذور مُدخلة معاً` : null,
            ...nearPairs.filter((p) => g.some((x) => x.h === p.a) && g.some((x) => x.h === p.b)).slice(0, 4).map((p) => `معرّفات متقاربة ${p.a}≈${p.b} (فرق ${p.dist})`),
          ].filter(Boolean),
          members: g
            .map((x) => ({ id: x.e.id, type: x.e.type, value: x.e.value, handle: x.h, platform: x.e.data?.platform ?? x.e.label, confidence: x.e.confidence, confirmed: Boolean(x.e.data?.corroborated), name: x.e.data?.displayName ?? null }))
            .sort((a, b) => Number(b.confirmed) - Number(a.confirmed)),
        };
      })
      .sort((a, b) => b.score - a.score);
    return ok({ accounts_analyzed: ents.length, families_count: families.length, families: families.slice(0, 40) }, [], { engine: "alias-families" });
  },
};

/* =============================== جسر أدوات CLI =============================== */

function baseConfFor(u: string, focus: string) {
  const ent = handleEntropy(u);
  return { conf: ent >= 75 ? 58 : ent >= 58 ? 50 : 40, emit: ent >= (focus === "strict" ? 72 : focus === "balanced" ? 58 : 45) };
}

const externalTools: ModuleDef = {
  id: "external_tools",
  name: "جسر الأدوات المحلية (NEXUS_TOOLS_PATH)",
  category: "engines",
  accepts: ["username", "email", "phone", "domain", "youtube_channel", "image"],
  acceptsValue: (_, t) => Boolean(process.env.NEXUS_TOOLS_PATH?.trim() && EXTERNAL_TOOLS.some((x) => x.accepts.includes(t) && detectTools()[x.bin])),
  description:
    "يكشف أدوات النظام الخارجية المضافة صراحة عبر NEXUS_TOOLS_PATH فقط؛ بينما تعمل حزم الاستخبارات القابلة للتنزيل (dl_*) كوحدات مستقلة مباشرة وسريعة.",
  async run(ctx) {
    if (!ctx.opts.useLocalEngines) return ok({ skipped: "المحركات المحلية معطّلة في إعدادات التحقيق", unavailable: true, outcome: "unavailable" });
    const t = ctx.entity.type;
    const v = ctx.entity.value.replace(/^@/, "");
    const applicable = EXTERNAL_TOOLS.filter((x) => x.accepts.includes(t));
    const bins = detectTools();
    const installed = applicable.filter((x) => bins[x.bin]);
    if (!installed.length) {
      return ok({ skipped: `لا أدوات مثبّتة لنوع ${t}`, unavailable: true, outcome: "unavailable", missing: applicable.map((x) => ({ tool: x.name, install: x.install })) });
    }
    const focus = ctx.opts.scope.focus;
    // P-24: ENOSPC كان يقتل الوحدة نهائياً (mkdtemp فشل لامتلاء /tmp على serverless) —
    // ننظّف بقايا جلسات سابقة (أقدم من 10 دقائق كي لا نمسّ جلسات تعمل الآن) ونضمن مساحة قبل الإنشاء
    try {
      for (const e of await fs.readdir(os.tmpdir(), { withFileTypes: true })) {
        if (!e.isDirectory() || !e.name.startsWith("nexus-ext-")) continue;
        const p = path.join(os.tmpdir(), e.name);
        const st = await fs.stat(p).catch(() => null);
        if (st && Date.now() - st.mtimeMs > 600_000) await fs.rm(p, { recursive: true, force: true }).catch(() => {});
      }
    } catch {
      /* noop */
    }
    await ensureSpace(50);
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-ext-"));
    // أدوات الجسر (Python/Go) بطيئة البدء على serverless — نمنحها سالب 8ث لحفظ هامش الإنهاء
    const budget = Math.max(20, Math.min(150, ctx.opts.moduleTimeoutSec - 8));
    const tmo = budget * 1000;
    const results: Record<string, unknown> = {};
    const cands: Candidate[] = [];
    const accountUrls: { url: string; tool: string }[] = [];
    try {
      await Promise.all(
        installed.map(async (tool) => {
          const bin = bins[tool.bin]!;
          const o = { timeoutMs: tmo, signal: ctx.signal, cwd: tmp };
          try {
            if (tool.bin === "maigret") {
              const top = focus === "strict" ? 250 : focus === "balanced" ? 500 : 1500;
              const r = await runCli(bin, [v, "--json", "simple", "--folderoutput", tmp, "--no-color", "--no-progressbar", "--no-recursion", "--timeout", "12", "--retries", "0", "--top-sites", String(top), "-n", "60"], o);
              const file = (await fs.readdir(tmp)).find((f) => f.startsWith("report_") && f.endsWith("_simple.json"));
              const j = file
                ? (JSON.parse(await fs.readFile(path.join(tmp, file), "utf8").catch(() => "{}")) as Record<string, { url_user?: string; status?: { status?: string; url?: string } }>)
                : {};
              const found = Object.entries(j).filter(([, x]) => x?.status?.status === "Claimed").map(([site, x]) => ({ site, url: x.url_user ?? x.status?.url ?? "" }));
              found.forEach((f) => f.url && accountUrls.push({ url: f.url, tool: "maigret" }));
              results.maigret = { top_sites: top, found: found.length, accounts: found.slice(0, 200), exit: r.code };
            } else if (tool.bin === "sherlock") {
              // قائمة مواقع إنتاجية مركزة (فحص 400+ موقعاً لا يكتمل داخل مهلة الوحدة على serverless):
              // أكبر الشبكات + المنصات العربية + المنصات التقنية — تُغطى البقية عبر maigret/blackbird
              const sites = ["TikTok","Instagram","Twitter","Facebook","GitHub","Reddit","YouTube","Pinterest","Telegram","Snapchat","Twitch","Steam","Spotify","SoundCloud","Medium","Tumblr","VK","Flickr","DeviantArt","Discord","HackerNews","Keybase","AboutMe","Gravatar","Linktree","Duolingo","Roblox","Chess","Codecademy","Behance","Dribbble","Kaggle","Replit","Fiverr","Freelancer","Upwork","Xing","Mastodon","Threads","Bluesky","TruthSocial","Rumble","Bilibili","Vimeo","Dailymotion","Bandcamp","Shutterstock","Wattpad","Goodreads","Letterboxd"];
              const args = [v, "--print-found", "--no-color", "--timeout", "10", "--folderoutput", tmp];
              for (const st of sites) args.push("--site", st);
              const r = await runCli(bin, args, o);
              const found = Array.from(r.stdout.matchAll(/^\[\+\]\s*([^:]+):\s*(https?:\/\/\S+)/gm)).map((m) => ({ site: m[1].trim(), url: m[2] }));
              found.forEach((f) => accountUrls.push({ url: f.url, tool: "sherlock" }));
              results.sherlock = { found: found.length, accounts: found.slice(0, 200), exit: r.code, partial: r.code !== 0 && found.length > 0 };
            } else if (tool.bin === "socialscan") {
              const out = path.join(tmp, "socialscan.json");
              const r = await runCli(bin, [v, "--json", out], o);
              const j = JSON.parse(await fs.readFile(out, "utf8").catch(() => "[]")) as { platform?: string; available?: boolean; valid?: boolean; success?: boolean }[];
              const taken = (Array.isArray(j) ? j : []).filter((x) => x.success && x.valid && x.available === false).map((x) => x.platform);
              results.socialscan = { taken, checked: Array.isArray(j) ? j.length : 0, exit: r.code };
            } else if (tool.bin === "holehe") {
              const r = await runCli(bin, [v, "--only-used", "--no-color", "--no-clear", "-T", "12"], o);
              const used = Array.from(r.stdout.matchAll(/^\[\+\]\s*(\S+)/gm)).map((m) => m[1]).filter((s) => s.includes("."));
              results.holehe = { used_on: used, count: used.length, exit: r.code, partial: r.code !== 0 && used.length > 0 };
            } else if (tool.bin === "dnstwist") {
              const r = await runCli(bin, ["--registered", "--format", "json", v], o);
              const j = JSON.parse(r.stdout || "[]") as { fuzzer?: string; domain?: string; dns_a?: string[]; dns_mx?: string[] }[];
              results.dnstwist = { registered: j.length, items: j.slice(0, 150) };
            } else if (tool.bin === "waymore") {
              const out = path.join(tmp, "waymore.txt");
              const r = await runCli(bin, ["-i", v, "-mode", "U", "-oU", out, "-l", "2000", "-xvt", "-t", "20", "-p", "3"], o);
              const lines = (await fs.readFile(out, "utf8").catch(() => "")).split("\n").filter(Boolean);
              results.waymore = { urls: lines.length, sample: lines.slice(0, 80), exit: r.code };
            } else if (tool.bin === "gau") {
              const r = await runCli(bin, ["--subs", v], o);
              const lines = r.stdout.split("\n").filter(Boolean);
              results.gau = { urls: lines.length, sample: lines.slice(0, 80) };
            } else if (tool.bin === "subfinder") {
              const r = await runCli(bin, ["-d", v, "-silent"], o);
              results.subfinder = { subdomains: r.stdout.split("\n").filter(Boolean).slice(0, 400) };
            } else if (tool.bin === "theHarvester") {
              const r = await runCli(bin, ["-d", v, "-b", "crtsh,rapiddns,hackertarget,otx,urlscan", "-f", path.join(tmp, "th")], o);
              const j = JSON.parse(await fs.readFile(path.join(tmp, "th.json"), "utf8").catch(() => "{}")) as { emails?: string[]; hosts?: string[] };
              results.theHarvester = { emails: j.emails ?? [], hosts: (j.hosts ?? []).slice(0, 300), exit: r.code };
              for (const e of (j.emails ?? []).slice(0, 5)) cands.push({ type: "email", value: e, relation: "بريد من theHarvester", confidence: 55, origin: "infra", data: { via: "theHarvester" } });
            } else if (tool.bin === "yt-dlp") {
              const url = v.startsWith("UC") && v.length === 24 ? `https://www.youtube.com/channel/${v}/videos` : `https://www.youtube.com/@${v}/videos`;
              const r = await runCli(bin, ["--flat-playlist", "-J", "--playlist-end", "25", "--no-warnings", url], o);
              const j = JSON.parse(r.stdout || "{}") as { channel?: string; channel_id?: string; channel_follower_count?: number; description?: string; entries?: { id?: string; title?: string; duration?: number; view_count?: number }[] };
              results["yt-dlp"] = { channel: j.channel, channel_id: j.channel_id, followers: j.channel_follower_count, description: j.description?.slice(0, 1500), entries: (j.entries ?? []).slice(0, 25) };
            } else if (tool.bin === "exiftool") {
              const r0 = await http(ctx.entity.value, { timeout: 20000, signal: ctx.signal, maxBytes: 12_000_000 });
              if (r0.ok && r0.bytes) {
                const f = path.join(tmp, "img.bin");
                await fs.writeFile(f, r0.bytes);
                const r = await runCli(bin, ["-json", "-G1", "-n", f], o);
                results.exiftool = (JSON.parse(r.stdout || "[]") as unknown[])[0] ?? {};
              }
            } else if (tool.bin === "phoneinfoga") {
              const r = await runCli(bin, ["scan", "-n", v], o);
              results.phoneinfoga = { output: r.stdout.slice(0, 6000), exit: r.code };
            } else if (tool.bin === "ignorant") {
              const m = v.match(/^\+?(\d{1,3})(\d{6,})$/);
              if (m) {
                const r = await runCli(bin, [m[1], m[2], "--only-used", "--no-color", "--no-clear"], o);
                results.ignorant = { used_on: Array.from(r.stdout.matchAll(/^\[\+\]\s*(\S+)/gm)).map((x) => x[1]), exit: r.code };
              }
            } else if (tool.bin === "blackbird") {
              const r = await runCli(bin, t === "email" ? ["-e", v, "--no-update"] : ["-u", v, "--no-update"], o);
              const urls = Array.from(r.stdout.matchAll(/(https?:\/\/\S+)/g)).map((m) => m[1]);
              urls.forEach((u) => accountUrls.push({ url: u, tool: "blackbird" }));
              results.blackbird = { found: urls.length, urls: urls.slice(0, 200), exit: r.code };
            } else if (tool.bin === "gallery-dl") {
              const r = await runCli(bin, ["--dump-json", "--range", "1-20", v], o);
              results["gallery-dl"] = { output_bytes: r.stdout.length, exit: r.code };
            }
          } catch (e) {
            results[tool.bin] = { error: e instanceof Error ? e.message.slice(0, 200) : String(e) };
          }
        }),
      );
    } finally {
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
    if (t === "username") {
      const { conf, emit } = baseConfFor(v, focus);
      const counts = new Map<string, number>();
      for (const a of accountUrls) counts.set(a.url, (counts.get(a.url) ?? 0) + 1);
      // دليل الأدوات الحقيقية يتجاوز بوابة الانتروبيا: وجود حسابات مؤكدة بأداة كشف = دليل كافٍ للإصدار
      if (emit || accountUrls.length > 0) {
        // ثقة حقيقية: إجماع N أدوات = +8 لكل أداة إضافية فوق الأساس؛ أدوات كشف متخصصة (maigret/sherlock/blackbird) = +14 فوق الأساس
        const deepTools = ["maigret", "sherlock", "blackbird", "socialscan"];
        const deepFound = deepTools.reduce((a, tb) => a + (((results[tb] as { found?: number } | undefined)?.found) ?? 0), 0);
        const baseBoost = deepFound >= 3 ? 14 : deepFound >= 1 ? 8 : 0;
        for (const [u, n] of Array.from(counts.entries()).slice(0, 80)) {
          // الأدوات تفحص وجود الحساب فعلياً (HTTP حقيقي): الوجود مؤكّد؛ النسبة تُعاير بالانتروبيا والإجماع.
          // أرضية 62 = عتبة «strict» كي تدخل أدلة الأدوات الحقيقية التشعب بدل إسقاطها.
          const exists = n >= 1 ? 62 : 0;
          const score = Math.min(80, Math.max(exists, conf + baseBoost + (n - 1) * 8));
          const c = urlToCandidate(u, score, "handle_match", `أداة محلية (${n} أداة · وجود مؤكّد)`, { via: "external_tools", existence_checked: true });
          if (c) cands.push(c);
        }
      }
      results.candidates_emitted = emit || accountUrls.length > 0;
    }
    // تغذية التشعب: مخرجات الاستطلاع البنيوي تصبح مرشّحات حقيقية (نطاقات فرعية، مسارات، عناوين) — معلومات أعمق تُوسَّع
    type R = { subdomains?: string[]; sample?: string[]; hosts?: string[]; items?: { domain?: string }[]; emails?: string[] };
    const rsub = (results.subfinder ?? {}) as R;
    const rway = (results.waymore ?? {}) as R;
    const rgau = (results.gau ?? {}) as R;
    const rth = (results.theHarvester ?? {}) as R;
    const rdn = (results.dnstwist ?? {}) as R;
    const addDom = (dv: string, why: string, conf0: number) => {
      const clean = dv.trim().replace(/^\*?\./, "").split("/")[0].toLowerCase();
      if (!clean || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(clean) || clean === v.toLowerCase()) return;
      cands.push({ type: "domain", value: clean, relation: why, confidence: conf0, origin: "infra", data: { via: why.includes("theHarvester") ? "theHarvester" : why.includes("dnstwist") ? "dnstwist" : "subdomain-enum" } });
    };
    for (const d0 of (rsub.subdomains ?? []).slice(0, 60)) addDom(d0, "subfinder: نطاق فرعي", 62);
    for (const h0 of (rth.hosts ?? []).slice(0, 60)) addDom(h0, "theHarvester: مضيف", 58);
    for (const it of (rdn.items ?? []).slice(0, 25)) if (it?.domain) addDom(it.domain, "dnstwist: نطاق مشابه", 40);
    // مسارات/روابط أرشيفية غنية → كيانات url (Wayback/Gau) مفيدة للتوسّع
    const urlSeen = new Set<string>();
    for (const u0 of [...((rway.sample ?? []) as string[]), ...((rgau.sample ?? []) as string[])]) {
      if (!/^https?:\/\//.test(u0) || urlSeen.has(u0) || urlSeen.size >= 40) continue;
      urlSeen.add(u0);
      const c = urlToCandidate(u0, 45, "archive", "waymore/gau: رابط أرشيفي", { via: "waymore+gau" });
      if (c) cands.push(c);
    }
    for (const e0 of (rth.emails ?? []).slice(0, 10)) {
      cands.push({ type: "email", value: e0, relation: "theHarvester: بريد", confidence: 56, origin: "infra", data: { via: "theHarvester" } });
    }
    results.deep_feed = { subdomains: (rsub.subdomains ?? []).length, hosts: (rth.hosts ?? []).length, urls: urlSeen.size, emails: (rth.emails ?? []).length };
    return ok({ installed: installed.map((x) => x.name), missing: applicable.filter((x) => !bins[x.bin]).map((x) => ({ tool: x.name, install: x.install })), results }, dedupeCandidates(cands), { engine: `cli:${installed.map((x) => x.bin).join("+")}` });
  },
};

/* =============================== #5/#96 محرك MCP =============================== */

const MCP_PLAN: Record<string, { tool: string; arg: string }[]> = {
  domain: [
    { tool: "osint_domain_recon", arg: "domain" },
    { tool: "dns_email_security", arg: "domain" },
    { tool: "dns_srv_discover", arg: "domain" },
    { tool: "m365_tenant", arg: "domain" },
    { tool: "m365_userrealm", arg: "domain" },
  ],
  ip: [
    { tool: "bgp_ip", arg: "ip" },
    { tool: "geoip_lookup", arg: "ip" },
    { tool: "hackertarget_reverseip", arg: "ip" },
  ],
};

const mcpEngine: ModuleDef = {
  id: "mcp_engine",
  name: "المحركات البعيدة عبر MCP (osint-mcp-server: 21 أداة بلا مفتاح)",
  category: "engines",
  accepts: ["domain", "ip"],
  collect: "infra",
  description:
    "يستدعي أدوات خوادم MCP المضبوطة في «المحركات البعيدة» (افتراضياً npx osint-mcp-server): استطلاع النطاق المجمّع، أمن البريد SPF/DMARC/DKIM، خدمات SRV، مستأجر Microsoft 365، BGP/GeoIP والبحث العكسي عن IP — بلا مفاتيح.",
  async run(ctx) {
    if (!ctx.opts.useLocalEngines) return ok({ skipped: "المحركات المحلية/البعيدة معطّلة في إعدادات التحقيق" });
    const plan = MCP_PLAN[ctx.entity.type] ?? [];
    const engines = (await loadEngines()).filter((e) => e.enabled);
    if (!engines.length) return ok({ skipped: "لا محركات MCP مفعّلة" });
    const out: Record<string, unknown> = {};
    const used: string[] = [];
    for (const eng of engines) {
      const c = await mcpClient(eng.id);
      if (!c) continue;
      try {
        await c.start();
      } catch (e) {
        out[eng.id] = { error: `تعذّر الاتصال: ${e instanceof Error ? e.message : e}` };
        continue;
      }
      const available = new Set(c.tools.map((t) => t.name));
      const allowed = new Set(eng.autoTools?.length ? eng.autoTools : Array.from(available));
      for (const p of plan) {
        if (!available.has(p.tool) || !allowed.has(p.tool) || ctx.signal.aborted) continue;
        try {
          const r = await c.call(p.tool, { [p.arg]: ctx.entity.value }, 40_000);
          out[`${eng.id}:${p.tool}`] = r.json ?? r.text.slice(0, 4000);
          used.push(p.tool);
        } catch (e) {
          out[`${eng.id}:${p.tool}`] = { error: e instanceof Error ? e.message : String(e) };
        }
      }
    }
    if (!used.length && Object.keys(out).length && Object.values(out).every((x) => (x as { error?: string })?.error)) return fail(String((Object.values(out)[0] as { error?: string }).error));
    return ok({ engines: engines.map((e) => e.id), tools_called: used, results: out }, [], { engine: `mcp:${engines.map((e) => e.id).join("+")}` });
  },
};

export const ANALYTICS_MODULES: ModuleDef[] = [graphAnalytics, aliasFamilies, externalTools, mcpEngine];

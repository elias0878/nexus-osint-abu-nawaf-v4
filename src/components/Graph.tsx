"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ACCOUNT_TYPES, TYPE_COLORS, TYPE_ICONS, TYPE_LABELS, entityUrl } from "@/lib/detect";
import type { EdgeDTO, EntityDTO } from "@/lib/types";
import { buildThumbMap, type QuickActionCallbacks } from "@/components/QuickActionMenu";
import { RelBadge } from "@/components/ui";

export type GraphLayoutMode = "map" | "radial" | "tree" | "clusters";

interface Props {
  entities: EntityDTO[];
  edges: EdgeDTO[];
  selected: number[];
  onSelect: (id: number, multi: boolean) => void;
  mode?: "map" | "tree";
  height?: number;
  verifiedThreshold?: number;
  focusRequest?: { id: number; seq: number } | null;
  onQuickMenu?: (e: EntityDTO, coords: { x: number; y: number }, thumb?: string) => void;
  actions?: QuickActionCallbacks;
}

interface Pos {
  x: number;
  y: number;
}

const W = 1280;
const H = 760;
type View = { tx: number; ty: number; k: number };
const clampK = (k: number) => Math.max(0.16, Math.min(6.5, k));

type FilterGroup = "all" | "confirmed" | "accounts" | "media" | "identity" | "infra";

function categoryGroupOf(type: string): "accounts" | "media" | "identity" | "infra" {
  if (ACCOUNT_TYPES.has(type)) return "accounts";
  if (type === "image" || type === "video") return "media";
  if (["name", "email", "phone", "location", "username", "crypto"].includes(type)) return "identity";
  return "infra";
}

function computeForceLayout(ents: EntityDTO[], edges: EdgeDTO[]): Map<number, Pos> {
  const pos = new Map<number, Pos>();
  const byDepth = new Map<number, EntityDTO[]>();
  for (const e of ents) byDepth.set(e.depth, [...(byDepth.get(e.depth) ?? []), e]);
  for (const [d, list] of byDepth) {
    list.forEach((e, i) => {
      const ang = (i / Math.max(1, list.length)) * Math.PI * 2 + d * 0.65;
      const r = d === 0 ? (list.length === 1 ? 0 : 38 + i * 32) : 165 * d + (i % 3) * 24;
      pos.set(e.id, { x: W / 2 + Math.cos(ang) * r, y: H / 2 + Math.sin(ang) * r });
    });
  }
  const ids = ents.map((e) => e.id);
  const idx = new Map(ids.map((id, i) => [id, i]));
  const px = ids.map((id) => pos.get(id)!.x);
  const py = ids.map((id) => pos.get(id)!.y);
  const vx = new Float64Array(ids.length);
  const vy = new Float64Array(ids.length);
  const links = edges
    .filter((e) => idx.has(e.source) && idx.has(e.target))
    .map((e) => [idx.get(e.source)!, idx.get(e.target)!] as const);
  const n = ids.length;
  const iters = n > 300 ? 55 : n > 140 ? 110 : 185;
  for (let it = 0; it < iters; it++) {
    const cool = 1 - it / iters;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let dx = px[i] - px[j];
        let dy = py[i] - py[j];
        let d2 = dx * dx + dy * dy;
        if (d2 < 1) {
          dx = (i % 5) - 2.1;
          dy = (j % 5) - 2.1;
          d2 = dx * dx + dy * dy + 1;
        }
        if (d2 > 110000) continue;
        const f = (3800 / d2) * cool;
        const d = Math.sqrt(d2);
        vx[i] += (dx / d) * f;
        vy[i] += (dy / d) * f;
        vx[j] -= (dx / d) * f;
        vy[j] -= (dy / d) * f;
      }
    }
    for (const [a, b] of links) {
      const dx = px[b] - px[a];
      const dy = py[b] - py[a];
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const f = (d - 125) * 0.024;
      vx[a] += (dx / d) * f;
      vy[a] += (dy / d) * f;
      vx[b] -= (dx / d) * f;
      vy[b] -= (dy / d) * f;
    }
    for (let i = 0; i < n; i++) {
      if (ents[i].depth === 0 && byDepth.get(0)?.length === 1) {
        px[i] = W / 2;
        py[i] = H / 2;
        continue;
      }
      vx[i] += (W / 2 - px[i]) * 0.0028;
      vy[i] += (H / 2 - py[i]) * 0.0028;
      px[i] += Math.max(-20, Math.min(20, vx[i])) * 0.8;
      py[i] += Math.max(-20, Math.min(20, vy[i])) * 0.8;
      vx[i] *= 0.6;
      vy[i] *= 0.6;
    }
  }
  ids.forEach((id, i) => pos.set(id, { x: px[i], y: py[i] }));
  return pos;
}

function computeRadialLayout(ents: EntityDTO[]): Map<number, Pos> {
  const pos = new Map<number, Pos>();
  const byDepth = new Map<number, EntityDTO[]>();
  for (const e of ents) byDepth.set(e.depth, [...(byDepth.get(e.depth) ?? []), e]);
  const depths = [...byDepth.keys()].sort((a, b) => a - b);
  for (const d of depths) {
    const list = byDepth.get(d)!;
    if (d === 0 && list.length === 1) {
      pos.set(list[0].id, { x: W / 2, y: H / 2 });
      continue;
    }
    const radius = d === 0 ? 55 : 155 * d + Math.min(90, list.length * 2.2);
    list.forEach((e, idx) => {
      const angle = (idx / Math.max(1, list.length)) * Math.PI * 2 - Math.PI / 2;
      pos.set(e.id, {
        x: W / 2 + Math.cos(angle) * radius,
        y: H / 2 + Math.sin(angle) * radius,
      });
    });
  }
  return pos;
}

function computeClusterLayout(ents: EntityDTO[]): Map<number, Pos> {
  const pos = new Map<number, Pos>();
  const centers: Record<"seed" | "accounts" | "media" | "identity" | "infra", Pos> = {
    seed: { x: W / 2, y: H / 2 },
    accounts: { x: W * 0.24, y: H * 0.28 },
    identity: { x: W * 0.76, y: H * 0.28 },
    media: { x: W * 0.24, y: H * 0.74 },
    infra: { x: W * 0.76, y: H * 0.74 },
  };
  const buckets: Record<keyof typeof centers, EntityDTO[]> = {
    seed: [],
    accounts: [],
    identity: [],
    media: [],
    infra: [],
  };
  for (const e of ents) {
    if (e.depth === 0) buckets.seed.push(e);
    else buckets[categoryGroupOf(e.type)].push(e);
  }
  for (const [k, list] of Object.entries(buckets) as [keyof typeof centers, EntityDTO[]][]) {
    const c = centers[k];
    if (k === "seed" && list.length === 1) {
      pos.set(list[0].id, c);
      continue;
    }
    list.forEach((e, idx) => {
      const ring = Math.floor(idx / 10);
      const inRing = idx % 10;
      const countInRing = Math.min(10, list.length - ring * 10);
      const r = 46 + ring * 58;
      const ang = (inRing / Math.max(1, countInRing)) * Math.PI * 2;
      pos.set(e.id, { x: c.x + Math.cos(ang) * r, y: c.y + Math.sin(ang) * r });
    });
  }
  return pos;
}

function layoutTree(ents: EntityDTO[], edges: EdgeDTO[]): { pos: Map<number, Pos>; height: number } {
  const pos = new Map<number, Pos>();
  const parent = new Map<number, number>();
  const idset = new Set(ents.map((e) => e.id));
  for (const e of edges) {
    if (idset.has(e.source) && idset.has(e.target) && !parent.has(e.target) && e.source !== e.target) {
      parent.set(e.target, e.source);
    }
  }
  const children = new Map<number, EntityDTO[]>();
  const roots: EntityDTO[] = [];
  for (const e of ents) {
    const p = parent.get(e.id);
    if (p == null || e.depth === 0) roots.push(e);
    else children.set(p, [...(children.get(p) ?? []), e]);
  }
  let leaf = 0;
  const maxDepthSeen = Math.max(1, ...ents.map((e) => e.depth));
  const place = (e: EntityDTO, depth: number, seen: Set<number>): number => {
    if (seen.has(e.id)) return leaf;
    seen.add(e.id);
    const kids = children.get(e.id) ?? [];
    let y: number;
    if (!kids.length) y = leaf++ * 38;
    else {
      const ys = kids.map((k) => place(k, depth + 1, seen));
      y = (Math.min(...ys) + Math.max(...ys)) / 2;
    }
    pos.set(e.id, { x: 90 + (depth * (W - 220)) / Math.max(2, maxDepthSeen + 1), y: y + 48 });
    return y;
  };
  const seen = new Set<number>();
  for (const r of roots) place(r, 0, seen);
  for (const e of ents) if (!pos.has(e.id)) pos.set(e.id, { x: 90, y: 48 + leaf++ * 38 });
  return { pos, height: Math.max(H, leaf * 38 + 96) };
}

export function Graph({
  entities,
  edges,
  selected,
  onSelect,
  mode = "map",
  height = 580,
  verifiedThreshold = 70,
  focusRequest,
  onQuickMenu,
  actions,
}: Props) {
  const [layoutMode, setLayoutMode] = useState<GraphLayoutMode>(mode === "tree" ? "tree" : "map");
  const [filterGroup, setFilterGroup] = useState<FilterGroup>("all");
  const [showThumbs, setShowThumbs] = useState(true);
  const [alwaysLabels, setAlwaysLabels] = useState(false);
  const [showEdgeLabels, setShowEdgeLabels] = useState(false);
  const [isolateNeighbors, setIsolateNeighbors] = useState(false);
  const [hover, setHover] = useState<number | null>(null);
  const [searchQ, setSearchQ] = useState("");
  const [fullscreen, setFullscreen] = useState(false);
  const [view, setView] = useState<View>({ tx: 0, ty: 0, k: 1 });
  const [pinned, setPinned] = useState<Map<number, Pos>>(() => new Map());
  const [brokenImgs, setBrokenImgs] = useState<Set<number>>(() => new Set());

  const svgRef = useRef<SVGSVGElement | null>(null);
  const viewRef = useRef(view);
  viewRef.current = view;

  useEffect(() => {
    setLayoutMode(mode === "tree" ? "tree" : "map");
  }, [mode]);

  const thumbMap = useMemo(() => buildThumbMap(entities, edges), [entities, edges]);

  const baseEnts = useMemo(() => entities.filter((e) => !e.ignored), [entities]);

  const ents = useMemo(() => {
    if (filterGroup === "all") return baseEnts;
    return baseEnts.filter((e) => {
      if (e.depth === 0) return true;
      const rel = Number(e.data?.relevance ?? e.confidence ?? 0);
      if (filterGroup === "confirmed") return Boolean(e.data?.corroborated || rel >= verifiedThreshold);
      return categoryGroupOf(e.type) === filterGroup;
    });
  }, [baseEnts, filterGroup, verifiedThreshold]);

  const entIdSet = useMemo(() => new Set(ents.map((e) => e.id)), [ents]);
  const visibleEdges = useMemo(
    () => edges.filter((ed) => entIdSet.has(ed.source) && entIdSet.has(ed.target)),
    [edges, entIdSet],
  );

  const canvasDrag = useRef<{ x: number; y: number; tx: number; ty: number; id: number } | null>(null);
  const nodeDrag = useRef<{ entityId: number; pointerId: number; startX: number; startY: number; origX: number; origY: number; moved: boolean } | null>(null);

  const graphSig = useMemo(
    () => `${layoutMode}|${ents.map((e) => `${e.id}:${e.depth}`).join(",")}|${visibleEdges.map((e) => `${e.source}-${e.target}`).join(",")}`,
    [layoutMode, ents, visibleEdges],
  );

  const { baseLayout, canvasH } = useMemo(() => {
    void graphSig;
    if (layoutMode === "tree") {
      const t = layoutTree(ents, visibleEdges);
      return { baseLayout: t.pos, canvasH: t.height };
    }
    if (layoutMode === "radial") {
      return { baseLayout: computeRadialLayout(ents), canvasH: H };
    }
    if (layoutMode === "clusters") {
      return { baseLayout: computeClusterLayout(ents), canvasH: H };
    }
    return { baseLayout: computeForceLayout(ents, visibleEdges), canvasH: H };
  }, [graphSig, layoutMode, ents, visibleEdges]);

  const layout = useMemo(() => {
    if (!pinned.size) return baseLayout;
    const merged = new Map(baseLayout);
    for (const [id, p] of pinned) {
      if (merged.has(id)) merged.set(id, p);
    }
    return merged;
  }, [baseLayout, pinned]);

  const zoomBy = useCallback((factor: number, clientX?: number, clientY?: number) => {
    const svg = svgRef.current;
    setView((v) => {
      const nk = clampK(v.k * factor);
      if (!svg || clientX == null || clientY == null) {
        const cx = W / 2;
        const cy = H / 2;
        return { k: nk, tx: cx - ((cx - v.tx) * nk) / v.k, ty: cy - ((cy - v.ty) * nk) / v.k };
      }
      const rect = svg.getBoundingClientRect();
      const sx = ((clientX - rect.left) / Math.max(1, rect.width)) * W;
      const sy = ((clientY - rect.top) / Math.max(1, rect.height)) * H;
      return { k: nk, tx: sx - ((sx - v.tx) * nk) / v.k, ty: sy - ((sy - v.ty) * nk) / v.k };
    });
  }, []);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      zoomBy(e.deltaY < 0 ? 1.16 : 1 / 1.16, e.clientX, e.clientY);
    };
    svg.addEventListener("wheel", onWheel, { passive: false });
    return () => svg.removeEventListener("wheel", onWheel);
  }, [zoomBy]);

  const focusNode = useCallback(
    (id: number) => {
      const p = layout.get(id);
      if (!p) return;
      const nk = 1.95;
      setView({ k: nk, tx: W / 2 - p.x * nk, ty: H / 2 - p.y * nk });
      onSelect(id, false);
    },
    [layout, onSelect],
  );

  useEffect(() => {
    if (focusRequest?.id) {
      setFilterGroup("all");
      setTimeout(() => focusNode(focusRequest.id), 30);
    }
  }, [focusRequest?.id, focusRequest?.seq, focusNode]);

  const fitScreen = useCallback(() => {
    if (!ents.length) {
      setView({ tx: 0, ty: 0, k: 1 });
      return;
    }
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity;
    for (const e of ents) {
      const p = layout.get(e.id);
      if (!p) continue;
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    const bw = Math.max(180, maxX - minX + 160);
    const bh = Math.max(180, maxY - minY + 160);
    const nk = clampK(Math.min(W / bw, H / bh, 1.8));
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    setView({ k: nk, tx: W / 2 - cx * nk, ty: H / 2 - cy * nk });
  }, [ents, layout]);

  const matchedIds = useMemo(() => {
    const q = searchQ.trim().toLowerCase();
    if (!q) return null;
    const s = new Set<number>();
    for (const e of ents) {
      if (e.value.toLowerCase().includes(q) || (e.label ?? "").toLowerCase().includes(q)) s.add(e.id);
    }
    return s;
  }, [ents, searchQ]);

  const sel = useMemo(() => new Set(selected), [selected]);
  const adj = useMemo(() => {
    const m = new Map<number, Set<number>>();
    for (const e of visibleEdges) {
      if (!m.has(e.source)) m.set(e.source, new Set());
      if (!m.has(e.target)) m.set(e.target, new Set());
      m.get(e.source)!.add(e.target);
      m.get(e.target)!.add(e.source);
    }
    return m;
  }, [visibleEdges]);

  const activeSingle = useMemo(
    () => (selected.length === 1 ? ents.find((x) => x.id === selected[0]) ?? null : null),
    [selected, ents],
  );

  const focusId = hover ?? activeSingle?.id ?? null;
  const near = focusId != null ? adj.get(focusId) : null;

  const endPointer = (e: React.PointerEvent<SVGSVGElement>) => {
    if (canvasDrag.current?.id === e.pointerId) {
      canvasDrag.current = null;
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
    }
    if (nodeDrag.current?.pointerId === e.pointerId) {
      nodeDrag.current = null;
    }
  };

  return (
    <div
      className={`${
        fullscreen ? "fixed inset-2 z-50" : "relative"
      } overflow-hidden rounded-2xl border border-cyan-500/30 bg-[#020712] shadow-[0_24px_60px_-20px_rgba(0,0,0,0.92)]`}
      style={fullscreen ? undefined : { height }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {/* شريط التحكم العلوي التفاعلي (HUD) */}
      <div className="nexus-hud absolute inset-x-2.5 top-2.5 z-20 flex flex-wrap items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-[11px]">
        {/* البحث داخل الخريطة */}
        <div className="relative">
          <input
            value={searchQ}
            onChange={(e) => setSearchQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && matchedIds?.size) {
                focusNode([...matchedIds][0]);
              }
            }}
            placeholder="🔎 ابحث في الخريطة…"
            className="w-40 rounded-lg border border-slate-700/90 bg-slate-950/90 px-2.5 py-1 text-[11px] text-slate-100 placeholder:text-slate-500 focus:border-cyan-400 focus:outline-none sm:w-48"
          />
          {matchedIds && (
            <span className="mono absolute left-1.5 top-1 rounded bg-cyan-500/20 px-1 text-[9px] font-bold text-cyan-300">
              {matchedIds.size}
            </span>
          )}
        </div>

        {/* محوّل أنماط التخطيط الأربعة */}
        <div className="flex overflow-hidden rounded-lg border border-slate-700/90 bg-slate-950/80">
          {(
            [
              ["map", "🕸 فيزيائي"],
              ["radial", "🎯 مداري"],
              ["tree", "🌿 شجري"],
              ["clusters", "🧩 مجموعات"],
            ] as [GraphLayoutMode, string][]
          ).map(([m, lbl]) => (
            <button
              key={m}
              type="button"
              onClick={() => {
                setPinned(new Map());
                setLayoutMode(m);
              }}
              className={`px-2 py-1 text-[10px] font-bold transition ${
                layoutMode === m
                  ? "bg-gradient-to-l from-emerald-500/25 to-cyan-500/25 text-cyan-200"
                  : "text-slate-400 hover:bg-slate-900 hover:text-slate-200"
              }`}
            >
              {lbl}
            </button>
          ))}
        </div>

        {/* فلاتر سريعة للعقد */}
        <div className="hidden flex-wrap items-center gap-1 xl:flex">
          {(
            [
              ["all", "الكل"],
              ["confirmed", "✓ المثبتة"],
              ["accounts", "👤 حسابات"],
              ["media", "🖼 وسائط"],
              ["identity", "📇 هويات"],
              ["infra", "🌐 نطاقات"],
            ] as [FilterGroup, string][]
          ).map(([fg, lbl]) => (
            <button
              key={fg}
              type="button"
              onClick={() => setFilterGroup(fg)}
              className={`rounded-lg border px-2 py-0.5 text-[10px] font-semibold transition ${
                filterGroup === fg
                  ? "border-emerald-400/60 bg-emerald-500/20 text-emerald-200"
                  : "border-slate-800 bg-slate-900/70 text-slate-400 hover:border-slate-700 hover:text-slate-200"
              }`}
            >
              {lbl}
            </button>
          ))}
        </div>

        {/* أزرار العرض والتحكم */}
        <div className="mr-auto flex flex-wrap items-center gap-1">
          <button
            type="button"
            onClick={() => setShowThumbs((v) => !v)}
            title="إظهار/إخفاء الصور المصغرة داخل العقد"
            className={`rounded-lg border px-2 py-1 text-[10px] font-semibold transition ${
              showThumbs ? "border-cyan-500/50 bg-cyan-500/15 text-cyan-200" : "border-slate-700 bg-slate-900 text-slate-400"
            }`}
          >
            🖼 صور
          </button>
          <button
            type="button"
            onClick={() => setAlwaysLabels((v) => !v)}
            title="إظهار كل التسميات دائماً"
            className={`rounded-lg border px-2 py-1 text-[10px] font-semibold transition ${
              alwaysLabels ? "border-cyan-500/50 bg-cyan-500/15 text-cyan-200" : "border-slate-700 bg-slate-900 text-slate-400"
            }`}
          >
            🏷 أسماء
          </button>
          <button
            type="button"
            onClick={() => setShowEdgeLabels((v) => !v)}
            title="إظهار نوع الصلة على الخطوط"
            className={`rounded-lg border px-2 py-1 text-[10px] font-semibold transition ${
              showEdgeLabels ? "border-cyan-500/50 bg-cyan-500/15 text-cyan-200" : "border-slate-700 bg-slate-900 text-slate-400"
            }`}
          >
            🔗 علاقات
          </button>
          {pinned.size > 0 && (
            <button
              type="button"
              onClick={() => setPinned(new Map())}
              className="rounded-lg border border-amber-500/40 bg-amber-500/15 px-2 py-1 text-[10px] text-amber-200 hover:border-amber-400"
              title="تحرير العقد المثبتة يدوياً"
            >
              📌 فك ({pinned.size})
            </button>
          )}
          <button type="button" title="تكبير" onClick={() => zoomBy(1.25)} className="rounded-lg border border-slate-700 bg-slate-900 px-2 py-0.5 text-xs hover:border-emerald-400">＋</button>
          <button type="button" title="تصغير" onClick={() => zoomBy(1 / 1.25)} className="rounded-lg border border-slate-700 bg-slate-900 px-2 py-0.5 text-xs hover:border-emerald-400">－</button>
          <button type="button" title="احتواء الكل" onClick={fitScreen} className="rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-[10px] hover:border-cyan-400">احتواء</button>
          <button type="button" title="ملء الشاشة" onClick={() => setFullscreen((v) => !v)} className="rounded-lg border border-cyan-500/40 bg-cyan-500/15 px-2 py-1 text-[10px] font-bold text-cyan-200 hover:border-cyan-400">
            {fullscreen ? "✕ خروج" : "⛶ ملء"}
          </button>
        </div>
      </div>

      {!ents.length && (
        <div className="absolute inset-0 grid place-items-center text-sm text-slate-500">
          لا توجد عقد مطابقة للفلتر الحالي…
        </div>
      )}

      <svg
        ref={svgRef}
        viewBox={`0 0 ${W} ${layoutMode === "tree" ? Math.min(H * 1.45, canvasH) : H}`}
        className="h-full w-full cursor-grab touch-none select-none active:cursor-grabbing"
        preserveAspectRatio="xMidYMid meet"
        onPointerDown={(e) => {
          if (e.button !== 0 || (e.target as Element).closest("[data-node]")) return;
          const v = viewRef.current;
          canvasDrag.current = { x: e.clientX, y: e.clientY, tx: v.tx, ty: v.ty, id: e.pointerId };
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            /* ignore */
          }
        }}
        onPointerMove={(e) => {
          const svg = svgRef.current;
          if (!svg) return;
          const rect = svg.getBoundingClientRect();
          if (!rect.width || !rect.height) return;

          if (nodeDrag.current && e.pointerId === nodeDrag.current.pointerId) {
            const nd = nodeDrag.current;
            const dxScreen = e.clientX - nd.startX;
            const dyScreen = e.clientY - nd.startY;
            if (Math.abs(dxScreen) > 3 || Math.abs(dyScreen) > 3) nd.moved = true;
            const dxWorld = ((dxScreen / rect.width) * W) / viewRef.current.k;
            const dyWorld = ((dyScreen / rect.height) * H) / viewRef.current.k;
            setPinned((prev) => {
              const next = new Map(prev);
              next.set(nd.entityId, { x: nd.origX + dxWorld, y: nd.origY + dyWorld });
              return next;
            });
            return;
          }

          const d = canvasDrag.current;
          if (!d || e.pointerId !== d.id) return;
          const sx = ((e.clientX - d.x) / rect.width) * W;
          const sy = ((e.clientY - d.y) / rect.height) * H;
          setView((v) => ({ ...v, tx: d.tx + sx, ty: d.ty + sy }));
        }}
        onPointerUp={endPointer}
        onPointerCancel={endPointer}
        onLostPointerCapture={() => {
          canvasDrag.current = null;
          nodeDrag.current = null;
        }}
        onDoubleClick={(e) => {
          if (!(e.target as Element).closest("[data-node]")) zoomBy(1.45, e.clientX, e.clientY);
        }}
      >
        <defs>
          <radialGradient id="nxNodeBg" cx="50%" cy="35%" r="65%">
            <stop offset="0%" stopColor="#0f2342" />
            <stop offset="100%" stopColor="#040b18" />
          </radialGradient>
          <filter id="nxGlow" x="-40%" y="-40%" width="180%" height="180%">
            <feGaussianBlur stdDeviation="4" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
          {showThumbs &&
            ents.map((e) => {
              const th = thumbMap.get(e.id);
              if (!th || brokenImgs.has(e.id)) return null;
              const rel = Number(e.data?.relevance ?? e.confidence ?? 0);
              const r = e.depth === 0 ? 25 : Math.max(15, 13 + Math.round(rel / 14));
              return (
                <clipPath key={`clip-${e.id}`} id={`nx-clip-${e.id}`}>
                  <circle cx="0" cy="0" r={r - 1.8} />
                </clipPath>
              );
            })}
        </defs>

        <g transform={`translate(${view.tx},${view.ty}) scale(${view.k})`} style={{ willChange: "transform" }}>
          {/* حلقات إرشادية خفيفة في النمط المداري والمجموعات */}
          {layoutMode === "radial" &&
            [155, 310, 465].map((rad) => (
              <circle
                key={rad}
                cx={W / 2}
                cy={H / 2}
                r={rad}
                fill="none"
                stroke="#0f2942"
                strokeDasharray="5 6"
                strokeWidth="1"
                opacity="0.55"
              />
            ))}

          {layoutMode === "clusters" &&
            (
              [
                [W * 0.24, H * 0.28, "👤 الحسابات والمنصات"],
                [W * 0.76, H * 0.28, "📇 الهويات ووسائل الاتصال"],
                [W * 0.24, H * 0.74, "🖼 الصور والوسائط"],
                [W * 0.76, H * 0.74, "🌐 النطاقات والروابط"],
              ] as [number, number, string][]
            ).map(([cx, cy, title]) => (
              <g key={title}>
                <circle cx={cx} cy={cy} r={145} fill="rgba(8,22,44,0.28)" stroke="#12304f" strokeDasharray="4 4" />
                <text x={cx} y={cy - 154} textAnchor="middle" fontSize="12" fill="#38bdf8" fontWeight="bold">
                  {title}
                </text>
              </g>
            ))}

          {/* الخطوط والروابط */}
          <g>
            {visibleEdges.map((e) => {
              const a = layout.get(e.source);
              const b = layout.get(e.target);
              if (!a || !b) return null;
              const hot = focusId != null && (e.source === focusId || e.target === focusId);
              if (isolateNeighbors && focusId != null && !hot) return null;
              const dim =
                (focusId != null && !hot) ||
                (matchedIds != null && !matchedIds.has(e.source) && !matchedIds.has(e.target));
              const mx = (a.x + b.x) / 2;
              const my = (a.y + b.y) / 2;
              return (
                <g key={e.id} opacity={dim ? 0.1 : 0.88}>
                  {layoutMode === "tree" ? (
                    <path
                      d={`M${a.x},${a.y} C${mx},${a.y} ${mx},${b.y} ${b.x},${b.y}`}
                      fill="none"
                      stroke={hot ? "#10b981" : "#1e3a5f"}
                      strokeWidth={hot ? 2.3 : 1.15}
                    />
                  ) : (
                    <line
                      x1={a.x}
                      y1={a.y}
                      x2={b.x}
                      y2={b.y}
                      stroke={hot ? "#10b981" : "#1e3a5f"}
                      strokeWidth={hot ? 2.3 : 1.15}
                    />
                  )}
                  {(showEdgeLabels || (hot && view.k >= 0.9)) && e.relation && (
                    <text
                      x={mx}
                      y={my - 3}
                      textAnchor="middle"
                      fontSize="8.5"
                      fill={hot ? "#6ee7b7" : "#94a3b8"}
                      style={{ paintOrder: "stroke" }}
                      stroke="#020712"
                      strokeWidth="2.8"
                    >
                      {e.relation}
                    </text>
                  )}
                </g>
              );
            })}
          </g>

          {/* العقد التفاعلية مع الصور المصغّرة */}
          <g>
            {ents.map((e) => {
              const p = layout.get(e.id);
              if (!p) return null;
              if (isolateNeighbors && focusId != null && e.id !== focusId && !near?.has(e.id)) return null;

              const isSel = sel.has(e.id);
              const isHover = hover === e.id;
              const isCorroborated = Boolean(e.data?.corroborated || e.depth === 0);
              const isFaceVerified = Boolean(e.data?.face_verified || Number(e.data?.faces_detected ?? 0) > 0);
              const rel = Number(e.data?.relevance ?? e.confidence ?? 0);
              const thumbUrl = showThumbs && !brokenImgs.has(e.id) ? thumbMap.get(e.id) : undefined;
              const hasThumb = Boolean(thumbUrl);

              const r = e.depth === 0 ? 25 : hasThumb ? Math.max(15, 13 + Math.round(rel / 14)) : 10 + Math.round(rel / 18);
              const dim =
                (focusId != null && e.id !== focusId && !near?.has(e.id)) ||
                (matchedIds != null && !matchedIds.has(e.id));
              const color = TYPE_COLORS[e.type] ?? "#94a3b8";
              const label =
                typeof e.data?.displayName === "string" && e.data.displayName.length < 28
                  ? `${e.data.displayName} (@${e.value.replace(/^https?:\/\/[^/]+\//, "")})`
                  : e.label && e.label.length < 36
                    ? e.label
                    : e.value;
              const showLbl =
                alwaysLabels ||
                layoutMode === "tree" ||
                e.depth === 0 ||
                isSel ||
                isHover ||
                Boolean(matchedIds?.has(e.id)) ||
                ents.length <= 55;

              return (
                <g
                  key={e.id}
                  data-node
                  transform={`translate(${p.x},${p.y})`}
                  className="cursor-pointer"
                  opacity={dim ? 0.16 : 1}
                  onPointerEnter={() => setHover(e.id)}
                  onPointerLeave={() => setHover(null)}
                  onPointerDown={(ev) => {
                    if (ev.button !== 0) return;
                    ev.stopPropagation();
                    nodeDrag.current = {
                      entityId: e.id,
                      pointerId: ev.pointerId,
                      startX: ev.clientX,
                      startY: ev.clientY,
                      origX: p.x,
                      origY: p.y,
                      moved: false,
                    };
                  }}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    if (nodeDrag.current?.moved) return;
                    onSelect(e.id, ev.shiftKey || ev.ctrlKey || ev.metaKey);
                  }}
                  onDoubleClick={(ev) => {
                    ev.stopPropagation();
                    if (onQuickMenu) {
                      onQuickMenu(e, { x: ev.clientX, y: ev.clientY }, thumbMap.get(e.id));
                    } else {
                      focusNode(e.id);
                    }
                  }}
                  onContextMenu={(ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    onSelect(e.id, false);
                    onQuickMenu?.(e, { x: ev.clientX, y: ev.clientY }, thumbMap.get(e.id));
                  }}
                >
                  {/* هالة التأكيد والاختيار */}
                  {(isSel || isHover) && (
                    <circle
                      r={r + 7}
                      fill="none"
                      stroke={isSel ? "#10b981" : "#38bdf8"}
                      strokeWidth="2"
                      opacity="0.7"
                      filter="url(#nxGlow)"
                    />
                  )}
                  {isCorroborated && (
                    <circle
                      r={r + 3.8}
                      fill="none"
                      stroke={isFaceVerified ? "#10b981" : e.depth === 0 ? "#22d3ee" : "#06b6d4"}
                      strokeWidth={e.depth === 0 ? "2" : "1.2"}
                      opacity="0.75"
                    />
                  )}

                  {/* خلفية العقدة */}
                  <circle
                    r={r}
                    fill="url(#nxNodeBg)"
                    stroke={isSel ? "#10b981" : color}
                    strokeWidth={isSel ? 3 : 2}
                    strokeDasharray={e.status === "pending" || e.status === "running" ? "4 2.5" : undefined}
                  />

                  {/* الصورة المصغّرة المقطوعة دائرياً داخل العقدة */}
                  {hasThumb && thumbUrl ? (
                    <>
                      <image
                        href={thumbUrl}
                        x={-(r - 1.8)}
                        y={-(r - 1.8)}
                        width={(r - 1.8) * 2}
                        height={(r - 1.8) * 2}
                        preserveAspectRatio="xMidYMid slice"
                        clipPath={`url(#nx-clip-${e.id})`}
                        onError={() => {
                          setBrokenImgs((prev) => {
                            const next = new Set(prev);
                            next.add(e.id);
                            return next;
                          });
                        }}
                      />
                      {/* شارة صغيرة لنوع المنصة أسفل يمين الصورة المصغّرة */}
                      <g transform={`translate(${r * 0.68}, ${r * 0.68})`}>
                        <circle r={Math.max(6.5, r * 0.34)} fill="#020712" stroke={color} strokeWidth="1.2" />
                        <text textAnchor="middle" dy="0.36em" fontSize={Math.max(7.5, r * 0.38)} fill={color}>
                          {TYPE_ICONS[e.type] ?? "•"}
                        </text>
                      </g>
                    </>
                  ) : (
                    <text textAnchor="middle" dy="0.36em" fontSize={r * 0.92} fill={color}>
                      {TYPE_ICONS[e.type] ?? "•"}
                    </text>
                  )}

                  {/* علامة التثبيت اليدوي */}
                  {pinned.has(e.id) && (
                    <text x={-r * 0.75} y={-r * 0.7} fontSize="9">
                      📌
                    </text>
                  )}

                  {/* تسمية العقدة */}
                  {showLbl && (
                    <text
                      x={layoutMode === "tree" ? r + 7 : 0}
                      y={layoutMode === "tree" ? 3.5 : r + 13}
                      textAnchor={layoutMode === "tree" ? "start" : "middle"}
                      fontSize="10"
                      fill={isSel ? "#6ee7b7" : "#e2e8f0"}
                      fontWeight={e.depth === 0 || isSel ? "bold" : "normal"}
                      className="mono"
                      style={{ paintOrder: "stroke" }}
                      stroke="#02060d"
                      strokeWidth="3.4"
                    >
                      {label.length > 30 ? `${label.slice(0, 29)}…` : label}
                    </text>
                  )}
                </g>
              );
            })}
          </g>
        </g>
      </svg>

      {/* بطاقة التحكم الفوري المنبثقة للعقدة المحددة داخل الخريطة */}
      {activeSingle && (
        <div
          className="nx-pop nexus-hud absolute bottom-9 right-3 z-20 w-80 max-w-[90vw] rounded-2xl border border-cyan-400/35 p-3 text-xs shadow-2xl"
          onClick={(ev) => ev.stopPropagation()}
        >
          <div className="flex items-start gap-2.5">
            {thumbMap.get(activeSingle.id) && !brokenImgs.has(activeSingle.id) ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={thumbMap.get(activeSingle.id)}
                alt=""
                referrerPolicy="no-referrer"
                onClick={() => actions?.onOpenLightbox?.(activeSingle)}
                className="h-12 w-12 shrink-0 cursor-pointer rounded-xl border border-cyan-400/40 bg-slate-950 object-cover"
              />
            ) : (
              <div
                className="grid h-12 w-12 shrink-0 place-items-center rounded-xl border border-slate-700 bg-slate-950 text-lg"
                style={{ color: TYPE_COLORS[activeSingle.type] }}
              >
                {TYPE_ICONS[activeSingle.type] ?? "●"}
              </div>
            )}
            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-1 text-[10px] text-slate-400">
                <span>{TYPE_LABELS[activeSingle.type] ?? activeSingle.type} · عمق {activeSingle.depth}</span>
                <RelBadge r={Number(activeSingle.data?.relevance ?? activeSingle.confidence ?? 0)} />
              </div>
              <div className="mono mt-0.5 truncate font-bold text-slate-100" dir="ltr" title={activeSingle.value}>
                {activeSingle.value}
              </div>
              <div className="mt-0.5 flex items-center gap-2 text-[10px] text-slate-400">
                <span>🔗 الصلات المباشرة: <b className="mono text-cyan-300">{adj.get(activeSingle.id)?.size ?? 0}</b></span>
                <button
                  type="button"
                  onClick={() => setIsolateNeighbors((v) => !v)}
                  className={`rounded px-1.5 py-0.5 ${
                    isolateNeighbors ? "bg-emerald-500/20 text-emerald-300" : "bg-slate-800 text-slate-300 hover:text-cyan-300"
                  }`}
                >
                  {isolateNeighbors ? "✓ عزل الجيران" : "🎯 عزل الجيران"}
                </button>
              </div>
            </div>
          </div>

          <div className="mt-2.5 flex flex-wrap gap-1.5 border-t border-slate-800/80 pt-2 text-[10px]">
            {onQuickMenu && (
              <button
                type="button"
                onClick={(ev) => onQuickMenu(activeSingle, { x: ev.clientX, y: ev.clientY }, thumbMap.get(activeSingle.id))}
                className="rounded-lg border border-cyan-400/50 bg-cyan-500/20 px-2.5 py-1 font-bold text-cyan-100 hover:bg-cyan-500/30"
              >
                ⚡ كل الخيارات
              </button>
            )}
            {actions && (
              <>
                <button
                  type="button"
                  onClick={() => actions.onInspect(activeSingle)}
                  className="rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-slate-200 hover:border-cyan-400"
                >
                  🔍 فحص عميق
                </button>
                <button
                  type="button"
                  onClick={() => actions.onRunModules(activeSingle)}
                  className="rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2 py-1 font-semibold text-emerald-200 hover:border-emerald-400"
                >
                  ⚙ تشغيل مهام
                </button>
                {(activeSingle.type === "image" || thumbMap.has(activeSingle.id)) && actions.onFace128 && (
                  <button
                    type="button"
                    onClick={() => actions.onFace128!(activeSingle.type === "image" ? activeSingle.value : thumbMap.get(activeSingle.id)!)}
                    className="rounded-lg border border-emerald-500/40 bg-slate-900 px-2 py-1 text-emerald-300 hover:border-emerald-400"
                  >
                    🧑 128D
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => actions.onNewInvestigation(activeSingle.value)}
                  className="rounded-lg border border-violet-500/40 bg-violet-500/15 px-2 py-1 text-violet-200 hover:border-violet-400"
                >
                  🚀 تحقيق جديد
                </button>
              </>
            )}
            {(() => {
              const u = entityUrl(activeSingle.type, activeSingle.value);
              return u ? (
                <a
                  href={u}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-cyan-300 hover:border-cyan-400"
                >
                  🌐 فتح ↗
                </a>
              ) : null;
            })()}
          </div>
        </div>
      )}

      {/* خريطة رادار مصغرة (Mini-Map) في الزاوية اليسرى السفلية */}
      {ents.length > 3 && (
        <div className="pointer-events-none absolute bottom-8 left-3 hidden h-24 w-36 overflow-hidden rounded-xl border border-slate-800/90 bg-slate-950/85 p-1 shadow-lg sm:block">
          <svg viewBox={`0 0 ${W} ${H}`} className="h-full w-full">
            {ents.slice(0, 220).map((e) => {
              const p = layout.get(e.id);
              if (!p) return null;
              return (
                <circle
                  key={e.id}
                  cx={p.x}
                  cy={p.y}
                  r={e.depth === 0 ? 18 : sel.has(e.id) ? 15 : 9}
                  fill={sel.has(e.id) ? "#10b981" : TYPE_COLORS[e.type] ?? "#64748b"}
                  opacity="0.85"
                />
              );
            })}
            <rect
              x={-view.tx / view.k}
              y={-view.ty / view.k}
              width={W / view.k}
              height={H / view.k}
              fill="none"
              stroke="#22d3ee"
              strokeWidth="12"
              opacity="0.7"
            />
          </svg>
        </div>
      )}

      {/* شريط المعلومات السفلي */}
      <div className="pointer-events-none absolute inset-x-3 bottom-2 flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-400">
        <div className="flex items-center gap-3">
          <span>● العقد: <b className="mono text-slate-200">{ents.length}</b></span>
          <span>● الصلات: <b className="mono text-slate-200">{visibleEdges.length}</b></span>
          <span>● بالصور: <b className="mono text-cyan-300">{thumbMap.size}</b></span>
        </div>
        <span className="hidden md:inline">
          اسحب أي عقدة لتحريكها وتثبيتها · نقرة مزدوجة أو زر الفأرة الأيمن لفتح نافذة الإجراءات السريعة ⚡
        </span>
      </div>
    </div>
  );
}

export default Graph;

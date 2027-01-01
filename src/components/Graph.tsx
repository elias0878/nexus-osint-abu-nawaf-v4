"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { TYPE_COLORS, TYPE_ICONS } from "@/lib/detect";
import type { EdgeDTO, EntityDTO } from "@/lib/types";

interface Props {
  entities: EntityDTO[];
  edges: EdgeDTO[];
  selected: number[];
  onSelect: (id: number, multi: boolean) => void;
  mode: "map" | "tree";
  height?: number;
}

interface Pos {
  x: number;
  y: number;
}

const W = 1100;
const H = 700;
type View = { tx: number; ty: number; k: number };
const clampK = (k: number) => Math.max(0.18, Math.min(6, k));

function computeMapSync(ents: EntityDTO[], edges: EdgeDTO[]): Map<number, Pos> {
  const pos = new Map<number, Pos>();
  const byDepth = new Map<number, EntityDTO[]>();
  for (const e of ents) byDepth.set(e.depth, [...(byDepth.get(e.depth) ?? []), e]);
  for (const [d, list] of byDepth) {
    list.forEach((e, i) => {
      const ang = (i / Math.max(1, list.length)) * Math.PI * 2 + d * 0.7;
      const r = d === 0 ? (list.length === 1 ? 0 : 28 + i * 28) : 135 * d + (i % 3) * 18;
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
  const iters = n > 300 ? 55 : n > 140 ? 110 : 180;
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
        if (d2 > 85000) continue;
        const f = (2500 / d2) * cool;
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
      const f = (d - 95) * 0.022;
      vx[a] += (dx / d) * f;
      vy[a] += (dy / d) * f;
      vx[b] -= (dx / d) * f;
      vy[b] -= (dy / d) * f;
    }
    for (let i = 0; i < n; i++) {
      vx[i] += (W / 2 - px[i]) * 0.003;
      vy[i] += (H / 2 - py[i]) * 0.003;
      px[i] += Math.max(-18, Math.min(18, vx[i])) * 0.8;
      py[i] += Math.max(-18, Math.min(18, vy[i])) * 0.8;
      vx[i] *= 0.6;
      vy[i] *= 0.6;
    }
  }
  ids.forEach((id, i) => pos.set(id, { x: px[i], y: py[i] }));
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
    if (!kids.length) y = leaf++ * 28;
    else {
      const ys = kids.map((k) => place(k, depth + 1, seen));
      y = (Math.min(...ys) + Math.max(...ys)) / 2;
    }
    pos.set(e.id, { x: 70 + (depth * (W - 180)) / Math.max(2, maxDepthSeen + 1), y: y + 36 });
    return y;
  };
  const seen = new Set<number>();
  for (const r of roots) place(r, 0, seen);
  for (const e of ents) if (!pos.has(e.id)) pos.set(e.id, { x: 70, y: 36 + leaf++ * 28 });
  return { pos, height: Math.max(H, leaf * 28 + 80) };
}

export function Graph({ entities, edges, selected, onSelect, mode, height = 520 }: Props) {
  const ents = useMemo(() => entities.filter((e) => !e.ignored), [entities]);
  const [hover, setHover] = useState<number | null>(null);
  const [searchQ, setSearchQ] = useState("");
  const [fullscreen, setFullscreen] = useState(false);
  const [view, setView] = useState<View>({ tx: 0, ty: 0, k: 1 });
  const svgRef = useRef<SVGSVGElement | null>(null);
  const viewRef = useRef(view);
  viewRef.current = view;

  const drag = useRef<{ x: number; y: number; tx: number; ty: number; id: number } | null>(null);

  // توقيع مستقر للكيانات والروابط يمنع إعادة حساب الفيزياء عند مجرد تغيّر السجلات
  const graphSig = useMemo(
    () => `${mode}|${ents.map((e) => `${e.id}:${e.depth}`).join(",")}|${edges.map((e) => `${e.source}-${e.target}`).join(",")}`,
    [mode, ents, edges],
  );

  const { layout, canvasH } = useMemo(() => {
    void graphSig;
    if (mode === "tree") {
      const t = layoutTree(ents, edges);
      return { layout: t.pos, canvasH: t.height };
    }
    return { layout: computeMapSync(ents, edges), canvasH: H };
  }, [graphSig, mode, ents, edges]);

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
      const nk = 1.8;
      setView({ k: nk, tx: W / 2 - p.x * nk, ty: H / 2 - p.y * nk });
      onSelect(id, false);
    },
    [layout, onSelect],
  );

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
    for (const e of edges) {
      if (!m.has(e.source)) m.set(e.source, new Set());
      if (!m.has(e.target)) m.set(e.target, new Set());
      m.get(e.source)!.add(e.target);
      m.get(e.target)!.add(e.source);
    }
    return m;
  }, [edges]);

  const focusId = hover ?? (selected.length === 1 ? selected[0] : null);
  const near = focusId != null ? adj.get(focusId) : null;

  const endDrag = (e: React.PointerEvent<SVGSVGElement>) => {
    if (drag.current?.id === e.pointerId) {
      drag.current = null;
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
    }
  };

  return (
    <div
      className={`${
        fullscreen ? "fixed inset-3 z-50" : "relative"
      } overflow-hidden rounded-xl border border-emerald-500/25 bg-[#030813] shadow-inner`}
      style={fullscreen ? undefined : { height }}
    >
      <div className="absolute right-2.5 top-2.5 z-10 flex flex-wrap items-center gap-1.5">
        <input
          value={searchQ}
          onChange={(e) => setSearchQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && matchedIds?.size) {
              focusNode([...matchedIds][0]);
            }
          }}
          placeholder="🔍 حدّد في الشبكة…"
          className="w-36 rounded-lg border border-slate-700/90 bg-slate-950/90 px-2 py-1 text-[11px] text-slate-200 focus:border-emerald-400 focus:outline-none"
        />
        <button type="button" title="تكبير" onClick={() => zoomBy(1.25)} className="rounded-lg border border-slate-700 bg-slate-900/90 px-2 py-0.5 text-sm hover:border-emerald-400">＋</button>
        <button type="button" title="تصغير" onClick={() => zoomBy(1 / 1.25)} className="rounded-lg border border-slate-700 bg-slate-900/90 px-2 py-0.5 text-sm hover:border-emerald-400">－</button>
        <button type="button" title="إعادة الضبط" onClick={() => setView({ tx: 0, ty: 0, k: 1 })} className="rounded-lg border border-slate-700 bg-slate-900/90 px-2 py-0.5 text-xs hover:border-cyan-400">⟲</button>
        <button type="button" title="ملء الشاشة" onClick={() => setFullscreen((v) => !v)} className="rounded-lg border border-slate-700 bg-slate-900/90 px-2 py-0.5 text-xs text-cyan-300 hover:border-cyan-400">
          {fullscreen ? "✕ تصغير" : "⛶"}
        </button>
      </div>

      {!ents.length && <div className="absolute inset-0 grid place-items-center text-sm text-slate-500">لا كيانات بعد…</div>}

      <svg
        ref={svgRef}
        viewBox={`0 0 ${W} ${mode === "tree" ? Math.min(H * 1.4, canvasH) : H}`}
        className="h-full w-full cursor-grab touch-none select-none active:cursor-grabbing"
        preserveAspectRatio="xMidYMid meet"
        onPointerDown={(e) => {
          if (e.button !== 0 || (e.target as Element).closest("[data-node]")) return;
          const v = viewRef.current;
          drag.current = { x: e.clientX, y: e.clientY, tx: v.tx, ty: v.ty, id: e.pointerId };
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            /* ignore */
          }
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          const svg = svgRef.current;
          if (!d || !svg || e.pointerId !== d.id) return;
          const r = svg.getBoundingClientRect();
          if (!r.width || !r.height) return;
          const sx = ((e.clientX - d.x) / r.width) * W;
          const sy = ((e.clientY - d.y) / r.height) * H;
          setView((v) => ({ ...v, tx: d.tx + sx, ty: d.ty + sy }));
        }}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={() => {
          drag.current = null;
        }}
        onDoubleClick={(e) => {
          if (!(e.target as Element).closest("[data-node]")) zoomBy(1.5, e.clientX, e.clientY);
        }}
      >
        <g transform={`translate(${view.tx},${view.ty}) scale(${view.k})`} style={{ willChange: "transform" }}>
          <g>
            {edges.map((e) => {
              const a = layout.get(e.source);
              const b = layout.get(e.target);
              if (!a || !b) return null;
              const hot = focusId != null && (e.source === focusId || e.target === focusId);
              const dim = (focusId != null && !hot) || (matchedIds != null && !matchedIds.has(e.source) && !matchedIds.has(e.target));
              return mode === "tree" ? (
                <path
                  key={e.id}
                  d={`M${a.x},${a.y} C${(a.x + b.x) / 2},${a.y} ${(a.x + b.x) / 2},${b.y} ${b.x},${b.y}`}
                  fill="none"
                  stroke={hot ? "#10b981" : "#1e3a5f"}
                  strokeWidth={hot ? 1.8 : 1}
                  opacity={dim ? 0.12 : 0.82}
                />
              ) : (
                <line
                  key={e.id}
                  x1={a.x}
                  y1={a.y}
                  x2={b.x}
                  y2={b.y}
                  stroke={hot ? "#10b981" : "#1e3a5f"}
                  strokeWidth={hot ? 1.8 : 1}
                  opacity={dim ? 0.12 : 0.72}
                />
              );
            })}
          </g>
          <g>
            {ents.map((e) => {
              const p = layout.get(e.id);
              if (!p) return null;
              const isSel = sel.has(e.id);
              const isCorroborated = Boolean(e.data?.corroborated || e.depth === 0);
              const isFaceVerified = Boolean(e.data?.face_verified || Number(e.data?.faces_detected ?? 0) > 0);
              const rel = Number(e.data?.relevance ?? e.confidence);
              const r = e.depth === 0 ? 16 : 8 + Math.round(rel / 20);
              const dim =
                (focusId != null && e.id !== focusId && !near?.has(e.id)) ||
                (matchedIds != null && !matchedIds.has(e.id));
              const color = TYPE_COLORS[e.type] ?? "#94a3b8";
              const label = e.label && e.label.length < 40 ? e.label : e.value;

              return (
                <g
                  key={e.id}
                  data-node
                  transform={`translate(${p.x},${p.y})`}
                  className="cursor-pointer"
                  opacity={dim ? 0.18 : 1}
                  onPointerEnter={() => setHover(e.id)}
                  onPointerLeave={() => setHover(null)}
                  onClick={(ev) => onSelect(e.id, ev.shiftKey || ev.ctrlKey || ev.metaKey)}
                >
                  {isCorroborated && (
                    <circle r={r + 3.5} fill="none" stroke={isFaceVerified ? "#10b981" : "#06b6d4"} strokeWidth="1" opacity="0.55" />
                  )}
                  <circle
                    r={r}
                    fill="#071122"
                    stroke={isSel ? "#10b981" : color}
                    strokeWidth={isSel ? 3 : 1.7}
                    strokeDasharray={e.status === "pending" || e.status === "running" ? "3 2" : undefined}
                  />
                  <text textAnchor="middle" dy="0.35em" fontSize={r * 0.92} fill={color}>
                    {TYPE_ICONS[e.type] ?? "•"}
                  </text>
                  {(mode === "tree" || e.depth === 0 || isSel || hover === e.id || matchedIds?.has(e.id) || ents.length < 48) && (
                    <text
                      x={mode === "tree" ? r + 5 : 0}
                      y={mode === "tree" ? 3 : r + 12}
                      textAnchor={mode === "tree" ? "start" : "middle"}
                      fontSize="10"
                      fill="#e2e8f0"
                      className="mono"
                      style={{ paintOrder: "stroke" }}
                      stroke="#02060d"
                      strokeWidth="3"
                    >
                      {label.length > 28 ? `${label.slice(0, 27)}…` : label}
                    </text>
                  )}
                </g>
              );
            })}
          </g>
        </g>
      </svg>

      <div className="pointer-events-none absolute bottom-2 left-2.5 flex items-center gap-3 text-[10px] text-slate-400">
        <span>● العقد: <b className="mono text-slate-200">{ents.length}</b></span>
        <span>● الصلات: <b className="mono text-slate-200">{edges.length}</b></span>
        <span className="hidden sm:inline">هالة خضراء/سماوية = هوية مؤكدة أو وجه موثّق 128D · اسحب للتحريك · عجلة للتكبير</span>
      </div>
    </div>
  );
}

export default Graph;

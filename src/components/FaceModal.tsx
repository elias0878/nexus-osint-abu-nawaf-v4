"use client";
import { useState } from "react";

export interface FaceAnalysisResponse {
  ok?: boolean;
  error?: string;
  facesDetected: number;
  durationMs: number;
  faces: Array<{
    faceIndex: number;
    score: number;
    box: { x: number; y: number; w: number; h: number };
    age: number | null;
    gender: "male" | "female" | null;
    genderProbability: number | null;
    cropDataUrl: string | null;
  }>;
  directComparison?: {
    matched: boolean;
    distance: number;
    similarityPct: number;
    tier: string;
    verdictAr: string;
    confidence: number;
  } | null;
  compareFaceCrop?: string | null;
  dbMatches: Array<{
    embeddingId: number;
    investigationId: number;
    entityId: number;
    entityType?: string;
    entityValue?: string;
    entityLabel?: string | null;
    imageUrl: string;
    distance: number;
    similarityPct: number;
    tier: string;
    verdictAr: string;
    age: number | null;
    gender: string | null;
    cropDataUrl: string | null;
  }>;
  webMatches: Array<{
    title: string;
    url: string;
    domain: string;
    image: string;
    distance: number | null;
    similarityPct: number | null;
    tier: string;
    verdictAr: string;
  }>;
}

export function FaceSearchStudio({
  initialUrl = "",
  investigationId,
  entityId,
  onClose,
}: {
  initialUrl?: string;
  investigationId?: number;
  entityId?: number;
  onClose?: () => void;
}) {
  const [imageUrl, setImageUrl] = useState(initialUrl);
  const [compareUrl, setCompareUrl] = useState("");
  const [uploadPreview, setUploadPreview] = useState<string | null>(null);
  const [reverseWeb, setReverseWeb] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [res, setRes] = useState<FaceAnalysisResponse | null>(null);

  function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result ?? "");
      setUploadPreview(dataUrl);
      setImageUrl("");
    };
    reader.readAsDataURL(f);
  }

  async function runSearch() {
    setBusy(true);
    setErr("");
    setRes(null);
    try {
      const r = await fetch("/api/faces/search", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          imageUrl: uploadPreview ? undefined : imageUrl.trim(),
          imageBase64: uploadPreview || undefined,
          compareImageUrl: compareUrl.trim() || undefined,
          investigationId,
          entityId,
          reverseWeb,
        }),
      });
      const j = (await r.json()) as FaceAnalysisResponse;
      if (!r.ok || j.error) {
        setErr(j.error || `HTTP ${r.status}`);
      } else {
        setRes(j);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : "فشل الاتصال");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="nexus-glass space-y-4 rounded-2xl p-5">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
        <div>
          <h2 className="text-lg font-black text-emerald-300">🧑 محرك الذكاء البيومتري ومطابقة الوجوه (128D Neural Face Engine)</h2>
          <p className="text-xs text-slate-400">
            يكشف الوجوه البشرية عصبياً، يقتطع الوجه بدقة معزولاً عن الخلفية، يستخرج بصمة 128D وتقدير العمر والجنس، ويطابقها عبر التحقيقات والويب المفتوح.
          </p>
        </div>
        {onClose && (
          <button onClick={onClose} className="rounded-lg border border-slate-700 px-3 py-1 text-xs text-slate-300 hover:border-rose-500 hover:text-rose-300">
            ✕ إغلاق
          </button>
        )}
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <div className="space-y-2">
          <label className="block text-xs font-bold text-slate-300">1) رابط الصورة الأساسية أو رفع ملف صورة</label>
          <input
            value={imageUrl}
            onChange={(e) => {
              setImageUrl(e.target.value);
              if (e.target.value) setUploadPreview(null);
            }}
            dir="ltr"
            placeholder="https://example.com/photo.jpg"
            className="mono w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-emerald-400 focus:outline-none"
          />
          <div className="flex flex-wrap items-center gap-2">
            <label className="cursor-pointer rounded-lg border border-cyan-500/40 bg-cyan-500/10 px-3 py-1.5 text-xs text-cyan-200 hover:bg-cyan-500/20">
              📁 رفع صورة من الجهاز
              <input type="file" accept="image/*" onChange={onFile} className="hidden" />
            </label>
            {uploadPreview && (
              <button onClick={() => setUploadPreview(null)} className="text-xs text-rose-300 hover:underline">
                إلغاء الصورة المرفوعة
              </button>
            )}
          </div>
        </div>

        <div className="space-y-2">
          <label className="block text-xs font-bold text-slate-300">2) مقارنة 1:1 مباشرة مع صورة ثانية (اختياري — لإثبات نفس الشخص في لقطتين مختلفتين)</label>
          <input
            value={compareUrl}
            onChange={(e) => setCompareUrl(e.target.value)}
            dir="ltr"
            placeholder="https://example.com/other-angle-photo.jpg (اختياري)"
            className="mono w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-cyan-400 focus:outline-none"
          />
          <label className="inline-flex items-center gap-2 pt-1 text-xs text-slate-300">
            <input type="checkbox" checked={reverseWeb} onChange={(e) => setReverseWeb(e.target.checked)} />
            تنفيذ بحث عكسي على الويب بالوجه المقصوص فقط + تحقق بيومتري 128D من النتائج
          </label>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <button
          onClick={runSearch}
          disabled={busy || (!imageUrl.trim() && !uploadPreview)}
          className="rounded-xl bg-gradient-to-l from-emerald-400 to-cyan-400 px-5 py-2 text-sm font-black text-slate-950 transition hover:brightness-110 disabled:opacity-40"
        >
          {busy ? "⏳ جارٍ التحليل العصبي للوجه والبحث…" : "⚡ بدء تحليل ومطابقة الوجه (128D)"}
        </button>
        {(uploadPreview || imageUrl) && (
          <span className="mono text-xs text-slate-400">
            {uploadPreview ? "✓ صورة محلية جاهزة للفحص" : `المصدر: ${imageUrl.slice(0, 65)}`}
          </span>
        )}
      </div>

      {err && <div className="rounded-xl border border-rose-500/50 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">⚠ {err}</div>}

      {res && (
        <div className="space-y-4 border-t border-slate-800 pt-4">
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <span className="tactical-badge rounded-lg px-2.5 py-1">الوجوه المكتشفة: {res.facesDetected}</span>
            <span className="mono rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-slate-300">زمن الاستدلال العصبي: {res.durationMs} ms</span>
            <span className="mono rounded-lg border border-cyan-500/30 bg-cyan-500/10 px-2.5 py-1 text-cyan-200">مطابقات قاعدة البيانات: {res.dbMatches.length}</span>
            <span className="mono rounded-lg border border-violet-500/30 bg-violet-500/10 px-2.5 py-1 text-violet-200">نتائج الوجه المقصوص بالويب: {res.webMatches.length}</span>
          </div>

          {res.facesDetected === 0 && (
            <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-200">
              لم يُرصد وجه بشري واضح في هذه الصورة (قد تكون شعاراً، تصميماً رقمياً، أو زاوية محجوبة).
            </div>
          )}

          {res.faces.length > 0 && (
            <div>
              <h3 className="mb-2 text-xs font-bold text-slate-300">الوجوه المقتطعة والبصمة الحيوية:</h3>
              <div className="flex flex-wrap gap-3">
                {res.faces.map((f) => (
                  <div key={f.faceIndex} className="flex items-center gap-3 rounded-xl border border-emerald-500/30 bg-slate-950/90 p-2.5">
                    {f.cropDataUrl && (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={f.cropDataUrl} alt={`Face #${f.faceIndex + 1}`} className="h-16 w-16 rounded-lg border border-emerald-400/50 object-cover" />
                    )}
                    <div className="space-y-0.5 text-xs">
                      <div className="font-bold text-emerald-300">وجه #{f.faceIndex + 1} · ثقة الرصد {Math.round(f.score * 100)}%</div>
                      <div className="text-slate-300">
                        العمر التقديري: <b className="mono">{f.age ?? "—"}</b> · الجنس:{" "}
                        <b>{f.gender === "male" ? "ذكر" : f.gender === "female" ? "أنثى" : "—"}</b>{" "}
                        {f.genderProbability ? <span className="mono text-[10px] text-slate-400">({Math.round(f.genderProbability * 100)}%)</span> : null}
                      </div>
                      <div className="mono text-[10px] text-slate-500">
                        Box: {f.box.w}×{f.box.h} @ ({f.box.x},{f.box.y}) · 128D Vector ✓
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {res.directComparison && (
            <div
              className={`rounded-xl border p-3.5 ${
                res.directComparison.matched
                  ? "border-emerald-500/60 bg-emerald-500/10 text-emerald-100"
                  : "border-rose-500/50 bg-rose-500/10 text-rose-100"
              }`}
            >
              <div className="flex flex-wrap items-center gap-3">
                {res.faces[0]?.cropDataUrl && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={res.faces[0].cropDataUrl} alt="Face A" className="h-14 w-14 rounded-lg border border-white/20 object-cover" />
                )}
                <span className="mono text-lg font-black">⇄</span>
                {res.compareFaceCrop && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={res.compareFaceCrop} alt="Face B" className="h-14 w-14 rounded-lg border border-white/20 object-cover" />
                )}
                <div>
                  <div className="text-sm font-black">{res.directComparison.verdictAr}</div>
                  <div className="mono text-xs opacity-90">
                    نسبة التطابق البيومتري: {res.directComparison.similarityPct}% · المسافة الإقليدية (Euclidean 128D): {res.directComparison.distance} (عتبة التطابق ≤ 0.52)
                  </div>
                </div>
              </div>
            </div>
          )}

          {res.dbMatches.length > 0 && (
            <div>
              <h3 className="mb-2 text-xs font-bold text-cyan-300">🔗 مطابقات البصمة 128D عبر التحقيقات والحسابات المحفوظة:</h3>
              <div className="grid gap-2 md:grid-cols-2">
                {res.dbMatches.map((m) => (
                  <div key={`${m.embeddingId}-${m.imageUrl}`} className="flex items-center gap-3 rounded-xl border border-cyan-500/30 bg-slate-950/80 p-2.5 text-xs">
                    {m.cropDataUrl && (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={m.cropDataUrl} alt="Matched face" className="h-12 w-12 rounded-lg border border-cyan-400/50 object-cover" />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="font-bold text-emerald-300">{m.verdictAr} ({m.similarityPct}%)</div>
                      <div className="mono truncate text-slate-200" dir="ltr">{m.entityValue || m.imageUrl}</div>
                      <div className="mono text-[10px] text-slate-400">
                        تحقيق #{m.investigationId} · مسافة {m.distance}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {res.webMatches.length > 0 && (
            <div>
              <h3 className="mb-2 text-xs font-bold text-violet-300">🌐 نتائج البحث العكسي بالوجه المقصوص على الويب المفتوح:</h3>
              <div className="grid gap-2 md:grid-cols-2">
                {res.webMatches.map((w, idx) => (
                  <a
                    key={`${w.url}-${idx}`}
                    href={w.url}
                    target="_blank"
                    rel="noreferrer"
                    className={`flex items-center gap-3 rounded-xl border p-2.5 text-xs transition hover:brightness-110 ${
                      w.distance != null && w.distance <= 0.52
                        ? "border-emerald-500/50 bg-emerald-950/25"
                        : "border-slate-800 bg-slate-950/80"
                    }`}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={w.image} alt="" className="h-12 w-12 shrink-0 rounded-lg border border-slate-700 object-cover" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-bold text-slate-100">{w.title || w.domain}</div>
                      <div className="text-[11px] text-emerald-300">
                        {w.verdictAr} {w.similarityPct != null ? `(${w.similarityPct}% · d=${w.distance})` : ""}
                      </div>
                      <div className="mono truncate text-[10px] text-slate-400" dir="ltr">{w.url}</div>
                    </div>
                  </a>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function FaceModal({
  imageUrl,
  investigationId,
  entityId,
  onClose,
}: {
  imageUrl: string;
  investigationId?: number;
  entityId?: number;
  onClose: () => void;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm" onClick={onClose}>
      <div className="max-h-[90vh] w-full max-w-4xl overflow-y-auto" onClick={(e) => e.stopPropagation()}>
        <FaceSearchStudio initialUrl={imageUrl} investigationId={investigationId} entityId={entityId} onClose={onClose} />
      </div>
    </div>
  );
}

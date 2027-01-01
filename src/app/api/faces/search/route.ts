import { NextResponse } from "next/server";
import { gate } from "@/lib/authz";
import { analyzeFacesFromBuffer, analyzeFacesFromUrl, evaluateFaceMatch, indexAndMatchFaces } from "@/lib/engine/face-engine";
import { yandexReverse } from "@/lib/engine/reverse-image";
import { pool } from "@/lib/engine/util";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 120;

export async function POST(req: Request) {
  const g = await gate(req, "export");
  if (g) return g;

  let body: {
    imageUrl?: string;
    imageBase64?: string;
    compareImageUrl?: string;
    investigationId?: number;
    entityId?: number;
    reverseWeb?: boolean;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "طلب غير صالح" }, { status: 400 });
  }

  const signal = AbortSignal.timeout(65_000);
  try {
    let analyzed: Awaited<ReturnType<typeof analyzeFacesFromBuffer>> | null = null;
    const sourceUrl = String(body.imageUrl ?? "").trim();

    if (body.imageBase64) {
      const cleanB64 = body.imageBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "");
      const buf = Buffer.from(cleanB64, "base64");
      if (buf.length < 100 || buf.length > 10_000_000) {
        return NextResponse.json({ error: "حجم الصورة غير صالح" }, { status: 400 });
      }
      analyzed = await analyzeFacesFromBuffer(buf, { maxFaces: 6, makeCrops: true });
    } else if (/^https?:\/\//i.test(sourceUrl)) {
      analyzed = await analyzeFacesFromUrl(sourceUrl, signal, { maxFaces: 6, makeCrops: true });
    } else {
      return NextResponse.json({ error: "أدخل رابط صورة صالح أو ارفع ملف صورة" }, { status: 400 });
    }

    if (!analyzed) {
      return NextResponse.json({ error: "تعذّر تنزيل الصورة أو فك ترميزها" }, { status: 422 });
    }

    // مقارنة مباشرة 1:1 بين صورتين إن طُلبت
    let directComparison: ReturnType<typeof evaluateFaceMatch> | null = null;
    let compareFaceCrop: string | null = null;
    if (body.compareImageUrl && /^https?:\/\//i.test(body.compareImageUrl) && analyzed.faces.length) {
      const second = await analyzeFacesFromUrl(body.compareImageUrl.trim(), signal, { maxFaces: 3, makeCrops: true }).catch(() => null);
      if (second?.faces.length) {
        compareFaceCrop = second.faces[0].cropDataUrl ?? null;
        directComparison = evaluateFaceMatch(analyzed.faces[0].descriptor, second.faces[0].descriptor);
      }
    }

    const dbMatches = analyzed.faces.length
      ? await indexAndMatchFaces({
          investigationId: body.investigationId,
          entityId: body.entityId,
          imageUrl: sourceUrl || `upload:${Date.now()}`,
          faces: analyzed.faces,
          crossInvestigation: true,
        })
      : [];

    const webMatches: Array<{
      title: string;
      url: string;
      domain: string;
      image: string;
      distance: number | null;
      similarityPct: number | null;
      tier: string;
      verdictAr: string;
    }> = [];

    if (body.reverseWeb !== false && analyzed.faces[0]?.cropJpeg) {
      const primary = analyzed.faces[0];
      const yx = await yandexReverse({ bytes: new Uint8Array(primary.cropJpeg!), signal }).catch(() => null);
      const hits = yx?.raw?.hits ?? [];
      await pool(hits.slice(0, 8), 4, async (h) => {
        const imgUrl = h.image || h.thumb;
        if (!imgUrl || signal.aborted) return;
        const cf = await analyzeFacesFromUrl(imgUrl, signal, { maxFaces: 2, makeCrops: false }).catch(() => null);
        if (!cf?.faces.length) {
          webMatches.push({
            title: h.title,
            url: h.url,
            domain: h.domain,
            image: imgUrl,
            distance: null,
            similarityPct: null,
            tier: "visual_lead",
            verdictAr: "تطابق بصري عبر الوجه المقصوص (بلا تحقق 128D)",
          });
          return;
        }
        const ev = evaluateFaceMatch(primary.descriptor, cf.faces[0].descriptor);
        webMatches.push({
          title: h.title,
          url: h.url,
          domain: h.domain,
          image: imgUrl,
          distance: ev.distance,
          similarityPct: ev.similarityPct,
          tier: ev.tier,
          verdictAr: ev.verdictAr,
        });
      });
      webMatches.sort((a, b) => (a.distance ?? 99) - (b.distance ?? 99));
    }

    return NextResponse.json({
      ok: true,
      facesDetected: analyzed.faces.length,
      durationMs: analyzed.durationMs,
      faces: analyzed.faces.map((f) => ({
        faceIndex: f.faceIndex,
        score: f.score,
        box: f.box,
        age: f.age,
        gender: f.gender,
        genderProbability: f.genderProbability,
        cropDataUrl: f.cropDataUrl ?? null,
      })),
      directComparison,
      compareFaceCrop,
      dbMatches,
      webMatches,
    });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "فشل تحليل الوجه" }, { status: 500 });
  }
}

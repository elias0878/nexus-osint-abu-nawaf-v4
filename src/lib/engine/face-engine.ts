import path from "node:path";
import { createRequire } from "node:module";
import { desc, eq, ne } from "drizzle-orm";
import { db } from "@/db";
import { entities, faceEmbeddings } from "@/db/schema";
import { http, UA } from "./util";

const requireCjs = createRequire(import.meta.url);

export interface DetectedFace {
  faceIndex: number;
  score: number;
  box: { x: number; y: number; w: number; h: number };
  age: number | null;
  gender: "male" | "female" | null;
  genderProbability: number | null;
  descriptor: number[];
  cropJpeg?: Buffer;
  cropDataUrl?: string;
}

export interface FaceMatchHit {
  embeddingId: number;
  investigationId: number;
  entityId: number;
  entityType?: string;
  entityValue?: string;
  entityLabel?: string | null;
  imageUrl: string;
  faceIndex: number;
  distance: number;
  similarityPct: number;
  tier: "exact" | "strong" | "probable";
  verdictAr: string;
  confidence: number;
  age: number | null;
  gender: string | null;
  cropDataUrl: string | null;
}

interface FaceRuntime {
  tf: {
    tensor3d: (values: Uint8Array, shape: [number, number, number], dtype: "int32") => { dispose: () => void };
  };
  faceapi: {
    SsdMobilenetv1Options: new (opts: { minConfidence?: number; maxResults?: number }) => unknown;
    TinyFaceDetectorOptions: new (opts: { inputSize?: number; scoreThreshold?: number }) => unknown;
    detectAllFaces: (input: unknown, options: unknown) => {
      withFaceLandmarks: () => {
        withAgeAndGender: () => {
          withFaceDescriptors: () => Promise<
            Array<{
              detection: { score: number; box: { x: number; y: number; width: number; height: number } };
              age?: number;
              gender?: "male" | "female";
              genderProbability?: number;
              descriptor: Float32Array;
            }>
          >;
        };
      };
    };
  };
}

const gFace = globalThis as typeof globalThis & { __nexusFaceRuntime?: Promise<FaceRuntime> | null };

export async function getFaceRuntime(): Promise<FaceRuntime> {
  if (!gFace.__nexusFaceRuntime) {
    gFace.__nexusFaceRuntime = (async () => {
      const tf = requireCjs("@tensorflow/tfjs");
      const wasm = requireCjs("@tensorflow/tfjs-backend-wasm");
      const faceapi = requireCjs("@vladmandic/face-api/dist/face-api.node-wasm.js");
      const wasmDir = path.join(process.cwd(), "node_modules/@tensorflow/tfjs-backend-wasm/dist/");
      wasm.setWasmPaths(wasmDir.endsWith("/") ? wasmDir : `${wasmDir}/`);
      await tf.setBackend("wasm");
      await tf.ready();
      const modelDir = path.join(process.cwd(), "node_modules/@vladmandic/face-api/model");
      await Promise.all([
        faceapi.nets.ssdMobilenetv1.loadFromDisk(modelDir),
        faceapi.nets.tinyFaceDetector.loadFromDisk(modelDir),
        faceapi.nets.faceLandmark68Net.loadFromDisk(modelDir),
        faceapi.nets.faceRecognitionNet.loadFromDisk(modelDir),
        faceapi.nets.ageGenderNet.loadFromDisk(modelDir),
      ]);
      return { tf, faceapi } as FaceRuntime;
    })().catch((err) => {
      gFace.__nexusFaceRuntime = null;
      throw err;
    });
  }
  return gFace.__nexusFaceRuntime;
}

export function euclideanDistance128(a: number[], b: number[]): number {
  if (a.length !== 128 || b.length !== 128) return 999;
  let sum = 0;
  for (let i = 0; i < 128; i++) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  return Math.sqrt(sum);
}

export function evaluateFaceMatch(a: number[], b: number[]): {
  matched: boolean;
  distance: number;
  similarityPct: number;
  tier: "exact" | "strong" | "probable" | "none";
  verdictAr: string;
  confidence: number;
} {
  const d = euclideanDistance128(a, b);
  // تحويل المسافة الإقليدية (0.0 .. 1.0) في فضاء ResNet-34 128D إلى نسبة تطابق جنائية واضحة
  const similarityPct = Math.max(0, Math.min(99, Math.round((1 - Math.min(1, d / 0.95)) * 100)));
  if (d <= 0.42) {
    return {
      matched: true,
      distance: Number(d.toFixed(4)),
      similarityPct: Math.max(92, similarityPct),
      tier: "exact",
      verdictAr: "تطابق بيومتري قاطع لنفس الشخص (128D)",
      confidence: 94,
    };
  }
  if (d <= 0.51) {
    return {
      matched: true,
      distance: Number(d.toFixed(4)),
      similarityPct: Math.max(82, similarityPct),
      tier: "strong",
      verdictAr: "تطابق بيومتري قوي لنفس الوجه عبر صور مختلفة",
      confidence: 86,
    };
  }
  if (d <= 0.57) {
    return {
      matched: true,
      distance: Number(d.toFixed(4)),
      similarityPct: Math.max(70, similarityPct),
      tier: "probable",
      verdictAr: "تشابه بيومتري مرجّح للوجه — يحتاج مراجعة المحقق",
      confidence: 72,
    };
  }
  return {
    matched: false,
    distance: Number(d.toFixed(4)),
    similarityPct,
    tier: "none",
    verdictAr: "وجه مختلف",
    confidence: 0,
  };
}

export async function analyzeFacesFromBuffer(
  buf: Buffer,
  opts: { maxFaces?: number; makeCrops?: boolean } = {},
): Promise<{ width: number; height: number; faces: DetectedFace[]; durationMs: number }> {
  const t0 = Date.now();
  const sharp = (await import("sharp")).default;
  const { tf, faceapi } = await getFaceRuntime();

  const normalized = await sharp(buf, { failOn: "none" })
    .rotate()
    .resize(768, 768, { fit: "inside", withoutEnlargement: true })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const { width, height } = normalized.info;
  const tensor = tf.tensor3d(new Uint8Array(normalized.data), [height, width, 3], "int32");
  let rawDetections: Awaited<ReturnType<ReturnType<ReturnType<ReturnType<FaceRuntime["faceapi"]["detectAllFaces"]>["withFaceLandmarks"]>["withAgeAndGender"]>["withFaceDescriptors"]>> = [];
  try {
    rawDetections = await faceapi
      .detectAllFaces(tensor, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.34, maxResults: opts.maxFaces ?? 6 }))
      .withFaceLandmarks()
      .withAgeAndGender()
      .withFaceDescriptors();
    if (!rawDetections.length) {
      rawDetections = await faceapi
        .detectAllFaces(tensor, new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.32 }))
        .withFaceLandmarks()
        .withAgeAndGender()
        .withFaceDescriptors();
    }
  } finally {
    tensor.dispose();
  }

  rawDetections.sort((a, b) => b.detection.box.width * b.detection.box.height * b.detection.score - a.detection.box.width * a.detection.box.height * a.detection.score);
  const selected = rawDetections.slice(0, opts.maxFaces ?? 5);

  const orientBuf = opts.makeCrops !== false && selected.length
    ? await sharp(buf, { failOn: "none" }).rotate().resize(width, height, { fit: "fill" }).jpeg({ quality: 92 }).toBuffer()
    : null;

  const faces: DetectedFace[] = [];
  for (let idx = 0; idx < selected.length; idx++) {
    const f = selected[idx];
    const bx = Math.max(0, Math.round(f.detection.box.x));
    const by = Math.max(0, Math.round(f.detection.box.y));
    const bw = Math.min(width - bx, Math.max(16, Math.round(f.detection.box.width)));
    const bh = Math.min(height - by, Math.max(16, Math.round(f.detection.box.height)));

    let cropJpeg: Buffer | undefined;
    let cropDataUrl: string | undefined;
    if (orientBuf) {
      try {
        const padX = Math.round(bw * 0.32);
        const padY = Math.round(bh * 0.36);
        const left = Math.max(0, bx - padX);
        const top = Math.max(0, by - padY);
        const extractW = Math.min(width - left, bw + padX * 2);
        const extractH = Math.min(height - top, bh + padY * 2);
        cropJpeg = await sharp(orientBuf)
          .extract({ left, top, width: extractW, height: extractH })
          .resize(256, 256, { fit: "cover" })
          .jpeg({ quality: 88 })
          .toBuffer();
        const thumbWebp = await sharp(cropJpeg).resize(112, 112, { fit: "cover" }).webp({ quality: 78 }).toBuffer();
        cropDataUrl = `data:image/webp;base64,${thumbWebp.toString("base64")}`;
      } catch {
        /* ignore crop failure */
      }
    }

    faces.push({
      faceIndex: idx,
      score: Number(f.detection.score.toFixed(3)),
      box: { x: bx, y: by, w: bw, h: bh },
      age: f.age != null ? Math.round(f.age) : null,
      gender: f.gender ?? null,
      genderProbability: f.genderProbability != null ? Number(f.genderProbability.toFixed(2)) : null,
      descriptor: Array.from(f.descriptor).map((v) => Number(v.toFixed(6))),
      cropJpeg,
      cropDataUrl,
    });
  }

  return { width, height, faces, durationMs: Date.now() - t0 };
}

export async function analyzeFacesFromUrl(
  url: string,
  signal?: AbortSignal,
  opts: { maxFaces?: number; makeCrops?: boolean } = {},
): Promise<{ width: number; height: number; faces: DetectedFace[]; durationMs: number; bytes: Buffer } | null> {
  const r = await http(url, { timeout: 14000, signal, maxBytes: 8_000_000, headers: { "user-agent": UA } }).catch(() => null);
  if (!r?.ok || !r.bytes || r.bytes.length < 200) return null;
  const buf = Buffer.from(r.bytes);
  const res = await analyzeFacesFromBuffer(buf, opts);
  return { ...res, bytes: buf };
}

/** حفظ البصمات البيومترية للوجه ومطابقتها مع جميع الوجوه المكتشفة في التحقيق أو قاعدة البيانات */
export async function indexAndMatchFaces(params: {
  investigationId?: number;
  entityId?: number;
  imageUrl: string;
  faces: DetectedFace[];
  crossInvestigation?: boolean;
}): Promise<FaceMatchHit[]> {
  const { investigationId, entityId, imageUrl, faces, crossInvestigation = true } = params;
  if (!faces.length) return [];

  if (investigationId && entityId) {
    for (const f of faces) {
      await db
        .insert(faceEmbeddings)
        .values({
          investigationId,
          entityId,
          imageUrl: imageUrl.slice(0, 2000),
          faceIndex: f.faceIndex,
          box: f.box,
          age: f.age,
          gender: f.gender,
          confidence: Math.round(f.score * 100),
          descriptor: f.descriptor,
          cropDataUrl: f.cropDataUrl ?? null,
        })
        .onConflictDoUpdate({
          target: [faceEmbeddings.investigationId, faceEmbeddings.imageUrl, faceEmbeddings.faceIndex],
          set: {
            box: f.box,
            age: f.age,
            gender: f.gender,
            confidence: Math.round(f.score * 100),
            descriptor: f.descriptor,
            cropDataUrl: f.cropDataUrl ?? null,
          },
        })
        .catch(() => {});
    }
  }

  const existing = crossInvestigation
    ? await db.select().from(faceEmbeddings).where(ne(faceEmbeddings.imageUrl, imageUrl.slice(0, 2000))).orderBy(desc(faceEmbeddings.id)).limit(1500)
    : investigationId
      ? await db.select().from(faceEmbeddings).where(eq(faceEmbeddings.investigationId, investigationId)).limit(600)
      : [];

  const hits: FaceMatchHit[] = [];
  const entIds = new Set<number>();
  for (const row of existing) {
    if (row.imageUrl === imageUrl) continue;
    for (const f of faces) {
      const ev = evaluateFaceMatch(f.descriptor, row.descriptor ?? []);
      if (!ev.matched || ev.tier === "none") continue;
      entIds.add(row.entityId);
      hits.push({
        embeddingId: row.id,
        investigationId: row.investigationId,
        entityId: row.entityId,
        imageUrl: row.imageUrl,
        faceIndex: row.faceIndex,
        distance: ev.distance,
        similarityPct: ev.similarityPct,
        tier: ev.tier,
        verdictAr: ev.verdictAr,
        confidence: ev.confidence,
        age: row.age,
        gender: row.gender,
        cropDataUrl: row.cropDataUrl,
      });
    }
  }

  if (entIds.size) {
    const entRows = await db.select({ id: entities.id, type: entities.type, value: entities.value, label: entities.label }).from(entities);
    const byId = new Map(entRows.map((e) => [e.id, e]));
    for (const h of hits) {
      const ent = byId.get(h.entityId);
      if (ent) {
        h.entityType = ent.type;
        h.entityValue = ent.value;
        h.entityLabel = ent.label;
      }
    }
  }

  hits.sort((a, b) => a.distance - b.distance);
  // إزالة التكرار على مستوى صورة المطابقة مع الاحتفاظ بأقوى تطابق
  const uniq = new Map<string, FaceMatchHit>();
  for (const h of hits) {
    if (!uniq.has(h.imageUrl)) uniq.set(h.imageUrl, h);
  }
  return [...uniq.values()].slice(0, 25);
}

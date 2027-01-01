import type { Candidate, ModuleCtx, ModuleDef } from "./types";
import { fail, ok } from "./types";
import { dedupeCandidates, handleFitsName, isSiteBrand, mentionsAnchor, urlToCandidate } from "./helpers";
import { reverseSearchLinks } from "./modules-web";
import { reverseImageSearch, yandexReverse, type VerifiedHit } from "./reverse-image";
import { analyzeFacesFromUrl, evaluateFaceMatch, indexAndMatchFaces } from "./face-engine";
import { mineItems, type TextItem } from "./text-miner";
import { hostOf, http, isGenericName, looksLikeRealName, normAr, pool } from "./util";

/** صور افتراضية للمنصات (بلا وجه ولا دلالة) — البحث بها يعيد آلاف الحسابات */
const DEFAULT_IMG = /avatars?\/default|\/preview\/(?:facebook|square)\.jpg|default[_-]?(?:profile|avatar|user|image)|identicon|gravatar\.com\/avatar\/[^?]*\?.*d=(?:404|mp|identicon|retro)|\/(?:blank|placeholder|no[-_]?avatar|anonymous)\b|opengraph\.githubassets|og[-_]?(?:default|image)\.(?:png|jpe?g)|abs\.twimg\.com|static\.xx\.fbcdn|favicon|bitmoji|sdk\.bitmoji/i;

/** هل تحمل النتيجة اسم الهدف أو معرّفه (قرينة ثانية مستقلة عن الصورة)؟ about = الصفحة نفسها عنه (العنوان/الرابط) لا مجرد ذكر */
function namesTarget(ctx: ModuleCtx, h: VerifiedHit): { why: string; about: boolean } | null {
  const squash = (s: string) => normAr(s).toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const head = squash(`${h.account?.handle ?? ""} ${h.title} ${h.page?.title ?? ""} ${decodeURIComponent(h.url.replace(/%(?![0-9a-f]{2})/gi, "%25"))}`);
  const body = squash(`${h.page?.alt ?? ""} ${h.page?.caption ?? ""}`);
  const terms = [...[...ctx.anchor.handles].filter((x) => squash(x).length >= 5).map((x) => [x, "المعرّف"]), ...[...ctx.anchor.names].filter((x) => squash(x).length >= 6).map((x) => [x, "الاسم"])];
  for (const [x, k] of terms) if (head.includes(squash(x))) return { why: `${k} «${x}»`, about: true };
  for (const [x, k] of terms) if (body.includes(squash(x))) return { why: `${k} «${x}»`, about: false };
  return null;
}

/** حسابات الصفحة التي قد تخص الهدف: صفحة خبر تعلن حسابات الصحيفة لا حساباته، فلا يُقبل منها إلا ما شابه اسمه/معرّفه */
function ownSocials<T extends { value: string }>(ctx: ModuleCtx, pageUrl: string, list: T[]): T[] {
  const publisher = list.some((s) => isSiteBrand(pageUrl, s.value) && !mentionsAnchor(ctx.anchor, s.value));
  const names = [...ctx.anchor.names].filter((n) => /\s/.test(n.trim()));
  return list.filter((s) => mentionsAnchor(ctx.anchor, s.value) || names.some((n) => handleFitsName(s.value, n) === true) || !(publisher || /\/(?:news|article|post|story|20\d\d)[-/]?\d*/i.test(pageUrl)));
}

/** كم صفحة ويب تحمل الصورة تدخل كفروع (البقية تبقى في نتيجة الوحدة) — المهم أولاً */
const MAX_PAGES = 12;
const MAX_UNNAMED_PAGES = 6;

const imageReverse: ModuleDef = {
  id: "image_reverse",
  name: "البحث بالصورة نفسها على الويب (تطابق بصري مُتحقَّق + بيانات الصفحة/الحساب)",
  category: "media",
  accepts: ["image"],
  collect: "media",
  description:
    "يرفع الصورة نفسها إلى Yandex Images (وGoogle Lens إن ضُبط SERPAPI_KEY)، ثم ينزّل صورة كل نتيجة ويقارنها بصرياً بالأصل (dHash كاملة ومقصوصة) فلا يُقبل «المشابه». كل تطابق فعلي يصبح فرعاً: حساب منصة أو صفحة ويب مع عنوانها وكاتبها وتاريخها والتعليق المجاور للصورة وما فيها من بريد وهواتف وحسابات. ويقرأ النص المكتوب داخل الصورة (OCR) وينقّبه.",
  async run(ctx) {
    const url = ctx.entity.value;
    if (DEFAULT_IMG.test(url) && !ctx.entity.data?.manual_run) return ok({ url, skipped: "صورة افتراضية للمنصة — لا قيمة للبحث بها" }, [], { engine: "reverse-image" });
    const r = await http(url, { timeout: 18000, signal: ctx.signal, maxBytes: 8_000_000, headers: { accept: "image/*,*/*;q=0.8" } }).catch(() => null);
    const bytes = r?.ok && r.bytes?.length ? r.bytes : null;
    const res = await reverseImageSearch({ bytes, url, signal: ctx.signal, keys: ctx.keys });
    const links = reverseSearchLinks(url);
    if (!res.ok) return fail(res.error ?? "تعذّر البحث العكسي", { url, reverse_search: links });

    const trusted = ctx.entity.depth === 0 || ctx.entity.data?.corroborated === true;
    const simple = res.entropy < 4.5; // شعار/حرف على خلفية: تطابقه لا يميّز شخصاً
    const matched = res.hits.filter((h) => h.verdict === "exact" || h.verdict === "near");
    const spread = new Set(matched.map((h) => h.domain.replace(/^www\./, ""))).size;
    const cands: Candidate[] = [];
    const branches: Record<string, unknown>[] = [];

    // الصورة نفسها على حسابات بأسماء مختلفة = صورة متداولة (رمزية/مشهورة): لا تثبت أن أصحابها هم الهدف
    const strangers = new Set(matched.filter((h) => h.account && !h.account.is_post && !namesTarget(ctx, h)?.about).map((h) => `${h.account!.type}:${h.account!.handle.toLowerCase()}`)).size;
    const shared = res.common || strangers >= 2 || spread >= 8;
    // صورة رمزية عامة (عشرات الأصحاب): التطابقات تبقى في نتيجة الوحدة ولا تصير فروعاً إلا ما حمل اسم الهدف
    const generic = strangers >= 4 || matched.length >= 15;
    const maxUnnamed = generic ? 0 : shared ? 3 : MAX_UNNAMED_PAGES;
    let pagesN = 0;
    let unnamedN = 0;
    for (const h of matched) {
      const pct = h.similarity ?? 0;
      const named = namesTarget(ctx, h);
      const proof = `تطابق بصري ${pct}%${h.cropped ? " بعد القصّ" : ""}`;
      const match = { similarity: pct, distance: h.distance, cropped: h.cropped, image: h.image, thumb: h.thumb, source_image: url, engine: h.engine, found_on: h.url };
      const page = h.page ? { title: h.page.title, description: h.page.description, author: h.page.author, site: h.page.site, published: h.page.published, alt: h.page.alt, caption: h.page.caption, emails: h.page.emails, phones: h.page.phones, socials: h.page.socials } : undefined;
      let cand: Candidate | null = null;
      if (generic && !named) {
        branches.push({ url: h.url, type: h.account?.type ?? "url", value: h.account?.value ?? h.url, verdict: h.verdict, similarity: pct, listed_only: true });
        continue;
      }
      if (h.account && !h.account.is_post) {
        // حساب صورته هي نفسها: دليل هوية إن كانت الصورة صورة الهدف وغير شائعة، أو أكّدها الاسم/المعرّف
        const solid = trusted && h.verdict === "exact" && !simple && Boolean(named?.about);
        const conf = (h.verdict === "exact" ? 78 : 66) + (named ? 10 : 0) - (simple ? 26 : 0) - (shared && !named ? 22 : 0);
        cand = {
          type: h.account.type,
          value: h.account.value,
          label: h.title.slice(0, 90) || h.account.platform,
          relation: `الصورة نفسها على ${h.account.platform} — ${proof}`,
          confidence: conf,
          origin: "link",
          corroborated: solid || undefined,
          terminal: shared && !named ? true : undefined,
          data: { platform: h.account.platform, url: h.account.value.startsWith("http") ? h.account.value : h.url, avatar: h.image, image_match: match, evidence: { quote: h.title, url: h.url, from: "بحث عكسي بالصورة" }, ...(solid ? { corroboration_reasons: [`صورة الحساب مطابقة لصورة الهدف (${pct}%)${named ? ` + ${named.why}` : ""}`] } : {}) },
        };
      } else if (h.account) {
        cand = {
          type: h.account.type,
          value: h.account.value,
          label: h.title.slice(0, 90) || h.account.platform,
          relation: `نشر الصورة نفسها على ${h.account.platform} — ${proof}`,
          confidence: (h.verdict === "exact" ? 62 : 52) + (named ? 10 : 0) - (simple || (shared && !named) ? 20 : 0),
          origin: named ? "link" : "engage",
          data: { platform: h.account.platform, post_url: h.url, image_match: match, page, evidence: { quote: h.page?.caption || h.title, url: h.url, from: "منشور يحمل الصورة نفسها" } },
        };
      } else {
        if (pagesN >= MAX_PAGES || (!named && unnamedN >= maxUnnamed)) {
          branches.push({ url: h.url, type: "url", value: h.url, verdict: h.verdict, similarity: pct, listed_only: true });
          continue;
        }
        pagesN++;
        if (!named) unnamedN++;
        cand = {
          type: "url",
          value: h.url,
          label: (h.page?.title || h.title || h.domain).slice(0, 110),
          relation: `صفحة تستخدم الصورة نفسها — ${proof}`,
          confidence: (h.verdict === "exact" ? 70 : 58) + (named ? 10 : 0) - (simple ? 24 : 0) - (shared && !named ? 18 : 0),
          origin: "link",
          // الصفحة تُحلَّل تلقائياً فقط حين تخص الهدف فعلاً؛ وإلا تُحفظ ببياناتها دون سحب بيانات أصحاب الموقع
          terminal: !named?.about && (shared || spread > 4) ? true : undefined,
          data: { kind: "image_match", host: h.domain, image_match: match, page, evidence: { quote: h.page?.caption || h.page?.alt || h.title, url: h.url, from: "صفحة تحمل الصورة نفسها" } },
        };
      }
      cands.push(cand);
      branches.push({ url: h.url, type: cand.type, value: cand.value, verdict: h.verdict, similarity: pct });

      // ما كُتب بجوار الصورة (تعليق/نص بديل/اسم الكاتب) — لا بريد الموقع العام
      if (h.page && (!shared || named) && !simple) {
        const near = [h.page.alt, h.page.caption].filter(Boolean).join("\n");
        if (near.length > 5) {
          const items: TextItem[] = [{ text: near, kind: "page", url: h.url, at: h.page.published, path: "image.caption" }];
          for (const c of mineItems(items, { trusted, tag: "بجوار الصورة المطابقة" }).candidates) if (c.type !== "domain") cands.push({ ...c, confidence: Math.min(c.confidence, 60) });
        }
        for (const nm of [h.page.alt, h.page.author]) {
          const v = (nm ?? "").replace(/^(?:photo|picture|portrait|image|avatar|صورة)\s+(?:of\s+)?/i, "").replace(/(?:'s)?\s+(?:photo|avatar|picture|profile.*)$/i, "").trim();
          const isAlt = nm === h.page.alt;
          // كاتب الصفحة ليس صاحب الصورة إلا إن حملت الصفحة اسمه (مدونة/صفحة شخصية)
          if (v && (isAlt || normAr(h.title + (h.page.title ?? "")).includes(normAr(v))) && looksLikeRealName(v) && !isGenericName(v)) cands.push({ type: "name", value: v.slice(0, 80), relation: isAlt ? `اسم مكتوب على الصورة المطابقة في ${h.domain}` : `كاتب صفحة تحمل الصورة في ${h.domain}`, confidence: isAlt ? 66 : 50, origin: "link", data: { evidence: { quote: v, url: h.url, from: "صفحة تحمل الصورة نفسها" } } });
        }
        // حسابات معلنة في صفحة تخص الهدف (صفحة شخصية/فريق) — لا في صفحات التجميع
        if (named?.about && h.page.socials.length && h.page.socials.length <= 8)
          for (const s of ownSocials(ctx, h.url, h.page.socials)) cands.push({ type: s.type, value: s.value, label: s.platform, relation: `حساب معلن في صفحة تحمل صورة الهدف واسمه (${h.domain})`, confidence: 64, origin: "link", data: { platform: s.platform, url: s.url, found_on: h.url } });
      }
    }

    // النص داخل الصورة: هاتف على بطاقة/لافتة/لقطة شاشة
    let ocr: ReturnType<typeof mineItems> | null = null;
    if (res.ocr_text.length >= 4) {
      ocr = mineItems([{ text: `${res.ocr_text}\n${res.ocr_entities.map((e) => e.text).join("\n")}`, kind: "ocr", url, path: "ocr" }], { trusted, tag: "داخل الصورة", origin: "media" });
      cands.push(...ocr.candidates.filter((c) => c.type !== "name"));
    }

    const strip = (h: VerifiedHit) => ({ title: h.title, url: h.url, domain: h.domain, thumb: h.thumb, image: h.image, size: h.width ? `${h.width}×${h.height}` : undefined, verdict: h.verdict, distance: h.distance, similarity: h.similarity, cropped: h.cropped, account: h.account, page: h.page, description: h.description?.slice(0, 200), engine: h.engine });
    const insights: string[] = [];
    insights.push(`بُحث بالصورة نفسها عبر ${res.via}: ${res.hits.length} نتيجة، تطابق فعلي ${res.exact}${res.near ? ` + ${res.near} بعد قصّ/ضغط` : ""} على ${spread} موقعاً.`);
    if (res.common) insights.push("الصورة منتشرة على مواقع كثيرة (شخصية عامة/صورة متداولة): التطابق وحده لا يثبت أن الحساب لنفس الشخص.");
    else if (shared && matched.length) insights.push(`${strangers >= 2 ? `الصورة متداولة: تستخدمها ${strangers} حسابات بأسماء أخرى` : `الصورة منشورة على ${spread} مواقع`}. لا يُعدّ أي حساب منها للهدف ما لم يحمل اسمه أو معرّفه.`);
    if (simple) insights.push("صورة بسيطة (شعار/حرف): خُفّضت ثقة التطابقات.");
    const accs = matched.filter((h) => h.account && !h.account.is_post);
    if (accs.length) insights.push(`حسابات تستخدم الصورة نفسها: ${[...new Set(accs.map((h) => `${h.account!.platform}: ${/^UC[\w-]{20,}$/.test(h.account!.handle) ? h.title.replace(/\s*-\s*YouTube$/i, "") : h.account!.handle}`))].slice(0, 8).join("، ")}`);
    if (res.ocr_text) insights.push(`نص داخل الصورة: «${res.ocr_text.replace(/\s+/g, " ").slice(0, 160)}»`);
    return ok(
      {
        url,
        via: res.via,
        total: res.hits.length,
        matches: matched.map(strip).slice(0, 40),
        unverified: res.hits.filter((h) => h.verdict === "unverified").map(strip).slice(0, 12),
        look_alike: res.hits.filter((h) => h.verdict === "none").map(strip).slice(0, 12),
        exact: res.exact,
        near: res.near,
        domains: spread,
        common_image: res.common,
        circulating: shared,
        simple_image: simple,
        branches,
        other_sizes: res.other_sizes,
        similar_images: res.similar,
        tags: res.tags,
        ocr_text: res.ocr_text || null,
        ocr_findings: ocr?.intel.findings ?? [],
        insights,
        ms: res.ms,
        reverse_search: links,
        host: hostOf(url),
      },
      dedupeCandidates(cands).slice(0, 60),
      { engine: `reverse-image:${res.via}`, entityPatch: { image_matches: matched.length, ...(res.ocr_text ? { ocr_text: res.ocr_text.slice(0, 800) } : {}), ...(res.tags.length ? { image_tags: res.tags.slice(0, 6) } : {}) } },
    );
  },
};

const faceIntel: ModuleDef = {
  id: "face_intel",
  name: "الذكاء البيومتري للوجوه (128D Neural Face Match + البحث العكسي بالوجه المقصوص)",
  category: "image",
  accepts: ["image"],
  description:
    "يكشف الوجوه البشرية عصبياً (SSD-MobileNetV1 + 68 معلماً)، يقتطع الوجه بدقة، يستخرج البصمة البيومترية 128D وتقدير العمر والجنس، يطابق الوجه عبر جميع الصور والمنصات (حتى باختلاف الزاوية والخلفية)، ويجري بحثاً عكسياً بالوجه المقصوص.",
  async run(ctx) {
    const url = ctx.entity.value;
    if (!/^https?:\/\//i.test(url)) return fail("عنوان صورة غير صالح");
    if (DEFAULT_IMG.test(url)) {
      return ok({ url, skipped: "صورة افتراضية/رمزية بلا وجه بشري" }, [], { engine: "neural-face-128d" });
    }

    const analyzed = await analyzeFacesFromUrl(url, ctx.signal, { maxFaces: 4, makeCrops: true }).catch(() => null);
    if (!analyzed) {
      return ok({ url, empty: true, empty_reason: "تعذّر تنزيل الصورة أو قراءتها للتحليل البيومتري" }, [], { engine: "neural-face-128d" });
    }
    if (!analyzed.faces.length) {
      return ok(
        {
          url,
          faces_detected: 0,
          empty: true,
          empty_reason: "لا وجه بشري واضح في الصورة (قد تكون شعاراً أو تصميماً أو صورة رمزية)",
          duration_ms: analyzed.durationMs,
        },
        [],
        { engine: "neural-face-128d", entityPatch: { faces_detected: 0 } },
      );
    }

    // 1) فهرسة ومطابقة البصمة البيومترية 128D عبر صور التحقيق وقاعدة البيانات
    const dbMatches = await indexAndMatchFaces({
      investigationId: ctx.investigationId,
      entityId: ctx.entity.id,
      imageUrl: url,
      faces: analyzed.faces,
      crossInvestigation: true,
    });

    const primary = analyzed.faces[0];
    const cands: Candidate[] = [];
    const insights: string[] = [
      `تم رصد ${analyzed.faces.length} وجه بشري بدقة ${Math.round(primary.score * 100)}%${primary.age ? ` · العمر التقديري ~${primary.age} سنة` : ""}${primary.gender ? ` (${primary.gender === "male" ? "ذكر" : "أنثى"})` : ""}.`,
    ];

    for (const m of dbMatches) {
      insights.push(`${m.verdictAr} (${m.similarityPct}% · المسافة ${m.distance}) مع صورة مرتبطة بـ ${m.entityValue ?? m.imageUrl}`);
      if (m.entityType && m.entityValue && (m.tier === "exact" || m.tier === "strong")) {
        cands.push({
          type: m.entityType,
          value: m.entityValue,
          label: m.entityLabel ?? "مطابقة وجه 128D",
          relation: `تطابق وجه بيومتري (${m.similarityPct}% · المسافة ${m.distance})`,
          confidence: m.confidence,
          origin: "media",
          corroborated: m.tier === "exact" && (ctx.entity.depth <= 1 || Boolean(ctx.entity.data?.corroborated)),
          data: {
            face_verified: true,
            face_distance: m.distance,
            face_similarity: m.similarityPct,
            matched_image: m.imageUrl,
          },
        });
      }
    }

    // 2) بحث عكسي موجَّه بالوجه المقصوص فقط (يعزل الوجه عن الخلفية!) + تحقق بيومتري 128D من نتائج الويب
    const webFaceMatches: Array<{
      title: string;
      url: string;
      domain: string;
      image: string;
      distance: number | null;
      similarityPct: number | null;
      tier: string;
      verdictAr: string;
    }> = [];

    if (primary.cropJpeg && !ctx.signal.aborted) {
      const yx = await yandexReverse({ bytes: new Uint8Array(primary.cropJpeg), signal: ctx.signal }).catch(() => null);
      const rawHits = yx?.raw?.hits ?? [];
      if (rawHits.length) {
        await pool(rawHits.slice(0, 8), 4, async (h) => {
          const imgUrl = h.image || h.thumb;
          if (!imgUrl || ctx.signal.aborted) return;
          const candFace = await analyzeFacesFromUrl(imgUrl, ctx.signal, { maxFaces: 3, makeCrops: false }).catch(() => null);
          if (!candFace?.faces.length) {
            webFaceMatches.push({
              title: h.title,
              url: h.url,
              domain: h.domain,
              image: imgUrl,
              distance: null,
              similarityPct: null,
              tier: "visual_lead",
              verdictAr: "نتيجة بحث عكسي بالوجه المقصوص (تحتاج مراجعة)",
            });
            return;
          }
          let bestEv = evaluateFaceMatch(primary.descriptor, candFace.faces[0].descriptor);
          for (const cf of candFace.faces.slice(1)) {
            const ev = evaluateFaceMatch(primary.descriptor, cf.descriptor);
            if (ev.distance < bestEv.distance) bestEv = ev;
          }
          if (bestEv.matched) {
            webFaceMatches.push({
              title: h.title,
              url: h.url,
              domain: h.domain,
              image: imgUrl,
              distance: bestEv.distance,
              similarityPct: bestEv.similarityPct,
              tier: bestEv.tier,
              verdictAr: bestEv.verdictAr,
            });
            const uCand = urlToCandidate(h.url, bestEv.confidence, "media", `${bestEv.verdictAr} (${bestEv.similarityPct}%)`, {
              face_verified: true,
              face_distance: bestEv.distance,
              face_similarity: bestEv.similarityPct,
              matched_image: imgUrl,
            });
            if (uCand) {
              cands.push({
                ...uCand,
                corroborated: bestEv.tier === "exact" && ctx.entity.depth <= 1,
              });
            }
          }
        });
      }
    }

    webFaceMatches.sort((a, b) => (a.distance ?? 99) - (b.distance ?? 99));
    const verifiedWeb = webFaceMatches.filter((w) => w.distance != null && w.distance <= 0.57);
    if (verifiedWeb.length) {
      insights.push(`عُثر على ${verifiedWeb.length} صفحة ويب تحتوي على نفس الوجه بتأكيد بيومتري عصبي 128D.`);
    }

    return ok(
      {
        url,
        faces_detected: analyzed.faces.length,
        duration_ms: analyzed.durationMs,
        faces: analyzed.faces.map((f) => ({
          index: f.faceIndex,
          score: f.score,
          box: f.box,
          age_estimate: f.age,
          gender_estimate: f.gender,
          gender_confidence: f.genderProbability,
          crop_preview: f.cropDataUrl ?? null,
        })),
        biometric_db_matches: dbMatches,
        cropped_face_web_matches: webFaceMatches.slice(0, 15),
        insights,
      },
      dedupeCandidates(cands).slice(0, 25),
      {
        engine: "neural-face-128d+cbir",
        entityPatch: {
          faces_detected: analyzed.faces.length,
          face_age: primary.age ?? undefined,
          face_gender: primary.gender ?? undefined,
          face_crop: primary.cropDataUrl ?? undefined,
          face_matches: dbMatches.length + verifiedWeb.length,
        },
      },
    );
  },
};

export const IMAGE_MODULES: ModuleDef[] = [imageReverse, faceIntel];

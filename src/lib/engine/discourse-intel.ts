/**
 * محرك التحليل الخطابي والسرد الزمني الجنائي (v5.0)
 * يجيب آلياً لكل منشور/رد/رسالة/مقال/صورة عن الأسئلة الاستخباراتية الخمسة:
 *  1) ماذا قال؟ (النص الكامل غير المقتطع + الوسائط والنص البديل)
 *  2) متى؟ (التاريخ الدقيق + استرداد طابع Snowflake الزمني + الإشارات الزمنية داخل النص)
 *  3) على من رد أو علّق أو اقتبس؟ (المخاطَب + نص المنشور الأب/المقتبَس)
 *  4) لماذا؟ (تفسير سياق الرد والغاية الدلالية للخطاب)
 *  5) هل ذكر عنواناً أو موقعاً أو رقماً أو وسيلة تواصل أو مبلغاً أو إفصاحاً؟ (استخراج مُصنَّف مع موضع الاقتباس)
 */
import { decodeEntities } from "@/lib/format";
import { minePhones } from "./phone-miner";
import { mineText } from "./text-miner";
import { extractEmails, toAsciiDigits } from "./util";

export type InteractionKind =
  | "original"
  | "reply"
  | "comment"
  | "quote"
  | "forward"
  | "repost"
  | "commit"
  | "article";

export type UtteranceIntent =
  | "service_offer"
  | "contact_request"
  | "reply_answer"
  | "dispute_warning"
  | "personal_disclosure"
  | "tech_security"
  | "financial_pricing"
  | "identity_ownership"
  | "social_courtesy"
  | "general_statement";

export interface ClueAddress {
  value: string;
  kind: "neighborhood" | "street" | "city" | "coordinates" | "map_link";
  kindAr: string;
  quote: string;
}

export interface ClueNumber {
  value: string;
  kind: "phone" | "whatsapp" | "iban" | "money" | "bank_wallet" | "official_id";
  label: string;
  quote: string;
}

export interface ClueContact {
  value: string;
  kind: "email" | "handle" | "url";
  label?: string;
  quote: string;
}

export interface ClueDisclosure {
  label: string;
  value: string;
  quote: string;
}

export interface UtteranceAnalysis {
  id: string;
  platform: string;
  handle: string;
  authorName?: string | null;
  url?: string | null;
  /** النص الكامل بلا اقتطاع (حتى 15,000 حرف) */
  fullText: string;
  when: {
    iso: string | null;
    dayOfWeekAr: string | null;
    timeBucketAr: string | null;
    mentionedDates: string[];
  };
  interaction: {
    kind: InteractionKind;
    kindAr: string;
    targetHandle?: string | null;
    targetName?: string | null;
    parentUrl?: string | null;
    parentText?: string | null;
    mentionedHandles: string[];
  };
  why: {
    intent: UtteranceIntent;
    intentAr: string;
    reasonAr: string;
    sentimentAr: string;
  };
  clues: {
    addresses: ClueAddress[];
    numbers: ClueNumber[];
    contacts: ClueContact[];
    disclosures: ClueDisclosure[];
    totalCount: number;
  };
  deviceClient?: string | null;
  media: string[];
  altTexts: string[];
  metrics?: {
    likes?: number | null;
    replies?: number | null;
    reposts?: number | null;
    views?: number | null;
  };
}

export interface RawUtteranceInput {
  id?: string;
  platform: string;
  handle: string;
  authorName?: string | null;
  url?: string | null;
  text: string;
  title?: string | null;
  at?: string | number | Date | null;
  interactionKind?: InteractionKind;
  replyToHandle?: string | null;
  replyToName?: string | null;
  parentUrl?: string | null;
  parentText?: string | null;
  quotedHandle?: string | null;
  quotedName?: string | null;
  quotedText?: string | null;
  forwardedFrom?: string | null;
  deviceClient?: string | null;
  media?: string[];
  altTexts?: string[];
  likes?: number | null;
  replies?: number | null;
  reposts?: number | null;
  views?: number | null;
}

export interface ChronoEvent {
  id: string;
  iso: string;
  ts: number;
  year: string;
  yearMonth: string;
  day: string;
  timeUtc: string;
  category: "account_created" | "breach" | "archive" | "post" | "reply" | "git_commit" | "media_exif" | "domain_infra";
  badgeAr: string;
  platform: string;
  actor: string;
  title: string;
  fullText: string;
  targetHandle?: string | null;
  parentText?: string | null;
  whyAr?: string | null;
  cluesSummary: string[];
  url?: string | null;
  corroborated: boolean;
}

const DAYS_AR = ["الأحد", "الإثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];

const INTERACTION_AR: Record<InteractionKind, string> = {
  original: "منشور أصلي",
  reply: "رد مباشر",
  comment: "تعليق",
  quote: "اقتباس وتعليق",
  forward: "رسالة مُعاد توجيهها",
  repost: "إعادة نشر",
  commit: "التزام برمجي (Git)",
  article: "مقال / تدوينة ويب",
};

const INTENT_AR: Record<UtteranceIntent, string> = {
  service_offer: "عرض خدمة أو إعلان أعمال",
  contact_request: "توجيه للتواصل أو فتح الخاص",
  reply_answer: "رد توضيحي أو إجابة استفسار",
  dispute_warning: "تحذير أو اعتراض أو تفنيد",
  personal_disclosure: "إفصاح شخصي أو مكاني",
  tech_security: "طرح تقني / أمن سيبراني",
  financial_pricing: "تعامل مالي أو تسعير",
  identity_ownership: "إثبات ملكية حساب أو نفي انتحال",
  social_courtesy: "تفاعل اجتماعي / تهنئة / دعاء",
  general_statement: "تصريح أو مشاركة عامة",
};

/** استرداد التاريخ الدقيق من معرّف Snowflake في X/Twitter أو Discord */
export function decodeSnowflakeIso(rawIdOrUrl?: string | null): string | null {
  if (!rawIdOrUrl) return null;
  const m = String(rawIdOrUrl).match(/(?:status\/|^)(\d{17,20})(?:[/?#]|$)/);
  if (!m) return null;
  try {
    const id = BigInt(m[1]);
    // X/Twitter epoch: 1288834974657 (Nov 04 2010)
    const ms = Number((id >> BigInt(22)) + BigInt(1288834974657));
    if (ms > 1288834974657 && ms < Date.now() + 86_400_000 * 30) {
      return new Date(ms).toISOString();
    }
  } catch {
    /* ignore */
  }
  return null;
}

export function normalizeAnyIso(at: unknown, fallbackUrl?: string | null): string | null {
  if (at instanceof Date && !Number.isNaN(at.getTime())) return at.toISOString();
  if (typeof at === "number" && Number.isFinite(at)) {
    const ms = at < 1e11 ? at * 1000 : at;
    if (ms > 631152000000 && ms < Date.now() + 86_400_000 * 30) return new Date(ms).toISOString();
  }
  if (typeof at === "string" && at.trim()) {
    const s = at.trim();
    if (/^\d{10,13}$/.test(s)) return normalizeAnyIso(Number(s), fallbackUrl);
    const parsed = Date.parse(s);
    if (!Number.isNaN(parsed) && parsed > 631152000000) return new Date(parsed).toISOString();
  }
  return decodeSnowflakeIso(fallbackUrl);
}

function snippetAround(text: string, idx: number, len: number, pad = 55): string {
  const start = Math.max(0, idx - pad);
  const end = Math.min(text.length, idx + len + pad);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ").trim()}${end < text.length ? "…" : ""}`;
}

/* --------------------- قواميس العناوين والمواقع والأرقام المالية --------------------- */

const NEIGHBORHOOD_RE =
  /(?:حي|حارة|مخطط|ضاحية)\s+([\u0621-\u064A]{2,}(?:\s+[\u0621-\u064A0-9]{2,}){0,2})/gu;

const STREET_LANDMARK_RE =
  /(?:شارع|طريق|جادة|مخرج|برج|مجمع|مول|ميدان|تقاطع|بجوار|مقابل|قرب)\s+([\u0621-\u064A0-9]{2,}(?:\s+[\u0621-\u064A0-9]{2,}){0,3})/gu;

const ARAB_CITIES_RE =
  /\b(الرياض|جدة|جده|مكة|مكه|المدينة المنورة|الدمام|الخبر|الظهران|الأحساء|الجبيل|الطائف|تبوك|بريدة|عنيزة|القصيم|حائل|أبها|خميس مشيط|جازان|نجران|الباحة|الجوف|عرعر|سكاكا|ينبع|الخرج|حفر الباطن|صنعاء|عدن|تعز|حضرموت|المكلا|إب|الحديدة|مأرب|ذمار|دبي|أبوظبي|ابوظبي|الشارقة|عجمان|العين|الكويت|الدوحة|المنامة|مسقط|صلالة|عمّان|عمان|إربد|الزرقاء|بغداد|البصرة|أربيل|الموصل|القاهرة|الإسكندرية|الجيزة|دمشق|حلب|بيروت|الخرطوم|طرابلس|تونس|الجزائر|الرباط|الدار البيضاء|Riyadh|Jeddah|Makkah|Medina|Dammam|Khobar|Sanaa|Aden|Dubai|Abu Dhabi|Doha|Kuwait|Manama|Muscat|Amman|Cairo|Baghdad)\b/giu;

const COORDS_RE = /(?<!\d)(-?(?:[1-8]?\d(?:\.\d{4,8})|90\.0+))\s*[,،]\s*(-?(?:1[0-7]\d|\d?\d)(?:\.\d{4,8}))(?!\d)/g;
const MAP_LINK_RE = /https?:\/\/(?:maps\.app\.goo\.gl|goo\.gl\/maps|(?:www\.)?google\.[a-z.]+\/maps|waze\.com\/ul|maps\.apple\.com)\/[^\s)"'<>]+/gi;

const IBAN_RE = /\b(SA\d{22}|AE\d{21}|KW\d{2}[A-Z0-9]{26}|QA\d{2}[A-Z0-9]{25}|BH\d{2}[A-Z0-9]{18}|EG\d{27}|JO\d{2}[A-Z0-9]{26}|[A-Z]{2}\d{2}[A-Z0-9]{14,28})\b/g;
const MONEY_RE =
  /(?:(\d{1,3}(?:[.,]\d{3})*(?:\.\d{1,2})?|\d{2,7})\s*(ريال(?:\s*سعودي|\s*يمني|\s*قطري)?|ر\.س|درهم|دينار|دولار|يورو|SAR|AED|USD|USDT|KWD|QAR|BHD|OMR|YER|EGP)|(?:\$|€|£)\s*(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d{2,7}))/giu;
const BANK_WALLET_RE =
  /\b(مصرف الراجحي|الراجحي|البنك الأهلي|الأهلي SNB|بنك الإنماء|الانماء|بنك البلاد|بنك الرياض|بنك الجزيرة|STC\s*Pay|اس تي سي باي|Urpay|يورباي|برق|Barq|كريم باي|فودافون كاش|انستا باي|InstaPay|الكريمي|محفظة جيب|ون كاش|PayPal|باي بال|Binance|بايننس|Western Union|ويسترن يونيون)\b/giu;
const OFFICIAL_ID_RE =
  /(?:سجل تجاري|الرقم الضريبي|وثيقة عمل حر|معروف|رقم المعلن|رقم الترخيص|رقم الطلب|رقم الحساب|آيبان|ايبان)\s*(?:رقم|[:：#\-])?\s*([A-Za-z0-9\-]{5,26})/giu;

const DATE_MENTION_RE =
  /(?:\b20[12]\d[-/.](?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\d|3[01])\b|(?:يوم\s+(?:الأحد|الإثنين|الاثنين|الثلاثاء|الأربعاء|الاربعاء|الخميس|الجمعة|السبت))|(?:الساعة\s+\d{1,2}(?::\d{2})?(?:\s*(?:صباحاً|مساءً|ص|م|العصر|المغرب|العشاء|الفجر))?)|(?:غداً|غدا|أمس|البارحة|الأسبوع\s+(?:القادم|الماضي)|الشهر\s+(?:القادم|الماضي)|رمضان|العيد|عام\s+(?:19|20)\d{2}|سنة\s+(?:19|20)\d{2}))/giu;

function classifyIntentAndReason(
  text: string,
  kind: InteractionKind,
  targetHandle?: string | null,
  parentText?: string | null,
  hasContact = false,
  hasAddress = false,
  hasMoney = false,
): { intent: UtteranceIntent; intentAr: string; reasonAr: string; sentimentAr: string } {
  const low = text.toLowerCase();
  let intent: UtteranceIntent = "general_statement";

  if (/(حسابي الشخصي|حسابي الوحيد|ليس لدي حساب آخر|انتحال|منتحل|احذروا من|الحساب الرسمي|قناتي الوحيدة)/i.test(text)) {
    intent = "identity_ownership";
  } else if (hasMoney || /(السعر|الأسعار|التكلفة|الدفع|تحويل|عربون|خصم|عرض خاص|للبيع|مطلوب شراء)/i.test(text)) {
    intent = "financial_pricing";
  } else if (/(خدمات|نقدم|استرجاع|فك حظر|تأمين حسابات|برمجة|تصميم|اختبار اختراق|استشارات|للطلب|متوفر لدينا)/i.test(text)) {
    intent = "service_offer";
  } else if (hasContact || /(تواصل معي|تواصل خاص|راسلني|تعال خاص|في الخاص|عبر الواتس|واتساب|تيليجرام|سنابي|ضيفوني|\bdm\b|inbox|contact me)/i.test(text)) {
    intent = "contact_request";
  } else if (/(احذر|تحذير|نصاب|احتيال|كذب|غير صحيح|خطأ|غلط|مخالف|بلاغ|تشهير|سرقة|اختراق)/i.test(text)) {
    intent = "dispute_warning";
  } else if (hasAddress || /(أسكن|اسكن|مقيم في|متواجد في|موقعي|عنواني|عمري|أعمل في|تخرجت من|أخوكم)/i.test(text)) {
    intent = "personal_disclosure";
  } else if (/(ثغرة|أمن سيبراني|سيبراني|سيرفر|كود|برمجة|تشفير|لينكس|بايثون|استخبارات|osint|exploit|cve-|payload|github|api|dns|vpn|mikrotik)/i.test(low)) {
    intent = "tech_security";
  } else if (kind === "reply" || kind === "comment") {
    intent = "reply_answer";
  } else if (/(شكراً|جزاك الله|الله يعطيك|مبروك|ما شاء الله|اللهم|آمين|تستاهل|حياك)/i.test(text)) {
    intent = "social_courtesy";
  }

  let sentimentAr = "إخباري / محايد";
  if (intent === "dispute_warning" || /(للأسف|سيئ|فشل|حسبي الله|مشكلة)/i.test(text)) sentimentAr = "تحذيري / اعتراضي";
  else if (intent === "service_offer" || intent === "financial_pricing" || intent === "contact_request") sentimentAr = "عملي / توجيهي";
  else if (intent === "social_courtesy" || /(ممتاز|رائع|شكراً|بالتوفيق|جميل)/i.test(text)) sentimentAr = "إيجابي / تفاعلي";

  // بناء تفسير «لماذا؟» السياقي الواضح بالعربية
  const parentBrief = parentText ? ` («${parentText.replace(/\s+/g, " ").trim().slice(0, 95)}${parentText.length > 95 ? "…" : ""}»)` : "";
  const becauseMatch = text.match(/(?:لأن|بسبب|نظراً لـ?|رداً على|بخصوص|حول|عشان)\s+([^.!؟\n]{6,90})/u);
  const becauseClause = becauseMatch ? ` — العلة المذكورة نصاً: «${becauseMatch[0].trim()}»` : "";

  let reasonAr = "";
  if (kind === "reply" || kind === "comment") {
    const who = targetHandle ? `@${targetHandle.replace(/^@/, "")}` : "مشارك آخر";
    if (/\?|؟/.test(parentText ?? "")) {
      reasonAr = `ردّ مباشر على سؤال/استفسار طرحه ${who}${parentBrief} بهدف ${INTENT_AR[intent]}${becauseClause}`;
    } else if (/\?|؟/.test(text)) {
      reasonAr = `تعليق موجّه إلى ${who}${parentBrief} للاستيضاح وطرح سؤال مباشر${becauseClause}`;
    } else {
      reasonAr = `تفاعل بالرد على ${who}${parentBrief} في سياق ${INTENT_AR[intent]}${becauseClause}`;
    }
  } else if (kind === "quote") {
    const who = targetHandle ? `@${targetHandle.replace(/^@/, "")}` : "منشور آخر";
    reasonAr = `اقتبس منشور ${who}${parentBrief} للتعقيب عليه في إطار ${INTENT_AR[intent]}${becauseClause}`;
  } else if (kind === "forward") {
    const who = targetHandle || "مصدر خارجي";
    reasonAr = `أعاد توجيه رسالة من «${who}» لمشاركة مضمونها (${INTENT_AR[intent]})`;
  } else if (kind === "commit") {
    reasonAr = `رسالة التزام برمجي توثّق تعديلاً أو إضافة تقنية في المستودع`;
  } else {
    const triggers: string[] = [];
    if (hasContact) triggers.push("إعلان وسيلة تواصل");
    if (hasAddress) triggers.push("ذكر موقع أو عنوان");
    if (hasMoney) triggers.push("ذكر مقابل مالي/خدمة");
    reasonAr = `نشر مستقل بغرض ${INTENT_AR[intent]}${triggers.length ? ` (${triggers.join(" + ")})` : ""}${becauseClause}`;
  }

  return { intent, intentAr: INTENT_AR[intent], reasonAr, sentimentAr };
}

export function analyzeUtterance(raw: RawUtteranceInput): UtteranceAnalysis {
  const cleanTitle = raw.title?.trim() ?? "";
  const rawBody = decodeEntities(raw.text ?? "").trim();
  const fullText = (
    cleanTitle && !rawBody.startsWith(cleanTitle) ? `${cleanTitle}\n${rawBody}` : rawBody
  )
    .replace(/\r\n/g, "\n")
    .slice(0, 15_000);

  const normDigits = toAsciiDigits(fullText);
  const iso = normalizeAnyIso(raw.at, raw.url);
  let dayOfWeekAr: string | null = null;
  let timeBucketAr: string | null = null;
  if (iso) {
    const d = new Date(iso);
    dayOfWeekAr = DAYS_AR[d.getUTCDay()] ?? null;
    const hr = d.getUTCHours();
    timeBucketAr =
      hr < 5
        ? "فجراً (UTC)"
        : hr < 12
          ? "صباحاً (UTC)"
          : hr < 17
            ? "ظهراً/عصراً (UTC)"
            : hr < 22
              ? "مساءً (UTC)"
              : "ليلاً (UTC)";
  }

  const mentionedDates = [...new Set([...normDigits.matchAll(DATE_MENTION_RE)].map((m) => m[0].trim()))].slice(0, 8);

  // 1) استخراج العناوين والمواقع الجغرافية الدقيقة
  const addresses: ClueAddress[] = [];
  const addAddr = (value: string, kind: ClueAddress["kind"], kindAr: string, idx: number, len: number) => {
    const v = value.replace(/\s+/g, " ").trim();
    if (v.length < 3 || addresses.some((a) => a.value.toLowerCase() === v.toLowerCase())) return;
    addresses.push({ value: v, kind, kindAr, quote: snippetAround(normDigits, idx, len) });
  };

  for (const m of normDigits.matchAll(MAP_LINK_RE)) addAddr(m[0], "map_link", "رابط خريطة", m.index ?? 0, m[0].length);
  for (const m of normDigits.matchAll(COORDS_RE)) addAddr(`${m[1]}, ${m[2]}`, "coordinates", "إحداثيات GPS", m.index ?? 0, m[0].length);
  for (const m of normDigits.matchAll(NEIGHBORHOOD_RE)) addAddr(`حي ${m[1]}`, "neighborhood", "حي سكني", m.index ?? 0, m[0].length);
  for (const m of normDigits.matchAll(STREET_LANDMARK_RE)) addAddr(m[0], "street", "شارع / معلم", m.index ?? 0, m[0].length);
  for (const m of normDigits.matchAll(ARAB_CITIES_RE)) addAddr(m[1], "city", "مدينة", m.index ?? 0, m[0].length);

  // 2) استخراج الأرقام والبيانات المالية والهواتف
  const numbers: ClueNumber[] = [];
  const addNum = (value: string, kind: ClueNumber["kind"], label: string, quote: string) => {
    const v = value.trim();
    if (!v || numbers.some((n) => n.value === v && n.kind === kind)) return;
    numbers.push({ value: v, kind, label, quote });
  };

  for (const ph of minePhones(normDigits, ["SA", "YE", "AE", "KW", "QA", "EG", "JO"])) {
    addNum(ph.e164, "phone", ph.country ? `هاتف (${ph.country})` : "رقم هاتف", snippetAround(normDigits, ph.index, ph.length));
  }
  for (const m of normDigits.matchAll(/(?:wa\.me\/|whatsapp\.com\/send\/?\?(?:[^#\s]*&)?phone=)\+?(\d{8,15})/gi)) {
    addNum(`+${m[1]}`, "whatsapp", "واتساب مباشر", snippetAround(normDigits, m.index ?? 0, m[0].length));
  }
  for (const m of normDigits.matchAll(IBAN_RE)) {
    addNum(m[1], "iban", "رقم آيبان بنكي (IBAN)", snippetAround(normDigits, m.index ?? 0, m[0].length));
  }
  for (const m of normDigits.matchAll(BANK_WALLET_RE)) {
    addNum(m[1], "bank_wallet", "بنك / محفظة مالية", snippetAround(normDigits, m.index ?? 0, m[0].length));
  }
  for (const m of normDigits.matchAll(MONEY_RE)) {
    addNum(m[0], "money", "مبلغ / تسعير مالي", snippetAround(normDigits, m.index ?? 0, m[0].length));
  }
  for (const m of normDigits.matchAll(OFFICIAL_ID_RE)) {
    if (/\d{4,}/.test(m[1])) {
      addNum(m[1], "official_id", m[0].split(/[:：#\-\d]/)[0]?.trim() || "رقم تعريفي", snippetAround(normDigits, m.index ?? 0, m[0].length));
    }
  }

  // 3) استخراج جهات الاتصال والمعرّفات والروابط والإفصاحات من منجم النصوص
  const contacts: ClueContact[] = [];
  const addContact = (value: string, kind: ClueContact["kind"], quote: string, label?: string) => {
    const v = value.trim();
    if (!v || contacts.some((c) => c.value.toLowerCase() === v.toLowerCase() && c.kind === kind)) return;
    contacts.push({ value: v, kind, label, quote });
  };

  for (const em of extractEmails(normDigits)) {
    const pos = normDigits.toLowerCase().indexOf(em.toLowerCase());
    addContact(em, "email", pos >= 0 ? snippetAround(normDigits, pos, em.length) : em, "بريد إلكتروني");
  }

  const mined = mineText(fullText, { kind: "own_post" });
  for (const f of mined.findings) {
    if (f.type === "email") addContact(f.value, "email", f.quote, "بريد إلكتروني");
    else if (f.type === "phone") addNum(f.value, "phone", f.label || "رقم هاتف", f.quote);
    else if (f.type === "url" || f.type === "domain") addContact(f.value, "url", f.quote, f.label || "رابط/نطاق");
    else if (f.type.endsWith("_account") || f.type === "account" || f.type === "username") {
      if (f.value.toLowerCase().replace(/^@/, "") !== raw.handle.toLowerCase().replace(/^@/, "")) {
        addContact(f.value, "handle", f.quote, f.label || f.type.replace("_account", ""));
      }
    }
  }

  const disclosures: ClueDisclosure[] = mined.facts.map((fc) => ({
    label: fc.label,
    value: fc.value,
    quote: fc.quote,
  }));

  // 4) تحديد نوع التفاعل والمخاطَب (على من رد أو علّق أو اقتبس)
  const mentionedHandles = [
    ...new Set(
      [...fullText.matchAll(/(?:^|[\s(«"])@([A-Za-z0-9_.]{2,30})\b/g)]
        .map((m) => m[1])
        .filter((h) => h.toLowerCase() !== raw.handle.toLowerCase().replace(/^@/, "")),
    ),
  ];

  let kind: InteractionKind = raw.interactionKind ?? "original";
  let targetHandle = raw.replyToHandle || raw.quotedHandle || raw.forwardedFrom || null;
  let targetName = raw.replyToName || raw.quotedName || null;
  let parentText = raw.parentText || raw.quotedText || null;

  if (!raw.interactionKind) {
    if (raw.replyToHandle || raw.parentUrl) kind = "reply";
    else if (raw.quotedHandle || raw.quotedText) kind = "quote";
    else if (raw.forwardedFrom) kind = "forward";
    else if (/^RT\s+@([A-Za-z0-9_]{2,20}):/i.test(fullText)) {
      kind = "repost";
      targetHandle = fullText.match(/^RT\s+@([A-Za-z0-9_]{2,20}):/i)?.[1] ?? null;
    } else if (/^@([A-Za-z0-9_]{2,20})\b/.test(fullText)) {
      kind = "reply";
      targetHandle = fullText.match(/^@([A-Za-z0-9_]{2,20})\b/)?.[1] ?? null;
    }
  }
  if (targetHandle && targetHandle.toLowerCase().replace(/^@/, "") === raw.handle.toLowerCase().replace(/^@/, "")) {
    targetHandle = null;
    if (kind === "forward") kind = "original";
  }

  const why = classifyIntentAndReason(
    fullText,
    kind,
    targetHandle,
    parentText,
    contacts.length > 0 || numbers.some((n) => n.kind === "phone" || n.kind === "whatsapp"),
    addresses.length > 0,
    numbers.some((n) => n.kind === "money" || n.kind === "iban" || n.kind === "bank_wallet"),
  );

  const totalCount = addresses.length + numbers.length + contacts.length + disclosures.length;

  return {
    id: raw.id || `${raw.platform}:${raw.url || iso || fullText.slice(0, 48)}`,
    platform: raw.platform,
    handle: raw.handle.replace(/^@/, ""),
    authorName: raw.authorName ?? null,
    url: raw.url ?? null,
    fullText,
    when: {
      iso,
      dayOfWeekAr,
      timeBucketAr,
      mentionedDates,
    },
    interaction: {
      kind,
      kindAr: INTERACTION_AR[kind],
      targetHandle: targetHandle ? targetHandle.replace(/^@/, "") : null,
      targetName,
      parentUrl: raw.parentUrl ?? null,
      parentText: parentText ? parentText.slice(0, 4000) : null,
      mentionedHandles,
    },
    why,
    clues: {
      addresses: addresses.slice(0, 12),
      numbers: numbers.slice(0, 12),
      contacts: contacts.slice(0, 15),
      disclosures: disclosures.slice(0, 12),
      totalCount,
    },
    deviceClient: raw.deviceClient ?? null,
    media: (raw.media ?? []).slice(0, 12),
    altTexts: (raw.altTexts ?? []).filter(Boolean).slice(0, 8),
    metrics: {
      likes: raw.likes ?? null,
      replies: raw.replies ?? null,
      reposts: raw.reposts ?? null,
      views: raw.views ?? null,
    },
  };
}

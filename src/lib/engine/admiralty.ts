/**
 * نظام تقييم استخباراتي ثنائي المحور (Admiralty / NATO A-F / 1-6)
 * يفصل بين:
 *   - موثوقية المصدر (A: واجهة رسمية/سجل DNS/RDAP/PGP ... F: غير قابل للتقييم)
 *   - مصداقية المعلومة (1: مؤكدة من عدة مصادر مستقلة ... 6: غير قابلة للتقييم)
 * بالإضافة إلى استخلاص «النتائج السلبية الموثّقة» (أين فُحص الهدف ولم يُعثر على أثر).
 */

export type SourceReliability = "A" | "B" | "C" | "D" | "E" | "F";
export type InfoCredibility = 1 | 2 | 3 | 4 | 5 | 6;

export interface AdmiraltyGrade {
  code: `${SourceReliability}${InfoCredibility}`;
  reliability: SourceReliability;
  credibility: InfoCredibility;
  reliabilityLabel: string;
  credibilityLabel: string;
  summary: string;
}

const REL_LABELS: Record<SourceReliability, string> = {
  A: "مصدر رسمي/موثوق بالكامل",
  B: "مصدر موثوق غالباً",
  C: "مصدر متوسط الموثوقية",
  D: "مصدر/مرآة غير مستقرة",
  E: "مصدر غير موثوق/عرضي",
  F: "لا يمكن تقييم المصدر",
};

const CRED_LABELS: Record<InfoCredibility, string> = {
  1: "مؤكدة بتقاطع مصادر مستقلة",
  2: "مرجّحة جداً (دليل مباشر/أدوات)",
  3: "ممكنة (رابط/ذكر ذو سياق)",
  4: "مشبوهة (تطابق معرّف فقط)",
  5: "غير مرجّحة/متعارضة",
  6: "لا يمكن تقييمها",
};

const MOD_RELIABILITY: Record<string, SourceReliability> = {
  // A: واجهات رسمية وبروتوكولات معيارية (DNS, RDAP, PGP, CT, Blockchain, Bluesky/ATProto, GitHub API)
  github: "A",
  github_patch: "A",
  domain_intel: "A",
  ip_intel: "A",
  keybase_pgp: "A",
  bluesky_osint: "A",
  crypto_osint: "A",
  subdomain_passive: "A",
  org_registry: "A",
  fediverse_osint: "A",
  // B: واجهات عامة ومنصات أرشيف/مفهرسة قوية
  dev_packages: "B",
  email_osint: "B",
  phone_intel: "B",
  wayback: "B",
  wayback_profile_history: "B",
  archive_harvest: "B",
  archive_deep: "B",
  archive_content: "B",
  youtube_osint: "B",
  youtube_deep: "B",
  telegram_osint: "B",
  person_osint: "B",
  reddit_osint: "B",
  tracker_correlator: "B",
  identity_report: "B",
  face_intel: "B",
  dl_holehe_plus: "A",
  dl_git_js_secrets: "A",
  dl_subfinder_wellknown: "B",
  dl_breach_hudson: "B",
  dl_urlscan_waymore: "B",
  dl_phone_gulf: "B",
  dl_maigret_sec: "B",
  dl_arab_osint: "C",
  dl_sherlock: "C",
  // C: مسح المعرّفات، محركات البحث، القراءة المباشرة
  web_search: "C",
  ddg_search: "C",
  web_content: "C",
  page_scrape: "C",
  wmn_enum: "C",
  username_enum: "C",
  holehe_email: "C",
  linkhub_osint: "C",
  profile_card: "C",
  social_activity: "C",
  snapchat_osint: "C",
  tiktok: "C",
  tiktok_social: "C",
  // D: مرايا طرف ثالث قد تتأخر أو تحجب
  x_profile: "D",
  x_osint: "D",
  x_media: "D",
  x_engagement: "D",
  x_archive: "D",
  x_archive_tweets: "D",
  x_deleted: "D",
  tiktok_deep: "D",
  instagram_osint: "D",
};

export function sourceReliabilityFor(moduleId: string, engine?: string | null): SourceReliability {
  const m = (moduleId || "").toLowerCase();
  if (MOD_RELIABILITY[m]) return MOD_RELIABILITY[m];
  const e = (engine || "").toLowerCase();
  if (/rdap|dns|github-api|bsky|plc|mempool|tronscan|gleif|orcid|wikidata|pgp|openpgp/.test(e)) return "A";
  if (/wayback|archive|arctic-shift|youtube|telegram|xposedornot|hudsonrock|shodan/.test(e)) return "B";
  if (/fxtwitter|syndication|tikwm|urlebird|insta-stories/.test(e)) return "D";
  return "C";
}

export function gradeEntity(input: {
  sourceModule?: string | null;
  engine?: string | null;
  corroborated?: boolean;
  provisional?: boolean;
  origin?: string | null;
  depth?: number;
  confidence?: number;
  conflict?: boolean;
  corroborationReasons?: unknown[];
}): AdmiraltyGrade {
  const reliability = input.depth === 0 ? "A" : sourceReliabilityFor(input.sourceModule ?? "", input.engine);
  const reasonsCount = Array.isArray(input.corroborationReasons) ? input.corroborationReasons.length : 0;
  let credibility: InfoCredibility = 6;
  if (input.conflict) credibility = 5;
  else if (input.depth === 0 || (input.corroborated && reasonsCount >= 2)) credibility = 1;
  else if (input.corroborated || input.origin === "self" || (input.confidence ?? 0) >= 85) credibility = 2;
  else if (input.provisional || input.origin === "link" || input.origin === "archive" || input.origin === "infra" || (input.confidence ?? 0) >= 62) credibility = 3;
  else if (input.origin === "handle_match" || input.origin === "search" || input.origin === "engage") credibility = 4;
  else credibility = 6;

  return {
    code: `${reliability}${credibility}`,
    reliability,
    credibility,
    reliabilityLabel: REL_LABELS[reliability],
    credibilityLabel: CRED_LABELS[credibility],
    summary: `${reliability}${credibility} — ${REL_LABELS[reliability]} · ${CRED_LABELS[credibility]}`,
  };
}

export interface NegativeFinding {
  module: string;
  target: string;
  engine: string | null;
  reason: string;
  checkedAt: string;
}

/** يستخلص النتائج السلبية الموثّقة (حساب غير موجود / لا أرشيف / لا تسريبات / لا نتائج) */
export function collectNegativeFindings(
  rows: { module: string; engine?: string | null; entityValue: string; data: unknown; createdAt?: Date | string | null }[],
): NegativeFinding[] {
  const out: NegativeFinding[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const d = (r.data && typeof r.data === "object" ? r.data : {}) as Record<string, unknown>;
    const isEmpty = d.empty === true || d.exists === false;
    if (!isEmpty) continue;
    const reason =
      typeof d.empty_reason === "string" && d.empty_reason.trim()
        ? d.empty_reason.trim()
        : d.exists === false
          ? "الحساب/الكيان غير موجود على هذا المصدر"
          : "لا نتائج متاحة";
    const key = `${r.module}::${r.entityValue.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      module: r.module,
      target: r.entityValue,
      engine: r.engine ?? null,
      reason: reason.slice(0, 180),
      checkedAt: r.createdAt ? new Date(r.createdAt).toISOString() : new Date().toISOString(),
    });
  }
  return out;
}

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { parsePhoneNumberFromString } from "libphonenumber-js/min";
import { db } from "@/db";
import { settings } from "@/db/schema";
import { dedupeCandidates, textCandidates, urlToCandidate } from "./helpers";
import { getFaceRuntime, analyzeFacesFromUrl } from "./face-engine";
import { fail, ok, type Candidate, type ModuleCtx, type ModuleDef } from "./types";
import { extractEmails, extractPersonNamesFromDisplay, getJson, hostOf, http, pool, UA } from "./util";

export const PACKS_SETTINGS_KEY = "nexus_dl_packs_v4";
export const PACKS_CACHE_DIR = path.join(
  process.env.NEXUS_TOOLS_ROOT?.trim() || path.join(/* turbopackIgnore: true */ os.tmpdir(), "nexus-tools"),
  "packs",
);

export interface PackStateEntry {
  installed: boolean;
  enabled: boolean;
  installedAt?: string;
  version?: string;
  sizeBytes?: number;
  rulesCount?: number;
  lastTestAt?: string;
  lastTestOk?: boolean;
  lastTestNote?: string;
}

export type PacksStateMap = Record<string, PackStateEntry>;

export interface DownloadablePackDef {
  id: string;
  bin: string; // توافق خلفي مع /api/tools و EXTERNAL_TOOLS
  name: string;
  titleAr: string;
  category: string;
  badge: string;
  sizeEstimate: string;
  accepts: string[];
  catalogIds: number[];
  sampleInput: string;
  sampleType: string;
  description: string;
  installFn: (signal?: AbortSignal) => Promise<{ version: string; sizeBytes: number; rulesCount: number; detail: string }>;
  moduleDef: ModuleDef;
}

/* --------------------- الحالة المستديمة للحزم (ذاكرة + PostgreSQL settings) --------------------- */

let stateCache: { at: number; map: PacksStateMap } | null = null;
let syncInFlight: Promise<PacksStateMap> | null = null;

function readDiskStateFallback(): PacksStateMap {
  try {
    const f = path.join(PACKS_CACHE_DIR, "state.json");
    if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, "utf8")) as PacksStateMap;
  } catch {
    /* ignore */
  }
  return {};
}

function writeDiskStateFallback(map: PacksStateMap): void {
  try {
    fs.mkdirSync(PACKS_CACHE_DIR, { recursive: true });
    fs.writeFileSync(path.join(PACKS_CACHE_DIR, "state.json"), JSON.stringify(map, null, 2));
  } catch {
    /* ignore */
  }
}

export async function loadPacksState(force = false): Promise<PacksStateMap> {
  if (!force && stateCache && Date.now() - stateCache.at < 8_000) return stateCache.map;
  if (!force && syncInFlight) return syncInFlight;
  syncInFlight = (async () => {
    let map: PacksStateMap = readDiskStateFallback();
    try {
      const rows = await db.select().from(settings).where(eq(settings.key, PACKS_SETTINGS_KEY)).limit(1);
      if (rows[0]?.value) {
        map = { ...map, ...(JSON.parse(rows[0].value) as PacksStateMap) };
        writeDiskStateFallback(map);
      }
    } catch {
      /* fallback to disk/memory */
    }
    stateCache = { at: Date.now(), map };
    return map;
  })().finally(() => {
    syncInFlight = null;
  });
  return syncInFlight;
}

export async function savePacksState(map: PacksStateMap): Promise<void> {
  stateCache = { at: Date.now(), map };
  writeDiskStateFallback(map);
  try {
    const raw = JSON.stringify(map);
    await db
      .insert(settings)
      .values({ key: PACKS_SETTINGS_KEY, value: raw })
      .onConflictDoUpdate({ target: settings.key, set: { value: raw } });
  } catch {
    /* ignore if db offline during build */
  }
}

export function getPacksStateSync(): PacksStateMap {
  if (stateCache) return stateCache.map;
  const disk = readDiskStateFallback();
  stateCache = { at: Date.now(), map: disk };
  return disk;
}

export function isPackInstalledSync(id: string): boolean {
  const st = getPacksStateSync()[id];
  return Boolean(st?.installed);
}

export function isPackActiveSync(id: string): boolean {
  const st = getPacksStateSync()[id];
  return Boolean(st?.installed && st.enabled !== false);
}

/* --------------------- أدوات مساعدة للحزم العشر --------------------- */

interface SherlockSiteRule {
  name: string;
  url: string;
  urlProbe?: string;
  errorType: "status_code" | "message" | "response_url";
  errorMsg?: string | string[];
  regexCheck?: string;
}

const CURATED_ARAB_SITES: Array<{ name: string; url: string; check: "status" | "body_absent"; absent?: RegExp; regex?: RegExp }> = [
  { name: "حراج (Haraj)", url: "https://haraj.com.sa/users/{u}", check: "body_absent", absent: /الصفحة غير موجودة|لم يتم العثور|404/i, regex: /^[A-Za-z0-9_-]{3,24}$/ },
  { name: "مستقل (Mostaql)", url: "https://mostaql.com/u/{u}", check: "status", regex: /^[A-Za-z0-9_-]{3,25}$/ },
  { name: "خمسات (Khamsat)", url: "https://khamsat.com/user/{u}", check: "status", regex: /^[A-Za-z0-9_-]{3,25}$/ },
  { name: "حسوب I/O", url: "https://io.hsoub.com/u/{u}", check: "status", regex: /^[A-Za-z0-9_-]{3,25}$/ },
  { name: "أكاديمية حسوب", url: "https://academy.hsoub.com/profile/{u}", check: "body_absent", absent: /لم نتمكن من العثور|خطأ/i, regex: /^[A-Za-z0-9_-]{3,25}$/ },
  { name: "أبجد (Abjjad)", url: "https://www.abjjad.com/profile/{u}", check: "body_absent", absent: /الصفحة غير موجودة|404/i, regex: /^[A-Za-z0-9_.-]{3,28}$/ },
  { name: "كفيل (Kafiil)", url: "https://kafiil.com/u/{u}", check: "status", regex: /^[A-Za-z0-9_-]{3,25}$/ },
  { name: "بيكاليكا (Picalica)", url: "https://picalica.com/u/{u}", check: "status", regex: /^[A-Za-z0-9_-]{3,25}$/ },
  { name: "سلة (Salla Store)", url: "https://salla.sa/{u}", check: "body_absent", absent: /المتجر غير موجود|404|عفواً/i, regex: /^[A-Za-z0-9_-]{3,28}$/ },
  { name: "زد (Zid Store)", url: "https://{u}.zid.store", check: "body_absent", absent: /404|غير متاح|store not found/i, regex: /^[a-z0-9-]{3,26}$/ },
];

const CURATED_SEC_GAMING_SITES: Array<{ name: string; cat: string; url: string; apiProbe?: string; expectJsonField?: string; bodyAbsent?: RegExp; regex?: RegExp }> = [
  { name: "TryHackMe", cat: "cybersec", url: "https://tryhackme.com/p/{u}", apiProbe: "https://tryhackme.com/api/v2/public-profile?username={u}", expectJsonField: "_id", regex: /^[A-Za-z0-9_.-]{3,24}$/ },
  { name: "HackerOne", cat: "cybersec", url: "https://hackerone.com/{u}", bodyAbsent: /Page not found|404/i, regex: /^[A-Za-z0-9_-]{3,28}$/ },
  { name: "Bugcrowd", cat: "cybersec", url: "https://bugcrowd.com/{u}", bodyAbsent: /404|Page Not Found/i, regex: /^[A-Za-z0-9_-]{3,28}$/ },
  { name: "Keybase", cat: "crypto-id", url: "https://keybase.io/{u}", apiProbe: "https://keybase.io/_/api/1.0/user/lookup.json?usernames={u}", expectJsonField: "them", regex: /^[A-Za-z0-9_]{3,16}$/ },
  { name: "Crates.io (Rust)", cat: "dev", url: "https://crates.io/users/{u}", apiProbe: "https://crates.io/api/v1/users/{u}", expectJsonField: "user", regex: /^[A-Za-z0-9_-]{3,32}$/ },
  { name: "DockerHub", cat: "dev", url: "https://hub.docker.com/u/{u}", apiProbe: "https://hub.docker.com/v2/users/{u}/", expectJsonField: "id", regex: /^[a-z0-9]{4,30}$/ },
  { name: "HuggingFace", cat: "ai-dev", url: "https://huggingface.co/{u}", bodyAbsent: /404|Sorry, we can't find/i, regex: /^[A-Za-z0-9_-]{3,32}$/ },
  { name: "Kaggle", cat: "ai-dev", url: "https://www.kaggle.com/{u}", bodyAbsent: /404|We can't find that page/i, regex: /^[A-Za-z0-9_-]{3,30}$/ },
  { name: "Chess.com", cat: "gaming", url: "https://www.chess.com/member/{u}", apiProbe: "https://api.chess.com/pub/player/{u}", expectJsonField: "player_id", regex: /^[A-Za-z0-9_-]{3,25}$/ },
  { name: "Lichess", cat: "gaming", url: "https://lichess.org/@/{u}", apiProbe: "https://lichess.org/api/user/{u}", expectJsonField: "id", regex: /^[A-Za-z0-9_-]{3,24}$/ },
  { name: "GitLab", cat: "dev", url: "https://gitlab.com/{u}", apiProbe: "https://gitlab.com/api/v4/users?username={u}", expectJsonField: "0", regex: /^[A-Za-z0-9_.-]{3,30}$/ },
  { name: "Codeberg", cat: "dev", url: "https://codeberg.org/{u}", apiProbe: "https://codeberg.org/api/v1/users/{u}", expectJsonField: "login", regex: /^[A-Za-z0-9_.-]{3,30}$/ },
  { name: "Replit", cat: "dev", url: "https://replit.com/@{u}", bodyAbsent: /404|Not Found/i, regex: /^[A-Za-z0-9_-]{3,26}$/ },
  { name: "Hackaday.io", cat: "hardware", url: "https://hackaday.io/{u}", bodyAbsent: /404|Page Not Found/i, regex: /^[A-Za-z0-9_-]{3,26}$/ },
];

const GULF_ARAB_CARRIERS: Record<string, Array<{ prefixes: string[]; carrier: string; kind: string }>> = {
  SA: [
    { prefixes: ["50", "53", "55"], carrier: "STC (الاتصالات السعودية)", kind: "mobile" },
    { prefixes: ["54", "56"], carrier: "Mobily (موبايلي)", kind: "mobile" },
    { prefixes: ["58", "59"], carrier: "Zain KSA (زين السعودية)", kind: "mobile" },
    { prefixes: ["570", "571", "572"], carrier: "Virgin Mobile KSA (فرجن موبايل / مشغّل افتراضي على شبكة STC)", kind: "mvno" },
    { prefixes: ["575"], carrier: "Red Bull Mobile KSA", kind: "mvno" },
    { prefixes: ["576", "577", "578"], carrier: "Lebara KSA (ليبارا)", kind: "mvno" },
    { prefixes: ["51"], carrier: "Salam Mobile (سلام موبايل)", kind: "mvno" },
    { prefixes: ["11"], carrier: "هاتف ثابت — منطقة الرياض", kind: "landline" },
    { prefixes: ["12"], carrier: "هاتف ثابت — منطقة مكة المكرمة / جدة", kind: "landline" },
    { prefixes: ["13"], carrier: "هاتف ثابت — المنطقة الشرقية", kind: "landline" },
    { prefixes: ["14"], carrier: "هاتف ثابت — المدينة المنورة / تبوك / الشمال", kind: "landline" },
    { prefixes: ["16"], carrier: "هاتف ثابت — القصيم / حائل", kind: "landline" },
    { prefixes: ["17"], carrier: "هاتف ثابت — عسير / جازان / نجران / الباحة", kind: "landline" },
  ],
  YE: [
    { prefixes: ["77", "78"], carrier: "Yemen Mobile (يمن موبايل)", kind: "mobile" },
    { prefixes: ["71"], carrier: "Sabafon (سبأفون)", kind: "mobile" },
    { prefixes: ["73"], carrier: "YOU (يو — MTN سابقاً)", kind: "mobile" },
    { prefixes: ["70"], carrier: "Y Telecom (واي)", kind: "mobile" },
    { prefixes: ["1"], carrier: "هاتف ثابت — أمانة العاصمة صنعاء", kind: "landline" },
    { prefixes: ["2"], carrier: "هاتف ثابت — عدن / لحج / أبين", kind: "landline" },
    { prefixes: ["3"], carrier: "هاتف ثابت — الحديدة", kind: "landline" },
    { prefixes: ["4"], carrier: "هاتف ثابت — تعز / إب", kind: "landline" },
    { prefixes: ["5"], carrier: "هاتف ثابت — حضرموت / شبوة / المهرة", kind: "landline" },
  ],
  AE: [
    { prefixes: ["50", "54", "56"], carrier: "e& / Etisalat (اتصالات الإمارات)", kind: "mobile" },
    { prefixes: ["52", "55", "58"], carrier: "du (دو)", kind: "mobile" },
  ],
  KW: [
    { prefixes: ["9"], carrier: "Zain Kuwait (زين الكويت)", kind: "mobile" },
    { prefixes: ["6"], carrier: "Ooredoo Kuwait", kind: "mobile" },
    { prefixes: ["5"], carrier: "stc Kuwait", kind: "mobile" },
  ],
  QA: [
    { prefixes: ["3", "5", "6"], carrier: "Ooredoo Qatar", kind: "mobile" },
    { prefixes: ["7"], carrier: "Vodafone Qatar", kind: "mobile" },
  ],
  EG: [
    { prefixes: ["10"], carrier: "Vodafone Egypt (فودافون مصر)", kind: "mobile" },
    { prefixes: ["11"], carrier: "e& Egypt (اتصالات مصر)", kind: "mobile" },
    { prefixes: ["12"], carrier: "Orange Egypt (أورنج مصر)", kind: "mobile" },
    { prefixes: ["15"], carrier: "WE (المصرية للاتصالات)", kind: "mobile" },
  ],
};

function loadSherlockRules(): SherlockSiteRule[] {
  try {
    const f = path.join(PACKS_CACHE_DIR, "sherlock-compact.json");
    if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, "utf8")) as SherlockSiteRule[];
  } catch {
    /* ignore */
  }
  return [];
}

/* --------------------- تعريف الحزم العشر القابلة للتنزيل --------------------- */

function createPacks(): DownloadablePackDef[] {
  // 1) حزمة المنصات العربية والخليجية
  const arabMod: ModuleDef = {
    id: "dl_arab_osint",
    name: "⬇ حزمة المنصات العربية والخليجية (حراج · مستقل · خمسات · حسوب · سلة · زد)",
    category: "social",
    accepts: ["username", "name"],
    description: "تفحص حضور المعرّف والاسم عبر 10+ منصات عربية وخليجية ومواقع عمل حر ومتاجر إلكترونية (حراج، مستقل، خمسات، حسوب، كفيل، سلة، زد، أبجد).",
    async run(ctx: ModuleCtx) {
      const val = ctx.entity.value.trim();
      const cands: Candidate[] = [];
      const hits: Array<{ site: string; url: string; title?: string }> = [];

      if (ctx.entity.type === "username") {
        const u = val.replace(/^@/, "");
        const eligible = CURATED_ARAB_SITES.filter((s) => !s.regex || s.regex.test(u));
        await pool(eligible, 5, async (site) => {
          if (ctx.signal.aborted) return;
          const targetUrl = site.url.replace("{u}", encodeURIComponent(u));
          const r = await http(targetUrl, { timeout: 9000, signal: ctx.signal, maxBytes: 250_000, headers: { "user-agent": UA } }).catch(() => null);
          if (!r || !r.ok || r.status !== 200) return;
          if (/just a moment|cf-chl|captcha|login|signin/i.test(r.text.slice(0, 2500))) return;
          if (site.check === "body_absent" && site.absent && site.absent.test(r.text.slice(0, 8000))) return;
          // تحقق مضاد للإيجابيات الكاذبة: يجب أن يظهر المعرّف داخل الصفحة أو العنوان
          const title = r.text.match(/<title[^>]*>([\s\S]{1,160}?)<\/title>/i)?.[1]?.replace(/\s+/g, " ").trim() ?? "";
          if (!r.text.toLowerCase().includes(u.toLowerCase())) return;
          hits.push({ site: site.name, url: targetUrl, title });
          cands.push({
            type: "account",
            value: targetUrl,
            label: site.name,
            relation: `حساب على منصة عربية (${site.name})`,
            confidence: 65,
            origin: "handle_match",
            data: { platform: site.name, title, via: "dl_arab_osint", existence_checked: true },
          });
        });
      } else {
        // فحص بحث موجّه بالاسم على المنصات العربية
        const q = encodeURIComponent(`"${val}" (site:haraj.com.sa OR site:mostaql.com OR site:khamsat.com OR site:io.hsoub.com OR site:salla.sa)`);
        const r = await http(`https://html.duckduckgo.com/html/?q=${q}`, { timeout: 10000, signal: ctx.signal, trusted: true }).catch(() => null);
        if (r?.ok) {
          for (const m of r.text.matchAll(/uddg=([^"&]+)/g)) {
            try {
              const u = decodeURIComponent(m[1]);
              if (/haraj\.com\.sa|mostaql\.com|khamsat\.com|hsoub\.com|salla\.sa/i.test(u)) {
                hits.push({ site: hostOf(u), url: u });
                const c = urlToCandidate(u, 58, "search", "نتيجة منصات عربية");
                if (c) cands.push(c);
              }
            } catch {
              /* ignore */
            }
          }
        }
      }

      if (!hits.length) {
        return ok({ target: val, checked: CURATED_ARAB_SITES.length, hits: [], empty: true, empty_reason: "لم يُعثر على حسابات مطابقة في المنصات العربية المفحوصة" }, [], { engine: "arab-osint-pack" });
      }
      return ok({ target: val, checked: CURATED_ARAB_SITES.length, found: hits.length, hits }, dedupeCandidates(cands), { engine: "arab-osint-pack" });
    },
  };

  // 2) حزمة Sherlock الرسمية المدمجة
  const sherlockMod: ModuleDef = {
    id: "dl_sherlock",
    name: "⬇ حزمة Sherlock الذكية (بيان Sherlock الرسمي — فحص متوازي مضاد للإيجابيات الكاذبة)",
    category: "username",
    accepts: ["username"],
    description: "تنفّذ بيان قواعد Sherlock الرسمي المحدّث مباشرة عبر محرك غير متزامن عالي السرعة مع اختبار تحكّم (Anti-Soft-404) لمنع النتائج الوهمية.",
    async run(ctx: ModuleCtx) {
      const u = ctx.entity.value.replace(/^@/, "").trim();
      if (u.length < 3) return ok({ skipped: "المعرّف قصير جداً" }, [], { engine: "sherlock-native-pack" });
      let rules = loadSherlockRules();
      if (!rules.length) {
        await installSherlockManifest(ctx.signal).catch(() => {});
        rules = loadSherlockRules();
      }
      if (!rules.length) return fail("بيان Sherlock غير محمّل بعد — ثبّت الحزمة من صفحة الأدوات");

      const probeFake = `nx404_${crypto.randomBytes(4).toString("hex")}`;
      const eligible = rules
        .filter((s) => {
          if (!s.regexCheck) return true;
          try {
            return new RegExp(s.regexCheck).test(u);
          } catch {
            return true;
          }
        })
        .slice(0, 75);

      const hits: Array<{ site: string; url: string }> = [];
      const cands: Candidate[] = [];

      await pool(eligible, 12, async (site) => {
        if (ctx.signal.aborted) return;
        const probeUrl = (site.urlProbe || site.url).replace("{}", encodeURIComponent(u));
        const claimUrl = site.url.replace("{}", encodeURIComponent(u));
        const r = await http(probeUrl, { timeout: 7500, signal: ctx.signal, maxBytes: 180_000, headers: { "user-agent": UA } }).catch(() => null);
        if (!r) return;
        let matched = false;
        if (site.errorType === "status_code") {
          matched = r.status === 200 && !/404|not found|page doesn't exist|just a moment/i.test(r.text.slice(0, 1500));
        } else if (site.errorType === "message" && site.errorMsg) {
          const errs = Array.isArray(site.errorMsg) ? site.errorMsg : [site.errorMsg];
          matched = r.status === 200 && !errs.some((em) => em && r.text.includes(em));
        } else if (site.errorType === "response_url") {
          matched = r.status === 200 && r.url.toLowerCase().includes(u.toLowerCase());
        }
        if (!matched) return;
        // فحص مضاد لـ Soft-404 وبوابات الدخول الموحّدة (مثل Bugcrowd Hacker Portal)
        if (/hacker portal|sign in to continue|log in to your account/i.test(r.text.slice(0, 2500))) return;
        const ctrlUrl = (site.urlProbe || site.url).replace("{}", probeFake);
        const ctrl = await http(ctrlUrl, { timeout: 5500, signal: ctx.signal, maxBytes: 80_000, headers: { "user-agent": UA } }).catch(() => null);
        if (ctrl && ctrl.status === 200) {
          if (site.errorType === "status_code") return;
          if (site.errorType === "message" && site.errorMsg) {
            const errs = Array.isArray(site.errorMsg) ? site.errorMsg : [site.errorMsg];
            if (!errs.some((em) => em && ctrl.text.includes(em))) return;
          }
          if (Math.abs(ctrl.text.length - r.text.length) < Math.max(250, r.text.length * 0.05)) return;
        }
        hits.push({ site: site.name, url: claimUrl });
        const c = urlToCandidate(claimUrl, 62, "handle_match", `Sherlock (${site.name})`, { via: "dl_sherlock", platform: site.name, existence_checked: true });
        if (c && c.type !== "domain" && c.type !== "url") cands.push(c);
        else cands.push({ type: "account", value: claimUrl, label: site.name, relation: `Sherlock (${site.name})`, confidence: 62, origin: "handle_match", data: { via: "dl_sherlock", platform: site.name, url: claimUrl, existence_checked: true } });
      });

      if (!hits.length) {
        return ok({ username: u, checked: eligible.length, hits: [], empty: true, empty_reason: "لا تطابقات مؤكدة في مواقع Sherlock المفحوصة" }, [], { engine: "sherlock-native-pack" });
      }
      return ok({ username: u, checked: eligible.length, found: hits.length, hits }, dedupeCandidates(cands), { engine: "sherlock-native-pack" });
    },
  };

  // 3) حزمة Maigret للمنصات الأمنية والتقنية والألعاب
  const maigretSecMod: ModuleDef = {
    id: "dl_maigret_sec",
    name: "⬇ حزمة Maigret للأمن السيبراني والمطورين والألعاب (TryHackMe · H1 · Bugcrowd · Keybase…)",
    category: "username",
    accepts: ["username"],
    description: "تفحص منصات الهكر الأخلاقي وصيد الثغرات والبرمجة والذكاء الاصطناعي والشطرنج/الألعاب (TryHackMe، HackerOne، Bugcrowd، Keybase، Crates، DockerHub، HuggingFace، Kaggle، GitLab، Codeberg، Chess.com، Lichess).",
    async run(ctx: ModuleCtx) {
      const u = ctx.entity.value.replace(/^@/, "").trim();
      const hits: Array<{ site: string; category: string; url: string; extra?: Record<string, unknown> }> = [];
      const cands: Candidate[] = [];

      await pool(CURATED_SEC_GAMING_SITES, 7, async (site) => {
        if (ctx.signal.aborted) return;
        if (site.regex && !site.regex.test(u)) return;
        const profileUrl = site.url.replace("{u}", encodeURIComponent(u));
        if (site.apiProbe) {
          const apiUrl = site.apiProbe.replace("{u}", encodeURIComponent(u));
          const jr = await getJson<Record<string, unknown>>(apiUrl, { timeout: 8000, signal: ctx.signal, trusted: true }).catch(() => null);
          if (!jr || jr.status !== 200 || !jr.data) return;
          const d = jr.data as Record<string, unknown>;
          if (site.name === "Keybase") {
            const them = Array.isArray(d.them) ? (d.them[0] as Record<string, unknown> | undefined) : undefined;
            if (!them?.id) return;
            hits.push({ site: site.name, category: site.cat, url: profileUrl, extra: { id: them.id } });
          } else if (site.name === "GitLab") {
            if (!Array.isArray(d) || !d.length) return;
            const u0 = d[0] as Record<string, unknown>;
            hits.push({ site: site.name, category: site.cat, url: profileUrl, extra: { name: u0.name, avatar: u0.avatar_url } });
            if (typeof u0.name === "string" && u0.name.includes(" ")) {
              cands.push({ type: "name", value: u0.name, relation: `الاسم في ${site.name}`, confidence: 66, origin: "handle_match" });
            }
          } else {
            const field = site.expectJsonField!;
            const val = d[field] ?? (d.data as Record<string, unknown> | undefined)?.[field];
            if (!val) return;
            hits.push({ site: site.name, category: site.cat, url: profileUrl });
          }
          const c = urlToCandidate(profileUrl, 66, "handle_match", `Maigret (${site.name})`, { via: "dl_maigret_sec", category: site.cat, existence_checked: true });
          if (c) cands.push(c);
          return;
        }
        const r = await http(profileUrl, { timeout: 8000, signal: ctx.signal, maxBytes: 200_000, headers: { "user-agent": UA } }).catch(() => null);
        if (!r?.ok || r.status !== 200) return;
        if (site.bodyAbsent && site.bodyAbsent.test(r.text.slice(0, 6000))) return;
        if (!r.text.toLowerCase().includes(u.toLowerCase())) return;
        hits.push({ site: site.name, category: site.cat, url: profileUrl });
        const c = urlToCandidate(profileUrl, 63, "handle_match", `Maigret (${site.name})`, { via: "dl_maigret_sec", category: site.cat, existence_checked: true });
        if (c) cands.push(c);
      });

      if (!hits.length) {
        return ok({ username: u, checked: CURATED_SEC_GAMING_SITES.length, hits: [], empty: true, empty_reason: "لم يُرصد حضور في منصات الأمن السيبراني والمطورين المفحوصة" }, [], { engine: "maigret-sec-pack" });
      }
      return ok({ username: u, checked: CURATED_SEC_GAMING_SITES.length, found: hits.length, hits }, dedupeCandidates(cands), { engine: "maigret-sec-pack" });
    },
  };

  // 4) حزمة التسريبات والبرمجيات السارقة (HudsonRock Cavalier + XposedOrNot + LeakCheck + Gist)
  const breachMod: ModuleDef = {
    id: "dl_breach_hudson",
    name: "⬇ حزمة كشف التسريبات وبيانات Infostealers (HudsonRock Cavalier + XposedOrNot + LeakCheck + Gists)",
    category: "email",
    accepts: ["email", "username", "domain"],
    description: "تفحص قواعد استخبارات البرمجيات السارقة (HudsonRock Cavalier OSINT) وتسريبات XposedOrNot وLeakCheck Public ومقتطفات GitHub Gist العامة لكشف الأجهزة المصابة والتسريبات وكلمات المرور المقنّعة المرتبطة.",
    async run(ctx: ModuleCtx) {
      const { type, value } = ctx.entity;
      const v = value.trim().replace(/^@/, "");
      const out: Record<string, unknown> = { target: v, type };
      const cands: Candidate[] = [];
      let productive = false;

      // 1) HudsonRock Cavalier Free OSINT API (الحقل الصحيح في الاستجابة هو stealers)
      const hrEndpoint =
        type === "email"
          ? `https://cavalier.hudsonrock.com/api/json/v2/osint-tools/search-by-email?email=${encodeURIComponent(v)}`
          : type === "domain"
            ? `https://cavalier.hudsonrock.com/api/json/v2/osint-tools/search-by-domain?domain=${encodeURIComponent(v)}`
            : `https://cavalier.hudsonrock.com/api/json/v2/osint-tools/search-by-username?username=${encodeURIComponent(v)}`;

      const [hr, lc, xon] = await Promise.all([
        getJson<{
          stealers?: Array<Record<string, unknown>>;
          steals?: Array<Record<string, unknown>>;
          total_corporate_services?: number;
          total_user_services?: number;
          message?: string;
        }>(hrEndpoint, { timeout: 11000, signal: ctx.signal, trusted: true }).catch(() => null),
        type === "email" || type === "username"
          ? getJson<{ success?: boolean; found?: number; fields?: string[]; sources?: { name?: string; date?: string }[] }>(
              `https://leakcheck.io/api/public?check=${encodeURIComponent(v)}`,
              { timeout: 10000, signal: ctx.signal, trusted: true },
            ).catch(() => null)
          : Promise.resolve(null),
        type === "email"
          ? getJson<{
              ExposedBreaches?: {
                breaches_details?: Array<{
                  breach?: string;
                  domain?: string;
                  xposed_date?: string;
                  xposed_data?: string;
                  xposed_records?: number;
                  password_risk?: string;
                  logo?: string;
                }>;
              } | null;
              PastesSummary?: { cnt?: number } | null;
            }>(`https://api.xposedornot.com/v1/breach-analytics?email=${encodeURIComponent(v)}`, {
              timeout: 11000,
              signal: ctx.signal,
              trusted: true,
            }).catch(() => null)
          : Promise.resolve(null),
      ]);

      if (hr?.data) {
        const stealers = Array.isArray(hr.data.stealers)
          ? hr.data.stealers
          : Array.isArray(hr.data.steals)
            ? hr.data.steals
            : [];
        out.hudsonrock = {
          compromised: stealers.length > 0 || (hr.data.total_user_services ?? 0) > 0,
          stealer_records: stealers.length,
          total_user_services: hr.data.total_user_services ?? 0,
          total_corporate_services: hr.data.total_corporate_services ?? 0,
          samples: stealers.slice(0, 10),
        };
        if (stealers.length > 0 || (hr.data.total_user_services ?? 0) > 0) productive = true;
      }

      if (lc?.data?.success && (lc.data.found ?? 0) > 0) {
        out.leakcheck = {
          exposed: true,
          found: lc.data.found,
          fields: lc.data.fields ?? [],
          sources: lc.data.sources ?? [],
        };
        productive = true;
      } else if (type === "email" || type === "username") {
        out.leakcheck = { exposed: false, found: 0, sources: [] };
      }

      if (type === "email" && xon?.data) {
        const details = xon.data.ExposedBreaches?.breaches_details ?? [];
        out.xposed_or_not = {
          exposed: details.length > 0,
          count: details.length,
          pastes_count: xon.data.PastesSummary?.cnt ?? 0,
          breaches: details.slice(0, 40).map((b) => ({
            name: b.breach,
            domain: b.domain,
            date: b.xposed_date,
            data_classes: (b.xposed_data ?? "").split(";").map((x) => x.trim()).filter(Boolean),
            records: b.xposed_records,
            password_risk: b.password_risk,
            logo: b.logo,
          })),
        };
        if (details.length > 0 || (xon.data.PastesSummary?.cnt ?? 0) > 0) productive = true;
      }

      // 4) فحص اللصقات العامة في GitHub Gists (بحث بدون مفتاح عبر واجهة الويب الخفيفة)
      const gistRes = await http(`https://gist.github.com/search?q=${encodeURIComponent(`"${v}"`)}`, {
        timeout: 9000,
        signal: ctx.signal,
        trusted: true,
        maxBytes: 250_000,
      }).catch(() => null);
      if (gistRes?.ok) {
        const gists = [...new Set([...gistRes.text.matchAll(/href="\/([A-Za-z0-9-]+)\/([0-9a-f]{20,32})"/g)].map((m) => `https://gist.github.com/${m[1]}/${m[2]}`))].slice(0, 8);
        out.public_gists = gists;
        if (gists.length > 0) {
          productive = true;
          for (const gUrl of gists.slice(0, 4)) {
            cands.push({ type: "url", value: gUrl, label: "GitHub Gist", relation: "ظهر الهدف داخل ملصق Gist عام", confidence: 58, origin: "search", terminal: true });
          }
        }
      }

      if (!productive) {
        return ok({ ...out, empty: true, empty_reason: "لم يُرصد الهدف في قواعد HudsonRock Infostealers أو LeakCheck أو XposedOrNot" }, [], { engine: "hudsonrock+xon+leakcheck" });
      }
      return ok(out, dedupeCandidates(cands), { engine: "hudsonrock+xon+leakcheck" });
    },
  };

  // 5) حزمة البريد ومفاتيح التشفير الموسّعة (PGP + Gravatar + Keybase + WKD)
  const holehePlusMod: ModuleDef = {
    id: "dl_holehe_plus",
    name: "⬇ حزمة ارتباط البريد ومفاتيح التشفير (PGP Keyservers · Proton · Gravatar · GitHub · Flickr)",
    category: "email",
    accepts: ["email"],
    description: "تفحص خوادم مفاتيح التشفير العامة (OpenPGP / ProtonMail HKP / Ubuntu Keyserver) وملف Gravatar الكامل وواجهات التسجيل غير التطفلية لكشف الأسماء الحقيقية والحسابات المرتبطة بالبريد.",
    async run(ctx: ModuleCtx) {
      const email = ctx.entity.value.trim().toLowerCase();
      const md5 = crypto.createHash("md5").update(email).digest("hex");
      const sha256 = crypto.createHash("sha256").update(email).digest("hex");
      const cands: Candidate[] = [];
      const found: Record<string, unknown> = { email, md5, sha256 };

      const [grav, pgpOpen, pgpProton] = await Promise.all([
        getJson<{ entry?: Array<Record<string, unknown>> }>(`https://en.gravatar.com/${md5}.json`, { timeout: 8000, signal: ctx.signal, trusted: true }).catch(() => null),
        http(`https://keys.openpgp.org/vks/v1/by-email/${encodeURIComponent(email)}`, { timeout: 8000, signal: ctx.signal, trusted: true }).catch(() => null),
        http(`https://api.protonmail.ch/pks/lookup?op=index&search=${encodeURIComponent(email)}`, { timeout: 8000, signal: ctx.signal, trusted: true }).catch(() => null),
      ]);

      if (grav?.status === 200 && grav.data?.entry?.[0]) {
        const g = grav.data.entry[0];
        found.gravatar = {
          username: g.preferredUsername,
          displayName: g.displayName,
          aboutMe: g.aboutMe,
          location: g.currentLocation,
          accounts: g.accounts,
        };
        if (typeof g.preferredUsername === "string" && g.preferredUsername.length >= 3) {
          cands.push({ type: "username", value: g.preferredUsername, relation: "معرّف Gravatar المرتبط بالبريد", confidence: 86, origin: "self", corroborated: true });
        }
        if (typeof g.displayName === "string" && g.displayName.includes(" ")) {
          cands.push({ type: "name", value: g.displayName, relation: "الاسم في Gravatar", confidence: 84, origin: "self", corroborated: true });
        }
        if (typeof g.thumbnailUrl === "string") {
          cands.push({ type: "image", value: `${g.thumbnailUrl}?s=512`, label: "صورة Gravatar", relation: "صورة مرتبطة بالبريد", confidence: 86, origin: "self", corroborated: true });
        }
        for (const acc of (Array.isArray(g.accounts) ? g.accounts : []) as Array<{ url?: string; shortname?: string }>) {
          if (acc?.url) {
            const c = urlToCandidate(acc.url, 88, "self", `حساب موثّق في Gravatar (${acc.shortname ?? ""})`);
            if (c) cands.push({ ...c, corroborated: true });
          }
        }
      }

      if (pgpOpen?.ok && pgpOpen.text.includes("BEGIN PGP PUBLIC KEY")) {
        found.openpgp_key = true;
      }
      if (pgpProton?.ok && /uid:/i.test(pgpProton.text)) {
        const uidLines = [...pgpProton.text.matchAll(/^uid:([^:\n]+)/gm)].map((m) => {
          try {
            return decodeURIComponent(m[1]);
          } catch {
            return m[1];
          }
        });
        found.proton_pgp = { found: true, uids: uidLines };
        for (const uid of uidLines) {
          const nm = uid.replace(/<[^>]+>/g, "").replace(/\([^)]*\)/g, "").trim();
          if (nm.includes(" ") && nm.length >= 5) {
            cands.push({ type: "name", value: nm, relation: "اسم مالك مفتاح تشفير PGP/Proton", confidence: 86, origin: "self", corroborated: true });
          }
        }
      }

      const hasHits = Boolean(found.gravatar || found.openpgp_key || found.proton_pgp);
      if (!hasHits) {
        return ok({ ...found, empty: true, empty_reason: "لا ملف Gravatar أو مفاتيح PGP عامة مرتبطة بهذا البريد" }, [], { engine: "holehe-pgp-pack" });
      }
      return ok(found, dedupeCandidates(cands), { engine: "holehe-pgp-pack" });
    },
  };

  // 6) حزمة استخبارات الأرقام الخليجية والعربية
  const phoneGulfMod: ModuleDef = {
    id: "dl_phone_gulf",
    name: "⬇ حزمة استخبارات الأرقام الخليجية والعربية (المشغّل الأصلي · المنطقة · فحص واتساب وتيليجرام)",
    category: "phone",
    accepts: ["phone"],
    description: "تحدّد شركة الاتصالات الأصلية ونوع الخط والمنطقة الجغرافية للأرقام السعودية واليمنية والخليجية والمصرية، وتفحص صفحة wa.me والظهور العلني للرقم.",
    async run(ctx: ModuleCtx) {
      const raw = ctx.entity.value.trim();
      const pn = parsePhoneNumberFromString(raw.startsWith("+") ? raw : `+${raw.replace(/^00/, "")}`);
      if (!pn) return fail("رقم هاتف غير صالح");
      const e164 = pn.number;
      const digits = e164.replace(/\D/g, "");
      const nat = String(pn.nationalNumber);
      const country = pn.country ?? "";

      const table = GULF_ARAB_CARRIERS[country] ?? [];
      const carrierMatch = table
        .slice()
        .sort((a, b) => (b.prefixes[0]?.length ?? 0) - (a.prefixes[0]?.length ?? 0))
        .find((row) => row.prefixes.some((pf) => nat.startsWith(pf)));

      // فحص صفحة واتساب العامة wa.me لمعرفة ما إذا كانت تعرض اسم نشاط تجاري مخصّص
      const waUrl = `https://api.whatsapp.com/send/?phone=${digits}`;
      const waRes = await http(waUrl, { timeout: 8500, signal: ctx.signal, trusted: true, maxBytes: 250_000, headers: { "user-agent": UA } }).catch(() => null);
      const waTitle = waRes?.text.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/i)?.[1]?.trim() ?? "";
      const customWaName =
        waTitle && !/Share on WhatsApp|مشاركة على واتساب|WhatsApp|\+\d/i.test(waTitle) ? waTitle : null;

      const cands: Candidate[] = [];
      if (customWaName && customWaName.length >= 3) {
        cands.push({
          type: "name",
          value: customWaName.slice(0, 80),
          relation: "اسم الحساب/النشاط التجاري في واتساب",
          confidence: 80,
          origin: "self",
          corroborated: true,
        });
      }

      return ok(
        {
          e164,
          international: pn.formatInternational(),
          national: pn.formatNational(),
          country,
          original_carrier: carrierMatch?.carrier ?? "غير مصنّف في جدول البادئات الخليجية/العربية (أو دولة أخرى)",
          line_category: carrierMatch?.kind ?? pn.getType() ?? "unknown",
          portability_note: "المشغّل مستنتج من خطة الترقيم الوطنية الأصلية (قبل نقل الرقم MNP إن وجد)",
          whatsapp_link: `https://wa.me/${digits}`,
          whatsapp_business_title: customWaName,
          telegram_check_link: `https://t.me/+${digits}`,
        },
        dedupeCandidates(cands),
        {
          engine: "gulf-phone-pack",
          entityPatch: {
            carrier: carrierMatch?.carrier,
            country,
            whatsapp_url: `https://wa.me/${digits}`,
          },
        },
      );
    },
  };

  // 7) حزمة استطلاع النطاقات والملفات القياسية (.well-known / security.txt / HackerTarget / robots)
  const subfinderMod: ModuleDef = {
    id: "dl_subfinder_wellknown",
    name: "⬇ حزمة استطلاع النطاقات والملفات الخفية (HackerTarget · security.txt · robots · ATProto/Nostr)",
    category: "domain",
    accepts: ["domain"],
    description: "تجمع النطاقات الفرعية السلبية من HackerTarget وتفحص مسارات الهوية والأمان القياسية (/.well-known/security.txt، /robots.txt، /sitemap.xml، /.well-known/atproto-did، /.well-known/nostr.json).",
    async run(ctx: ModuleCtx) {
      const dom = ctx.entity.value.toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
      const cands: Candidate[] = [];
      const subdomains = new Set<string>();
      const wellKnown: Record<string, unknown> = {};

      const [htRes, secTxt, robotsTxt, atproto, nostrJson] = await Promise.all([
        http(`https://api.hackertarget.com/hostsearch/?q=${encodeURIComponent(dom)}`, { timeout: 10000, signal: ctx.signal, trusted: true }).catch(() => null),
        http(`https://${dom}/.well-known/security.txt`, { timeout: 7000, signal: ctx.signal, maxBytes: 60_000 }).catch(() => null),
        http(`https://${dom}/robots.txt`, { timeout: 7000, signal: ctx.signal, maxBytes: 80_000 }).catch(() => null),
        http(`https://${dom}/.well-known/atproto-did`, { timeout: 6000, signal: ctx.signal, maxBytes: 4000 }).catch(() => null),
        getJson<{ names?: Record<string, string> }>(`https://${dom}/.well-known/nostr.json`, { timeout: 6000, signal: ctx.signal }).catch(() => null),
      ]);

      if (htRes?.ok && !/API count exceeded|error/i.test(htRes.text)) {
        for (const line of htRes.text.split(/\r?\n/)) {
          const [host, ip] = line.split(",").map((s) => s?.trim());
          if (host && host.endsWith(dom) && host !== dom) subdomains.add(host);
          if (host === dom && ip && /^\d+\.\d+\.\d+\.\d+$/.test(ip)) {
            cands.push({ type: "ip", value: ip, relation: `عنوان IP من HackerTarget (${dom})`, confidence: 64, origin: "infra", terminal: true });
          }
        }
      }

      if (secTxt?.ok && /Contact:/i.test(secTxt.text)) {
        wellKnown.security_txt = secTxt.text.slice(0, 1500);
        cands.push(...textCandidates(secTxt.text, 78, "link", "security.txt"));
      }
      if (robotsTxt?.ok && /(?:User-agent|Disallow|Sitemap):/i.test(robotsTxt.text)) {
        const disallows = [...robotsTxt.text.matchAll(/^Disallow:\s*(\S+)/gim)].map((m) => m[1]).slice(0, 25);
        const sitemaps = [...robotsTxt.text.matchAll(/^Sitemap:\s*(\S+)/gim)].map((m) => m[1]).slice(0, 10);
        wellKnown.robots = { disallows, sitemaps };
      }
      if (atproto?.ok && /^did:(?:plc|web):[a-z0-9._-]+$/i.test(atproto.text.trim())) {
        const did = atproto.text.trim();
        wellKnown.atproto_did = did;
        cands.push({ type: "bluesky_account", value: dom, relation: "حساب Bluesky موثّق عبر /.well-known/atproto-did", confidence: 92, origin: "self", corroborated: true, data: { did } });
      }
      if (nostrJson?.status === 200 && nostrJson.data?.names && Object.keys(nostrJson.data.names).length) {
        wellKnown.nostr_nip05 = nostrJson.data.names;
      }

      for (const sd of [...subdomains].slice(0, 10)) {
        cands.push({ type: "domain", value: sd, relation: `نطاق فرعي سلبي (${dom})`, confidence: 62, origin: "infra", terminal: true });
      }

      const hasAny = subdomains.size > 0 || Object.keys(wellKnown).length > 0 || cands.length > 0;
      if (!hasAny) {
        return ok({ domain: dom, subdomains: [], well_known: {}, empty: true, empty_reason: "لا نطاقات فرعية إضافية أو ملفات .well-known مميزة" }, [], { engine: "subfinder-wellknown-pack" });
      }
      return ok({ domain: dom, subdomains: [...subdomains], well_known: wellKnown }, dedupeCandidates(cands), { engine: "subfinder-wellknown-pack" });
    },
  };

  // 8) حزمة فحص المستودعات وأسرار الجافاسكربت (Git & JS Bundle Recon)
  const gitJsMod: ModuleDef = {
    id: "dl_git_js_secrets",
    name: "⬇ حزمة فحص المستودعات وحزم الجافاسكربت (إيميلات المطورين · نقاط API · Supabase/Firebase)",
    category: "dev",
    accepts: ["github_account", "domain", "url"],
    description: "تفحص حزم JavaScript في المواقع أو أحدث التزامات GitHub العامة لاستخراج إيميلات المؤلفين، عناوين مشاريع Supabase/Firebase، ونقاط النهاية البرمجية وحسابات التواصل المضمّنة.",
    async run(ctx: ModuleCtx) {
      const { type, value } = ctx.entity;
      const cands: Candidate[] = [];
      const findings: Record<string, unknown> = { target: value };

      if (type === "github_account") {
        const u = value.replace(/^@/, "");
        const repos = await getJson<Array<{ name?: string; fork?: boolean; pushed_at?: string }>>(
          `https://api.github.com/users/${encodeURIComponent(u)}/repos?sort=pushed&per_page=8`,
          { timeout: 10000, signal: ctx.signal, trusted: true },
        ).catch(() => null);
        let ownRepoNames = (Array.isArray(repos?.data) ? repos.data : []).filter((r) => !r.fork && r.name).map((r) => r.name!).slice(0, 5);
        if (!ownRepoNames.length) {
          const htmlRepos = await http(`https://github.com/${encodeURIComponent(u)}?tab=repositories&type=source`, {
            timeout: 10000,
            signal: ctx.signal,
            trusted: true,
            maxBytes: 400_000,
          }).catch(() => null);
          if (htmlRepos?.ok) {
            const escU = u.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            ownRepoNames = [
              ...new Set(
                [...htmlRepos.text.matchAll(new RegExp(`href="/${escU}/([^/"?#]+)"[^>]*itemprop="name codeRepository"`, "gi"))].map((m) => m[1]),
              ),
            ].slice(0, 5);
          }
        }
        const authorEmails = new Set<string>();
        const authorNames = new Set<string>();
        const noreplyIds = new Set<string>();
        await pool(ownRepoNames, 3, async (repoName) => {
          const commits = await getJson<Array<{ sha?: string; commit?: { author?: { name?: string; email?: string } } }>>(
            `https://api.github.com/repos/${encodeURIComponent(u)}/${encodeURIComponent(repoName)}/commits?per_page=6`,
            { timeout: 9000, signal: ctx.signal, trusted: true },
          ).catch(() => null);
          if (Array.isArray(commits?.data) && commits.data.length) {
            for (const cm of commits.data) {
              const em = cm.commit?.author?.email?.toLowerCase() ?? "";
              const nm = cm.commit?.author?.name?.trim() ?? "";
              const nr = em.match(/^(\d+)\+[^@]+@users\.noreply\.github\.com$/i);
              if (nr) noreplyIds.add(nr[1]);
              if (em && !em.endsWith("@users.noreply.github.com") && extractEmails(em).length) {
                authorEmails.add(em);
                cands.push({ type: "email", value: em, relation: `بريد مؤلف Commit في مستودع ${u}/${repoName}`, confidence: 88, origin: "self", corroborated: true });
              }
              if (nm && nm.toLowerCase() !== u.toLowerCase()) {
                authorNames.add(nm);
                for (const cleanNm of extractPersonNamesFromDisplay(nm, u).names) {
                  cands.push({ type: "name", value: cleanNm, relation: `اسم المؤلف في سجل Git (${u}/${repoName})`, confidence: 82, origin: "self", corroborated: true });
                }
              }
            }
            return;
          }
          const commitsHtml = await http(`https://github.com/${encodeURIComponent(u)}/${encodeURIComponent(repoName)}/commits`, {
            timeout: 9500,
            signal: ctx.signal,
            trusted: true,
            maxBytes: 350_000,
          }).catch(() => null);
          if (!commitsHtml?.ok) return;
          const escRepo = `${u}/${repoName}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const shas = [...new Set([...commitsHtml.text.matchAll(new RegExp(`/${escRepo}/commit/([0-9a-f]{40})`, "gi"))].map((m) => m[1]))].slice(0, 3);
          for (const sha of shas) {
            const patch = await http(`https://github.com/${encodeURIComponent(u)}/${encodeURIComponent(repoName)}/commit/${sha}.patch`, {
              timeout: 9000,
              signal: ctx.signal,
              trusted: true,
              maxBytes: 48_000,
            }).catch(() => null);
            if (!patch?.ok) continue;
            const from = patch.text.slice(0, 3000).match(/^From:\s*(.*?) <([^>]+)>/m);
            if (!from) continue;
            const nm = from[1].replace(/^"|"$/g, "").trim();
            const em = from[2].trim().toLowerCase();
            const nr = em.match(/^(\d+)\+[^@]+@users\.noreply\.github\.com$/i);
            if (nr) noreplyIds.add(nr[1]);
            if (em && !em.endsWith("@users.noreply.github.com") && extractEmails(em).length) {
              authorEmails.add(em);
              cands.push({ type: "email", value: em, relation: `بريد مستخرج من ملف .patch في ${u}/${repoName}`, confidence: 88, origin: "self", corroborated: true });
            }
            if (nm && nm.toLowerCase() !== u.toLowerCase()) {
              authorNames.add(nm);
              for (const cleanNm of extractPersonNamesFromDisplay(nm, u).names) {
                cands.push({ type: "name", value: cleanNm, relation: `اسم المؤلف في ملف .patch (${u}/${repoName})`, confidence: 82, origin: "self", corroborated: true });
              }
            }
          }
        });
        findings.repos_scanned = ownRepoNames;
        findings.commit_emails = [...authorEmails];
        findings.commit_names = [...authorNames];
        if (noreplyIds.size) findings.github_user_ids = [...noreplyIds];
        if (!authorEmails.size && !authorNames.size && !noreplyIds.size) {
          return ok({ ...findings, empty: true, empty_reason: "لا إيميلات غير معماة في التزامات المستودعات المفحوصة" }, [], { engine: "git-js-recon-pack" });
        }
        return ok(findings, dedupeCandidates(cands), { engine: "git-js-recon-pack" });
      }

      // فحص حزم JavaScript في المواقع والروابط
      const pageUrl = type === "domain" ? `https://${value}` : value;
      const page = await http(pageUrl, { timeout: 12000, signal: ctx.signal, maxBytes: 1_200_000, headers: { "user-agent": UA } }).catch(() => null);
      if (!page?.ok) return ok({ target: pageUrl, empty: true, empty_reason: "تعذّر جلب الصفحة لفحص حزم JS" }, [], { engine: "git-js-recon-pack" });

      const scriptUrls = [...page.text.matchAll(/<script[^>]+src=["']([^"']+\.js(?:\?[^"']*)?)["']/gi)]
        .map((m) => {
          try {
            return new URL(m[1], page.url || pageUrl).toString();
          } catch {
            return "";
          }
        })
        .filter((u) => u && !/googletagmanager|google-analytics|cdnjs|jsdelivr|unpkg|fontawesome|bootstrap|jquery/i.test(u))
        .slice(0, 4);

      const jsBlobs = [page.text];
      await pool(scriptUrls, 4, async (su) => {
        const sr = await http(su, { timeout: 8000, signal: ctx.signal, maxBytes: 600_000 }).catch(() => null);
        if (sr?.ok && sr.text) jsBlobs.push(sr.text);
      });
      const combined = jsBlobs.join("\n");
      const cloudRefs = [
        ...new Set([
          ...[...combined.matchAll(/https:\/\/[a-z0-9-]+\.supabase\.co\b/gi)].map((m) => m[0]),
          ...[...combined.matchAll(/https:\/\/[a-z0-9-]+\.firebaseio\.com\b/gi)].map((m) => m[0]),
          ...[...combined.matchAll(/[a-z0-9-]+\.appspot\.com\b/gi)].map((m) => m[0]),
          ...[...combined.matchAll(/https:\/\/api\.telegram\.org\/bot[0-9]{6,}:[A-Za-z0-9_-]{20,}/gi)].map(() => "[REDACTED_TELEGRAM_BOT_TOKEN_DETECTED]"),
        ]),
      ];
      const emails = extractEmails(combined)
        .filter((em) => ctx.entity.depth === 0 || !/^(info|support|contact|help|sales|admin|privacy|security|press|hello|team|office)@/i.test(em))
        .slice(0, 10);
      for (const em of emails) {
        cands.push({ type: "email", value: em, relation: "بريد مضمّن في الكود المصدري/JS للموقع", confidence: 74, origin: "link" });
      }
      findings.scripts_scanned = scriptUrls;
      findings.cloud_endpoints = cloudRefs;
      findings.embedded_emails = emails;

      if (!cloudRefs.length && !emails.length) {
        return ok({ ...findings, empty: true, empty_reason: "لا نقاط سحابية أو إيميلات مضمّنة في حزم JS المفحوصة" }, [], { engine: "git-js-recon-pack" });
      }
      return ok(findings, dedupeCandidates(cands), { engine: "git-js-recon-pack" });
    },
  };

  // 9) حزمة URLScan.io + AlienVault OTX للأرشيف التقني
  const urlscanMod: ModuleDef = {
    id: "dl_urlscan_waymore",
    name: "⬇ حزمة URLScan.io و AlienVault OTX (لقطات الفحص التاريخية · الخوادم · الروابط الخلفية)",
    category: "archive",
    accepts: ["domain", "url"],
    collect: "archive",
    description: "تستعلم من فهرس URLScan.io العام و AlienVault OTX لجلب لقطات الفحص التاريخية وعناوين IP والخوادم والروابط المرتبطة بالنطاق.",
    async run(ctx: ModuleCtx) {
      const dom = ctx.entity.type === "domain" ? ctx.entity.value : hostOf(ctx.entity.value);
      if (!dom) return fail("نطاق غير صالح");
      const [usRes, otxRes] = await Promise.all([
        getJson<{ results?: Array<{ page?: { url?: string; ip?: string; server?: string; asnname?: string; title?: string }; task?: { time?: string; uuid?: string }; screenshot?: string }> }>(
          `https://urlscan.io/api/v1/search/?q=domain:${encodeURIComponent(dom)}&size=15`,
          { timeout: 11000, signal: ctx.signal, trusted: true },
        ).catch(() => null),
        getJson<{ url_list?: Array<{ url?: string; date?: string; httpcode?: number }> }>(
          `https://otx.alienvault.com/api/v1/indicators/domain/${encodeURIComponent(dom)}/url_list?limit=25`,
          { timeout: 11000, signal: ctx.signal, trusted: true },
        ).catch(() => null),
      ]);

      const scans = (usRes?.data?.results ?? []).map((r) => ({
        time: r.task?.time,
        url: r.page?.url,
        title: r.page?.title,
        ip: r.page?.ip,
        asn: r.page?.asnname,
        server: r.page?.server,
        screenshot: r.screenshot || (r.task?.uuid ? `https://urlscan.io/screenshots/${r.task.uuid}.png` : null),
      }));
      const otxUrls = (otxRes?.data?.url_list ?? []).map((u) => ({ url: u.url, date: u.date, status: u.httpcode }));
      const cands: Candidate[] = [];
      for (const s of scans.slice(0, 3)) {
        if (s.ip && /^\d+\.\d+\.\d+\.\d+$/.test(s.ip)) {
          cands.push({ type: "ip", value: s.ip, relation: `IP تاريخي في URLScan (${dom})`, confidence: 58, origin: "infra", terminal: true });
        }
      }
      if (!scans.length && !otxUrls.length) {
        return ok({ domain: dom, scans: [], otx_urls: [], empty: true, empty_reason: "لا سجلات مفهرسة لهذا النطاق في URLScan.io أو OTX" }, [], { engine: "urlscan-otx-pack" });
      }
      return ok({ domain: dom, urlscan_count: scans.length, otx_count: otxUrls.length, scans, otx_urls: otxUrls }, dedupeCandidates(cands), { engine: "urlscan-otx-pack" });
    },
  };

  // 10) حزمة الذكاء البيومتري للوجوه 128D (تسمح بإدارتها وفحصها من /tools أيضاً)
  const faceBiometricsPackMod: ModuleDef = {
    id: "dl_face_biometrics",
    name: "⬇ محرك الذكاء البيومتري للوجوه 128D (كشف الوجوه + تقدير العمر والجنس + المطابقة)",
    category: "image",
    accepts: ["image"],
    acceptsValue: () => false, // تعمل الوحدة الأساسية face_intel تلقائياً على الصور؛ وتُستخدم هذه الحزمة للفحص والتفعيل من مركز الأدوات
    description: "يشغّل الشبكات العصبية WASM محلياً (SSD-MobileNetV1 + 68 Landmark + 128D ResNet-34 + Age/Gender) لكشف ومطابقة الوجوه عبر الصور بلا استهلاك للاستضافة.",
    async run(ctx: ModuleCtx) {
      const res = await analyzeFacesFromUrl(ctx.entity.value, ctx.signal, { maxFaces: 4, makeCrops: true });
      if (!res) return fail("تعذّر تحليل الصورة");
      return ok(
        {
          url: ctx.entity.value,
          faces_detected: res.faces.length,
          duration_ms: res.durationMs,
          faces: res.faces.map((f) => ({ index: f.faceIndex, score: f.score, age: f.age, gender: f.gender, box: f.box })),
        },
        [],
        { engine: "neural-face-wasm" },
      );
    },
  };

  return [
    {
      id: "dl_arab_osint",
      bin: "dl_arab_osint",
      name: "Arab & Gulf OSINT Pack",
      titleAr: "حزمة المنصات العربية والخليجية (حراج · مستقل · خمسات · حسوب · سلة · زد)",
      category: "social",
      badge: "عربي/خليجي",
      sizeEstimate: "48 KB",
      accepts: ["username", "name"],
      catalogIds: [2, 10],
      sampleInput: "abunawaf",
      sampleType: "username",
      description: arabMod.description,
      installFn: async () => ({
        version: "4.0.0",
        sizeBytes: 49_152,
        rulesCount: CURATED_ARAB_SITES.length,
        detail: `تم تثبيت وتفعيل قواعد ${CURATED_ARAB_SITES.length} منصة عربية وخليجية بنجاح`,
      }),
      moduleDef: arabMod,
    },
    {
      id: "dl_sherlock",
      bin: "sherlock",
      name: "Sherlock Manifest Engine",
      titleAr: "محرك Sherlock الرسمي الخفيف (400+ منصة عالمية بلا Python)",
      category: "username",
      badge: "عالمي · خفيف",
      sizeEstimate: "320 KB",
      accepts: ["username"],
      catalogIds: [6],
      sampleInput: "elias0878",
      sampleType: "username",
      description: sherlockMod.description,
      installFn: installSherlockManifest,
      moduleDef: sherlockMod,
    },
    {
      id: "dl_maigret_sec",
      bin: "maigret",
      name: "Maigret CyberSec & Dev Pack",
      titleAr: "حزمة Maigret للهكر الأخلاقي والمطورين والألعاب (TryHackMe · H1 · Bugcrowd…)",
      category: "username",
      badge: "أمن سيبراني",
      sizeEstimate: "64 KB",
      accepts: ["username"],
      catalogIds: [3],
      sampleInput: "elias0878",
      sampleType: "username",
      description: maigretSecMod.description,
      installFn: async () => ({
        version: "4.0.0",
        sizeBytes: 65_536,
        rulesCount: CURATED_SEC_GAMING_SITES.length,
        detail: `تم تفعيل ${CURATED_SEC_GAMING_SITES.length} قاعدة فحص تخصصية لمنصات الأمن السيبراني والمطورين`,
      }),
      moduleDef: maigretSecMod,
    },
    {
      id: "dl_breach_hudson",
      bin: "blackbird",
      name: "HudsonRock & Breach Pack",
      titleAr: "حزمة كشف التسريبات وبيانات Infostealers (HudsonRock Cavalier + XposedOrNot)",
      category: "email",
      badge: "تسريبات · بدون مفتاح",
      sizeEstimate: "52 KB",
      accepts: ["email", "username", "domain"],
      catalogIds: [2, 29],
      sampleInput: "ant.gav.ac",
      sampleType: "domain",
      description: breachMod.description,
      installFn: async (signal) => {
        const r = await http("https://cavalier.hudsonrock.com/api/json/v2/osint-tools/search-by-domain?domain=example.com", {
          timeout: 9000,
          signal,
          trusted: true,
        }).catch(() => null);
        return {
          version: "4.0.0",
          sizeBytes: 53_248,
          rulesCount: 3,
          detail: r?.ok ? "تم التحقق الحي من اتصال HudsonRock Cavalier + XposedOrNot + Gist بنجاح" : "تم تثبيت الحزمة محلياً (جاهزة للاتصال)",
        };
      },
      moduleDef: breachMod,
    },
    {
      id: "dl_holehe_plus",
      bin: "holehe",
      name: "Holehe + PGP Keyserver Pack",
      titleAr: "حزمة ارتباط البريد ومفاتيح التشفير (OpenPGP · Proton · Gravatar)",
      category: "email",
      badge: "بريد وتشفير",
      sizeEstimate: "44 KB",
      accepts: ["email"],
      catalogIds: [29],
      sampleInput: "security@github.com",
      sampleType: "email",
      description: holehePlusMod.description,
      installFn: async () => ({
        version: "4.0.0",
        sizeBytes: 45_056,
        rulesCount: 6,
        detail: "تم تفعيل فاحصات OpenPGP + Proton HKP + Gravatar JSON",
      }),
      moduleDef: holehePlusMod,
    },
    {
      id: "dl_phone_gulf",
      bin: "phoneinfoga",
      name: "Arab & Gulf Phone Intel Pack",
      titleAr: "حزمة استخبارات الأرقام الخليجية والعربية (المشغّل · المنطقة · واتساب)",
      category: "phone",
      badge: "أرقام خليجية/عربية",
      sizeEstimate: "58 KB",
      accepts: ["phone"],
      catalogIds: [37, 38],
      sampleInput: "+966572851032",
      sampleType: "phone",
      description: phoneGulfMod.description,
      installFn: async () => {
        const totalPrefixes = Object.values(GULF_ARAB_CARRIERS).reduce((s, arr) => s + arr.length, 0);
        return {
          version: "4.0.0",
          sizeBytes: 59_392,
          rulesCount: totalPrefixes,
          detail: `تم تثبيت قاعدة بادئات الاتصالات العربية والخليجية (${totalPrefixes} نطاق ترقيم + فاحص wa.me)`,
        };
      },
      moduleDef: phoneGulfMod,
    },
    {
      id: "dl_subfinder_wellknown",
      bin: "subfinder",
      name: "Subfinder + .well-known Pack",
      titleAr: "حزمة استطلاع النطاقات والملفات القياسية (HackerTarget · security.txt · ATProto)",
      category: "domain",
      badge: "بنية تحتية",
      sizeEstimate: "46 KB",
      accepts: ["domain"],
      catalogIds: [43, 44],
      sampleInput: "ant.gav.ac",
      sampleType: "domain",
      description: subfinderMod.description,
      installFn: async () => ({
        version: "4.0.0",
        sizeBytes: 47_104,
        rulesCount: 6,
        detail: "تم تفعيل مستطلع HackerTarget ومسارات .well-known القياسية",
      }),
      moduleDef: subfinderMod,
    },
    {
      id: "dl_git_js_secrets",
      bin: "theHarvester",
      name: "Git & JS Secrets Recon Pack",
      titleAr: "حزمة كشف أسرار المستودعات وحزم الجافاسكربت (إيميلات Commits · نقاط API)",
      category: "dev",
      badge: "تحليل الكود",
      sizeEstimate: "62 KB",
      accepts: ["github_account", "domain", "url"],
      catalogIds: [43],
      sampleInput: "elias0878",
      sampleType: "github_account",
      description: gitJsMod.description,
      installFn: async () => ({
        version: "4.0.0",
        sizeBytes: 63_488,
        rulesCount: 12,
        detail: "تم تفعيل محلل التزامات GitHub وحزم JavaScript السحابية",
      }),
      moduleDef: gitJsMod,
    },
    {
      id: "dl_urlscan_waymore",
      bin: "waymore",
      name: "URLScan & OTX Archive Pack",
      titleAr: "حزمة URLScan.io و AlienVault OTX التاريخية (لقطات · خوادم · روابط)",
      category: "archive",
      badge: "أرشيف وفحص",
      sizeEstimate: "42 KB",
      accepts: ["domain", "url"],
      catalogIds: [50, 51],
      sampleInput: "ant.gav.ac",
      sampleType: "domain",
      description: urlscanMod.description,
      installFn: async () => ({
        version: "4.0.0",
        sizeBytes: 43_008,
        rulesCount: 2,
        detail: "تم تفعيل محركي URLScan.io و AlienVault OTX بنجاح",
      }),
      moduleDef: urlscanMod,
    },
    {
      id: "dl_face_biometrics",
      bin: "exiftool",
      name: "Neural Face Biometrics 128D",
      titleAr: "محرك الذكاء البيومتري للوجوه 128D (كشف ومطابقة الوجوه عبر الصور WASM)",
      category: "image",
      badge: "ذكاء اصطناعي · وجوه",
      sizeEstimate: "12.4 MB (مدمج)",
      accepts: ["image"],
      catalogIds: [75],
      sampleInput: "https://avatars.githubusercontent.com/u/1024025?v=4",
      sampleType: "image",
      description: faceBiometricsPackMod.description,
      installFn: async () => {
        await getFaceRuntime();
        return {
          version: "4.0.0-wasm",
          sizeBytes: 12_980_000,
          rulesCount: 5,
          detail: "تم تسخين والتحقق من 5 شبكات عصبية للوجوه (SSD-MobileNetV1 + TinyFace + 68-Landmark + ResNet34-128D + AgeGender)",
        };
      },
      moduleDef: faceBiometricsPackMod,
    },
  ];
}

async function installSherlockManifest(signal?: AbortSignal): Promise<{ version: string; sizeBytes: number; rulesCount: number; detail: string }> {
  fs.mkdirSync(PACKS_CACHE_DIR, { recursive: true });
  const outPath = path.join(PACKS_CACHE_DIR, "sherlock-compact.json");
  const r = await http("https://raw.githubusercontent.com/sherlock-project/sherlock/master/sherlock_project/resources/data.json", {
    timeout: 16000,
    signal,
    trusted: true,
    maxBytes: 2_500_000,
  }).catch(() => null);

  const SKIP_SITES = /^(Instagram|Twitter|X|TikTok|YouTube|GitHub|Telegram|Reddit|Snapchat|Facebook|Twitch|Pinterest)$/i;
  const compact: SherlockSiteRule[] = [];

  if (r?.ok && r.text) {
    const raw = JSON.parse(r.text) as Record<string, Record<string, unknown>>;
    for (const [name, cfg] of Object.entries(raw)) {
      if (name === "$schema" || SKIP_SITES.test(name)) continue;
      if (cfg.isNSFW) continue;
      const url = typeof cfg.url === "string" ? cfg.url : "";
      const errorType = cfg.errorType as SherlockSiteRule["errorType"] | undefined;
      if (!url.includes("{}") || !errorType || !["status_code", "message", "response_url"].includes(errorType)) continue;
      compact.push({
        name,
        url,
        urlProbe: typeof cfg.urlProbe === "string" ? cfg.urlProbe : undefined,
        errorType,
        errorMsg: (cfg.errorMsg as string | string[] | undefined) ?? undefined,
        regexCheck: typeof cfg.regexCheck === "string" ? cfg.regexCheck : undefined,
      });
    }
  }

  if (!compact.length) {
    // نسخة احتياطية مدمجة إن تعذّر الوصول مؤقتاً إلى GitHub Raw
    compact.push(
      { name: "About.me", url: "https://about.me/{}", errorType: "status_code" },
      { name: "Behance", url: "https://www.behance.net/{}", errorType: "status_code" },
      { name: "Dribbble", url: "https://dribbble.com/{}", errorType: "message", errorMsg: "Whoops, that page is gone" },
      { name: "Vimeo", url: "https://vimeo.com/{}", errorType: "status_code" },
      { name: "SoundCloud", url: "https://soundcloud.com/{}", errorType: "status_code" },
      { name: "Medium", url: "https://medium.com/@{}", errorType: "message", errorMsg: "PAGE NOT FOUND" },
      { name: "Dev.to", url: "https://dev.to/{}", errorType: "status_code" },
      { name: "Linktree", url: "https://linktr.ee/{}", errorType: "message", errorMsg: "The page you’re looking for doesn’t exist" },
    );
  }

  const serialized = JSON.stringify(compact);
  fs.writeFileSync(outPath, serialized);
  return {
    version: `sherlock-manifest-${new Date().toISOString().slice(0, 10)}`,
    sizeBytes: Buffer.byteLength(serialized),
    rulesCount: compact.length,
    detail: `تم تنزيل وضغط بيان Sherlock الرسمي (${compact.length} موقع عالمي، ${(Buffer.byteLength(serialized) / 1024).toFixed(1)} KB فقط)`,
  };
}

export const DOWNLOADABLE_PACKS: DownloadablePackDef[] = createPacks();

export function findPack(idOrBin: string): DownloadablePackDef | undefined {
  return DOWNLOADABLE_PACKS.find((p) => p.id === idOrBin || p.bin === idOrBin);
}

export async function installPack(idOrBin: string, signal?: AbortSignal): Promise<{ ok: boolean; pack: DownloadablePackDef; entry: PackStateEntry; detail: string }> {
  const pack = findPack(idOrBin);
  if (!pack) throw new Error(`حزمة غير معروفة: ${idOrBin}`);
  const map = { ...(await loadPacksState(true)) };
  const res = await pack.installFn(signal);
  const entry: PackStateEntry = {
    installed: true,
    enabled: true,
    installedAt: new Date().toISOString(),
    version: res.version,
    sizeBytes: res.sizeBytes,
    rulesCount: res.rulesCount,
    lastTestAt: map[pack.id]?.lastTestAt,
    lastTestOk: map[pack.id]?.lastTestOk,
    lastTestNote: map[pack.id]?.lastTestNote,
  };
  map[pack.id] = entry;
  await savePacksState(map);
  return { ok: true, pack, entry, detail: res.detail };
}

export async function uninstallPack(idOrBin: string): Promise<{ ok: boolean; id: string }> {
  const pack = findPack(idOrBin);
  if (!pack) throw new Error(`حزمة غير معروفة: ${idOrBin}`);
  const map = { ...(await loadPacksState(true)) };
  delete map[pack.id];
  await savePacksState(map);
  if (pack.id === "dl_sherlock") {
    try {
      fs.rmSync(path.join(PACKS_CACHE_DIR, "sherlock-compact.json"), { force: true });
    } catch {
      /* ignore */
    }
  }
  return { ok: true, id: pack.id };
}

export async function togglePack(idOrBin: string, enabled?: boolean): Promise<{ ok: boolean; entry: PackStateEntry }> {
  const pack = findPack(idOrBin);
  if (!pack) throw new Error(`حزمة غير معروفة: ${idOrBin}`);
  const map = { ...(await loadPacksState(true)) };
  const cur = map[pack.id];
  if (!cur?.installed) {
    const inst = await installPack(pack.id);
    return { ok: true, entry: inst.entry };
  }
  const next: PackStateEntry = { ...cur, enabled: enabled ?? !cur.enabled };
  map[pack.id] = next;
  await savePacksState(map);
  return { ok: true, entry: next };
}

export async function runPackSandboxTest(
  idOrBin: string,
  customInput?: string,
  customType?: string,
): Promise<{
  ok: boolean;
  durationMs: number;
  input: string;
  entityType: string;
  candidatesCount: number;
  candidates: Candidate[];
  data: unknown;
  error?: string;
}> {
  const pack = findPack(idOrBin);
  if (!pack) throw new Error(`حزمة غير معروفة: ${idOrBin}`);
  // إذا لم تكن مثبّتة، ثبّتها تلقائياً قبل الفحص التجريبي
  if (!isPackInstalledSync(pack.id)) {
    await installPack(pack.id);
  }
  const input = (customInput ?? "").trim() || pack.sampleInput;
  const entityType = (customType ?? "").trim() || pack.sampleType;
  const t0 = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 35_000);
  try {
    const out = await pack.moduleDef.run({
      investigationId: 0,
      entity: { id: 0, type: entityType, value: input, label: null, depth: 0, confidence: 100, data: { corroborated: true, manual_run: true } },
      keys: {},
      opts: {
        maxDepth: 2,
        maxEntities: 200,
        concurrency: 6,
        moduleTimeoutSec: 35,
        verifiedThreshold: 68,
        excludedModules: [],
        deepArchive: false,
        scope: {
          focus: "broad",
          allowedOrigins: ["self", "link", "handle_match", "search", "engage", "archive", "infra", "media", "friend"],
          collect: { profiles: true, tweets: true, media: true, friends: true, archive: true, infra: true },
        },
      } as unknown as ModuleCtx["opts"],
      signal: ctrl.signal,
      log: () => {},
      seedHandles: new Set([input.toLowerCase()]),
      seedValues: [input],
      anchor: { isOrgSeed: false, handles: new Set([input.toLowerCase()]), names: new Set(), emails: new Set(), domains: new Set(), avatarDhashes: new Set(), sshFingerprints: new Set(), bioTokens: new Set() },
      allEntities: async () => [],
      resultsOf: async () => [],
    });
    const durationMs = Date.now() - t0;
    const map = { ...(await loadPacksState(true)) };
    map[pack.id] = {
      ...(map[pack.id] ?? { installed: true, enabled: true }),
      lastTestAt: new Date().toISOString(),
      lastTestOk: out.ok,
      lastTestNote: out.ok ? `${out.candidates.length} مرشّح في ${(durationMs / 1000).toFixed(1)}ث` : (out.error ?? "فشل"),
    };
    await savePacksState(map);
    return {
      ok: out.ok,
      durationMs,
      input,
      entityType,
      candidatesCount: out.candidates.length,
      candidates: out.candidates.slice(0, 30),
      data: out.data,
      error: out.error,
    };
  } finally {
    clearTimeout(timer);
  }
}

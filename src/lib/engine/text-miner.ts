/**
 * منجم النصوص (2026-12-23): يقرأ أي نص (سيرة · منشور · وصف · رسالة · صفحة · نص داخل صورة) ويُخرج كل ما يمكن التفرّع منه
 * مع مقطع الدليل نفسه: بريد (حتى المموَّه) · هاتف (دولي/محلي/بلا صفر حسب سياق البلد) · روابط ونطاقات بلا https ·
 * حسابات بتسمية المنصة («سناب: x») · إشارات @ حتى الملتصقة بالعربية · أسماء · أماكن · إحداثيات · محافظ · IBAN · حقائق (عمر/عمل/دراسة).
 * دالة صرفة بلا شبكة ولا قاعدة بيانات — تُختبر وحدها (tests/text-miner.test.mjs).
 */
import type { CountryCode } from "libphonenumber-js/max";
import { classifyUrl } from "@/lib/detect";
import { decodeEntities } from "@/lib/format";
import { isShortener, urlToCandidate } from "./helpers";
import { COUNTRY_AR, countryHints, minePhones } from "./phone-miner";
import type { Candidate, Origin } from "./types";
import { extractCryptoAddresses, extractEmails, hostOf, http, isBoilerplate, isGenericHandle, isValidExtractedEmail, looksLikeRealName, normAr, toAsciiDigits, UA } from "./util";

export type TextKind = "bio" | "own_post" | "other" | "page" | "ocr" | "search";

export interface MineOpts {
  /** نوع كيان المنصة لإشارات @ العارية (مثل x_account) — غيابها = username */
  platformType?: string;
  /** بلدان مرجّحة لتفسير الأرقام المحلية (من موقع الهدف/هواتفه) */
  countries?: CountryCode[];
  kind?: TextKind;
}

export interface Finding {
  type: string;
  value: string;
  label?: string;
  /** يقين الاستخراج نفسه 0–100 (لا علاقة له بصلة الهدف) */
  certainty: number;
  /** النص يعلن أن هذا يخص الكاتب نفسه («حسابي»، «للتواصل»، «موقعنا») */
  own: boolean;
  /** شخص آخر مرتبط بالكاتب (زوج/أخ/شريك) */
  relatedAs?: string;
  /** نسبة/نقل عن غيره (تصوير/منقول/via) */
  credit?: boolean;
  how: string;
  quote: string;
  data?: Record<string, unknown>;
}
export interface Fact {
  kind: "age" | "birth" | "job" | "education" | "employer" | "origin" | "kunya" | "iban" | "invite";
  label: string;
  value: string;
  quote: string;
}
export interface Mined {
  findings: Finding[];
  facts: Fact[];
  hashtags: string[];
  /** روابط عامة وردت في النص (أخبار/متاجر) — تُعرض ولا تُفرَّع تلقائياً */
  links: string[];
  /** روابط مختصرة تحتاج فكّاً عبر الشبكة قبل تصنيفها */
  short: { url: string; own: boolean; quote: string }[];
}

/* ------------------------------------------------ تطبيع ------------------------------------------------ */

/** نص مكرر حرفياً مرتين متلاصقتين (خلل شائع في قوالب المنصات) → نصف واحد */
export function undouble(s: string): string {
  const t = s.trim();
  if (t.length < 24) return t;
  for (const h of [t.length / 2, (t.length - 1) / 2]) {
    if (!Number.isInteger(h)) continue;
    const a = t.slice(0, h).trim();
    if (a === t.slice(t.length - h).trim()) return a;
  }
  return t;
}

export function normalizeText(raw: string): string {
  return undouble(
    toAsciiDigits(decodeEntities(raw).normalize("NFKC"))
      // صور Markdown من القارئ: روابط أصول الصفحة لا محتواها
      .replace(/!\[[^\]]{0,200}\]\([^)\s]{0,600}\)/g, " ")
      .replace(/[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u0640]/g, "")
      .replace(/\u00a0/g, " ")
      // مخطط مكسور: «https/ant.gav.ac» · «https : // x.com»
      .replace(/\bhttps?\s*(?::\s*\/{1,2}|\/{1,2}|:)\s*(?=[a-z0-9-]+\.[a-z0-9])/gi, "https://")
      .replace(/[ \t\r\f\v]+/g, " "),
  );
}

const quoteAt = (t: string, i: number, len: number, pad = 60) => {
  const a = Math.max(0, i - pad);
  const b = Math.min(t.length, i + len + pad);
  return `${a > 0 ? "…" : ""}${t.slice(a, b).replace(/\s+/g, " ").trim()}${b < t.length ? "…" : ""}`;
};

/* ------------------------------------------------ قواميس ------------------------------------------------ */

const GTLD =
  "com|net|org|info|biz|edu|gov|mil|int|name|pro|mobi|app|dev|xyz|online|site|store|shop|tech|website|space|club|live|life|world|today|news|media|blog|page|link|click|cloud|digital|agency|studio|design|art|photography|photos|gallery|team|group|company|solutions|services|systems|network|email|chat|social|community|academy|education|school|university|training|consulting|marketing|finance|money|bank|crypto|trade|market|games|game|fun|video|tube|stream|fm|tv|top|icu|vip|win|bid|loan|work|works|jobs|careers|house|homes|properties|estate|land|city|town|global|international|center|foundation|church|health|clinic|dental|doctor|care|fit|fitness|yoga|beauty|salon|fashion|clothing|shoes|jewelry|gifts|cards|cafe|coffee|bar|restaurant|pizza|kitchen|recipes|travel|tours|flights|hotel|taxi|car|cars|auto|ninja|guru|expert|rocks|one|zone|tools|software|codes|computer|host|hosting|domains|technology|science|law|legal|lawyer|support|help|plus|wiki|bio|me|io|ai|co|gg|ly|to|sh|cc|ws|la|im|is|it|so|ac";
const CCTLD =
  "ae|af|ag|al|am|ar|at|au|az|ba|bd|be|bg|bh|bn|bo|br|by|bz|ca|cd|ch|ci|cl|cm|cn|cr|cu|cy|cz|de|dj|dk|do|dz|ec|ee|eg|er|es|et|eu|fi|fr|ga|ge|gh|gr|gt|hk|hn|hr|hu|id|ie|il|in|iq|ir|je|jo|jp|ke|kg|kh|km|kr|kw|kz|lb|li|lk|lt|lu|lv|ma|md|mk|ml|mr|mt|mu|mv|mx|my|mz|ng|ni|nl|no|np|nz|om|pa|pe|ph|pk|pl|ps|pt|py|qa|ro|rs|ru|rw|sa|sd|se|sg|si|sk|sn|su|sv|sy|th|tj|tk|tm|tn|tr|tw|tz|ua|ug|uk|us|uy|uz|ve|vn|ye|za|zm|zw";
/** امتدادات تتصادم مع كلمات/ملفات شائعة: لا تُقبل إلا بثلاثة مقاطع أو مسار أو سياق «موقع» */
const AMBIGUOUS_TLD = /\.(?:am|at|be|by|do|id|in|is|it|la|my|no|so|to|md|pl|ps|py|rs|sh|cc|im|me|us|name|work|works|one|top|live|life|plus|team|group|help|support|page|link|news|world|today|art|game|games|video|store|shop|site|media)$/i;
const BARE_DOMAIN = new RegExp(`(?<![\\w@.\\-/])((?:[a-z0-9](?:[a-z0-9-]{0,40}[a-z0-9])?\\.){1,4}(?:${GTLD}|${CCTLD}))(?![\\w-]|\\.[a-z])((?:/[\\w\\-.~:?#@!$&*+,;=%/]*)?)`, "gi");

type Plat = { type: string; name: string; re: string; url?: (h: string) => string };
const PLATS: Plat[] = [
  { type: "account", name: "snapchat", re: "سناب\\s?(?:شات|تشات)?|سنابي|snap\\s?chat|snap|sc", url: (h) => `https://www.snapchat.com/add/${h}` },
  { type: "instagram_account", name: "instagram", re: "[اإأ]نست[اقغجك]?\\s?(?:[جقكغ]?رام|رام)?|انستا|instagram|insta|ig" },
  { type: "telegram_account", name: "telegram", re: "ت[يل]*[يل]ي?[جغقك]رام|تلي|تيلي|telegram|tele|tg" },
  { type: "x_account", name: "x", re: "تويتر|توتر|منصة\\s?[إا]كس|twitter|twt" },
  { type: "tiktok_account", name: "tiktok", re: "تيك\\s?توك|تك\\s?توك|tik\\s?tok|tt" },
  { type: "facebook_account", name: "facebook", re: "فيس\\s?بوك|الفيس|facebook|fb" },
  { type: "youtube_channel", name: "youtube", re: "يوتيوب|youtube|yt" },
  { type: "github_account", name: "github", re: "جيت\\s?هاب|github" },
  { type: "account", name: "threads", re: "ثريدز|threads", url: (h) => `https://www.threads.net/@${h}` },
  { type: "account", name: "twitch", re: "تويتش|twitch", url: (h) => `https://www.twitch.tv/${h}` },
  { type: "account", name: "kik", re: "كيك|kik", url: (h) => `https://kik.me/${h}` },
  { type: "account", name: "linkedin", re: "لينكد\\s?[إا]ن|linked\\s?in", url: (h) => `https://www.linkedin.com/in/${h}` },
  { type: "account", name: "reddit", re: "ريديت|reddit", url: (h) => `https://www.reddit.com/user/${h}` },
  { type: "username", name: "discord", re: "ديسكورد|دسكورد|discord" },
  { type: "username", name: "psn", re: "بلايستيشن|psn" },
  { type: "username", name: "roblox", re: "روبلوكس|roblox" },
];
const LABEL_ALT = PLATS.map((p) => `(?:${p.re})`).join("|");
const HANDLE = "[A-Za-z0-9_](?:[A-Za-z0-9_.\\-]{1,30}[A-Za-z0-9_])";
/** تسمية أو أكثر («سناب + انستجرام») ثم فاصل اختياري ثم المعرّف */
const LABELED = new RegExp(
  `(?<![A-Za-z0-9_@./\\u0621-\\u064A])((?:(?:ال)?(?:${LABEL_ALT})\\s*(?:[+&,/|،]|و|and)?\\s*){1,4})(?:\\s*(?:هو|هي|is|account|acc|user|id|حساب|الحساب|يوزر))?\\s*([:：=>»→➜➡⬅️👉▶\\-–—|~]*)\\s*(@?)(${HANDLE})(?![A-Za-z0-9_@]|\\.[A-Za-z])`,
  "giu",
);
/** المعرّف ثم المنصة: «@user على سناب» · «@user (insta)» */
const LABELED_AFTER = new RegExp(`(?<![A-Za-z0-9_.@/])@(${HANDLE})\\s*(?:على|في|عل[يى]|on|\\(|-|–)\\s*(?:ال)?(${LABEL_ALT})(?![A-Za-z\\u0621-\\u064A])`, "giu");

const HANDLE_STOP =
  /^(official|stories|story|live|video|videos|follow|follower|followers|following|account|accounts|user|username|profile|channel|group|page|post|posts|link|links|bio|here|com|www|http|https|and|the|for|with|from|gmail|hotmail|yahoo|outlook|dm|add|me|my|you|your|now|new|free|app|web|site|premium|shorts|reels|lens|lenses|spotlight|music|shop|ads|bot|info|contact|email|whatsapp|snapchat|snap|instagram|insta|telegram|twitter|tiktok|facebook|youtube|threads|twitch|discord|github|linkedin|reddit|on|at|by|is|or|to|in|of|vs|feat|via|not|only|all|get|see|join|chat|us|our|creator|creators|marketing|manager|growth|viral|trend|trending|foryou|foryoupage|fyp|algorithm|downloader|download|api|hack|hacks|hacker|blog|blogs|repo|repos|repository|source|code|docs|issue|issues|project|projects|wiki|status|about|help|support|team|org|download|downloads)$/i;

const CUE_OWN =
  /(حساب(?:ي|اتي|نا|اتنا)(?:\s*الثاني|\s*البديل|\s*الاساسي|\s*الأساسي|\s*الرسمي)?|موقع(?:ي|نا)|الموقع الرسمي|الرابط الرسمي|فريق\s+[\u0621-\u064A]{2,}|خدماتنا|أعمالنا|اعمالنا|دائما\s+معكم|قنات(?:ي|نا)|القناة الرسمية|جروب(?:ي|نا)|مجموعت(?:ي|نا)|سناب(?:ي|نا)|رقم(?:ي|نا)|[إا]يميل(?:ي|نا)|بريد(?:ي|نا)|للتواصل|ل?لتواصل|تواصل(?:وا)?\s*(?:معي|معنا|خاص)?|راسلني|راسلنا|كلمني|خاص|الخاص|بوت|ضيفوني|[أا]ضيفوني|تابعوني|تابعونا|للاستفسار|للطلب|للحجز|للاعلان|للإعلان|الاعلانات|\bmy\b|\bour\b|follow me|add me|contact|reach|dm\b|direct|message me|hit me|text me|email me|write (?:me|to)|inquir|booking|business|main acc|backup|second acc|alt acc|official (?:site|web)|website|portfolio|본계정|문의|📩|📧|✉|📮|📲|📱|📞|☎|💌|🔗)/i;
const CUE_RELATED =
  /(زوجتي|زوجي|زوجة|زوج|خطيبتي|خطيبي|أخوي|اخوي|أخي|اخي|أختي|اختي|ابني|بنتي|ابوي|أبوي|والدي|امي|أمي|صديقي|صديقتي|صاحبي|رفيقي|حبيبي|حبيبتي|شريكي|شريك|wife|husband|wifey|hubby|brother|sister|girlfriend|boyfriend|\bgf\b|\bbf\b|partner|fianc[ée]e?|\bson\b|daughter|\bmom\b|\bdad\b|bestie|best ?friend|co-?founder|💍|👫|👩‍❤️‍👨)/i;
const CUE_CREDIT = /(\bvia\b|credits?|\bcr\b|\brt\b|repost|re-?post from|photo by|shot by|filmed by|edit(?:ed)? by|video by|source|تصوير|مونتاج|منقول|المصدر|بواسطة|تصميم|نقلا عن|نقلاً عن|📸|📷|🎥)\s*[:：\-|]?\s*@?$/i;
/** أسماء أولى شائعة (مطبَّعة بـ normAr) — تُثبت أن ما بعد «انا/م./د.» اسم شخص لا وصف */
const FIRST_NAMES = new Set(
  "محمد احمد محمود علي حسن حسين عمر عثمان خالد يوسف ابراهيم اسماعيل مصطفي سعيد سعد فهد فيصل سلمان سلطان عبدالله عبدالرحمن عبدالعزيز عبدالملك عبدالكريم عبدالرحيم عبدالسلام عبدالحميد عبدالمجيد عبدالقادر عبدالناصر عبداللطيف عبدالرزاق عبدالغني عبدالباسط عبدالواحد عبدالوهاب عبدالحكيم عبده عبدالاله عبدالخالق طارق زياد رامي كريم ناصر نواف بندر تركي ماجد وليد صالح صلاح ياسر هشام جمال راشد منصور عادل قاسم رضا زين حمد حامد امين بلال جعفر زكريا الياس ادم انس اياد ايمن باسم بدر بسام تامر توفيق جابر جاسم جلال حاتم حازم حمزه حمدان حميد حيدر داود رائد رايد ربيع رياض زيد سالم سامر سامي سيف شادي شريف شهاب صادق صقر ضياء طه عاصم عامر عباس عدنان عصام عقيل علاء عماد عمار عمران عمرو عيسي غازي غسان فادي فارس فاروق فراس فواز فؤاد فواد قصي كامل كمال لؤي مازن مالك مجاهد محسن مراد مروان مشعل مطلق معاذ معتز معمر مفيد مقداد ممدوح منذر منير مهدي مهند موسي مؤيد نادر نايف نبيل نجيب نذير نزار نصر نضال نعمان نور هادي هاني هاشم هلال هيثم وائل وايل وسام وسيم يحيي يزيد يعقوب يونس غمدان همدان مجيب صدام رشاد عارف فتحي لطفي مختار ناجي نجم فاطمه عايشه عائشه مريم ساره نوره نورا هند امل اماني اسماء ايمان اميره بشري تهاني حنان خديجه دعاء دانه رانيا رحمه رنا ريم زينب سعاد سلمي سميره سناء شيماء صفاء عبير غاده فرح لينا ليلي مها مني منال نجلاء ندي نهي نوال هاله هبه هدي هديل وفاء ياسمين يسري"
    .split(" ")
    .map((w) => normAr(w)),
);
const NAME_STOP = new Set(
  "من في على علي عن مع الى الي عمري و او هنا هنا طالب طالبه مهندس مهندسه مطور مصمم مصمم مختص متخصص خبير استشاري مؤسس موسس مدير رئيس عضو كاتب شاعر مصور معلم مدرب دكتور محامي محاسب صحفي ناشط اعلامي للتواصل تواصل واتساب رقم جوال حساب حسابي قناه موقع يمني سعودي مصري عراقي سوري اردني كويتي هكر تقني ابن لكل كل انا احب اعمل ادرس اسكن عايش مقيم اعيش مواليد خريج حاصل صاحب مالك وانا وعمري ومن هو هي كان ليس اخلاقي معتمد مرخص".split(" ").map((w) => normAr(w)),
);
const AR_TITLE = "(?:الدكتور|الدكتورة|دكتور|د|المهندس|المهندسة|مهندس|م|الأستاذ|الاستاذ|استاذ|أستاذ|أ|الشيخ|المحامي|المحامية|الكابتن|كابتن|المدرب|المدربة|الشاعر|المنشد|المصور|الصحفي|الإعلامي|الاعلامي|الناشط)";

const CITIES =
  "صنعاء|عدن|تعز|إب|الحديدة|المكلا|حضرموت|مأرب|ذمار|سيئون|شبوة|البيضاء|صعدة|عمران|حجة|المحويت|ريمة|لحج|أبين|الضالع|المهرة|سقطرى|الرياض|جدة|مكة المكرمة|مكة|المدينة المنورة|الدمام|الخبر|الظهران|الأحساء|الطائف|تبوك|القصيم|بريدة|حائل|أبها|خميس مشيط|جازان|نجران|الجبيل|ينبع|دبي|أبوظبي|أبو ظبي|الشارقة|عجمان|رأس الخيمة|العين|القاهرة|الإسكندرية|الاسكندرية|الجيزة|المنصورة|طنطا|أسيوط|الأقصر|أسوان|بورسعيد|السويس|بغداد|البصرة|الموصل|أربيل|كركوك|النجف|كربلاء|عمّان|إربد|الزرقاء|الكويت|الدوحة|المنامة|مسقط|صلالة|بيروت|طرابلس|دمشق|حلب|حمص|حماة|اللاذقية|غزة|رام الله|القدس|نابلس|الخليل|الخرطوم|بنغازي|تونس|صفاقس|سوسة|الجزائر|وهران|قسنطينة|الدار البيضاء|الرباط|مراكش|فاس|طنجة|أغادير|إسطنبول|اسطنبول|أنقرة|لندن|برلين|باريس|نيويورك|القصيم|Sana'?a|Aden|Taiz|Ibb|Hodeidah|Mukalla|Marib|Riyadh|Jeddah|Makkah|Mecca|Medina|Dammam|Khobar|Taif|Tabuk|Dubai|Abu Dhabi|Sharjah|Ajman|Cairo|Alexandria|Giza|Baghdad|Basra|Mosul|Erbil|Amman|Irbid|Kuwait City|Doha|Manama|Muscat|Salalah|Beirut|Damascus|Aleppo|Gaza|Ramallah|Jerusalem|Khartoum|Tripoli|Benghazi|Tunis|Algiers|Oran|Casablanca|Rabat|Marrakech|Istanbul|Ankara|London|Berlin|Paris|New York|Los Angeles|San Francisco|Chicago|Toronto|Kuala Lumpur|Jakarta|Moscow|Amsterdam|Stockholm|Madrid|Barcelona|Rome|Milan|Vienna|Sydney|Melbourne|Tokyo|Seoul|Singapore|Mumbai|Delhi|Karachi|Lahore|Dhaka|Nairobi|Lagos";
const CITY_RE = new RegExp(`(?<![\\p{L}#_])(?:ب|في )?(${CITIES})(?![\\p{L}_])`, "giu");

/* ------------------------------------------------ البريد ------------------------------------------------ */

function mineEmails(t: string): { email: string; index: number; length: number; how: string }[] {
  const out: { email: string; index: number; length: number; how: string }[] = [];
  const seen = new Set<string>();
  const push = (e: string, index: number, length: number, how: string) => {
    const v = e.toLowerCase().replace(/^[.\-_+]+/, "");
    if (seen.has(v) || !isValidExtractedEmail(v)) return;
    seen.add(v);
    out.push({ email: v, index, length, how });
  };
  for (const e of extractEmails(t)) push(e, Math.max(0, t.toLowerCase().indexOf(e)), e.length, "email");
  // مموَّه: name [at] gmail [dot] com · name(at)gmail.com · name AT gmail DOT com · اسم آت جيميل نقطة كوم
  const AT = "(?:\\s*[\\[({<]\\s*(?:at|@|آت|ات)\\s*[\\])}>]\\s*|\\s+(?:at|آت)\\s+(?=[a-z0-9\\-]+\\s*(?:\\s(?:dot|نقطة)\\s|[\\[({]))|\\s*＠\\s*)";
  const DOT = "(?:\\s*[\\[({<]\\s*(?:dot|\\.|نقطة)\\s*[\\])}>]\\s*|\\s+(?:dot|نقطة)\\s+|\\.)";
  for (const m of t.matchAll(new RegExp(`(?<![\\w.+-])([a-z0-9][\\w.+-]{1,40})${AT}([a-z0-9-]{2,40}(?:${DOT}[a-z0-9-]{2,20}){1,3})(?![\\w-])`, "gi")))
    push(`${m[1]}@${m[2].replace(new RegExp(DOT, "gi"), ".").replace(/\s+/g, "")}`, m.index, m[0].length, "email_obfuscated");
  for (const m of t.matchAll(/(?<![\w.+-])([a-z0-9][\w.+-]{1,40})\s{0,2}@\s{0,2}(gmail|hotmail|yahoo|outlook|icloud|protonmail|proton|live|msn)\s?\.\s?(com|me|net|co\.uk|fr)(?![\w-])/gi)) push(`${m[1]}@${m[2]}.${m[3]}`, m.index, m[0].length, "email_spaced");
  return out;
}

/* ------------------------------------------------ الروابط ------------------------------------------------ */

const URL_RE = /https?:\/\/(?:[A-Za-z0-9\-._~:/?#@!$&*+,;=%]|(?<=[/_=%-])[\u0621-\u064A]+)+/g;
const INVITE_RE = /(?:chat\.whatsapp\.com\/[A-Za-z0-9]{10,}|whatsapp\.com\/channel\/[A-Za-z0-9]{10,}|t\.me\/(?:\+|joinchat\/)[A-Za-z0-9_-]{8,}|discord(?:app)?\.(?:gg|com\/invite)\/[A-Za-z0-9-]{4,}|facebook\.com\/groups\/[A-Za-z0-9.]+)/i;

function mineUrls(t: string): { url: string; index: number; length: number; bare: boolean }[] {
  const out: { url: string; index: number; length: number; bare: boolean }[] = [];
  const seen = new Set<string>();
  const push = (u: string, index: number, length: number, bare: boolean) => {
    const v = u.replace(/[.,;:!?*'"+=&@#-]+$/, "").replace(/\?$/, "");
    const k = v.replace(/^https?:\/\/(www\.)?/i, "").replace(/\/$/, "").toLowerCase();
    if (k.length < 4 || seen.has(k)) return;
    seen.add(k);
    out.push({ url: v, index, length, bare });
  };
  for (const m of t.matchAll(URL_RE)) push(m[0], m.index, m[0].length, false);
  const masked = t.replace(URL_RE, (x) => " ".repeat(x.length));
  for (const m of masked.matchAll(BARE_DOMAIN)) {
    const host = m[1];
    const path = m[2] ?? "";
    // «الجملة.Next» · v1.2.co · أسماء ملفات
    if (/^\d+(?:\.\d+)*\./.test(host) && !/[a-z]{3,}\./i.test(host)) continue;
    if (/\.[A-Z][a-z]+$/.test(host)) continue;
    const labels = host.split(".");
    const near = masked.slice(Math.max(0, m.index - 26), m.index);
    const strong = labels.length >= 3 || path.length > 1 || /(موقع|رابط|متجر|website|site|link|visit|🌐|🔗|\(|:)\s*$/i.test(near) || /(موقع|website|متجر)/i.test(near);
    if (AMBIGUOUS_TLD.test(host) && !strong && !classifyUrl(`https://${host}${path}`)) continue;
    if (labels[labels.length - 2].length < 2 && labels.length < 3 && !/^(t|x)\./i.test(host)) continue;
    push(`https://${host}${path}`, m.index, m[0].length, true);
  }
  return out;
}

/* ------------------------------------------------ الأسماء ------------------------------------------------ */

const AR_WORD = "[\\u0621-\\u064A][\\u0621-\\u064A\\u064B-\\u0652]+";
const AR_NAME = `${AR_WORD}(?: ${AR_WORD}){1,5}`;
const LAT_NAME = "[A-Z][a-z'’\\-]{1,20}(?: (?:al-|Al-|bin |ben |de |van )?[A-Z][a-z'’\\-]{1,20}){1,3}";
const STRONG_NAME = new RegExp(`(?:الاسم(?: الكامل| الحقيقي)?|اسمي(?: الكامل| الحقيقي)?|معكم|full name|real name|my name is|name)\\s*[:：=\\-–|]?\\s*(${AR_NAME}|${LAT_NAME})`, "gu");
const WEAK_NAME = new RegExp(`(?<![\\p{L}])(?:أنا|انا|اخوكم|أخوكم|محبكم|${AR_TITLE}\\s?[./]|${AR_TITLE}(?= [\\u0621-\\u064A]))\\s*[:：.\\-]?\\s*(${AR_NAME})`, "gu");
const WEAK_NAME_EN = new RegExp(`(?:\\b[Ii]'?\\s?[Aa]?[Mm]\\b|\\bThis is\\b|\\bDr\\.?|\\bEng\\.?|\\bProf\\.?|\\bMr\\.?|\\bMrs\\.?|\\bMs\\.?)\\s*(${LAT_NAME})`, "gu");
const BYLINE = new RegExp(`(?:بقلم|كتب|كتبه|كتابة|تصوير|إعداد|اعداد|المؤلف|الكاتب|[Bb]y|[Aa]uthor|[Ww]ritten by|[Pp]hoto by)\\s*[:：]\\s*(${AR_NAME}|${LAT_NAME})`, "gu");

function trimArName(s: string, strong: boolean): string | null {
  const words = s.trim().split(/\s+/);
  const out: string[] = [];
  for (let i = 0; i < words.length && out.length < 5; i++) {
    const w = normAr(words[i]);
    if (NAME_STOP.has(w) && words[i] !== "علي") break;
    // «و» عاطفة على كلمة ثانية
    if (i > 1 && /^و/.test(words[i]) && !FIRST_NAMES.has(w)) break;
    out.push(words[i]);
  }
  while (out.length && /^(بن|ابن|بنت|ابو|أبو|ام|أم|ال|آل|عبد)$/.test(out[out.length - 1])) out.pop();
  if (out.length < 2) return null;
  const f = normAr(out[0]);
  const f2 = normAr(out.slice(0, 2).join(""));
  const known = FIRST_NAMES.has(f) || FIRST_NAMES.has(f2) || (/^عبد/.test(f) && f.length > 4);
  if (!known && !strong) return null;
  if (!known && strong && !/^(?:ابو|ام|بن)$/.test(f) && out.slice(1).every((w) => !/^ال|ي$/.test(normAr(w)))) return null;
  return out.join(" ");
}

/* ------------------------------------------------ IBAN ------------------------------------------------ */

function validIban(s: string): boolean {
  const v = s.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(v)) return false;
  const r = (v.slice(4) + v.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let mod = 0;
  for (const ch of r) mod = (mod * 10 + Number(ch)) % 97;
  return mod === 1;
}

/* ================================================ المنجم ================================================ */

export function mineText(raw: string, o: MineOpts = {}): Mined {
  const res: Mined = { findings: [], facts: [], hashtags: [], links: [], short: [] };
  if (!raw || raw.length < 3) return res;
  const t = normalizeText(raw.slice(0, 60_000));
  const kind = o.kind ?? "page";
  const seen = new Set<string>();
  const add = (f: Finding) => {
    const k = `${f.type}:${f.value.toLowerCase()}`;
    if (seen.has(k)) {
      const ex = res.findings.find((x) => `${x.type}:${x.value.toLowerCase()}` === k);
      if (ex) {
        ex.certainty = Math.max(ex.certainty, f.certainty);
        ex.own ||= f.own;
      }
      return;
    }
    seen.add(k);
    res.findings.push(f);
  };
  const ctxOf = (i: number, len: number) => {
    const before = t.slice(Math.max(0, i - 64), i);
    const after = t.slice(i + len, i + len + 26);
    // سياق الملكية يُقرأ من نفس السطر، مع ضمّ السطر السابق فقط إن كان عنواناً/تسمية خالياً من معرّف أو رابط (مثل «الموقع الرسمي:\nant.gav.ac»)
    const sentences = before.split(/[.!؟?…]/).pop() ?? before;
    const lines = sentences.split("\n");
    const curLine = lines[lines.length - 1] ?? "";
    const prevLine = lines.length >= 2 ? lines[lines.length - 2] ?? "" : "";
    const prevIsHeader = prevLine.trim().length > 0 && prevLine.trim().length <= 36 && !/@\w|https?:\/\/|\.[a-z]{2,4}\b/i.test(prevLine);
    const line = prevIsHeader ? `${prevLine} ${curLine}` : curLine;
    const rel = line.slice(-36).match(CUE_RELATED) ?? after.slice(0, 16).split("\n")[0].match(CUE_RELATED);
    return { own: CUE_OWN.test(line), related: rel?.[1], credit: CUE_CREDIT.test(before.slice(-24)) };
  };

  // 1) بريد
  const emails = mineEmails(t);
  for (const e of emails) {
    const c = ctxOf(e.index, e.length);
    add({ type: "email", value: e.email, certainty: e.how === "email" ? 95 : 86, own: c.own || kind === "bio", relatedAs: c.related, how: e.how === "email" ? "بريد مكتوب في النص" : "بريد مموَّه فُكّ من النص", quote: quoteAt(t, e.index, e.length) });
  }
  let work = t;
  const blank = (i: number, n: number) => {
    work = work.slice(0, i) + " ".repeat(n) + work.slice(i + n);
  };
  for (const e of emails) if (t.slice(e.index, e.index + e.length).toLowerCase().includes("@") || e.how !== "email") blank(e.index, e.length);

  // 2) روابط ونطاقات (بمخطط وبدونه)
  const urls = mineUrls(work);
  for (const u of urls) {
    const c = ctxOf(u.index, u.length);
    const quote = quoteAt(t, u.index, u.length);
    blank(u.index, u.length);
    if (/(?:wa\.me|whatsapp\.com\/send)/i.test(u.url)) continue; // تُقرأ كهاتف
    if (INVITE_RE.test(u.url)) {
      res.facts.push({ kind: "invite", label: "رابط دعوة", value: u.url, quote });
      add({ type: "url", value: u.url, label: "دعوة مجموعة/قناة", certainty: 90, own: c.own || kind === "bio", how: "رابط دعوة في النص", quote });
      continue;
    }
    if (isShortener(u.url)) {
      res.short.push({ url: u.url, own: c.own || kind === "bio", quote });
      continue;
    }
    const cand = urlToCandidate(u.url, 60, "link", "text");
    if (!cand) continue;
    if (cand.type === "domain" || cand.type === "url") res.links.push(u.url);
    add({ type: cand.type, value: String(cand.value), label: cand.label, certainty: u.bare ? 84 : 94, own: c.own || kind === "bio", relatedAs: c.related, credit: c.credit, how: u.bare ? "رابط مكتوب بلا https" : "رابط في النص", quote, data: { ...cand.data, url: u.url } });
    // user.github.io ← حساب GitHub نفسه
    const gh = u.url.match(/^https?:\/\/([a-z0-9-]{1,39})\.github\.io(?:[/?#]|$)/i)?.[1];
    if (gh) add({ type: "github_account", value: gh, certainty: 93, own: c.own || kind === "bio", how: "صاحب صفحة github.io مذكورة في النص", quote, data: { url: `https://github.com/${gh}` } });
  }

  // 3) حسابات بتسمية المنصة
  const platOf = (label: string) => PLATS.filter((p) => new RegExp(`(?:^|[^A-Za-z\\u0621-\\u064A])و?(?:ال)?(?:${p.re})(?![A-Za-z\\u0621-\\u064A])`, "iu").test(` ${label} `));
  const labeled = new Set<string>();
  const addLabeled = (p: Plat, h0: string, i: number, len: number, sure: number) => {
    const h = h0.replace(/[.\-]+$/, "");
    if (h.length < 3 || h.length > 32 || HANDLE_STOP.test(h) || /^\d+$/.test(h) || isGenericHandle(h)) return;
    const c = ctxOf(i, len);
    labeled.add(h.toLowerCase());
    const value = p.type === "account" && p.url ? p.url(h) : h;
    add({ type: p.type, value, label: p.name, certainty: sure, own: kind === "bio" || c.own, relatedAs: c.related, credit: c.credit, how: `حساب ${p.name} مسمّى في النص`, quote: quoteAt(t, i, len), data: { platform: p.name, handle: h, ...(p.url ? { url: p.url(h) } : {}) } });
  };
  for (const m of work.matchAll(LABELED)) {
    const [all, labels, sep, at, h] = m;
    // بلا فاصل ولا @: يلزم أن يبدو معرّفاً (رقم/شرطة/نقطة) لا كلمة إنجليزية («Snapchat Stories»)
    if (!at && !/[:：=>»→➜👉▶]/.test(sep) && !/[\d_.]/.test(h)) continue;
    if (!at && /^(?:sc|ig|tg|fb|yt|tt|tele|snap)\s*$/i.test(labels.trim()) && !sep) continue;
    if (/^[\-–|]$/.test(sep) && !at && !/[\d_.]/.test(h)) continue;
    for (const p of platOf(labels)) addLabeled(p, h, m.index, all.length, at || /[:：=]/.test(sep) ? 92 : 80);
  }
  for (const m of work.matchAll(LABELED_AFTER)) for (const p of platOf(m[2])) addLabeled(p, m[1], m.index, m[0].length, 88);

  // 4) @user@host ثم @user (حتى الملتصقة بحرف عربي)
  for (const m of work.matchAll(/(?<![\w.@/])@([A-Za-z0-9_]{1,40})@([A-Za-z0-9.-]+\.[A-Za-z]{2,24})(?![\w.])/g)) {
    add({ type: "mastodon_account", value: `${m[1]}@${m[2].toLowerCase()}`, certainty: 90, own: kind === "bio", how: "معرّف فيديفيرس", quote: quoteAt(t, m.index, m[0].length) });
    blank(m.index, m[0].length);
  }
  for (const m of work.matchAll(/(?<![A-Za-z0-9._%+\-/@])@([A-Za-z0-9_](?:[A-Za-z0-9_.]{1,30}[A-Za-z0-9_]))(?![A-Za-z0-9_@])/g)) {
    const h = m[1];
    if (labeled.has(h.toLowerCase()) || HANDLE_STOP.test(h) || /^\d+$/.test(h)) continue;
    const c = ctxOf(m.index, m[0].length);
    // معرّف ينتهي بـbot = بوت تيليجرام أينما ذُكر
    const type = /bot$/i.test(h) && h.length >= 5 ? "telegram_account" : (o.platformType ?? "username");
    add({ type, value: h, certainty: 78, own: c.own, relatedAs: c.related, credit: c.credit, how: "إشارة @ في النص", quote: quoteAt(t, m.index, m[0].length), data: { mention: true } });
  }

  // 5) هواتف
  for (const p of minePhones(t, o.countries)) {
    const c = ctxOf(p.index, p.length);
    const how = { whatsapp_link: "رابط واتساب", intl: "رقم دولي", intl_no_plus: "رقم دولي مكتوب بلا +", local: "رقم محلي", local_no_zero: "رقم محلي بلا صفر" }[p.how];
    const cert = { whatsapp_link: 96, intl: 92, intl_no_plus: 84, local: 80, local_no_zero: 74 }[p.how] + (p.cue ? 4 : 0) - (p.guessed ? 14 : 0);
    add({ type: "phone", value: p.e164, certainty: cert, own: c.own || p.cue || p.how === "whatsapp_link", relatedAs: c.related, how: `${how}${p.country ? ` (${COUNTRY_AR[p.country as CountryCode] ?? p.country}${p.guessed ? "، ترجيح" : ""})` : ""}`, quote: quoteAt(t, p.index, p.length), data: { country: p.country, ...(p.alternatives ? { country_guess: true, alternatives: p.alternatives } : {}) } });
  }

  // 6) محافظ وIBAN
  for (const w of extractCryptoAddresses(t)) {
    const i = Math.max(0, t.toLowerCase().indexOf(w.address.toLowerCase()));
    add({ type: "crypto", value: w.address, label: w.type.toUpperCase(), certainty: 90, own: kind === "bio" || ctxOf(i, w.address.length).own, how: `محفظة ${w.type.toUpperCase()} في النص`, quote: quoteAt(t, i, w.address.length) });
  }
  for (const m of t.matchAll(/(?<![A-Z0-9])([A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}(?: ?[A-Z0-9]{1,3})?)(?![A-Z0-9])/g)) if (validIban(m[1])) res.facts.push({ kind: "iban", label: "IBAN", value: m[1].replace(/\s+/g, ""), quote: quoteAt(t, m.index, m[0].length) });

  // 7) إحداثيات وروابط خرائط
  for (const m of t.matchAll(/(?:@|[?&](?:q|ll|query|center)=|!3d|(?<![\d.]))(-?\d{1,2}\.\d{4,})(?:\s*[,،]\s*|!4d)(-?\d{1,3}\.\d{4,})(?![\d.])/g)) {
    const la = Number(m[1]);
    const lo = Number(m[2]);
    if (Math.abs(la) > 90 || Math.abs(lo) > 180 || (la === 0 && lo === 0)) continue;
    add({ type: "location", value: `${la.toFixed(5)},${lo.toFixed(5)}`, certainty: 88, own: kind === "bio", how: "إحداثيات في النص", quote: quoteAt(t, m.index, m[0].length), data: { lat: la, lon: lo } });
  }

  // 8) أسماء
  const addName = (v: string | null, i: number, len: number, cert: number, how: string, own: boolean) => {
    if (!v || !looksLikeRealName(v)) return;
    add({ type: "name", value: v, certainty: cert, own, how, quote: quoteAt(t, i, len) });
  };
  const arabic = (s: string) => /[\u0621-\u064A]/.test(s);
  if (kind !== "other") {
    for (const m of t.matchAll(STRONG_NAME)) addName(arabic(m[1]) ? trimArName(m[1], true) : m[1].trim(), m.index, m[0].length, 86, "اسم معلن في النص", true);
    for (const m of t.matchAll(WEAK_NAME)) addName(trimArName(m[1], false), m.index, m[0].length, /^(?:أنا|انا|اخوكم|أخوكم|محبكم)/.test(m[0]) ? 80 : 70, "اسم شخص في النص", /^(?:أنا|انا|اخوكم|أخوكم|محبكم)/.test(m[0]));
    if (kind === "bio" || kind === "own_post") for (const m of t.matchAll(WEAK_NAME_EN)) addName(m[1].trim(), m.index, m[0].length, 72, "اسم شخص في النص", /^(?:I|This)/i.test(m[0]));
    if (kind === "page") for (const m of t.matchAll(BYLINE)) addName(arabic(m[1]) ? trimArName(m[1], true) : m[1].trim(), m.index, m[0].length, 74, "كاتب/مصوّر مذكور في الصفحة", false);
    for (const m of t.matchAll(/(?<![\p{L}])((?:أبو|ابو|أم|ام)\s?[\u0621-\u064A]{3,12})(?![\p{L}])/gu)) {
      const v = m[1].replace(/^(أبو|ابو)\s?/, "أبو ").replace(/^(أم|ام)\s/, "أم ");
      if (/^أ?ام/.test(m[1]) && !/\s/.test(m[1])) continue; // «امين»، «امام»
      if (/ظبي|صلى|كر الصديق/.test(v)) continue;
      if ((kind === "bio" || /(?:اخوكم|أخوكم|معكم|انا|أنا|فريق|مع)\s*$/.test(t.slice(Math.max(0, m.index - 10), m.index))) && !res.facts.some((f) => f.kind === "kunya" && f.value === v)) res.facts.push({ kind: "kunya", label: "كنية", value: v, quote: quoteAt(t, m.index, m[0].length, 40) });
    }
  }

  // 9) أماكن: بسياق صريح في أي نص، وبقاموس المدن في السيرة
  const placeCue = /(?:📍|🏠|📌|الموقع\s*(?:[:：]|في)|العنوان\s*[:：]?|عنوان(?:نا|ي)\s*[:：]?|مقيم(?:ة|ه)?\s*(?:في|ب)|[أا]سكن\s*(?:في|ب)|ساكن(?:ة|ه)?\s*(?:في|ب)|[أا]عيش\s*(?:في|ب)|عايش\s*(?:في|ب)|من (?:سكان|مدينة|أبناء|ابناء)|(?:[أا]نا|سنة|سنه|عام)\s+من|based in|located in|live in|lives in|living in|born in|\bfrom)\s*[:：]?\s*/giu;
  for (const m of t.matchAll(placeCue)) {
    const rest = t.slice(m.index + m[0].length, m.index + m[0].length + 90).split(/[\n|•·;؛🔹🔸✅❌📞📱☎📲]|\s[-–—]\s|https?:/u)[0];
    const city = rest.match(new RegExp(CITY_RE.source, "iu"));
    const cityAt = city ? rest.indexOf(city[0]) : -1;
    if (city && cityAt <= 40) add({ type: "location", value: (/(?:📍|📌|العنوان|عنوان|الموقع)/u.test(m[0]) ? rest.replace(/[.,،\s]+$/, "").trim().slice(0, 80) : city[1]) || city[1], certainty: 82, own: kind === "bio" || kind === "own_post", how: "مكان معلن في النص", quote: quoteAt(t, m.index, m[0].length + rest.length, 30), data: { city: city[1] } });
  }
  if (kind === "bio") {
    const c = [...t.matchAll(CITY_RE)].map((m) => ({ v: m[1], i: m.index }));
    const uniq = [...new Map(c.map((x) => [normAr(x.v), x])).values()];
    // أكثر من 3 مدن = قائمة وسوم لا مكان إقامة
    if (uniq.length && uniq.length <= 3) for (const x of uniq) if (!res.findings.some((f) => f.type === "location" && normAr(f.value).includes(normAr(x.v)))) add({ type: "location", value: x.v, certainty: 70, own: true, how: "مدينة مذكورة في السيرة", quote: quoteAt(t, x.i, x.v.length, 40) });
    for (const cc of countryHints(t)) if (COUNTRY_AR[cc]) res.facts.push({ kind: "origin", label: "بلد مرجّح", value: COUNTRY_AR[cc] as string, quote: "علم/اسم بلد في السيرة" });
  }

  // 10) حقائق: عمر · ميلاد · عمل · دراسة (من نص الهدف نفسه)
  if (kind === "bio" || kind === "own_post") {
    const fact = (k: Fact["kind"], label: string, re: RegExp, max = 1) => {
      let n = 0;
      for (const m of t.matchAll(re)) {
        const v = (m[1] ?? m[2] ?? m[0]).replace(/^و(?=[أا]درس)/, "").replace(/\s+/g, " ").replace(/[\s\-–|،,.]+$/, "").trim();
        if (v.length < 2) continue;
        res.facts.push({ kind: k, label, value: v.slice(0, 90), quote: quoteAt(t, m.index, m[0].length, 40) });
        if (++n >= max) break;
      }
    };
    fact("age", "العمر", /(?:عمري|العمر|\bage)\s*[:：]?\s*(\d{2})(?!\d)|(?<!\d)(\d{2})\s*(?:y\/?o\b|years old|سنة من العمر)/giu);
    fact("birth", "الميلاد", /(?:مواليد|تاريخ الميلاد|من مواليد|born(?: on| in)?|\bdob|🎂)\s*[:：]?\s*((?:\d{1,2}[\s/.\-]+(?:\d{1,2}|[\p{L}]{3,9})[\s/.\-]+)?(?:19[5-9]\d|20[01]\d)|\d{1,2}[/.\-]\d{1,2})/giu);
    const until = "([^\\n|•·🔹🔸✅,،()\\[\\]]{3,70})";
    fact("education", "الدراسة", new RegExp(`((?:و?[أا]درس (?:في|ب)|بكالوريوس|ماجستير|دكتوراه|دبلوم|خريج|طالب(?:ة)?|\\b(?:student|studying|graduate|BSc|MSc|PhD|B\\.Sc|M\\.Sc))[^\\n|•·🔹🔸✅,،()\\[\\]\\-–]{3,60})`, "giu"), 3);
    fact("employer", "جهة العمل", new RegExp(`(?:[أا]عمل (?:في|لدى)|يعمل (?:في|لدى)|موظف (?:في|لدى)|work(?:s|ing)? (?:at|for)|employed (?:at|by)|\\bCEO (?:of|at)|(?:co-?)?founder of|(?<![\\p{L}])(?:مؤسس|رئيس)(?![\\p{L}]))\\s*[:：]?\\s*${until}`, "giu"), 3);
    fact("job", "المهنة", /((?:خبير|مختص|متخصص|استشاري|مهندس|مطور|مصمم|مبرمج|محامي|طبيب|معلم|مدرب|صحفي|إعلامي|اعلامي|مصور|محاسب|\b(?:software|security|data|web|mobile|full[- ]?stack|front[- ]?end|back[- ]?end|devops|network|civil|mechanical|electrical)?\s?(?:engineer|developer|designer|consultant|researcher|expert|photographer|journalist|lawyer|teacher|trainer|analyst))(?:\s[^\n|•·🔹🔸✅,،()[\]\-–.]{2,45})?)/giu, 3);
  }

  res.hashtags = [...new Set([...t.matchAll(/#([\p{L}\p{N}_]{2,50})/gu)].map((m) => m[1]))].slice(0, 40);
  res.links = [...new Set(res.links)].slice(0, 40);
  return res;
}

/* ================================================ الحصاد من مخرجات الوحدات ================================================ */

export interface TextItem {
  text: string;
  kind: TextKind;
  url?: string;
  at?: string;
  by?: string;
  path: string;
}

const BIO_KEYS = /^(bio|biography|signature|about|about_me|tagline|bio_text|headline)$/i;
const TEXT_KEYS = /^(text|full_text|caption|content|message|body|selftext|description|desc|snippet|transcript|comment|main_text|text_excerpt|title|excerpt|summary)$/i;
const SKIP_PATH = /(^|\.)(errors?|insights|note|notes|hint|empty_reason|engine_stats|queries|reverse_search|text_intel|activity|skipped|tried|method|help|account_signals|content_labels|keywords|labels?|verifications|trackers|robots_txt|text_diff|snapshots_read|raw|licen[sc]e)(\.|\[|$)/i;
const OTHERS_PATH = /(comment|repl(?:y|ies)|follower|following|friend|engag|mention|liker|retweeter|retweet|suggest|related|recommend|similar|interaction|forward|quoted|likes_by|commenters|contributors|members|participants|others)/i;
const POSTISH = /(post|tweet|video|message|status|stor(?:y|ies)|spotlight|reel|item|latest|timeline|feed|media|submission|gist|repo|release|playlist|event|articles?)/i;

/** وحدات نصّها ليس للهدف (قوائم/بنية تحتية/تحليل) أو تستخرج نصوصها بنفسها */
const NO_HARVEST = new Set([
  "username_enum", "wmn_enum", "external_tools", "domain_intel", "ip_intel", "subdomain_passive", "typosquat", "mcp_engine", "name_variants", "name_pivot", "org_registry",
  "dev_packages", "image_osint", "image_forensics", "image_reverse", "page_watch", "tracker_correlator", "graph_analytics", "alias_families", "identity_report", "followers_graph", "web_search",
  "ddg_search", "phone_intel", "phone_scan", "holehe_email", "email_osint", "crypto_osint", "wayback", "url_harvest", "archive_harvest", "x_deleted", "x_archive",
]);

const lowHandle = (s: unknown) => String(s ?? "").replace(/^https?:\/\/[^/]+\//i, "").replace(/^@/, "").replace(/[/?#].*$/, "").toLowerCase();

/** يجمع كل النصوص من نتيجة وحدة مع نسبتها: سيرة الهدف · منشوره · نص غيره */
export function collectTexts(data: unknown, entity: { type: string; value: string }): TextItem[] {
  const out: TextItem[] = [];
  const seen = new Set<string>();
  const me = lowHandle(entity.value);
  const isPage = entity.type === "url" || entity.type === "domain";
  let budget = 400_000;
  const walk = (o: unknown, path: string, depth: number) => {
    if (depth > 7 || budget <= 0 || o == null) return;
    if (Array.isArray(o)) {
      for (const x of o.slice(0, 200)) walk(x, `${path}[]`, depth + 1);
      return;
    }
    if (typeof o !== "object") return;
    const rec = o as Record<string, unknown>;
    const s = (...k: string[]) => {
      for (const x of k) if (typeof rec[x] === "string" && rec[x]) return rec[x] as string;
      return undefined;
    };
    const url = s("url", "permalink", "link", "snapshot");
    const at = s("at", "date", "created_at", "published", "time", "archived_at");
    const by = s("by", "author", "by_handle", "username", "screen_name", "user", "handle", "by_name");
    for (const [k, v] of Object.entries(rec)) {
      const p = path ? `${path}.${k}` : k;
      if (SKIP_PATH.test(p)) continue;
      if (typeof v === "string") {
        const bio = BIO_KEYS.test(k);
        if (!bio && !TEXT_KEYS.test(k)) continue;
        let txt = undouble(v);
        if (txt.length < 6 || (!bio && /^https?:\/\/\S+$/.test(txt))) continue;
        if ((bio || /^desc/i.test(k)) && txt.length < 400 && isBoilerplate(txt)) continue; // تعريف المنصة نفسها لا سيرة الهدف
        // روابط مخفية خلف كلمة («اضغط هنا») ترد في قائمة links لا في النص
        if (Array.isArray(rec.links) && POSTISH.test(path)) {
          const hidden = (rec.links as unknown[]).filter((x): x is string => typeof x === "string" && /^https?:/.test(x) && !txt.includes(x.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "").slice(0, 60)));
          if (hidden.length) txt += `\n${hidden.slice(0, 12).join("\n")}`;
        }
        const key = txt.slice(0, 300);
        if (seen.has(key)) continue;
        const others = OTHERS_PATH.test(path) || (by && POSTISH.test(path) && me && lowHandle(by) !== me && !lowHandle(by).includes(me) && !me.includes(lowHandle(by)) && /^[@A-Za-z0-9_.-]+$/.test(by));
        let kind: TextKind;
        if (others) kind = "other";
        else if (isPage) kind = bio ? "bio" : "page";
        else if (bio || (/^(description|desc|title)$/i.test(k) && (path === "" || /profile|channel|account|user$/i.test(path)) && !POSTISH.test(path))) kind = /^title$/i.test(k) ? "page" : "bio";
        else kind = "own_post";
        if (/^title$/i.test(k) && kind !== "own_post") continue; // عناوين الصفحات تُقرأ في وحداتها
        seen.add(key);
        budget -= txt.length;
        out.push({ text: txt.slice(0, 20_000), kind, url: url && /^https?:/.test(url) ? url : undefined, at, by, path: p });
      } else if (v && typeof v === "object") walk(v, p, depth + 1);
    }
  };
  walk(data, "", 0);
  return out.slice(0, 600);
}

export const PLATFORM_OF_TYPE: Record<string, string> = {
  x_account: "x_account", tiktok_account: "tiktok_account", instagram_account: "instagram_account", telegram_account: "telegram_account", youtube_channel: "youtube_channel", facebook_account: "facebook_account", bluesky_account: "bluesky_account", github_account: "github_account",
};

export interface TextIntel {
  texts: number;
  own_texts: number;
  chars: number;
  findings: { type: string; value: string; label?: string; how: string; quote: string; url?: string; at?: string; times: number; from: TextKind; certainty: number; accepted: boolean; related_as?: string }[];
  facts: (Fact & { url?: string })[];
  hashtags: { tag: string; count: number }[];
  links: string[];
  short_links?: { url: string; own: boolean; quote: string; from: TextKind; resolved?: string }[];
}

const KIND_AR: Record<TextKind, string> = { bio: "السيرة", own_post: "منشور للهدف", other: "نص كتبه آخرون", page: "نص الصفحة", ocr: "نص داخل صورة", search: "نص بجوار ذكر الهدف" };
const BASE: Record<TextKind, number> = { bio: 82, own_post: 62, page: 54, ocr: 60, search: 54, other: 40 };

function editNear(a: string, b: string): boolean {
  if (!a || !b || a === b) return a === b && a.length > 0;
  const n = (s: string) => s.toLowerCase().replace(/[_.\-]/g, "").replace(/0/g, "o").replace(/[1il|]/g, "l");
  const x = n(a);
  const y = n(b);
  if (x === y) return true;
  if (Math.min(x.length, y.length) >= 6 && (x.includes(y) || y.includes(x))) return true;
  if (Math.abs(x.length - y.length) > 1 || Math.min(x.length, y.length) < 6) return false;
  let i = 0;
  let j = 0;
  let d = 0;
  while (i < x.length && j < y.length) {
    if (x[i] === y[j]) { i++; j++; continue; }
    if (++d > 1) return false;
    if (x.length > y.length) i++;
    else if (y.length > x.length) j++;
    else { i++; j++; }
  }
  return true;
}

/** يحوّل نصوصاً منسوبة إلى مرشّحين بدرجات تعكس: من الكاتب · هل أعلن أنه يخصه · كم مرة تكرر */
export function mineItems(items: TextItem[], o: { platformType?: string; countries?: CountryCode[]; handle?: string; trusted?: boolean; origin?: Origin; tag?: string }): { candidates: Candidate[]; intel: TextIntel } {
  type Agg = Finding & { times: number; from: TextKind; url?: string; at?: string };
  const agg = new Map<string, Agg>();
  const intel: TextIntel = { texts: items.length, own_texts: items.filter((x) => x.kind === "bio" || x.kind === "own_post").length, chars: 0, findings: [], facts: [], hashtags: [], links: [] };
  const tags = new Map<string, number>();
  const links = new Set<string>();
  const short = new Map<string, NonNullable<TextIntel["short_links"]>[number]>();
  const me = (o.handle ?? "").toLowerCase();
  // تلميح البلد من كل نصوص الهدف مجتمعة (علم في السيرة يفسّر رقماً محلياً في منشور)
  const own = items.filter((x) => x.kind !== "other").map((x) => x.text).join("\n").slice(0, 80_000);
  const countries = [...new Set([...(o.countries ?? []), ...countryHints(items.filter((x) => x.kind === "bio").map((x) => x.text).join("\n")), ...countryHints(own).slice(0, 2)])];
  for (const it of items) {
    intel.chars += it.text.length;
    const m = mineText(it.text, { platformType: o.platformType, countries, kind: it.kind });
    // نتيجة بحث أو صفحة تسرد 3 عناوين بريد أو 4 أرقام فأكثر = قائمة (مشرفو حزمة، دليل موظفين) لا بيانات شخص واحد
    const listed = it.kind === "search" || it.kind === "page" ? { email: m.findings.filter((x) => x.type === "email").length >= 3, phone: m.findings.filter((x) => x.type === "phone").length >= 4 } : null;
    for (const f of m.findings) {
      const h = lowHandle(f.data?.handle ?? f.value);
      if (listed && ((f.type === "email" && listed.email) || (f.type === "phone" && listed.phone)) && !(me && editNear(h.split("@")[0], me.split("@")[0]))) continue;
      if (me && h === me && (f.type === o.platformType || f.type === "username")) continue; // الهدف نفسه على منصته
      // صفحة github.io مذكورة عرضاً في صفحة أو نتيجة بحث تخص مشروعاً آخر، ما لم يشبه صاحبها الهدف
      if (/github\.io/.test(f.how) && (it.kind === "search" || it.kind === "page" || it.kind === "other") && !editNear(h, me)) continue;
      const k = `${f.type}:${f.value.toLowerCase()}`;
      const ex = agg.get(k);
      if (!ex) agg.set(k, { ...f, times: 1, from: it.kind, url: it.url, at: it.at });
      else {
        ex.times++;
        ex.own ||= f.own && it.kind !== "other";
        if (BASE[it.kind] > BASE[ex.from]) Object.assign(ex, { from: it.kind, quote: f.quote, url: it.url, at: it.at, how: f.how });
        ex.certainty = Math.max(ex.certainty, f.certainty);
        ex.credit = ex.credit && f.credit;
      }
    }
    if (it.kind !== "other") {
      for (const f of m.facts) if (!intel.facts.some((x) => x.kind === f.kind && x.value === f.value)) intel.facts.push({ ...f, url: it.url });
      for (const h of m.hashtags) tags.set(h, (tags.get(h) ?? 0) + 1);
      for (const l of m.links) links.add(l);
      for (const x of m.short) if (!short.has(x.url)) short.set(x.url, { ...x, from: it.kind });
    }
  }

  const candidates: Candidate[] = [];
  for (const f of agg.values()) {
    const mine = f.from === "bio" || f.from === "own_post";
    const isAcct = f.type === "username" || f.type.endsWith("_account") || f.type === "youtube_channel" || f.type === "account";
    const hv = lowHandle(f.data?.handle ?? f.value);
    const like = isAcct && me ? editNear(hv, me) : false;
    let conf = BASE[f.from];
    let origin: Origin = f.from === "search" ? "search" : f.from === "other" ? "engage" : (o.origin ?? "link");
    let corroborated = false;
    if (f.own && f.from !== "other") conf += f.from === "bio" ? 2 : 10;
    if (f.times >= 2 && f.from !== "other") conf += Math.min(10, (f.times - 1) * 4);
    if (like) conf += 10;
    conf -= Math.round((92 - Math.min(92, f.certainty)) * 0.35);

    if (isAcct && f.data?.mention && !f.own && !like) {
      // إشارة عادية لحساب: علاقة لا هوية — تُقبل حين تتكرر أو ترد في السيرة
      conf = f.from === "bio" ? 60 : f.times >= 3 ? 60 : f.times === 2 ? 52 : 40;
      origin = "engage";
    } else if (isAcct && f.from === "bio" && (f.own || like) && !f.relatedAs && !f.credit && o.trusted) corroborated = !f.data?.mention || like || f.own;
    if ((f.type === "domain" || f.type === "url") && f.from === "own_post" && !f.own && f.times < 2) {
      const h = hostOf(f.data?.url ? String(f.data.url) : `https://${f.value}`);
      const isTransientMediaOrShop =
        /(^|\.)(wikipedia\.org|bbc\.(com|co\.uk)|cnn\.com|aljazeera\.net|alarabiya\.net|skynewsarabia\.com|sabq\.org|okaz\.com\.sa|nytimes\.com|theguardian\.com|reuters\.com|bloomberg\.com|forbes\.com|amazon\.[a-z.]+|amzn\.to|noon\.com|aliexpress\.com|ebay\.com|apple\.com|google\.com|spotify\.com|soundcloud\.com|netflix\.com|shahid\.mbc\.net)$/i.test(h);
      // نطاق مستقل/شخصي يكتبه الهدف في منشوره الخاص (مثل ant.gav.ac) لا يُسقط كخبر عابر
      conf = isTransientMediaOrShop || f.type === "url" ? 40 : Math.max(56, conf - 6);
    }
    if (f.type === "domain" && f.from === "page") {
      const h = hostOf(`https://${f.value}`);
      const isTransient = /(^|\.)(wikipedia\.org|bbc\.|cnn\.|aljazeera\.|alarabiya\.|amazon\.|google\.|apple\.|cloudflare\.|w3\.org|schema\.org|creativecommons\.org|mozilla\.org|fonts\.|jsdelivr\.|unpkg\.)/i.test(h);
      conf = o.trusted && !isTransient && f.own ? Math.max(58, conf) : 40;
    }
    // رابط عابر بجوار ذكر الهدف في صفحة غيره: لا يُعدّ من بياناته إلا بتسمية صريحة أو تكرار أو تشابه المعرّف
    if (f.from === "search" && /^رابط (?:في|مكتوب)/.test(f.how) && !f.own && !like && f.times < 2) conf = 40;
    if (f.relatedAs) {
      conf = Math.min(conf, 58);
      origin = "engage";
    }
    // «حساب اخوي @x»: علاقة معلنة تستحق فرعاً مستقلاً حتى من ذكر واحد
    if (f.relatedAs && !f.credit && f.from !== "other") conf = Math.max(conf, 54);
    if (f.credit) conf = Math.min(conf, 42);
    if (f.type === "name" && !f.own) conf = Math.min(conf, 56);
    if (f.type === "location") conf = Math.min(conf, f.own ? 72 : 52);
    if (f.from === "other" && f.times >= 2 && (f.type === "phone" || f.type === "email")) conf = 50;
    if (o.trusted === false) conf -= 8;
    conf = Math.max(20, Math.min(90, conf));
    const accepted = conf >= 48;
    intel.findings.push({ type: f.type, value: f.value, label: f.label, how: f.how, quote: f.quote, url: f.url, at: f.at, times: f.times, from: f.from, certainty: f.certainty, accepted, related_as: f.relatedAs });
    if (!accepted) continue;
    candidates.push({
      type: f.type,
      value: f.value,
      label: f.label,
      relation: `${o.tag ? `${o.tag}: ` : ""}${f.relatedAs ? `شخص مرتبط (${f.relatedAs}) — ` : ""}${f.how} — ${KIND_AR[f.from]}${f.times > 1 ? ` (${f.times}×)` : ""}`,
      confidence: conf,
      origin,
      corroborated: corroborated || undefined,
      ...(f.type === "location" ? { terminal: true } : {}),
      data: {
        ...(f.data ?? {}),
        evidence: { quote: f.quote, url: f.url, at: f.at, from: KIND_AR[f.from], times: f.times },
        ...(f.relatedAs ? { related_as: f.relatedAs } : {}),
        ...(corroborated ? { declared_in_bio: true } : {}),
      },
    });
  }
  intel.findings.sort((a, b) => Number(b.accepted) - Number(a.accepted) || b.certainty - a.certainty);
  intel.findings = intel.findings.slice(0, 80);
  intel.facts = intel.facts.slice(0, 20);
  intel.links = [...links].slice(0, 40);
  if (short.size) intel.short_links = [...short.values()].sort((a, b) => Number(b.from === "bio") - Number(a.from === "bio") || Number(b.own) - Number(a.own)).slice(0, 20);
  intel.hashtags = [...tags.entries()].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count).slice(0, 25);
  return { candidates, intel };
}

/** يفكّ الروابط المختصرة (t.co · bit.ly · vm.tiktok · خرائط) إلى وجهتها الحقيقية ثم يصنّف الوجهة */
export async function expandShortLinks(list: NonNullable<TextIntel["short_links"]>, o: { signal?: AbortSignal; trusted: boolean; max?: number }): Promise<Candidate[]> {
  const out: Candidate[] = [];
  await Promise.all(
    list.slice(0, o.max ?? 8).map(async (l) => {
      const r = await http(l.url, { timeout: 7000, signal: o.signal, maxBytes: 60_000, headers: { "user-agent": UA } }).catch(() => null);
      if (!r) return;
      let dest = r.url;
      if (hostOf(dest) === hostOf(l.url)) dest = r.text.match(/(?:url=|location\.(?:replace|href)\s*[=(]\s*)["']?(https?:\/\/[^"'<>\s)]+)/i)?.[1]?.replace(/&amp;/g, "&") ?? "";
      if (!dest || hostOf(dest) === hostOf(l.url) || /\/(?:consent|sorry)\b/.test(dest)) return;
      l.resolved = dest.replace(/([?&])(?:utm_\w+|fbclid|igshid|_t|_r|share_\w+)=[^&]*/g, "$1").replace(/[?&]+$/, "");
      const data = { url: l.resolved, short_url: l.url, evidence: { quote: l.quote, from: KIND_AR[l.from] } };
      const own = l.own && (l.from === "bio" || l.from === "own_post");
      const conf = (l.from === "bio" ? 80 : own ? 68 : 44) - (o.trusted ? 0 : 10);
      const geo = mineText(l.resolved, { kind: "page" }).findings.find((f) => f.type === "location");
      if (geo) out.push({ type: "location", value: geo.value, relation: `إحداثيات من رابط خريطة — ${KIND_AR[l.from]}`, confidence: Math.max(52, conf - 8), origin: "link", terminal: true, data: { ...geo.data, ...data } });
      const c = urlToCandidate(l.resolved, conf, own || l.from === "bio" ? "link" : "engage", `رابط مختصر فُكّ — ${KIND_AR[l.from]}`, data);
      if (c && conf >= 48) out.push(c);
    }),
  );
  return out;
}

export interface HarvestEntity {
  type: string;
  value: string;
  data: Record<string, unknown>;
  depth: number;
}

/** نقطة الدخول للمُشغّل: ينقّب نتيجة أي وحدة محتوى ويعيد مرشّحين مدموجين مع ما أخرجته الوحدة نفسها */
export function harvestModule(moduleId: string, entity: HarvestEntity, data: unknown, existing: Candidate[]): { candidates: Candidate[]; intel: TextIntel } | null {
  if (NO_HARVEST.has(moduleId) || !data || typeof data !== "object" || (data as { skipped?: unknown }).skipped) return null;
  if (!(entity.type === "url" || entity.type === "domain" || entity.type === "account" || entity.type === "username" || entity.type.endsWith("_account") || entity.type === "youtube_channel")) return null;
  const items = collectTexts(data, entity);
  if (!items.length) return null;
  const loc = [entity.data?.location, entity.data?.country, entity.data?.locationCreated].filter((x) => typeof x === "string").join(" ");
  const trusted = entity.depth === 0 || entity.data?.corroborated === true;
  const { candidates, intel } = mineItems(items, {
    platformType: PLATFORM_OF_TYPE[entity.type],
    countries: countryHints(loc),
    handle: entity.type === "url" || entity.type === "domain" ? undefined : lowHandle(classifyUrl(entity.value)?.handle ?? entity.value),
    trusted,
    origin: /archive|wayback/.test(moduleId) ? "archive" : "link",
  });
  // حساب ثبت أنه لشخص آخر يحمل المعرّف نفسه: تُعرض مستخرجاته ولا تتفرّع
  if (entity.data?.collision_warning && !trusted) return { candidates: existing, intel };
  return { candidates: mergeCandidates(existing, candidates), intel };
}

/** دمج: مرشّح الوحدة يبقى مرجعاً (نوعه/تأكيده)، ويُضاف إليه الدليل النصي وأعلى ثقة */
export function mergeCandidates(existing: Candidate[], extra: Candidate[]): Candidate[] {
  const key = (c: Candidate) => `${c.type}:${String(c.value).toLowerCase()}`;
  const byKey = new Map(existing.map((c) => [key(c), c] as const));
  const merged = [...existing];
  for (const c of extra) {
    const ex = byKey.get(key(c));
    if (ex) {
      ex.confidence = Math.max(ex.confidence, c.confidence);
      if (c.corroborated) ex.corroborated = true;
      if ((ex.origin === "engage" || ex.origin === "search") && c.origin === "link") ex.origin = "link";
      ex.data = { ...(c.data ?? {}), ...(ex.data ?? {}) };
    } else {
      merged.push(c);
      byKey.set(key(c), c);
    }
  }
  return merged;
}


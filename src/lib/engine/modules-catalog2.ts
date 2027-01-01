// وحدات الكتالوج — الدفعتان 2 و3
// #50-52/#56 waymore·gau·waybackurls·Unfurl · #40-44 digga/InternetDB/passive-9/theHarvester/subfinder · #45 dnstwist
// #75-79/#82 ExifTool·ImageHash·imagededup·Sherloq(ELA)·CompreFace·image-osint(EOI) · #18/#19/#33/#34/#83-88 أسماء عربية وتوليفات
// #61/#63/#64 yt-dlp·scrapetube·transcripts · #36/#101/#103/#104 GitLeak·Gitcolombo · #53/#89-91 waybackpack·changedetection·github_monitor·Vacato
import crypto from "node:crypto";
import dns from "node:dns/promises";
import exifr from "exifr";
import { desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { watchSnapshots } from "@/db/schema";
import { decodeEntities } from "@/lib/format";
import { dedupeCandidates, stripTags, textCandidates } from "./helpers";
import { ghHeaders } from "./modules-social";
import { fail, ok, type Candidate, type ModuleDef } from "./types";
import { computeImageFingerprints, extractPersonNamesFromDisplay, getJson, http, pool } from "./util";

const HOST_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9\-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/i;

/* =============================== #56 Unfurl =============================== */

export interface Unfurled {
  scheme: string;
  host: string;
  subdomain: string;
  registrable: string;
  tld: string;
  path: string[];
  ext: string | null;
  params: Record<string, string>;
  fragment: string;
}

const MULTI_TLD = /\.(co|com|net|org|gov|edu|ac)\.[a-z]{2}$/i;

export function unfurl(raw: string): Unfurled | null {
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    const parts = host.split(".");
    const n = MULTI_TLD.test(host) ? 3 : 2;
    const registrable = parts.slice(-n).join(".");
    const segs = u.pathname.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
    const last = segs[segs.length - 1] ?? "";
    const ext = /\.([a-z0-9]{1,6})$/i.exec(last)?.[1]?.toLowerCase() ?? null;
    return {
      scheme: u.protocol.replace(":", ""),
      host,
      subdomain: parts.slice(0, -n).join("."),
      registrable,
      tld: parts.slice(-(n - 1)).join("."),
      path: segs,
      ext,
      params: Object.fromEntries(u.searchParams.entries()),
      fragment: u.hash.replace(/^#/, ""),
    };
  } catch {
    return null;
  }
}

/* =============================== #50-52 url_harvest =============================== */

const DOC_EXT = new Set(["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "csv", "txt", "rtf"]);
const IMG_EXT = new Set(["jpg", "jpeg", "png", "gif", "webp", "svg", "bmp"]);

const urlHarvest: ModuleDef = {
  id: "url_harvest",
  name: "waymore/gau: حصاد الروابط التاريخية (Wayback · CommonCrawl · OTX · URLScan) + Unfurl",
  category: "archive",
  accepts: ["domain"],
  collect: "archive",
  description:
    "يجمع كل الروابط المعروفة للنطاق من 4 مصادر بلا مفاتيح (نهج waymore/gau/waybackurls)، ويفكّكها بـUnfurl إلى نطاقات فرعية ومسارات ومعاملات وامتدادات، ويعزل الوثائق والصفحات الشخصية والبريد الظاهر في الروابط.",
  async run(ctx) {
    const d = ctx.entity.value.toLowerCase();
    if (!HOST_RE.test(d)) return fail("نطاق غير صالح");
    const sources: Record<string, number> = {};
    const urls = new Set<string>();
    const add = (src: string, list: string[]) => {
      sources[src] = list.length;
      for (const u of list) if (/^https?:\/\//i.test(u)) urls.add(u.split("#")[0]);
    };
    await Promise.all([
      (async () => {
        const r = await http(`https://web.archive.org/cdx/search/cdx?url=*.${d}/*&output=json&fl=original&collapse=urlkey&limit=3000`, { trusted: true, timeout: 30000, signal: ctx.signal, maxBytes: 6_000_000 }).catch(() => null);
        try {
          const rows = JSON.parse(r?.text ?? "[]") as string[][];
          add("wayback", rows.slice(1).map((x) => x[0]));
        } catch {
          sources.wayback = -1;
        }
      })(),
      (async () => {
        const info = await getJson<{ "cdx-api"?: string }[]>("https://index.commoncrawl.org/collinfo.json", { trusted: true, timeout: 10000, signal: ctx.signal }).catch(() => null);
        const api = info?.data?.[0]?.["cdx-api"];
        if (!api) return void (sources.commoncrawl = -1);
        const r = await http(`${api}?url=*.${d}&output=json&fl=url&limit=1500`, { trusted: true, timeout: 25000, signal: ctx.signal, maxBytes: 5_000_000 }).catch(() => null);
        const list = (r?.text ?? "").split("\n").map((l) => {
          try {
            return (JSON.parse(l) as { url?: string }).url ?? "";
          } catch {
            return "";
          }
        });
        add("commoncrawl", list.filter(Boolean));
      })(),
      (async () => {
        const r = await getJson<{ url_list?: { url: string }[] }>(`https://otx.alienvault.com/api/v1/indicators/domain/${d}/url_list?limit=500&page=1`, { trusted: true, timeout: 20000, signal: ctx.signal }).catch(() => null);
        if (!r?.data) return void (sources.otx = -1);
        add("otx", (r.data.url_list ?? []).map((x) => x.url));
      })(),
      (async () => {
        const r = await getJson<{ results?: { page?: { url?: string } }[] }>(`https://urlscan.io/api/v1/search/?q=domain:${d}&size=200`, { trusted: true, timeout: 15000, signal: ctx.signal }).catch(() => null);
        if (!r?.data) return void (sources.urlscan = -1);
        add("urlscan", (r.data.results ?? []).map((x) => x.page?.url ?? ""));
      })(),
    ]);

    const subdomains: Record<string, number> = {};
    const extensions: Record<string, number> = {};
    const params: Record<string, number> = {};
    const documents: string[] = [];
    const images: string[] = [];
    const emails = new Set<string>();
    const profilePaths = new Set<string>();
    for (const u of urls) {
      const f = unfurl(u);
      if (!f || !(f.host === d || f.host.endsWith(`.${d}`))) continue;
      if (f.subdomain && f.subdomain !== "www") subdomains[f.host] = (subdomains[f.host] ?? 0) + 1;
      if (f.ext) extensions[f.ext] = (extensions[f.ext] ?? 0) + 1;
      for (const k of Object.keys(f.params)) params[k] = (params[k] ?? 0) + 1;
      if (f.ext && DOC_EXT.has(f.ext) && documents.length < 60) documents.push(u);
      if (f.ext && IMG_EXT.has(f.ext) && images.length < 40) images.push(u);
      for (const m of decodeURIComponent(u).match(/[A-Z0-9._%+\-]+@[A-Z0-9.\-]+\.[A-Z]{2,}/gi) ?? []) emails.add(m.toLowerCase());
      const p0 = f.path[0]?.toLowerCase();
      if (p0 && /^(~|@|u|user|users|author|profile|people|team|staff|members?)$/.test(p0) && f.path[1]) profilePaths.add(`${f.host}/${f.path[0]}/${f.path[1]}`);
    }
    const cands: Candidate[] = [];
    for (const doc of documents.slice(0, 12)) {
      cands.push({ type: "url", value: doc, relation: "وثيقة مؤرشفة على النطاق", confidence: 50, origin: "archive", terminal: true, data: { kind: "document", via: "url_harvest" } });
    }
    for (const e of Array.from(emails).filter((x) => x.endsWith(`@${d}`) || x.endsWith(`.${d}`)).slice(0, 5)) {
      cands.push({ type: "email", value: e, relation: "بريد ظاهر في روابط النطاق المؤرشفة", confidence: 58, origin: "archive", data: { via: "url_harvest" } });
    }
    const top = (o: Record<string, number>, n: number) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => ({ k, n: v }));
    return ok(
      {
        domain: d,
        sources,
        total_unique_urls: urls.size,
        subdomains: top(subdomains, 50),
        extensions: top(extensions, 25),
        parameters: top(params, 40),
        documents,
        images,
        emails_in_urls: Array.from(emails).slice(0, 30),
        profile_paths: Array.from(profilePaths).slice(0, 40),
        sample_urls: Array.from(urls).slice(0, 80),
      },
      dedupeCandidates(cands),
      { engine: "wayback+commoncrawl+otx+urlscan" },
    );
  },
};

/* =============================== #40-44 subdomain_passive (9 مصادر) =============================== */

const subdomainPassive: ModuleDef = {
  id: "subdomain_passive",
  name: "نطاقات فرعية سلبية (9 مصادر) + InternetDB — نهج digga/subfinder/theHarvester",
  category: "infra",
  accepts: ["domain"],
  collect: "infra",
  description:
    "يستعلم 9 مصادر مجانية متوازية (crt.sh · CertSpotter · HackerTarget · AnubisDB · OTX · URLScan · Wayback · RapidDNS · ThreatMiner) دون إرسال بايت واحد للهدف، ثم يحلّ العناوين ويستعلم Shodan InternetDB بلا مفتاح (منافذ/وسوم/CPE).",
  async run(ctx) {
    const d = ctx.entity.value.toLowerCase();
    if (!HOST_RE.test(d)) return fail("نطاق غير صالح");
    const per: Record<string, number> = {};
    const all = new Set<string>();
    const norm = (h: string) => h.trim().toLowerCase().replace(/^\*\./, "").replace(/\.$/, "");
    const push = (src: string, hosts: string[]) => {
      const ok2 = hosts.map(norm).filter((h) => h && (h === d || h.endsWith(`.${d}`)) && HOST_RE.test(h));
      per[src] = new Set(ok2).size;
      ok2.forEach((h) => all.add(h));
    };
    const o = { trusted: true, timeout: 20000, signal: ctx.signal } as const;
    await Promise.all([
      getJson<{ name_value?: string }[]>(`https://crt.sh/?q=%25.${d}&output=json`, { ...o, timeout: 30000, maxBytes: 8_000_000 })
        .then((r) => push("crt.sh", (r.data ?? []).flatMap((x) => (x.name_value ?? "").split("\n"))))
        .catch(() => (per["crt.sh"] = -1)),
      getJson<{ dns_names?: string[] }[]>(`https://api.certspotter.com/v1/issuances?domain=${d}&include_subdomains=true&expand=dns_names`, o)
        .then((r) => push("certspotter", (r.data ?? []).flatMap((x) => x.dns_names ?? [])))
        .catch(() => (per.certspotter = -1)),
      http(`https://api.hackertarget.com/hostsearch/?q=${d}`, o)
        .then((r) => push("hackertarget", /error|API count/i.test(r.text) ? [] : r.text.split("\n").map((l) => l.split(",")[0])))
        .catch(() => (per.hackertarget = -1)),
      getJson<string[]>(`https://jldc.me/anubis/subdomains/${d}`, o)
        .then((r) => push("anubis", Array.isArray(r.data) ? r.data : []))
        .catch(() => (per.anubis = -1)),
      getJson<{ passive_dns?: { hostname?: string }[] }>(`https://otx.alienvault.com/api/v1/indicators/domain/${d}/passive_dns`, o)
        .then((r) => push("otx", (r.data?.passive_dns ?? []).map((x) => x.hostname ?? "")))
        .catch(() => (per.otx = -1)),
      getJson<{ results?: { page?: { domain?: string } }[] }>(`https://urlscan.io/api/v1/search/?q=domain:${d}&size=200`, o)
        .then((r) => push("urlscan", (r.data?.results ?? []).map((x) => x.page?.domain ?? "")))
        .catch(() => (per.urlscan = -1)),
      http(`https://web.archive.org/cdx/search/cdx?url=*.${d}&fl=original&collapse=urlkey&limit=2000`, { ...o, timeout: 25000, maxBytes: 4_000_000 })
        .then((r) =>
          push(
            "wayback",
            r.text.split("\n").map((l) => {
              try {
                return new URL(l.trim()).hostname;
              } catch {
                return "";
              }
            }),
          ),
        )
        .catch(() => (per.wayback = -1)),
      http(`https://rapiddns.io/subdomain/${d}?full=1`, o)
        .then((r) => push("rapiddns", Array.from(r.text.matchAll(/<td>([a-z0-9.\-]+)<\/td>/gi)).map((m) => m[1])))
        .catch(() => (per.rapiddns = -1)),
      getJson<{ results?: string[] }>(`https://api.threatminer.org/v2/domain.php?q=${d}&rt=5`, o)
        .then((r) => push("threatminer", r.data?.results ?? []))
        .catch(() => (per.threatminer = -1)),
    ]);
    const subs = Array.from(all).sort();
    const resolved: { host: string; ips: string[]; cnames?: string[] }[] = [];
    await pool(subs.slice(0, 60), 12, async (h) => {
      const [ips, cnames] = await Promise.all([
        dns.resolve4(h).catch(() => [] as string[]),
        dns.resolveCname(h).catch(() => [] as string[]),
      ]);
      if (ips.length || cnames.length) resolved.push({ host: h, ips, ...(cnames.length ? { cnames } : {}) });
    });
    const uniqIps = Array.from(new Set(resolved.flatMap((r) => r.ips))).slice(0, 12);
    const internetdb: Record<string, unknown>[] = [];
    await pool(uniqIps, 4, async (ip) => {
      const r = await getJson<{ ports?: number[]; tags?: string[]; cpes?: string[]; hostnames?: string[] }>(`https://internetdb.shodan.io/${ip}`, { trusted: true, timeout: 10000, signal: ctx.signal }).catch(() => null);
      if (r?.data) internetdb.push({ ip, ports: r.data.ports, tags: r.data.tags, cpes: r.data.cpes?.slice(0, 10), hostnames: r.data.hostnames?.slice(0, 10) });
    });
    const cands: Candidate[] = resolved
      .filter((r) => r.host !== d && r.host !== `www.${d}`)
      .slice(0, 10)
      .map((r) => ({ type: "domain", value: r.host, relation: "نطاق فرعي نشط (سلبي)", confidence: 52, origin: "infra" as const, terminal: true, data: { ips: r.ips, via: "subdomain_passive" } }));
    return ok(
      { domain: d, sources: per, sources_ok: Object.values(per).filter((v) => v >= 0).length, total: subs.length, subdomains: subs.slice(0, 400), resolved: resolved.slice(0, 60), internetdb },
      cands,
      { engine: "passive-9" },
    );
  },
};

/* =============================== #45 dnstwist (typosquat) =============================== */

const KEYBOARD: Record<string, string> = {
  q: "wa", w: "qesa", e: "wrds", r: "etfd", t: "rygf", y: "tuhg", u: "yijh", i: "uokj", o: "iplk", p: "ol",
  a: "qwsz", s: "awedxz", d: "serfcx", f: "drtgvc", g: "ftyhbv", h: "gyujnb", j: "huikmn", k: "jiolm", l: "kop",
  z: "asx", x: "zsdc", c: "xdfv", v: "cfgb", b: "vghn", n: "bhjm", m: "njk", "1": "2q", "2": "13wq", "3": "24ew", "0": "9p",
};
const HOMO: Record<string, string[]> = { a: ["à", "á", "ä", "ɑ"], e: ["é", "è", "ë"], i: ["1", "l", "í", "ı"], l: ["1", "i", "ł"], o: ["0", "ö", "ó"], s: ["5", "ş"], g: ["q"], m: ["rn", "nn"], w: ["vv"], d: ["cl"], u: ["ü", "ú"] };
const ALT_TLDS = ["com", "net", "org", "info", "co", "io", "me", "app", "xyz", "online", "site", "biz", "us", "uk", "de", "sa", "ae"];

export function permutations(domain: string): { kind: string; domain: string }[] {
  const parts = domain.split(".");
  const name = parts[0];
  const tld = parts.slice(1).join(".");
  const out = new Map<string, string>();
  const add = (kind: string, n: string, t = tld) => {
    if (!n || n === name || n.length < 2 || /^-|-$/.test(n)) return;
    const full = `${n}.${t}`;
    if (!out.has(full) && full !== domain) out.set(full, kind);
  };
  for (let i = 0; i < name.length; i++) {
    add("omission", name.slice(0, i) + name.slice(i + 1));
    add("repetition", name.slice(0, i) + name[i] + name.slice(i));
    if (i < name.length - 1) add("transposition", name.slice(0, i) + name[i + 1] + name[i] + name.slice(i + 2));
    for (const k of KEYBOARD[name[i]] ?? "") {
      add("replacement", name.slice(0, i) + k + name.slice(i + 1));
      add("insertion", name.slice(0, i) + k + name.slice(i));
    }
    for (const h of HOMO[name[i]] ?? []) if (/^[a-z0-9\-]+$/.test(h)) add("homoglyph", name.slice(0, i) + h + name.slice(i + 1));
    if (i > 0) add("hyphenation", `${name.slice(0, i)}-${name.slice(i)}`);
    const c = name.charCodeAt(i);
    for (let b = 0; b < 8; b++) {
      const ch = String.fromCharCode(c ^ (1 << b));
      if (/[a-z0-9]/.test(ch)) add("bitsquatting", name.slice(0, i) + ch + name.slice(i + 1));
    }
    if ("aeiou".includes(name[i])) for (const v of "aeiou") if (v !== name[i]) add("vowel-swap", name.slice(0, i) + v + name.slice(i + 1));
  }
  for (const ch of "abcdefghijklmnopqrstuvwxyz0123456789") add("addition", name + ch);
  for (const t of ALT_TLDS) if (t !== tld) add("tld-swap", name, t);
  for (const w of ["login", "secure", "account", "support", "my", "app", "online", "official"]) {
    add("dictionary", `${name}-${w}`);
    add("dictionary", `${w}-${name}`);
  }
  if (tld.includes(".")) add("subdomain", `${name}${tld.split(".")[0]}`, tld.split(".").slice(1).join("."));
  return Array.from(out.entries()).map(([domain2, kind]) => ({ kind, domain: domain2 }));
}

const typosquat: ModuleDef = {
  id: "typosquat",
  name: "dnstwist: كشف نطاقات التمويه (Typosquatting)",
  category: "infra",
  accepts: ["domain"],
  collect: "infra",
  description:
    "يولّد تباديل dnstwist (حذف · تكرار · تبديل · لوحة مفاتيح · homoglyph · bitsquatting · واصلة · حروف علّة · إضافة · TLD · قاموس) ويحلّ DNS لكل منها لكشف النطاقات المسجّلة (A/MX) — للتحقق من انتحال الهوية.",
  async run(ctx) {
    const d = ctx.entity.value.toLowerCase().replace(/^www\./, "");
    if (!HOST_RE.test(d)) return fail("نطاق غير صالح");
    const perms = permutations(d);
    const max = ctx.opts.scope.focus === "wide" ? 600 : ctx.opts.scope.focus === "balanced" ? 350 : 220;
    const sample = perms.slice(0, max);
    const registered: { domain: string; kind: string; a: string[]; mx: string[] }[] = [];
    await pool(sample, 24, async (p) => {
      if (ctx.signal.aborted) return;
      const a = await dns.resolve4(p.domain).catch(() => [] as string[]);
      const mx = a.length ? (await dns.resolveMx(p.domain).catch(() => [])).map((m) => m.exchange) : [];
      if (a.length) registered.push({ ...p, a, mx });
    });
    const byKind: Record<string, number> = {};
    for (const r of registered) byKind[r.kind] = (byKind[r.kind] ?? 0) + 1;
    return ok(
      {
        domain: d,
        focus: ctx.opts.scope.focus,
        permutations_total: perms.length,
        permutations_checked: sample.length,
        registered_count: registered.length,
        with_mx: registered.filter((r) => r.mx.length).length,
        by_kind: byKind,
        registered: registered.sort((a, b) => b.mx.length - a.mx.length).slice(0, 120),
        note: "نطاقات مسجّلة مشابهة — ليست بالضرورة خبيثة؛ تُراجع يدوياً (لا تُضاف ككيانات هوية).",
      },
      [],
      { engine: "dnstwist-native" },
    );
  },
};

/* =============================== #75-79/#82 image_forensics =============================== */

/** pHash: DCT 32×32 → أعلى 8×8 (عدا DC) مقارنة بالوسيط — مطابق لـImageHash.phash */
async function pHash(bytes: Uint8Array): Promise<string | null> {
  try {
    const sharp = (await import("sharp")).default;
    const raw = await sharp(Buffer.from(bytes), { failOn: "none" }).resize(32, 32, { fit: "fill" }).grayscale().raw().toBuffer();
    const N = 32;
    const dct: number[][] = [];
    const cos: number[][] = Array.from({ length: N }, (_, k) => Array.from({ length: N }, (_, n) => Math.cos((Math.PI / N) * (n + 0.5) * k)));
    for (let u = 0; u < 8; u++) {
      dct[u] = [];
      for (let v = 0; v < 8; v++) {
        let s = 0;
        for (let x = 0; x < N; x++) for (let y = 0; y < N; y++) s += raw[y * N + x] * cos[u][x] * cos[v][y];
        dct[u][v] = s;
      }
    }
    const vals: number[] = [];
    for (let u = 0; u < 8; u++) for (let v = 0; v < 8; v++) vals.push(dct[u][v]);
    const med = [...vals.slice(1)].sort((a, b) => a - b)[31];
    let bits = BigInt(0);
    for (const v of vals) bits = (bits << BigInt(1)) | (v > med ? BigInt(1) : BigInt(0));
    const out = bits.toString(16).padStart(16, "0");
    // بصمة صفراً (صورة مصمتة/تباين معدوم) ليست بصمة — تخزينها يُطابق كل الصور صفراً ببعضها
    return /^0+$/.test(out) ? null : out;
  } catch {
    return null;
  }
}

/** ELA (Error Level Analysis — Sherloq): إعادة ضغط JPEG بجودة 90 وقياس الفرق */
async function ela(bytes: Uint8Array): Promise<{ mean: number; max: number; p99: number } | null> {
  try {
    const sharp = (await import("sharp")).default;
    const base = sharp(Buffer.from(bytes), { failOn: "none" }).resize(512, 512, { fit: "inside", withoutEnlargement: true }).removeAlpha();
    const orig = await base.clone().raw().toBuffer({ resolveWithObject: true });
    const re = await sharp(await base.clone().jpeg({ quality: 90 }).toBuffer()).raw().toBuffer();
    const diffs: number[] = [];
    let sum = 0;
    let max = 0;
    for (let i = 0; i < Math.min(orig.data.length, re.length); i++) {
      const dlt = Math.abs(orig.data[i] - re[i]);
      sum += dlt;
      if (dlt > max) max = dlt;
      if (i % 7 === 0) diffs.push(dlt);
    }
    diffs.sort((a, b) => a - b);
    return { mean: Math.round((sum / orig.data.length) * 100) / 100, max, p99: diffs[Math.floor(diffs.length * 0.99)] ?? 0 };
  } catch {
    return null;
  }
}

/** كشف بيانات ملحقة بعد نهاية الملف (EOI في JPEG / IEND في PNG) — تقنية image-osint */
function trailingData(b: Uint8Array): { format: string; trailing_bytes: number; signature?: string } | null {
  if (b[0] === 0xff && b[1] === 0xd8) {
    for (let i = b.length - 2; i > 2; i--) {
      if (b[i] === 0xff && b[i + 1] === 0xd9) {
        const extra = b.length - (i + 2);
        if (extra <= 0) return { format: "JPEG", trailing_bytes: 0 };
        const tail = b.slice(i + 2, i + 10);
        const sig = tail[0] === 0x50 && tail[1] === 0x4b ? "ZIP (PK)" : tail[0] === 0x52 && tail[1] === 0x61 ? "RAR" : tail[0] === 0x25 && tail[1] === 0x50 ? "PDF" : tail[0] === 0xff && tail[1] === 0xd8 ? "JPEG مضمّن" : undefined;
        // نتجاهل حشو الأصفار الشائع
        const nonZero = b.slice(i + 2).some((x) => x !== 0);
        return { format: "JPEG", trailing_bytes: nonZero ? extra : 0, signature: sig };
      }
    }
  }
  if (b[0] === 0x89 && b[1] === 0x50) {
    const s = Buffer.from(b).lastIndexOf(Buffer.from("IEND"));
    if (s > 0) return { format: "PNG", trailing_bytes: Math.max(0, b.length - (s + 8)) };
  }
  return null;
}

const imageForensics: ModuleDef = {
  id: "image_forensics",
  name: "الطب الجنائي للصورة (ExifTool-كامل · pHash/dHash/aHash · ELA · بيانات بعد EOI · CompreFace)",
  category: "media",
  accepts: ["image"],
  collect: "media",
  description:
    "قراءة كل مقاطع البيانات الوصفية (EXIF/GPS/IPTC/XMP/ICC/JFIF) بنهج ExifTool، ثلاث بصمات إدراكية (pHash بنهج ImageHash + dHash + aHash) لكشف التكرارات القريبة، تحليل مستوى الخطأ ELA (Sherloq)، كشف بيانات مخفية بعد نهاية JPEG/PNG (image-osint)، وكشف الوجوه عبر CompreFace ذاتي الاستضافة إن ضُبط.",
  async run(ctx) {
    const url = ctx.entity.value;
    let r;
    try {
      r = await http(url, { timeout: 20000, signal: ctx.signal, maxBytes: 10_000_000, headers: { accept: "image/*,*/*;q=0.8" } });
    } catch (e) {
      return fail(e instanceof Error ? e.message : "network");
    }
    if (!r.ok || !r.bytes?.length) return fail(`HTTP ${r.status} — الصورة غير متاحة`);
    const b = r.bytes;
    const [fp, ph, el, meta] = await Promise.all([
      computeImageFingerprints(b),
      pHash(b),
      ela(b),
      exifr.parse(Buffer.from(b), { tiff: true, exif: true, gps: true, iptc: true, xmp: true, icc: true, jfif: true, ihdr: true, interop: true, makerNote: false, translateValues: true }).catch(() => null),
    ]);
    const md = (meta ?? {}) as Record<string, unknown>;
    const pick = (...k: string[]) => Object.fromEntries(k.filter((x) => md[x] != null).map((x) => [x, md[x] instanceof Date ? (md[x] as Date).toISOString() : md[x]]));
    const camera = pick("Make", "Model", "LensModel", "Software", "SerialNumber", "BodySerialNumber", "OwnerName", "Artist", "Copyright");
    const times = pick("DateTimeOriginal", "CreateDate", "ModifyDate", "OffsetTimeOriginal");
    const gps = md.latitude != null && md.longitude != null ? { lat: md.latitude, lon: md.longitude, map: `https://www.openstreetmap.org/?mlat=${md.latitude}&mlon=${md.longitude}#map=16/${md.latitude}/${md.longitude}` } : null;
    const iptc = pick("Byline", "Credit", "Source", "Headline", "Caption", "Keywords", "City", "Country", "ObjectName");
    const xmp = pick("CreatorTool", "creator", "title", "description", "Rights", "DocumentID", "OriginalDocumentID", "History");
    const trailing = trailingData(b);
    const elaFlag = el ? (el.p99 > 40 ? "تباين ضغط مرتفع — مراجعة احتمال تعديل محلي" : "تجانس ضغط طبيعي") : null;

    let faces: unknown = null;
    if (ctx.keys.COMPREFACE_URL && ctx.keys.COMPREFACE_KEY) {
      try {
        const fd = new FormData();
        fd.append("file", new Blob([Buffer.from(b)]), "img.jpg");
        const res = await fetch(`${ctx.keys.COMPREFACE_URL.replace(/\/+$/, "")}/api/v1/detection/detect?face_plugins=age,gender`, {
          method: "POST",
          headers: { "x-api-key": ctx.keys.COMPREFACE_KEY },
          body: fd,
          signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(20000)]),
        });
        const j = (await res.json()) as { result?: { box?: unknown; age?: unknown; gender?: unknown }[] };
        faces = { count: j.result?.length ?? 0, faces: (j.result ?? []).slice(0, 10) };
      } catch (e) {
        faces = { error: e instanceof Error ? e.message : "CompreFace error" };
      }
    }
    const enc = encodeURIComponent(url);
    return ok(
      {
        url,
        bytes: b.length,
        sha256: crypto.createHash("sha256").update(b).digest("hex"),
        md5: crypto.createHash("md5").update(b).digest("hex"),
        format: fp?.format,
        dimensions: fp ? `${fp.width}×${fp.height}` : null,
        hashes: { phash: ph, dhash: fp && !fp.uniform && !/^0+$/.test(fp.dhash) ? fp.dhash : undefined, ahash: fp && !fp.uniform && !/^0+$/.test(fp.ahash) ? fp.ahash : undefined, uniform_image: fp?.uniform },
        camera,
        timestamps: times,
        gps,
        iptc,
        xmp,
        icc: pick("ProfileDescription", "ProfileCreator", "DeviceManufacturer"),
        metadata_fields: Object.keys(md).length,
        metadata_stripped: Object.keys(md).length < 3,
        ela: el ? { ...el, verdict: elaFlag } : null,
        trailing_data: trailing,
        faces,
        reverse_search: {
          google_lens: `https://lens.google.com/uploadbyurl?url=${enc}`,
          bing: `https://www.bing.com/images/search?view=detailv2&iss=sbi&q=imgurl:${enc}`,
          yandex: `https://yandex.com/images/search?rpt=imageview&url=${enc}`,
          tineye: `https://tineye.com/search?url=${enc}`,
          search4faces: "https://search4faces.com/",
        },
      },
      [],
      { engine: "exifr-full+phash+ela+eoi", entityPatch: { phash: ph ?? undefined, dhash: fp && !fp.uniform && !/^0+$/.test(fp.dhash) ? fp.dhash : undefined, sha256: crypto.createHash("sha256").update(b).digest("hex") } },
    );
  },
};

/* =============================== #18/#19/#33/#34/#83-88 أسماء عربية وتوليفات =============================== */

const NAME_GROUPS: { ar: string[]; latin: string[] }[] = [
  { ar: ["محمد"], latin: ["Mohammed", "Muhammad", "Mohamed", "Mohammad", "Mohamad", "Muhammed", "Mohamad", "Mehmet", "Mouhamed"] },
  { ar: ["أحمد", "احمد"], latin: ["Ahmed", "Ahmad", "Ahmet", "Ahmid"] },
  { ar: ["محمود"], latin: ["Mahmoud", "Mahmood", "Mahmud"] },
  { ar: ["عبدالله", "عبد الله"], latin: ["Abdullah", "Abdallah", "Abdulla", "Abd Allah", "Abdellah"] },
  { ar: ["عبدالرحمن", "عبد الرحمن"], latin: ["Abdulrahman", "Abdelrahman", "Abdurrahman", "Abdul Rahman", "Abderrahmane"] },
  { ar: ["عبدالعزيز", "عبد العزيز"], latin: ["Abdulaziz", "Abdelaziz", "Abdul Aziz"] },
  { ar: ["علي"], latin: ["Ali", "Aly", "Alee"] },
  { ar: ["حسن"], latin: ["Hassan", "Hasan", "Hassane"] },
  { ar: ["حسين"], latin: ["Hussein", "Hussain", "Husain", "Hossein", "Houssein", "Husein"] },
  { ar: ["خالد"], latin: ["Khaled", "Khalid", "Khaleed", "Chaled"] },
  { ar: ["عمر"], latin: ["Omar", "Umar", "Omer", "Ömer"] },
  { ar: ["يوسف"], latin: ["Youssef", "Yousef", "Yusuf", "Youssouf", "Yousif", "Joseph"] },
  { ar: ["إبراهيم", "ابراهيم"], latin: ["Ibrahim", "Ebrahim", "Brahim", "Ibraheem"] },
  { ar: ["مصطفى"], latin: ["Mustafa", "Mostafa", "Moustafa", "Mustapha"] },
  { ar: ["سعيد"], latin: ["Saeed", "Said", "Saied", "Saïd"] },
  { ar: ["فاطمة"], latin: ["Fatima", "Fatma", "Fatemeh", "Fatimah"] },
  { ar: ["عائشة", "عايشة"], latin: ["Aisha", "Aysha", "Aicha", "Ayesha", "Aishah"] },
  { ar: ["مريم"], latin: ["Maryam", "Mariam", "Meryem", "Mariem"] },
  { ar: ["نور"], latin: ["Nour", "Noor", "Nur"] },
  { ar: ["سارة", "ساره"], latin: ["Sara", "Sarah"] },
  { ar: ["صالح"], latin: ["Saleh", "Salih", "Salah"] },
  { ar: ["فيصل"], latin: ["Faisal", "Faysal", "Fayssal"] },
  { ar: ["ناصر"], latin: ["Nasser", "Nasir", "Naser"] },
  { ar: ["طارق"], latin: ["Tariq", "Tarek", "Tarik", "Tareq"] },
  { ar: ["ياسر"], latin: ["Yasser", "Yasir", "Yaser"] },
  { ar: ["هشام"], latin: ["Hisham", "Hicham", "Hesham"] },
  { ar: ["جمال"], latin: ["Jamal", "Gamal", "Djamel"] },
  { ar: ["كريم"], latin: ["Karim", "Kareem", "Kerim"] },
  { ar: ["راشد"], latin: ["Rashid", "Rashed", "Rachid"] },
  { ar: ["منصور"], latin: ["Mansour", "Mansur", "Mansoor"] },
  { ar: ["ماجد"], latin: ["Majed", "Majid", "Maged"] },
  { ar: ["عادل"], latin: ["Adel", "Adil"] },
  { ar: ["وليد"], latin: ["Walid", "Waleed", "Oualid"] },
  { ar: ["قاسم"], latin: ["Qasim", "Kassem", "Kasim", "Qassem"] },
  { ar: ["رضا"], latin: ["Reda", "Rida", "Reza", "Ridha"] },
  { ar: ["سلمان"], latin: ["Salman", "Selman"] },
  { ar: ["سلطان"], latin: ["Sultan", "Soltan"] },
  { ar: ["زين"], latin: ["Zain", "Zein", "Zayn"] },
  { ar: ["حمد"], latin: ["Hamad", "Hamed"] },
  { ar: ["أمين", "امين"], latin: ["Amin", "Ameen", "Amine"] },
  { ar: ["بلال"], latin: ["Bilal", "Belal"] },
  { ar: ["عثمان"], latin: ["Othman", "Osman", "Uthman", "Usman"] },
  { ar: ["جعفر"], latin: ["Jafar", "Jaafar", "Djafar"] },
  { ar: ["زكريا"], latin: ["Zakaria", "Zakariya", "Zakariyya"] },
];

const AR_CHARS: Record<string, string[]> = {
  ا: ["a"], أ: ["a"], إ: ["i", "e"], آ: ["aa", "a"], ب: ["b"], ت: ["t"], ث: ["th", "s"], ج: ["j", "g", "dj"], ح: ["h"], خ: ["kh", "ch"],
  د: ["d"], ذ: ["dh", "z"], ر: ["r"], ز: ["z"], س: ["s"], ش: ["sh", "ch"], ص: ["s"], ض: ["d", "dh"], ط: ["t"], ظ: ["z", "dh"],
  ع: ["a", ""], غ: ["gh"], ف: ["f"], ق: ["q", "k", "g"], ك: ["k"], ل: ["l"], م: ["m"], ن: ["n"], ه: ["h"], و: ["ou", "w", "o", "u"],
  ي: ["i", "y", "ee"], ى: ["a"], ة: ["a", "ah"], ء: [""], ئ: ["e", "i"], ؤ: ["o", "u"], " ": [" "],
};

export function detectScript(s: string): string {
  if (/[\u0600-\u06FF]/.test(s)) return "arabic";
  if (/[\u0400-\u04FF]/.test(s)) return "cyrillic";
  if (/[\uAC00-\uD7AF]/.test(s)) return "hangul";
  if (/[\u4E00-\u9FFF]/.test(s)) return "cjk";
  return "latin";
}

/** إطار الساكنات (ISM): Mohammed/Muhammad → MHMD */
export function consonantSkeleton(s: string): string {
  return s
    .toUpperCase()
    .replace(/^(AL|EL|UL)[- ]?/i, "")
    .replace(/(KH|CH)/g, "K")
    .replace(/(SH)/g, "S")
    .replace(/(TH|DH)/g, "T")
    .replace(/GH/g, "G")
    .replace(/OU/g, "U")
    .replace(/[^A-Z]/g, "")
    .replace(/[AEIOUY]/g, "")
    .replace(/(.)\1+/g, "$1")
    .replace(/Q/g, "K");
}

function translitToken(tok: string, cap = 6): string[] {
  for (const g of NAME_GROUPS) if (g.ar.includes(tok)) return g.latin;
  let beams = [""];
  for (const ch of tok) {
    const opts = AR_CHARS[ch] ?? [ch];
    const next: string[] = [];
    for (const b of beams) for (const o of opts) next.push(b + o);
    beams = Array.from(new Set(next)).slice(0, cap * 3);
  }
  return beams.slice(0, cap).map((x) => x.charAt(0).toUpperCase() + x.slice(1));
}

function latinTokenVariants(tok: string): string[] {
  const low = tok.toLowerCase();
  for (const g of NAME_GROUPS) if (g.latin.some((l) => l.toLowerCase() === low)) return g.latin;
  const v = new Set([tok]);
  const rules: [RegExp, string][] = [
    [/^abdel/i, "Abdul"], [/^abdul/i, "Abdel"], [/^abd-?el-?/i, "Abdel"], [/^el-?/i, "Al-"], [/^al-?/i, "El-"], [/^al-?/i, ""],
    [/kh/i, "ch"], [/ch/i, "kh"], [/ou/i, "u"], [/u/i, "ou"], [/ee/i, "i"], [/i$/i, "y"], [/y$/i, "i"], [/q/i, "k"], [/k/i, "q"], [/ph/i, "f"],
  ];
  for (const [re, rep] of rules) if (re.test(tok)) v.add(tok.replace(re, rep).replace(/^./, (c) => c.toUpperCase()));
  return Array.from(v).filter(Boolean).slice(0, 8);
}

function cartesian(lists: string[][], cap = 40): string[] {
  let acc = [""];
  for (const l of lists) {
    const nxt: string[] = [];
    for (const a of acc) for (const x of l) nxt.push(a ? `${a} ${x}` : x);
    acc = nxt.slice(0, cap);
  }
  return acc;
}

const nameVariants: ModuleDef = {
  id: "name_variants",
  name: "توليفات الأسماء العربية↔اللاتينية + تباديل المعرّفات والبريد (Bellingcat · NAMINT · ISM · OpenLeads)",
  category: "name",
  accepts: ["name"],
  description:
    "يكشف خط الكتابة، يولّد تهجئات عربية↔لاتينية من قاموس الأسماء الشائعة وقواعد التوليف (Mohammed/Muhammad · Abdel/Abdul · El/Al · Kh/Ch)، يحسب إطار الساكنات (MHMD) لمطابقة الهوية، ويشتق أسماء مستخدمين (NAMINT) وبريداً مؤسسياً مصنّفاً found/pattern/guessed (OpenLeads) وروابط بحث جاهزة (Bellingcat).",
  async run(ctx) {
    const name = ctx.entity.value.trim().replace(/\s+/g, " ");
    const script = detectScript(name);
    const tokens = name.split(" ").filter(Boolean);
    let latinTokens: string[][];
    if (script === "arabic") {
      const joined: string[] = [];
      for (let i = 0; i < tokens.length; i++) {
        if ((tokens[i] === "عبد" || tokens[i] === "أبو" || tokens[i] === "ابو") && tokens[i + 1]) {
          joined.push(`${tokens[i]}${tokens[i] === "عبد" ? "" : " "}${tokens[i + 1]}`);
          i++;
        } else joined.push(tokens[i]);
      }
      latinTokens = joined.map((t) => {
        const al = /^ال/.test(t) && t.length > 3;
        const base = translitToken(al ? t.slice(2) : t);
        return al ? base.flatMap((b) => [`Al-${b}`, `El-${b}`, `Al${b.toLowerCase()}`, b]).slice(0, 6) : base;
      });
    } else {
      latinTokens = tokens.map(latinTokenVariants);
    }
    const variants = Array.from(new Set(cartesian(latinTokens, 60)));
    const arabicForms = script === "arabic" ? [name] : tokens.map((t) => NAME_GROUPS.find((g) => g.latin.some((l) => l.toLowerCase() === t.toLowerCase()))?.ar[0] ?? null);
    const skeletons = Array.from(new Set(variants.map((v) => v.split(" ").map(consonantSkeleton).join(" "))));

    const first = (latinTokens[0]?.[0] ?? tokens[0] ?? "").toLowerCase().replace(/[^a-z]/g, "");
    const last = (latinTokens[latinTokens.length - 1]?.[0] ?? tokens[tokens.length - 1] ?? "").toLowerCase().replace(/[^a-z]/g, "");
    const usernames =
      first && last && first !== last
        ? Array.from(new Set([`${first}${last}`, `${first}.${last}`, `${first}_${last}`, `${first}-${last}`, `${first[0]}${last}`, `${first[0]}.${last}`, `${first}${last[0]}`, `${last}${first}`, `${last}.${first}`, `${last}_${first}`, `${first}`, `${last}${first[0]}`]))
        : [first].filter(Boolean);

    // OpenLeads: تصنيف البريد found / pattern / guessed على نطاقات الهدف المؤكّدة
    const ents = await ctx.allEntities();
    const knownEmails = ents.filter((e) => e.type === "email").map((e) => e.value.toLowerCase());
    const domains = Array.from(ctx.anchor.domains).filter((d) => !/gmail|yahoo|hotmail|outlook|icloud|proton/i.test(d)).slice(0, 3);
    const patterns: Record<string, (f: string, l: string) => string> = {
      "first.last": (f, l) => `${f}.${l}`,
      firstlast: (f, l) => `${f}${l}`,
      flast: (f, l) => `${f[0]}${l}`,
      "f.last": (f, l) => `${f[0]}.${l}`,
      first: (f) => f,
      first_last: (f, l) => `${f}_${l}`,
      lastf: (f, l) => `${l}${f[0]}`,
    };
    const emailGuesses: { email: string; status: "found" | "pattern" | "guessed"; pattern: string }[] = [];
    for (const d of domains) {
      const seen = knownEmails.filter((e) => e.endsWith(`@${d}`));
      const observed = new Set<string>();
      for (const e of seen) {
        const local = e.split("@")[0].toLowerCase();
        // إصلاح v3: كشف دقيق لأنماط البريد المؤسسي (يميز first.last عن f.last ويدعم firstlast / flast / lastf)
        if (first && last) {
          for (const [p, fn] of Object.entries(patterns)) {
            if (local === fn(first, last)) observed.add(p);
          }
        }
        if (/^[a-z]{2,}\.[a-z]{2,}$/.test(local)) observed.add("first.last");
        else if (/^[a-z]\.[a-z]{2,}$/.test(local)) observed.add("f.last");
        else if (/^[a-z]{2,}_[a-z]{2,}$/.test(local)) observed.add("first_last");
      }
      if (!first || !last) continue;
      for (const [p, fn] of Object.entries(patterns)) {
        const em = `${fn(first, last)}@${d}`;
        emailGuesses.push({ email: em, status: knownEmails.includes(em) ? "found" : observed.has(p) ? "pattern" : "guessed", pattern: p });
      }
    }
    const top = variants.slice(0, 6);
    const q = (v: string) => encodeURIComponent(`"${v}"`);
    const searchLinks = top.map((v) => ({
      variant: v,
      google: `https://www.google.com/search?q=${q(v)}`,
      bing: `https://www.bing.com/search?q=${q(v)}`,
      duckduckgo: `https://duckduckgo.com/?q=${q(v)}`,
      yandex: `https://yandex.com/search/?text=${q(v)}`,
      vk: `https://vk.com/search?c%5Bq%5D=${encodeURIComponent(v)}&c%5Bsection%5D=people`,
      facebook: `https://www.facebook.com/search/people/?q=${encodeURIComponent(v)}`,
    }));
    return ok(
      {
        input: name,
        script,
        variants_count: variants.length,
        variants,
        arabic_forms: arabicForms,
        consonant_skeletons: skeletons.slice(0, 20),
        username_permutations: usernames,
        email_permutations: emailGuesses,
        target_domains_used: domains,
        search_links: searchLinks,
        tools: { bellingcat: "https://bellingcat.github.io/name-variant-search/", namint: "https://seintpl.github.io/NAMINT/" },
        note: "التوليفات بيانات مساعدة للبحث لا تُعدّ هويات — لا تُضاف ككيانات منعاً للضجيج (E-04).",
      },
      [],
      { engine: "arabic-translit+ism-skeleton" },
    );
  },
};

/* =============================== #61/#63/#64 youtube_deep =============================== */

function extractJsonAfter(html: string, marker: string): unknown {
  const i = html.indexOf(marker);
  if (i < 0) return null;
  const s = html.indexOf("{", i);
  if (s < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let j = s; j < html.length; j++) {
    const c = html[j];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(s, j + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function findAll(o: unknown, key: string, out: unknown[] = [], depth = 0): unknown[] {
  if (!o || typeof o !== "object" || depth > 40 || out.length > 200) return out;
  if (Array.isArray(o)) {
    for (const x of o) findAll(x, key, out, depth + 1);
    return out;
  }
  for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
    if (k === key) out.push(v);
    else findAll(v, key, out, depth + 1);
  }
  return out;
}

const YT_HEADERS = { cookie: "CONSENT=YES+cb; SOCS=CAI", "accept-language": "en-US,en;q=0.9" };

const youtubeDeep: ModuleDef = {
  id: "youtube_deep",
  name: "yt-dlp-style: طبقة يوتيوب العميقة (metadata · نصوص الفيديو · روابط الأوصاف)",
  category: "media",
  accepts: ["youtube_channel"],
  description:
    "يقرأ قائمة فيديوهات القناة (نهج scrapetube) ثم بيانات أحدث الفيديوهات من ytInitialPlayerResponse (نهج yt-dlp: المدة، الكلمات المفتاحية، الفئة، تاريخ الرفع، الدول المتاحة، البث المباشر) ونصوص الترجمة التلقائية (نهج youtube-transcript-api)، ويستخرج الروابط والحسابات من الأوصاف.",
  async run(ctx) {
    const v = ctx.entity.value.replace(/^@/, "");
    const base = v.startsWith("UC") && v.length === 24 ? `https://www.youtube.com/channel/${v}` : `https://www.youtube.com/@${encodeURIComponent(v)}`;
    const page = await http(`${base}/videos`, { trusted: true, timeout: 20000, signal: ctx.signal, maxBytes: 3_000_000, headers: YT_HEADERS }).catch(() => null);
    if (!page?.ok) return fail(`YouTube HTTP ${page?.status ?? "network"}`);
    const init = extractJsonAfter(page.text, "var ytInitialData");
    const vids = (findAll(init, "videoRenderer") as Record<string, unknown>[])
      .map((r) => ({
        id: r.videoId as string,
        title: decodeEntities(((r.title as { runs?: { text?: string }[] })?.runs?.[0]?.text ?? "") as string),
        views: (r.viewCountText as { simpleText?: string })?.simpleText ?? null,
        published: (r.publishedTimeText as { simpleText?: string })?.simpleText ?? null,
        length: (r.lengthText as { simpleText?: string })?.simpleText ?? null,
      }))
      .filter((x) => x.id);
    const uniq = Array.from(new Map(vids.map((x) => [x.id, x])).values());
    const details: Record<string, unknown>[] = [];
    const cands: Candidate[] = [];
    // ترقية v3: فحص حتى 6 فيديوهات بالتوازي (pool=3) بدل 3 تسلسلياً
    await pool(uniq.slice(0, 6), 3, async (vid) => {
      if (ctx.signal.aborted) return;
      const w = await http(`https://www.youtube.com/watch?v=${vid.id}`, { trusted: true, timeout: 20000, signal: ctx.signal, maxBytes: 3_000_000, headers: YT_HEADERS }).catch(() => null);
      if (!w?.ok) return;
      const pr = extractJsonAfter(w.text, "ytInitialPlayerResponse") as Record<string, unknown> | null;
      const vd = (pr?.videoDetails ?? {}) as Record<string, unknown>;
      const mf = ((pr?.microformat as Record<string, unknown>)?.playerMicroformatRenderer ?? {}) as Record<string, unknown>;
      const tracks = (((pr?.captions as Record<string, unknown>)?.playerCaptionsTracklistRenderer as Record<string, unknown>)?.captionTracks ?? []) as { baseUrl?: string; languageCode?: string; kind?: string; name?: { simpleText?: string } }[];
      let transcript: string | null = null;
      if (tracks[0]?.baseUrl) {
        const t = await http(`${tracks[0].baseUrl}&fmt=json3`, { trusted: true, timeout: 12000, signal: ctx.signal, headers: YT_HEADERS }).catch(() => null);
        try {
          const j = JSON.parse(t?.text ?? "") as { events?: { segs?: { utf8?: string }[] }[] };
          transcript = (j.events ?? []).flatMap((e) => (e.segs ?? []).map((s) => s.utf8 ?? "")).join("").replace(/\s+/g, " ").trim().slice(0, 3000) || null;
        } catch {
          transcript = null;
        }
      }
      const descText = decodeEntities(String(vd.shortDescription ?? ""));
      details.push({
        id: vid.id,
        url: `https://www.youtube.com/watch?v=${vid.id}`,
        title: decodeEntities(String(vd.title ?? vid.title)),
        author: vd.author,
        channel_id: vd.channelId,
        length_seconds: Number(vd.lengthSeconds ?? 0),
        views: Number(vd.viewCount ?? 0),
        keywords: vd.keywords ?? [],
        is_live: vd.isLiveContent ?? false,
        category: mf.category,
        publish_date: mf.publishDate,
        upload_date: mf.uploadDate,
        family_safe: mf.isFamilySafe,
        available_countries: Array.isArray(mf.availableCountries) ? (mf.availableCountries as unknown[]).length : null,
        description: descText.slice(0, 1500),
        caption_tracks: tracks.map((t) => ({ lang: t.languageCode, kind: t.kind ?? "manual", name: t.name?.simpleText })),
        transcript_excerpt: transcript,
      });
      cands.push(...textCandidates(descText, ctx.entity.data?.corroborated ? 72 : 60, "link", "رابط في وصف فيديو القناة"));
    });
    return ok(
      { channel: v, videos_listed: uniq.length, videos: uniq.slice(0, 30), deep: details },
      dedupeCandidates(cands).slice(0, 20),
      { engine: "yt-initial-data+player-response" },
    );
  },
};

/* =============================== #36/#101/#103/#104 github_patch =============================== */

const githubPatch: ModuleDef = {
  id: "github_patch",
  name: "GitLeak/Gitcolombo: البريد والمناطق الزمنية من ملفات .patch",
  category: "dev",
  accepts: ["github_account"],
  description:
    "يقرأ ملفات .patch الخام لأحدث commits المستخدم في مستودعاته (بلا حصة API للملفات): أسماء وبريد المؤلفين الحقيقي (حتى المخفي خلف noreply)، إزاحة المنطقة الزمنية لكل commit (مؤشر الموقع)، وCo-authored-by.",
  async run(ctx) {
    const u = ctx.entity.value.replace(/^@/, "");
    const h = ghHeaders(ctx.keys);
    const repos = await getJson<{ name: string; fork: boolean; pushed_at: string }[]>(
      `https://api.github.com/users/${encodeURIComponent(u)}/repos?sort=pushed&per_page=8&type=owner`,
      { trusted: true, timeout: 12000, signal: ctx.signal, headers: h },
    ).catch(() => null);
    if (repos?.status === 404) return fail("حساب GitHub غير موجود");

    const shas: { repo: string; sha: string }[] = [];
    if (Array.isArray(repos?.data) && repos.data.length) {
      for (const r of repos.data.filter((x) => !x.fork).slice(0, 5)) {
        const c = await getJson<{ sha: string }[]>(
          `https://api.github.com/repos/${encodeURIComponent(u)}/${encodeURIComponent(r.name)}/commits?per_page=4&author=${encodeURIComponent(u)}`,
          { trusted: true, timeout: 12000, signal: ctx.signal, headers: h },
        ).catch(() => null);
        for (const s of Array.isArray(c?.data) ? c.data : []) shas.push({ repo: r.name, sha: s.sha });
      }
    }
    // مسار بديل بلا حصة API: عند استنفاد حد GitHub API (403/429) نقرأ المستودعات وسجل الالتزامات من HTML مباشرةً
    if (!shas.length) {
      const repoHtml = await http(`https://github.com/${encodeURIComponent(u)}?tab=repositories&type=source`, {
        trusted: true,
        timeout: 12000,
        signal: ctx.signal,
        maxBytes: 450_000,
      }).catch(() => null);
      if (repoHtml?.status === 404) return fail("حساب GitHub غير موجود");
      if (repoHtml?.ok) {
        const escU = u.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const repoNames = [
          ...new Set(
            [...repoHtml.text.matchAll(new RegExp(`href="/${escU}/([^/"?#]+)"[^>]*itemprop="name codeRepository"`, "gi"))].map((m) => m[1]),
          ),
        ].slice(0, 6);
        await pool(repoNames, 3, async (rName) => {
          const cmHtml = await http(`https://github.com/${encodeURIComponent(u)}/${encodeURIComponent(rName)}/commits?author=${encodeURIComponent(u)}`, {
            trusted: true,
            timeout: 11000,
            signal: ctx.signal,
            maxBytes: 350_000,
          }).catch(() => null);
          const pageText = cmHtml?.ok ? cmHtml.text : "";
          const escRepo = `${u}/${rName}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          let foundShas = [...new Set([...pageText.matchAll(new RegExp(`/${escRepo}/commit/([0-9a-f]{40})`, "gi"))].map((m) => m[1]))].slice(0, 3);
          if (!foundShas.length) {
            const cmAll = await http(`https://github.com/${encodeURIComponent(u)}/${encodeURIComponent(rName)}/commits`, {
              trusted: true,
              timeout: 11000,
              signal: ctx.signal,
              maxBytes: 350_000,
            }).catch(() => null);
            if (cmAll?.ok) {
              foundShas = [...new Set([...cmAll.text.matchAll(new RegExp(`/${escRepo}/commit/([0-9a-f]{40})`, "gi"))].map((m) => m[1]))].slice(0, 3);
            }
          }
          for (const sha of foundShas) shas.push({ repo: rName, sha });
        });
      } else if (!Array.isArray(repos?.data)) {
        return fail(`GitHub API ${repos?.status ?? "—"} — حدّ طلبات مؤقت`);
      }
    }
    const authors = new Map<string, { name: string; email: string; count: number }>();
    const tz: Record<string, number> = {};
    const coauthors = new Set<string>();
    const hours = new Array(24).fill(0) as number[];
    await pool(shas.slice(0, 16), 4, async ({ repo, sha }) => {
      const p = await http(`https://github.com/${encodeURIComponent(u)}/${encodeURIComponent(repo)}/commit/${sha}.patch`, { trusted: true, timeout: 12000, signal: ctx.signal, maxBytes: 60_000 }).catch(() => null);
      if (!p?.ok) return;
      const head = p.text.slice(0, 4000);
      const from = head.match(/^From: (.*?) <([^>]+)>/m);
      const date = head.match(/^Date: (.+)$/m);
      if (from) {
        const k = from[2].toLowerCase();
        const cur = authors.get(k) ?? { name: decodeEntities(from[1].replace(/^"|"$/g, "")), email: k, count: 0 };
        cur.count++;
        authors.set(k, cur);
      }
      if (date) {
        const off = date[1].match(/([+-]\d{4})$/)?.[1];
        if (off) tz[off] = (tz[off] ?? 0) + 1;
        const d = new Date(date[1]);
        if (!Number.isNaN(d.getTime()) && off) {
          const sign = off[0] === "-" ? -1 : 1;
          const localH = (d.getUTCHours() + sign * Number(off.slice(1, 3)) + 24) % 24;
          hours[localH]++;
        }
      }
      for (const m of p.text.matchAll(/^Co-authored-by: (.*?) <([^>]+)>/gim)) coauthors.add(`${m[1]} <${m[2]}>`);
    });
    const list = Array.from(authors.values()).sort((a, b) => b.count - a.count);
    const cands: Candidate[] = [];
    // ملكية البريد: مستودعات الحساب تضم commits لمساهمين آخرين (دمج/سحب) — لا يُنسب بريد للحساب إلا إن طابق صاحبه:
    // الجزء المحلي يحوي المعرّف، أو اسم المؤلف يطابق اسم العرض/المعرّف، أو هو المؤلف المهيمن (≥60% وبحد أدنى 2).
    const norm = (x: string) => x.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, "");
    const login = norm(u);
    const display = norm(String(ctx.entity.label ?? ctx.entity.data?.displayName ?? ctx.entity.data?.name ?? ""));
    const total = list.reduce((n, a) => n + a.count, 0) || 1;
    const owned = (a: { name: string; email: string; count: number }) => {
      const local = norm(a.email.split("@")[0].replace(/^\d+\+/, ""));
      const nm = norm(a.name);
      if (login.length >= 3 && (local.includes(login) || (login.includes(local) && local.length >= 4))) return "المعرّف في البريد";
      if (nm && (nm === login || (display && (nm === display || display.includes(nm) || nm.includes(display))))) return "اسم المؤلف = اسم الحساب";
      if (a === list[0] && a.count / total >= 0.6 && (a.count >= 2 || list.length === 1)) return "المؤلف المهيمن في مستودعاته";
      return null;
    };
    const foreign: { name: string; email: string; count: number }[] = [];
    for (const a of list) {
      for (const cleanNm of extractPersonNamesFromDisplay(a.name, u).names) {
        cands.push({ type: "name", value: cleanNm, relation: `اسم المؤلف في سجل Git (${a.count} commit)`, confidence: 82, origin: "self", corroborated: true });
      }
      const trimAuthor = a.name.trim();
      if (/^[A-Za-z0-9_.-]{3,32}$/.test(trimAuthor) && trimAuthor.toLowerCase() !== u.toLowerCase()) {
        cands.push({ type: "username", value: trimAuthor, relation: `معرّف بديل لمؤلف التزامات المستودع في .patch (${a.count} commit)`, confidence: 84, origin: "self", corroborated: true });
      }
      const noreply = /users\.noreply\.github\.com$/i.test(a.email);
      if (noreply) {
        const nrHandle = a.email.replace(/^\d+\+/, "").split("@")[0].trim();
        if (nrHandle.length >= 3 && nrHandle.toLowerCase() !== u.toLowerCase()) {
          cands.push({ type: "username", value: nrHandle, relation: `معرّف GitHub سابق في بريد noreply (${a.count} commit)`, confidence: 86, origin: "self", corroborated: true });
        }
        continue;
      }
      if (!/@/.test(a.email)) continue;
      const why = owned(a);
      if (!why) {
        foreign.push(a);
        continue;
      }
      cands.push({ type: "email", value: a.email, label: a.name, relation: `بريد صاحب الحساب في commits (${a.count}) — ${why}`, confidence: a.count >= 2 ? 88 : 82, origin: "self", corroborated: true, data: { via: "github_patch", commits: a.count, ownership: why } });
    }
    const likelyTz = Object.entries(tz).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    return ok(
      {
        username: u,
        commits_analyzed: shas.length,
        foreign_authors_excluded: foreign.map((a) => `${a.name} <${a.email}> ×${a.count}`),
        authors: list.map((a) => ({ ...a, noreply_user_id: a.email.match(/^(\d+)\+/)?.[1] ?? null })),
        timezone_offsets: tz,
        likely_timezone: likelyTz,
        local_commit_hours: hours,
        coauthors: Array.from(coauthors).slice(0, 20),
      },
      dedupeCandidates(cands),
      { engine: "github-patch", entityPatch: likelyTz ? { commit_timezone: likelyTz } : undefined },
    );
  },
};

/* =============================== #53/#89/#90/#91 page_watch =============================== */

function lineDiff(a: string, b: string) {
  const A = new Set(a.split("\n").map((x) => x.trim()).filter(Boolean));
  const B = new Set(b.split("\n").map((x) => x.trim()).filter(Boolean));
  const added = Array.from(B).filter((x) => !A.has(x));
  const removed = Array.from(A).filter((x) => !B.has(x));
  return { added: added.length, removed: removed.length, added_sample: added.slice(0, 12), removed_sample: removed.slice(0, 12) };
}

function htmlToLines(html: string): string {
  return stripTags(html.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " ").replace(/<\/(p|div|li|h\d|tr|br)>/gi, "\n").replace(/<br\s*\/?>/gi, "\n"))
    .split(/\s{2,}|\n/)
    .map((x) => x.trim())
    .filter((x) => x.length > 2)
    .join("\n");
}

const pageWatch: ModuleDef = {
  id: "page_watch",
  name: "المراقبة المستمرة والتغيّر (changedetection · github_monitor · Vacato · waybackpack diff)",
  category: "monitor",
  accepts: ["url", "domain", "github_account"],
  description:
    "يأخذ لقطة مُجزّأة (SHA-256) لمحتوى الصفحة/ملف GitHub/حالة RDAP للنطاق ويقارنها باللقطة السابقة المحفوظة عبر التحقيقات (تغيّر/لم يتغيّر + الأسطر المضافة والمحذوفة)، ويقارن أقدم وأحدث لقطة أرشيفية (نهج waybackpack) لكشف التحوّل الزمني.",
  async run(ctx) {
    const { type, value } = ctx.entity;
    let key = "";
    let content = "";
    const meta: Record<string, unknown> = {};
    if (type === "github_account") {
      const u = value.replace(/^@/, "");
      key = `gh:${u.toLowerCase()}`;
      const r = await getJson<Record<string, unknown>>(`https://api.github.com/users/${encodeURIComponent(u)}`, { trusted: true, timeout: 12000, signal: ctx.signal, headers: ghHeaders(ctx.keys) });
      if (!r.data) return fail(`GitHub ${r.status}`);
      const f = ["name", "company", "blog", "location", "email", "bio", "twitter_username", "public_repos", "followers", "following", "avatar_url"];
      content = f.map((k) => `${k}: ${r.data?.[k] ?? ""}`).join("\n");
      meta.fields = Object.fromEntries(f.map((k) => [k, r.data?.[k] ?? null]));
    } else if (type === "domain") {
      const d = value.toLowerCase();
      key = `rdap:${d}`;
      const r = await getJson<{ status?: string[]; events?: { eventAction: string; eventDate: string }[]; nameservers?: { ldhName?: string }[] }>(`https://rdap.org/domain/${d}`, { trusted: true, timeout: 15000, signal: ctx.signal });
      const page = await http(`https://${d}/`, { timeout: 15000, signal: ctx.signal, maxBytes: 800_000 }).catch(() => null);
      const lines = [
        `status: ${(r.data?.status ?? []).join(", ")}`,
        ...(r.data?.events ?? []).map((e) => `${e.eventAction}: ${e.eventDate}`),
        `ns: ${(r.data?.nameservers ?? []).map((n) => n.ldhName).join(", ")}`,
        page?.ok ? htmlToLines(page.text).slice(0, 20000) : `http: ${page?.status ?? "unreachable"}`,
      ];
      content = lines.join("\n");
      meta.rdap_status = r.data?.status ?? [];
      meta.http_status = page?.status ?? null;
    } else {
      key = `url:${value}`;
      const page = await http(value, { timeout: 15000, signal: ctx.signal, maxBytes: 1_500_000 }).catch(() => null);
      if (!page) return fail("network: تعذّر الوصول للصفحة");
      content = page.ok ? htmlToLines(page.text).slice(0, 30000) : `http: ${page.status}`;
      meta.http_status = page.status;
      meta.title = decodeEntities(page.text.match(/<title[^>]*>([^<]{0,200})/i)?.[1]?.trim() ?? "");
    }
    const hash = crypto.createHash("sha256").update(content).digest("hex");
    const prev = await db.select().from(watchSnapshots).where(eq(watchSnapshots.key, key)).orderBy(desc(watchSnapshots.id)).limit(1);
    const changed = prev.length ? prev[0].hash !== hash : null;
    const diff = prev.length && changed ? lineDiff(prev[0].excerpt, content.slice(0, 20000)) : null;
    if (!prev.length || changed) {
      await db.insert(watchSnapshots).values({ key, hash, excerpt: content.slice(0, 20000), meta: { ...meta, investigation: ctx.entity.id } });
    }
    // waybackpack diff: أقدم مقابل أحدث لقطة
    let archiveDiff: Record<string, unknown> | null = null;
    if (type === "url" || type === "domain") {
      const target = type === "domain" ? value : value;
      const cdx = await http(`https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(target)}&output=json&fl=timestamp,original,statuscode&filter=statuscode:200&collapse=digest&limit=500`, { trusted: true, timeout: 20000, signal: ctx.signal, maxBytes: 2_000_000 }).catch(() => null);
      try {
        const rows = (JSON.parse(cdx?.text ?? "[]") as string[][]).slice(1);
        if (rows.length >= 2) {
          const [o, n] = [rows[0], rows[rows.length - 1]];
          const [a, b] = await Promise.all(
            [o, n].map((r) => http(`https://web.archive.org/web/${r[0]}id_/${r[1]}`, { trusted: true, timeout: 20000, signal: ctx.signal, maxBytes: 1_000_000 }).then((x) => htmlToLines(x.text)).catch(() => "")),
          );
          archiveDiff = { snapshots: rows.length, oldest: o[0], newest: n[0], ...lineDiff(a, b) };
        } else archiveDiff = { snapshots: rows.length };
      } catch {
        archiveDiff = null;
      }
    }
    const history = await db.select({ at: watchSnapshots.createdAt, hash: watchSnapshots.hash }).from(watchSnapshots).where(eq(watchSnapshots.key, key)).orderBy(desc(watchSnapshots.id)).limit(20);
    return ok(
      {
        key,
        hash,
        first_snapshot: !prev.length,
        changed,
        previous_at: prev[0]?.createdAt ?? null,
        diff,
        meta,
        archive_diff: archiveDiff,
        history: history.map((h2) => ({ at: h2.at, hash: h2.hash.slice(0, 12) })),
      },
      [],
      { engine: "watch-sha256" },
    );
  },
};

export const CATALOG_MODULES_2: ModuleDef[] = [urlHarvest, subdomainPassive, typosquat, imageForensics, nameVariants, youtubeDeep, githubPatch, pageWatch];

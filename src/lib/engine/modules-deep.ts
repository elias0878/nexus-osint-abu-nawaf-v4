import * as cheerio from "cheerio";
import { LINKHUB_PLATFORMS, classifyUrl } from "@/lib/detect";
import {
  corroborateAgainstAnchor,
  dedupeCandidates,
  isoDate,
  mineTextCandidates,
  textCandidates,
  urlToCandidate,
  markSuggested,
  activityProfile,
  isDirectlyLinked,
} from "./helpers";
import { ghHeaders } from "./modules-social";
import { fail, ok, type Candidate, type ModuleCtx, type ModuleDef } from "./types";
import {
  extractCryptoAddresses,
  extractEmails,
  extractPhones,
  extractUrls,
  fetchAvatarDhash,
  getJson,
  hostOf,
  http,
  isBoilerplate,
  isGenericName,
  isValidExtractedEmail,
  looksLikeRealName,
  normAr,
  parseSshKeys,
  safeStr,
  type SshKeyInfo,
} from "./util";
import { undouble } from "./text-miner";

function isUnverifiedCollision(ctx: ModuleCtx): boolean {
  if ((ctx.entity.confidence ?? 0) >= (ctx.opts.verifiedThreshold ?? 68)) return false;
  if ([...(ctx.seedHandles ?? [])].some((s) => s && String(ctx.entity.value ?? "").toLowerCase().includes(s.toLowerCase()))) return false;
  return ctx.entity.depth > 0 && ctx.entity.data?.origin === "handle_match" && ctx.entity.data?.corroborated === false && !ctx.entity.data?.manual_run;
}

/* =============================== 1. keybase_pgp (البراهين التشفيرية ومفاتيح PGP) =============================== */

interface PgpHit {
  keyId: string;
  created?: string | null;
  expires?: string | null;
  uids: { raw: string; name?: string; email?: string }[];
  source: string;
}

async function searchUbuntuPgp(query: string, signal: AbortSignal): Promise<PgpHit[]> {
  try {
    const r = await http(
      `https://keyserver.ubuntu.com/pks/lookup?op=index&options=mr&search=${encodeURIComponent(query)}`,
      { timeout: 10000, signal, trusted: true, maxBytes: 250_000 },
    );
    if (!r.ok || !r.text.includes("pub:")) return [];
    const hits: PgpHit[] = [];
    let cur: PgpHit | null = null;
    for (const line of r.text.split(/\r?\n/)) {
      if (line.startsWith("pub:")) {
        const p = line.split(":");
        cur = {
          keyId: p[1] ?? "",
          created: p[4] ? isoDate(Number(p[4])) : null,
          expires: p[5] ? isoDate(Number(p[5])) : null,
          uids: [],
          source: "keyserver.ubuntu.com",
        };
        hits.push(cur);
      } else if (line.startsWith("uid:") && cur) {
        const raw = decodeURIComponent((line.split(":")[1] ?? "").replace(/\+/g, " ")).trim();
        const em = raw.match(/<([^>]+)>/)?.[1]?.toLowerCase();
        const nm = raw.replace(/<[^>]+>/g, "").replace(/\([^)]*\)/g, "").trim();
        cur.uids.push({ raw, name: nm || undefined, email: em && isValidExtractedEmail(em) ? em : undefined });
      }
    }
    return hits.slice(0, 8);
  } catch {
    return [];
  }
}

const keybasePgp: ModuleDef = {
  id: "keybase_pgp",
  name: "البراهين التشفيرية ومفاتيح PGP (Keybase + OpenPGP)",
  category: "crypto_id",
  accepts: ["username", "email", "github_account", "x_account", "domain"],
  description:
    "يبحث في Keybase (بالاسم أو عبر حساب GitHub/X أو النطاق) وخوادم مفاتيح OpenPGP/Ubuntu لاستخراج الحسابات الموقّعة تشفيرياً، بصمات PGP، وجميع عناوين البريد والأسماء المرتبطة بنفس المفتاح.",
  async run(ctx) {
    if (isUnverifiedCollision(ctx)) return ok({ skipped: "حساب غير مؤكّد الارتباط" }, [], { engine: "keybase+pgp" });
    const { type, value } = ctx.entity;
    const cands: Candidate[] = [];
    const out: Record<string, unknown> = {};

    // 1. Keybase Lookup (يدعم البحث المباشر بالمعرّف أو بالحساب الخارجي الموثّق!)
    let kbQuery: string | null = null;
    if (type === "username") kbQuery = `usernames=${encodeURIComponent(value)}`;
    else if (type === "github_account") kbQuery = `github=${encodeURIComponent(value)}`;
    else if (type === "x_account") kbQuery = `twitter=${encodeURIComponent(value)}`;
    else if (type === "domain") kbQuery = `domain=${encodeURIComponent(value)}`;

    if (kbQuery) {
      const r1 = await getJson<{ them?: (Record<string, unknown> | null)[] }>(
        `https://keybase.io/_/api/1.0/user/lookup.json?${kbQuery}`,
        { timeout: 10000, signal: ctx.signal, trusted: true },
      ).catch(() => null);
      let userObj = r1?.data?.them?.[0] ?? null;
      const kbUsername = (userObj?.basics as { username?: string } | undefined)?.username;
      // عند البحث بـ ?github= أو ?twitter= نعيد جلب السجل الكامل بالاسم للحصول على كل البراهين والمفاتيح
      if (kbUsername && !kbQuery.startsWith("usernames=")) {
        const r2 = await getJson<{ them?: (Record<string, unknown> | null)[] }>(
          `https://keybase.io/_/api/1.0/user/lookup.json?usernames=${encodeURIComponent(kbUsername)}`,
          { timeout: 10000, signal: ctx.signal, trusted: true },
        ).catch(() => null);
        if (r2?.data?.them?.[0]) userObj = r2.data.them[0];
      }

      if (userObj && kbUsername) {
        const profile = userObj.profile as Record<string, unknown> | undefined;
        const pics = userObj.pictures as { primary?: { url?: string } } | undefined;
        const proofs = ((userObj.proofs_summary as { all?: Record<string, unknown>[] } | undefined)?.all ?? []).filter((p) => p.state === 1);
        const cryptos = userObj.cryptocurrency_addresses as Record<string, { address?: string }[]> | undefined;
        const pgpKeys = ((userObj.public_keys as { pgp_public_keys?: string[] } | undefined)?.pgp_public_keys ?? []);

        // هل هذا الحساب مرتبط يقيناً بالهدف؟ نعم إن جُلب عبر ?github=/twitter=/domain= أو طابق البصمة المرجعية
        const directLookup = !kbQuery.startsWith("usernames=");
        const fullName = safeStr(profile?.full_name, 80);
        const bio = safeStr(profile?.bio, 300);
        const proofUrls = proofs.map((p) => safeStr(p.service_url || p.human_url, 300)).filter(Boolean);
        const corr = directLookup
          ? { corroborated: true, reasons: [`برهان تشفيري مباشر من ${type}:${value}`] }
          : corroborateAgainstAnchor(ctx.anchor, { displayName: fullName, bio, links: proofUrls });

        // نستخرج البريد من داخل كتلة PGP العامة في Keybase إن وجدت!
        const pgpEmails = new Set<string>();
        for (const arm of pgpKeys) {
          for (const e of extractEmails(arm)) pgpEmails.add(e);
        }

        const { handleEntropy } = await import("./util");
        const trusted = directLookup || corr.corroborated || (type === "username" && ctx.entity.depth === 0 && handleEntropy(value) >= 65);
        out.keybase = {
          username: kbUsername,
          url: `https://keybase.io/${kbUsername}`,
          corroborated: trusted,
          full_name: fullName || null,
          bio: bio || null,
          location: profile?.location ?? null,
          avatar: pics?.primary?.url ?? null,
          verified_proofs: proofs.map((p) => ({
            type: p.proof_type,
            handle: p.nametag,
            url: p.service_url || p.human_url,
          })),
          crypto_addresses: cryptos ?? {},
          pgp_key_count: pgpKeys.length,
          pgp_emails: [...pgpEmails],
        };
        cands.push({
          type: "account",
          value: `https://keybase.io/${kbUsername}`,
          label: "Keybase",
          relation: directLookup ? "هوية موقّعة تشفيرياً" : "حساب Keybase",
          confidence: trusted ? 96 : 64,
          origin: trusted ? "self" : "handle_match",
          corroborated: trusted,
          data: { platform: "keybase", displayName: fullName || undefined, bio: bio || undefined, avatar: pics?.primary?.url, corroborated: trusted },
        });

        if (trusted) {
          if (fullName && looksLikeRealName(fullName)) {
            cands.push({ type: "name", value: fullName, relation: "الاسم في Keybase", confidence: 92, origin: "self", corroborated: true });
          }
          if (profile?.location) {
            cands.push({ type: "location", value: safeStr(profile.location, 80), relation: "الموقع في Keybase", confidence: 84, origin: "self", corroborated: true });
          }
          for (const p of proofs) {
            const u = safeStr(p.service_url || p.human_url, 300);
            const pt = safeStr(p.proof_type);
            const tag = safeStr(p.nametag);
            if ((pt === "dns" || pt === "generic_web_site") && tag) {
              cands.push({ type: "domain", value: tag.replace(/^https?:\/\//, ""), relation: "نطاق موثّق تشفيرياً في Keybase", confidence: 96, origin: "self", corroborated: true });
            } else if (u) {
              const c = urlToCandidate(u, 96, "self", `برهان تشفيري (${pt})`);
              if (c) cands.push({ ...c, corroborated: true });
            }
          }
          for (const e of pgpEmails) {
            cands.push({ type: "email", value: e, relation: "بريد في مفتاح PGP على Keybase", confidence: 95, origin: "self", corroborated: true });
          }
          for (const [coin, arr] of Object.entries(cryptos ?? {})) {
            for (const item of arr ?? []) {
              if (item.address) {
                cands.push({ type: "crypto", value: item.address, label: coin.toUpperCase(), relation: "محفظة موقّعة في Keybase", confidence: 95, origin: "self", corroborated: true });
              }
            }
          }
        }
      }
    }

    // 2. OpenPGP & Ubuntu HKP Keyserver Lookup
    if (type === "email" || type === "domain") {
      const [ubuntuHits, openpgpRes] = await Promise.all([
        searchUbuntuPgp(value, ctx.signal),
        type === "email"
          ? http(`https://keys.openpgp.org/vks/v1/by-email/${encodeURIComponent(value)}`, { timeout: 9000, signal: ctx.signal, trusted: true, maxBytes: 100_000 }).catch(() => null)
          : Promise.resolve(null),
      ]);
      const validHits = ubuntuHits.filter((h) =>
        type === "email"
          ? h.uids.some((u) => u.email === value.toLowerCase())
          : h.uids.some((u) => u.email?.endsWith(`@${value.toLowerCase()}`)),
      );
      out.pgp_keys = validHits;
      out.openpgp_verified = Boolean(openpgpRes?.ok && openpgpRes.text.includes("BEGIN PGP PUBLIC KEY BLOCK"));

      for (const hit of validHits) {
        for (const uid of hit.uids) {
          if (uid.name && looksLikeRealName(uid.name)) {
            cands.push({ type: "name", value: uid.name, relation: `هُويّة مفتاح PGP (${hit.keyId.slice(-8)})`, confidence: 93, origin: "self", corroborated: true });
          }
          if (uid.email && uid.email !== value.toLowerCase()) {
            cands.push({
              type: "email",
              value: uid.email,
              relation: `بريد بديل على نفس مفتاح PGP (${hit.keyId.slice(-8)})`,
              confidence: 95,
              origin: "self",
              corroborated: true,
            });
          }
        }
      }
    }

    if (!out.keybase && !(Array.isArray(out.pgp_keys) && out.pgp_keys.length) && !out.openpgp_verified) {
      return ok({ found: false, note: "لا براهين تشفيرية أو مفاتيح PGP عامة منشورة لهذا الهدف" }, [], { engine: "keybase+pgp" });
    }
    return ok({ found: true, ...out }, dedupeCandidates(cands), { engine: "keybase+pgp" });
  },
};

/* =============================== 2. dev_packages (المستودعات والحزم والـ Commits ومفاتيح SSH) =============================== */

const devPackages: ModuleDef = {
  id: "dev_packages",
  name: "استخبارات المطوّرين (Git Commits الشاملة · مفاتيح SSH · npm/Crates/HF/HN)",
  category: "dev",
  accepts: ["username", "email", "github_account"],
  description:
    "يبحث في سجل الـ Commits العالمي عبر GitHub لكشف البريد الحقيقي والأسماء، ويطابق بصمات مفاتيح SSH عبر GitHub/GitLab/Codeberg، ويفحص حزم npm وCrates.io وHuggingFace وHackerNews.",
  async run(ctx) {
    if (isUnverifiedCollision(ctx)) return ok({ skipped: "حساب غير مؤكّد الارتباط" }, [], { engine: "dev-osint" });
    const { type, value } = ctx.entity;
    const cands: Candidate[] = [];
    const data: Record<string, unknown> = {};
    const hd = { ...ghHeaders(ctx.keys), accept: "application/vnd.github+json" };

    // 1. البحث الشامل في الـ Commits عبر كل مستودعات GitHub
    const commitQuery = type === "email" ? `author-email:${value}` : `author:${value}`;
    const commitsRes = await getJson<{
      total_count?: number;
      items?: {
        sha?: string;
        html_url?: string;
        repository?: { full_name?: string };
        author?: { login?: string };
        commit?: { message?: string; author?: { name?: string; email?: string; date?: string } };
      }[];
    }>(`https://api.github.com/search/commits?q=${encodeURIComponent(commitQuery)}&sort=author-date&order=desc&per_page=15`, {
      headers: hd,
      signal: ctx.signal,
      trusted: true,
      timeout: 12000,
    }).catch(() => null);

    if (commitsRes?.data?.items?.length) {
      const seenEmails = new Map<string, { name?: string; login?: string; count: number; repo?: string }>();
      const logins = new Set<string>();
      for (const it of commitsRes.data.items) {
        const login = it.author?.login;
        // عند البحث بالمعرّف لا نقبل commits مجهولة أو لمؤلف آخر وضع نفس الاسم نصياً في git config!
        if (type !== "email" && (!login || login.toLowerCase() !== value.toLowerCase())) continue;
        if (login) logins.add(login);
        const ca = it.commit?.author;
        const em = ca?.email?.toLowerCase();
        if (em && isValidExtractedEmail(em)) {
          const prev = seenEmails.get(em) ?? { name: ca?.name, login, count: 0, repo: it.repository?.full_name };
          prev.count++;
          seenEmails.set(em, prev);
        }
      }
      data.global_commits = {
        total_count: commitsRes.data.total_count,
        github_logins: [...logins],
        author_emails: [...seenEmails.entries()].map(([email, info]) => ({ email, ...info })),
        sample_repos: [...new Set(commitsRes.data.items.map((i) => i.repository?.full_name).filter(Boolean))].slice(0, 10),
      };

      const { handleEntropy } = await import("./util");
      const trustedSeed =
        type === "email" ||
        type === "github_account" ||
        Boolean(ctx.entity.data?.corroborated && type !== "username") ||
        (type === "username" && handleEntropy(value) >= 65);
      if (type === "email") {
        for (const login of [...logins].slice(0, 3)) {
          cands.push({ type: "github_account", value: login, relation: "مؤلف commits بهذا البريد", confidence: 95, origin: "self", corroborated: true });
        }
      }
      if (trustedSeed) {
        for (const [em, info] of seenEmails) {
          if (type !== "email" && (!info.login || info.login.toLowerCase() !== value.toLowerCase())) continue;
          if (em !== value.toLowerCase()) {
            cands.push({ type: "email", value: em, relation: "بريد مؤلف في Git commits عامة", confidence: 90, origin: "self", corroborated: true, data: { repo: info.repo } });
          }
          if (info.name && looksLikeRealName(info.name)) {
            cands.push({ type: "name", value: info.name, relation: "اسم المؤلف في Git commits", confidence: 86, origin: "self", corroborated: true });
          }
        }
      }
    }

    // 2. مطابقة بصمات مفاتيح SSH عبر المنصات (GitHub + GitLab + Codeberg)
    if (type === "username" || type === "github_account") {
      const handle = value.replace(/^@/, "");
      const [ghKeys, glKeys, cbKeys] = await Promise.all([
        http(`https://github.com/${encodeURIComponent(handle)}.keys`, { timeout: 8000, signal: ctx.signal, trusted: true, maxBytes: 100_000 }).catch(() => null),
        http(`https://gitlab.com/${encodeURIComponent(handle)}.keys`, { timeout: 8000, signal: ctx.signal, trusted: true, maxBytes: 100_000 }).catch(() => null),
        http(`https://codeberg.org/${encodeURIComponent(handle)}.keys`, { timeout: 8000, signal: ctx.signal, trusted: true, maxBytes: 100_000 }).catch(() => null),
      ]);
      const forgeKeys: Record<string, SshKeyInfo[]> = {
        github: ghKeys?.ok ? parseSshKeys(ghKeys.text) : [],
        gitlab: glKeys?.ok ? parseSshKeys(glKeys.text) : [],
        codeberg: cbKeys?.ok ? parseSshKeys(cbKeys.text) : [],
      };
      const ghFps = new Set(forgeKeys.github.map((k) => k.fingerprint));
      const crossForgeMatches: string[] = [];
      for (const [forge, list] of Object.entries(forgeKeys)) {
        if (forge === "github") continue;
        if (list.some((k) => ghFps.has(k.fingerprint) || ctx.anchor.sshFingerprints.has(k.fingerprint))) {
          crossForgeMatches.push(forge);
          const url = forge === "gitlab" ? `https://gitlab.com/${handle}` : `https://codeberg.org/${handle}`;
          cands.push({
            type: "account",
            value: url,
            label: forge === "gitlab" ? "GitLab" : "Codeberg",
            relation: "تطابق رياضي لبصمة مفتاح SSH العام!",
            confidence: 98,
            origin: "self",
            corroborated: true,
            data: { platform: forge, corroborated: true, corroboration_reasons: ["تطابق بصمة مفتاح SSH العام (SHA-256)"] },
          });
        }
      }
      const allSsh = [...forgeKeys.github, ...forgeKeys.gitlab, ...forgeKeys.codeberg];
      if (allSsh.length) {
        data.ssh_keys = forgeKeys;
        data.cross_forge_ssh_matches = crossForgeMatches;
        for (const k of allSsh) {
          if (k.email && (ctx.entity.depth === 0 || ctx.entity.data?.corroborated)) {
            cands.push({ type: "email", value: k.email, relation: "بريد في تعليق مفتاح SSH", confidence: 92, origin: "self", corroborated: true });
          }
        }
      }

      // 3. سجل حزم npm + Hacker News Algolia
      const [npmRes, hnComments] = await Promise.all([
        getJson<{
          objects?: {
            package?: {
              name?: string;
              description?: string;
              links?: { homepage?: string; repository?: string };
              publisher?: { username?: string; email?: string };
            };
          }[];
        }>(`https://registry.npmjs.org/-/v1/search?text=maintainer:${encodeURIComponent(handle)}&size=10`, {
          signal: ctx.signal,
          trusted: true,
          timeout: 10000,
        }).catch(() => null),
        getJson<{ hits?: { title?: string; story_title?: string; comment_text?: string; url?: string; created_at?: string; objectID?: string }[] }>(
          `https://hn.algolia.com/api/v1/search_by_date?tags=author_${encodeURIComponent(handle)}&hitsPerPage=8`,
          { signal: ctx.signal, trusted: true, timeout: 9000 },
        ).catch(() => null),
      ]);

      const npmPkgs = (npmRes?.data?.objects ?? []).filter((o) => o.package?.publisher?.username?.toLowerCase() === handle.toLowerCase());
      if (npmPkgs.length) {
        const pubEmail = npmPkgs.map((p) => p.package?.publisher?.email).find((e) => e && isValidExtractedEmail(e));
        const repoLinks = npmPkgs.map((p) => p.package?.links?.repository).filter(Boolean) as string[];
        const corr = corroborateAgainstAnchor(ctx.anchor, { emails: pubEmail ? [pubEmail] : [], links: repoLinks });
        const trusted = corr.corroborated || (type === "github_account" && repoLinks.some((r) => r.toLowerCase().includes(`github.com/${handle.toLowerCase()}/`)));
        data.npm_packages = npmPkgs.map((o) => ({
          name: o.package?.name,
          description: o.package?.description,
          publisher_email: o.package?.publisher?.email,
          repository: o.package?.links?.repository,
          corroborated: trusted,
        }));
        if (pubEmail && trusted) {
          cands.push({ type: "email", value: pubEmail.toLowerCase(), relation: "بريد ناشر حزمة npm مرتبطة بـ GitHub", confidence: 94, origin: "self", corroborated: true });
        }
      }

      if (hnComments?.data?.hits?.length) {
        data.hackernews_activity = hnComments.data.hits.slice(0, 6).map((h) => ({
          at: h.created_at,
          title: h.title || h.story_title,
          excerpt: (h.comment_text ?? "").replace(/<[^>]+>/g, " ").slice(0, 220),
          url: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`,
        }));
      }
    }

    const allFp = data.ssh_keys
      ? [...((data.ssh_keys as Record<string, SshKeyInfo[]>).github ?? []).map((k) => k.fingerprint)]
      : [];

    return ok(
      Object.keys(data).length ? data : { note: "لا سجل حزم برمجية أو commits مطابقة" },
      dedupeCandidates(cands),
      {
        engine: "github-commits+ssh+npm+hn",
        entityPatch: allFp.length ? { sshFingerprints: allFp } : undefined,
      },
    );
  },
};

/* =============================== 3. telegram_osint (تحليل تيليجرام العميق) =============================== */

const telegramOsint: ModuleDef = {
  id: "telegram_osint",
  name: "Telegram Deep Intelligence (الحساب · القناة العامة · الرسائل والتحويلات)",
  category: "social",
  accepts: ["telegram_account"],
  description:
    "يحلل معرّف تيليجرام (مستخدم / بوت / مجموعة / قناة عامة) ويقرأ منشورات القناة العامة (t.me/s) والوسائط والمشاهدات والقنوات المُحوَّل منها والروابط.",
  async run(ctx) {
    const h = ctx.entity.value.replace(/^@/, "");
    const [cardRes, streamRes] = await Promise.all([
      http(`https://t.me/${encodeURIComponent(h)}`, { timeout: 12000, signal: ctx.signal, trusted: true, maxBytes: 500_000 }),
      http(`https://t.me/s/${encodeURIComponent(h)}`, { timeout: 14000, signal: ctx.signal, trusted: true, maxBytes: 1_500_000 }).catch(() => null),
    ]);
    if (!cardRes.ok) return fail(`تعذّر الوصول إلى t.me/${h} (HTTP ${cardRes.status})`);

    const $ = cheerio.load(cardRes.text);
    const title = $(".tgme_page_title span").first().text().trim() || $(".tgme_page_title").first().text().trim();
    if (!title) return fail("المعرّف غير مستخدم على تيليجرام", { handle: h, exists: false });

    const extra = $(".tgme_page_extra").first().text().trim();
    $(".tgme_page_description br").replaceWith("\n");
    const bio = $(".tgme_page_description").first().text().trim();
    const avatar = $("img.tgme_page_photo_image").first().attr("src") || "";
    const verified = $(".verified-icon").length > 0;
    const entityKind = /subscribers/i.test(extra)
      ? "channel"
      : /members/i.test(extra)
        ? "group"
        : /bot$/i.test(h) || /monthly users/i.test(extra)
          ? "bot"
          : "user";
    const subMatch = extra.replace(/\s+/g, "").match(/(\d+)/);
    const subscribers = subMatch ? Number(subMatch[1]) : null;

    const messages: {
      id: string;
      text: string;
      at?: string;
      views?: string;
      forwardedFrom?: string;
      forwardedFromName?: string;
      replyToAuthor?: string;
      replyToText?: string;
      replyToUrl?: string;
      links: string[];
      photo?: string;
    }[] = [];
    const seenPostIds = new Set<string>();
    const forwardedHandles = new Map<string, number>();

    const parseTgStream = (html: string): string | null => {
      let oldestNum: number | null = null;
      const $s = cheerio.load(html);
      $s(".tgme_widget_message_wrap").each((_, el) => {
        const msg = $s(el).find(".tgme_widget_message");
        const postId = msg.attr("data-post") || "";
        if (!postId || seenPostIds.has(postId)) return;
        seenPostIds.add(postId);
        const postNum = Number(postId.split("/")[1]);
        if (Number.isFinite(postNum) && (oldestNum === null || postNum < oldestNum)) oldestNum = postNum;
        // ترقية v5.0: الاحتفاظ بالنص الكامل للرسالة (حتى 8000 حرف) + استخراج سياق الرد والرسالة الموجّهة
        const body = msg.find(".js-message_text, .tgme_widget_message_text").filter((__, x) => $s(x).find(".tgme_widget_message_text").length === 0).first();
        body.find("br").replaceWith("\n");
        const text = undouble(body.text().replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim());
        const at = msg.find("time").attr("datetime");
        const views = msg.find(".tgme_widget_message_views").text().trim();
        const fwdEl = msg.find(".tgme_widget_message_forwarded_from_name").first();
        const fwdHref = fwdEl.attr("href") || "";
        const fwdName = fwdEl.text().trim() || undefined;
        const fwdHandle = classifyUrl(fwdHref)?.handle;
        if (fwdHandle && fwdHandle.toLowerCase() !== h.toLowerCase()) {
          forwardedHandles.set(fwdHandle, (forwardedHandles.get(fwdHandle) ?? 0) + 1);
        }
        const replyEl = msg.find("a.tgme_widget_message_reply").first();
        const replyToUrl = replyEl.attr("href") || undefined;
        const replyToAuthor = replyEl.find(".tgme_widget_message_author_name").text().trim() || undefined;
        const replyToText = replyEl.find(".tgme_widget_message_metatext, .js-message_reply_text").text().trim() || undefined;
        const style = msg.find(".tgme_widget_message_photo_wrap").first().attr("style") || "";
        const photo = style.match(/background-image:url\('([^']+)'\)/)?.[1];
        const links = msg
          .find(".tgme_widget_message_text a[href]")
          .map((__, a) => $s(a).attr("href") ?? "")
          .get()
          .filter((u) => /^https?:\/\//i.test(u));
        messages.push({
          id: postId,
          text: text.slice(0, 8000),
          at,
          views,
          forwardedFrom: fwdHandle,
          forwardedFromName: fwdName,
          replyToAuthor,
          replyToText: replyToText?.slice(0, 1500),
          replyToUrl,
          links,
          photo,
        });
      });
      return oldestNum !== null && oldestNum > 1 ? String(oldestNum) : null;
    };

    if (streamRes?.ok && streamRes.text.includes("tgme_widget_message")) {
      let cursor = parseTgStream(streamRes.text);
      // ترقية v3: تصفح تاريخ القناة للخلف عبر ?before= حتى 3 صفحات (5 في الوضع العميق)
      const maxPages = ctx.opts.maxDepth >= 2 ? 5 : 3;
      let pagesFetched = 1;
      while (cursor && pagesFetched < maxPages && !ctx.signal.aborted) {
        const nextRes = await http(`https://t.me/s/${encodeURIComponent(h)}?before=${encodeURIComponent(cursor)}`, {
          timeout: 12000,
          signal: ctx.signal,
          trusted: true,
          maxBytes: 1_500_000,
        }).catch(() => null);
        if (!nextRes?.ok || !nextRes.text.includes("tgme_widget_message")) break;
        const prevCount = messages.length;
        const nextCursor = parseTgStream(nextRes.text);
        pagesFetched++;
        if (messages.length === prevCount || nextCursor === cursor) break;
        cursor = nextCursor;
      }
    }

    const avatarDhash = avatar.startsWith("http") ? await fetchAvatarDhash(avatar, ctx.signal) : null;
    const allPostLinks = messages.flatMap((m) => m.links);
    const corr =
      isDirectlyLinked(ctx.entity)
        ? { corroborated: true, reasons: ["هدف/رابط مباشر"] }
        : corroborateAgainstAnchor(ctx.anchor, {
            displayName: title,
            bio,
            emails: extractEmails(bio),
            links: [...extractUrls(bio), ...allPostLinks],
            avatarDhash,
          });

    const allow = corr.corroborated || ctx.entity.depth === 0;
    const cands: Candidate[] = [];
    if (allow) {
      if (entityKind === "user" && looksLikeRealName(title)) {
        cands.push({ type: "name", value: title, relation: "الاسم في تيليجرام", confidence: 84, origin: "self", corroborated: true });
      }
      if (avatar.startsWith("http")) {
        cands.push({ type: "image", value: avatar, label: `صورة تيليجرام @${h}`, relation: "صورة الحساب", confidence: 88, origin: "self", corroborated: true, data: { kind: "avatar", dhash: avatarDhash } });
      }
      if (!isBoilerplate(bio)) {
        cands.push(...textCandidates(bio, 84, "link", "وصف تيليجرام"));
      }
      if (ctx.opts.scope.collect.tweets) {
        // الروابط المذكورة داخل منشورات القناة: النطاقات المستقلة/الشخصية والحسابات تُمنح ثقة كافية للتفرّع والفحص، بينما الروابط الإخبارية العامة تبقى منخفضة الثقة
        const TRANSIENT_NEWS = /(^|\.)(wikipedia\.org|bbc\.|cnn\.|aljazeera\.|alarabiya\.|skynewsarabia\.|sabq\.org|okaz\.com\.sa|nytimes\.com|reuters\.com|amazon\.|noon\.com|aliexpress\.|apple\.com|google\.com|spotify\.com)$/i;
        for (const lk of [...new Set(allPostLinks)].slice(0, 12)) {
          const isNews = TRANSIENT_NEWS.test(hostOf(lk));
          const c = urlToCandidate(lk, isNews ? 42 : 66, isNews ? "engage" : "link", "رابط معلن في منشور تيليجرام");
          if (c) cands.push({ ...c, corroborated: false, terminal: isNews && c.type === "domain" });
        }
        // تعدين نص الرسائل شاملاً النطاقات المكتوبة بلا مخطط (مثل ant.gav.ac) والبريد والهواتف والحسابات
        cands.push(...mineTextCandidates(messages.map((m) => m.text).join("\n"), 62, "link", "نص منشورات تيليجرام", { platformType: "telegram_account", maxHandles: 8, skipUrls: false }));
      }
      if (ctx.opts.scope.collect.friends) {
        for (const [fh, count] of [...forwardedHandles.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)) {
          cands.push({
            type: "telegram_account",
            value: fh,
            relation: `قناة يُحوّل منها (${count}×)`,
            confidence: Math.min(70, 48 + count * 6),
            origin: "engage",
          });
        }
      }
      if (ctx.opts.scope.collect.media) {
        for (const m of messages.filter((x) => x.photo).slice(0, 12)) {
          cands.push({ type: "image", value: m.photo!, label: `صورة منشور ${m.id}`, relation: "وسائط تيليجرام", confidence: 76, origin: "media", terminal: true, data: { kind: "media", at: m.at } });
        }
      }
    }

    const latestAt = messages[messages.length - 1]?.at ?? null;
    return ok(
      {
        exists: true,
        handle: h,
        kind: entityKind,
        title,
        extra,
        subscribers,
        bio: isBoilerplate(bio) ? "" : bio,
        verified,
        avatar: avatar || null,
        public_stream_available: messages.length > 0,
        sampled_messages: messages.length,
        forwarded_sources: [...forwardedHandles.entries()].map(([handle, count]) => ({ handle, count })),
        latest_messages: messages.slice(0, 60).map((m) => ({ ...m, text: m.text.slice(0, 8000), url: `https://t.me/${m.id}` })),
        activity: activityProfile(messages.map((m) => m.at)),
        corroborated: allow,
      },
      dedupeCandidates(cands),
      {
        engine: "telegram-web",
        entityPatch: {
          platform: "telegram",
          displayName: title,
          bio: isBoilerplate(bio) ? undefined : bio || undefined,
          avatar: avatar || undefined,
          followers: subscribers ?? undefined,
          posts: messages.length || undefined,
          lastActive: latestAt ?? undefined,
          url: `https://t.me/${h}`,
          corroborated: allow,
          corroboration_reasons: corr.reasons,
          ...(avatarDhash ? { avatarDhash } : {}),
        },
      },
    );
  },
};

/* =============================== 4. youtube_osint (تحليل قنوات يوتيوب والروابط وRSS) =============================== */

function unwrapYoutubeRedirect(raw: string): string {
  try {
    const u = new URL(raw.startsWith("http") ? raw : `https://${raw}`);
    if (u.hostname.includes("youtube.com") && u.pathname === "/redirect") {
      return u.searchParams.get("q") || raw;
    }
    return u.toString();
  } catch {
    return raw;
  }
}

const youtubeOsint: ModuleDef = {
  id: "youtube_osint",
  name: "YouTube Channel Intelligence (المعرّف الدائم · الروابط · الفيديوهات)",
  category: "media",
  accepts: ["youtube_channel"],
  description: "يستخرج معرّف القناة الدائم (UC...)، المشتركين، الدولة، الروابط الخارجية المعلنة، وأحدث الفيديوهات وتواريخ نشرها عبر RSS.",
  async run(ctx) {
    const v = ctx.entity.value;
    const pageUrl = v.startsWith("UC") && v.length === 24 ? `https://www.youtube.com/channel/${v}` : `https://www.youtube.com/@${encodeURIComponent(v)}`;
    const r = await http(pageUrl, { timeout: 15000, signal: ctx.signal, trusted: true, maxBytes: 2_500_000 });
    if (r.status === 404 || /"404 Not Found"|This page isn't available/i.test(r.text)) {
      return fail("القناة غير موجودة", { handle: v, exists: false });
    }
    const channelId = r.text.match(/"externalId":"(UC[A-Za-z0-9_\-]{22})"/)?.[1] ?? (v.startsWith("UC") ? v : null);
    if (!channelId) return fail("تعذّر استخراج معرّف القناة");

    const title = (r.text.match(/<meta property="og:title" content="([^"]+)"/)?.[1] ?? "").replace(/\s*-\s*YouTube$/i, "").trim();
    const YT_GENERIC_DESC = /^(Share your videos with friends, family, and the world|مشاركة الفيديوهات مع الأصدقاء والعائلات والعالم|Enjoy the videos and music you love)/i;
    const rawDesc =
      r.text.match(/"descriptionPreviewViewModel":\{"description":\{"content":"((?:\\.|[^"\\])*)"/)?.[1]?.replace(/\\n/g, "\n").replace(/\\"/g, '"') ||
      r.text.match(/"description":\{"simpleText":"((?:\\.|[^"\\])*)"\}/)?.[1]?.replace(/\\n/g, "\n").replace(/\\"/g, '"') ||
      r.text.match(/<meta property="og:description" content="([^"]*)"/)?.[1] ||
      "";
    const description = YT_GENERIC_DESC.test(rawDesc.trim()) ? "" : rawDesc;
    const avatar = r.text.match(/<meta property="og:image" content="([^"]+)"/)?.[1] ?? "";
    const subText =
      r.text.match(/"subscriberCountText":\{"simpleText":"([^"]+)"\}/)?.[1] ??
      r.text.match(/"content":"([\d.,KMB]+\s*(?:subscribers|مشترك[^"]*))"/)?.[1] ??
      r.text.match(/([\d.,KMB]+)\s+subscribers/i)?.[1] ??
      null;
    const country = r.text.match(/"country":\{"simpleText":"([^"]+)"\}/)?.[1] ?? null;

    // فك روابط القناة المعلنة (youtube.com/redirect?q=... + channelExternalLinkViewModel)
    const extLinks = new Set<string>();
    for (const m of r.text.matchAll(/https?:\/\/(?:www\.)?youtube\.com\/redirect\?[^"\\]+/g)) {
      const clean = unwrapYoutubeRedirect(m[0].replace(/\\u0026/g, "&"));
      if (/^https?:\/\//i.test(clean) && !clean.includes("youtube.com")) extLinks.add(clean);
    }
    for (const m of r.text.matchAll(/"link":\{"content":"([^"]+\.[^"]+)"/g)) {
      const rawL = m[1].replace(/\\u0026/g, "&").replace(/\\\//g, "/").trim();
      const fullL = /^https?:\/\//i.test(rawL) ? rawL : `https://${rawL}`;
      if (!/youtube\.com|google\.com/i.test(fullL)) extLinks.add(fullL);
    }

    // خلاصة الفيديوهات الرسمية عبر RSS (دقيقة وسريعة وبدون أي حجب!)
    const rss = await http(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`, {
      timeout: 10000,
      signal: ctx.signal,
      trusted: true,
      maxBytes: 400_000,
    }).catch(() => null);
    const videos: { id: string; title: string; published: string; views?: number; url: string; thumb?: string; desc?: string }[] = [];
    let channelCreated: string | null = null;
    if (rss?.ok) {
      const $x = cheerio.load(rss.text, { xmlMode: true });
      channelCreated = $x("feed > published").first().text() || null;
      $x("entry").each((_, el) => {
        const vid = $x(el).find("yt\\:videoId, videoId").text();
        const vt = $x(el).find("title").first().text();
        const pub = $x(el).find("published").first().text();
        const views = Number($x(el).find("media\\:statistics, statistics").attr("views") || 0) || undefined;
        // ترقية 2026-12-21: وصف الفيديو من RSS (media:description) — نص حقيقي يُتعَدَّن للتشعّب
        const vd = $x(el).find("media\\:description, description").first().text().trim();
        videos.push({
          id: vid,
          title: vt,
          published: pub,
          views,
          url: `https://www.youtube.com/watch?v=${vid}`,
          thumb: vid ? `https://i.ytimg.com/vi/${vid}/hqdefault.jpg` : undefined,
          desc: vd ? vd.slice(0, 2000) : undefined,
        });
      });
    }

    const avatarDhash = avatar ? await fetchAvatarDhash(avatar, ctx.signal) : null;
    const corr =
      isDirectlyLinked(ctx.entity)
        ? { corroborated: true, reasons: ["هدف/رابط مباشر"] }
        : corroborateAgainstAnchor(ctx.anchor, {
            displayName: title,
            bio: description,
            emails: extractEmails(description),
            links: [...extLinks, ...extractUrls(description)],
            avatarDhash,
          });
    const allow = corr.corroborated || ctx.entity.depth === 0;

    const cands: Candidate[] = [];
    if (allow) {
      if (title && looksLikeRealName(title)) {
        cands.push({ type: "name", value: title, relation: "اسم قناة YouTube", confidence: 82, origin: "self", corroborated: true });
      }
      if (country) {
        cands.push({ type: "location", value: country, relation: "دولة القناة في YouTube", confidence: 78, origin: "self", corroborated: true });
      }
      if (avatar) {
        cands.push({ type: "image", value: avatar, label: `صورة قناة ${title || v}`, relation: "صورة القناة", confidence: 88, origin: "self", corroborated: true, data: { kind: "avatar", dhash: avatarDhash } });
      }
      for (const lk of extLinks) {
        const c = urlToCandidate(lk, 90, "link", "رابط معلن في قناة YouTube");
        if (c) cands.push(markSuggested(c));
      }
      cands.push(...textCandidates(description, 82, "link", "وصف قناة YouTube"));
      // ترقية 2026-12-21: تعدين أوصاف الفيديوهات (بريد/هاتف/حسابات/روابط داخل المنشورات)
      cands.push(...mineTextCandidates(videos.map((x) => x.desc ?? "").filter(Boolean).join("\n"), 56, "engage", "وصف فيديوهات YouTube", { platformType: "youtube_channel", maxHandles: 6, skipUrls: true }));
    }

    return ok(
      {
        channel_id: channelId,
        handle: v,
        title,
        subscribers_text: subText,
        country,
        created_at: channelCreated,
        description: description.slice(0, 1000),
        declared_links: [...extLinks],
        recent_videos: videos.slice(0, 15),
        corroborated: allow,
      },
      dedupeCandidates(cands),
      {
        engine: "youtube-data+rss",
        entityPatch: {
          platform: "youtube",
          displayName: title || undefined,
          bio: description.slice(0, 350) || undefined,
          avatar: avatar || undefined,
          location: country || undefined,
          created: channelCreated ?? undefined,
          lastActive: videos[0]?.published ?? undefined,
          posts: videos.length || undefined,
          url: `https://www.youtube.com/channel/${channelId}`,
          corroborated: allow,
          corroboration_reasons: corr.reasons,
          ...(avatarDhash ? { avatarDhash } : {}),
        },
      },
    );
  },
};

/* =============================== 5. bluesky_osint (ATProto + سجل PLC للمعرّفات السابقة) =============================== */

const blueskyOsint: ModuleDef = {
  id: "bluesky_osint",
  name: "Bluesky ATProto & PLC Audit (تاريخ المعرّفات السابقة + المنشورات)",
  category: "social",
  accepts: ["bluesky_account"],
  description:
    "يحلل حساب Bluesky عبر بروتوكول AT ويفحص سجل التدقيق الدائم (PLC Directory Audit Log) لكشف المعرّفات والنطاقات السابقة حتى لو غيّرها الهدف!",
  async run(ctx) {
    const actor = ctx.entity.value;
    const [profRes, feedRes] = await Promise.all([
      getJson<{
        did?: string;
        handle?: string;
        displayName?: string;
        description?: string;
        avatar?: string;
        banner?: string;
        followersCount?: number;
        followsCount?: number;
        postsCount?: number;
        createdAt?: string;
      }>(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(actor)}`, {
        signal: ctx.signal,
        trusted: true,
      }),
      getJson<{
        feed?: {
          post?: {
            uri?: string;
            record?: { text?: string; createdAt?: string; embed?: { external?: { uri?: string; title?: string } } };
            likeCount?: number;
            repostCount?: number;
            replyCount?: number;
          };
        }[];
      }>(`https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(actor)}&limit=100`, {
        signal: ctx.signal,
        trusted: true,
      }).catch(() => null),
    ]);

    const p = profRes.data;
    if (!p?.did) return fail("حساب Bluesky غير موجود", { actor });

    // استعلام سجل التدقيق التشفيري الدائم في plc.directory لكشف المعرّفات التاريخية!
    const pastHandles = new Set<string>();
    let genesisCreated: string | null = null;
    if (p.did.startsWith("did:plc:")) {
      const audit = await getJson<{ createdAt?: string; operation?: { alsoKnownAs?: string[] } }[]>(
        `https://plc.directory/${encodeURIComponent(p.did)}/log/audit`,
        { signal: ctx.signal, trusted: true, timeout: 10000 },
      ).catch(() => null);
      if (Array.isArray(audit?.data) && audit.data.length) {
        genesisCreated = audit.data[0]?.createdAt ?? null;
        for (const entry of audit.data) {
          for (const aka of entry.operation?.alsoKnownAs ?? []) {
            const h = aka.replace(/^at:\/\//, "").toLowerCase();
            if (h && h !== p.handle?.toLowerCase()) pastHandles.add(h);
          }
        }
      }
    }

    const posts = (feedRes?.data?.feed ?? []).map((f) => ({
      text: f.post?.record?.text ?? "",
      at: f.post?.record?.createdAt ?? "",
      externalLink: f.post?.record?.embed?.external?.uri,
      likes: f.post?.likeCount ?? 0,
      reposts: f.post?.repostCount ?? 0,
      replies: f.post?.replyCount ?? 0,
    }));

    const avatarDhash = p.avatar ? await fetchAvatarDhash(p.avatar, ctx.signal) : null;
    const extLinks = posts.map((x) => x.externalLink).filter(Boolean) as string[];
    const customDomainHandle = p.handle && !p.handle.endsWith(".bsky.social") ? p.handle : null;

    const corr =
      isDirectlyLinked(ctx.entity)
        ? { corroborated: true, reasons: ["هدف/رابط مباشر"] }
        : corroborateAgainstAnchor(ctx.anchor, {
            displayName: p.displayName,
            bio: p.description,
            emails: extractEmails(p.description ?? ""),
            links: [...extractUrls(p.description ?? ""), ...(customDomainHandle ? [`https://${customDomainHandle}`] : [])],
            avatarDhash,
          });
    const allow = corr.corroborated || ctx.entity.depth === 0;

    const cands: Candidate[] = [];
    if (allow) {
      if (customDomainHandle) {
        cands.push({ type: "domain", value: customDomainHandle, relation: "نطاق موثّق كمعرّف Bluesky", confidence: 95, origin: "self", corroborated: true });
      }
      for (const old of pastHandles) {
        if (!old.endsWith(".bsky.social")) {
          cands.push({ type: "domain", value: old, relation: "نطاق سابق في سجل PLC التشفيري", confidence: 90, origin: "archive", corroborated: true });
        } else {
          const bare = old.replace(/\.bsky\.social$/, "");
          if (bare.length >= 4) cands.push({ type: "username", value: bare, relation: "معرّف سابق في سجل PLC التشفيري", confidence: 88, origin: "archive", corroborated: true });
        }
      }
      if (p.displayName && looksLikeRealName(p.displayName)) {
        cands.push({ type: "name", value: p.displayName, relation: "الاسم الظاهر في Bluesky", confidence: 86, origin: "self", corroborated: true });
      }
      if (p.avatar) {
        cands.push({ type: "image", value: p.avatar, label: `صورة Bluesky @${p.handle}`, relation: "صورة الحساب", confidence: 88, origin: "self", corroborated: true, data: { kind: "avatar", dhash: avatarDhash } });
      }
      cands.push(...textCandidates(p.description ?? "", 84, "link", "السيرة في Bluesky"));
      for (const lk of [...new Set(extLinks)].slice(0, 10)) {
        const c = urlToCandidate(lk, 64, "link", "رابط منشور في Bluesky");
        if (c && c.type !== "domain") cands.push(markSuggested(c));
      }
      // ترقية 2026-12-21: تعدين نص منشورات Bluesky المجلوبة (بريد/هاتف/حسابات مذكورة)
      cands.push(...mineTextCandidates(posts.map((x) => x.text).join("\n"), 56, "engage", "نص منشورات Bluesky", { platformType: "bluesky_account", maxHandles: 8, skipUrls: true }));
    }

    return ok(
      {
        did: p.did,
        handle: p.handle,
        custom_domain_verified: Boolean(customDomainHandle),
        previous_handles_plc: [...pastHandles],
        genesis_created_at: genesisCreated ?? p.createdAt,
        display_name: p.displayName,
        bio: p.description,
        followers: p.followersCount,
        following: p.followsCount,
        posts_count: p.postsCount,
        sampled_posts: posts.slice(0, 15),
        corroborated: allow,
      },
      dedupeCandidates(cands),
      {
        engine: "atproto+plc-directory",
        entityPatch: {
          platform: "bluesky",
          displayName: p.displayName || undefined,
          bio: p.description || undefined,
          avatar: p.avatar || undefined,
          followers: p.followersCount,
          following: p.followsCount,
          posts: p.postsCount,
          created: genesisCreated ?? p.createdAt,
          lastActive: posts[0]?.at || undefined,
          url: `https://bsky.app/profile/${p.handle}`,
          corroborated: allow,
          corroboration_reasons: corr.reasons,
          ...(avatarDhash ? { avatarDhash } : {}),
        },
      },
    );
  },
};

/* =============================== 6. fediverse_osint (Mastodon / ActivityPub) =============================== */

const fediverseOsint: ModuleDef = {
  id: "fediverse_osint",
  name: "Fediverse / Mastodon Intelligence (الروابط الموثّقة بـ rel=me والمنشورات)",
  category: "social",
  accepts: ["mastodon_account"],
  description: "يقرأ حساب Mastodon/ActivityPub ويستخرج الحقول الموثّقة تشفيرياً عبر rel=me (بتاريخ التوثيق الرسمي) والمنشورات والوسائط.",
  async run(ctx) {
    const val = ctx.entity.value;
    const [user, host] = val.includes("@") ? val.split("@") : [val, "mastodon.social"];
    const r = await getJson<{
      id?: string;
      username?: string;
      acct?: string;
      display_name?: string;
      note?: string;
      url?: string;
      avatar?: string;
      header?: string;
      followers_count?: number;
      following_count?: number;
      statuses_count?: number;
      created_at?: string;
      last_status_at?: string;
      fields?: { name?: string; value?: string; verified_at?: string | null }[];
    }>(`https://${host}/api/v1/accounts/lookup?acct=${encodeURIComponent(user)}`, { signal: ctx.signal, timeout: 12000 });

    const acc = r.data;
    if (!acc?.id) return fail(`الحساب غير موجود على ${host}`, { user, host });

    const statuses = await getJson<{ id: string; created_at: string; content: string; url: string; favourites_count: number; reblogs_count: number }[]>(
      `https://${host}/api/v1/accounts/${acc.id}/statuses?limit=15&exclude_reblogs=true`,
      { signal: ctx.signal, timeout: 10000 },
    ).catch(() => null);

    const cleanBio = (acc.note ?? "").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const fields = (acc.fields ?? []).map((f) => ({
      name: f.name ?? "",
      value: (f.value ?? "").replace(/<[^>]+>/g, "").trim(),
      urls: extractUrls(f.value ?? ""),
      verified_at: f.verified_at ?? null,
    }));

    const avatarUrl = acc.avatar && !acc.avatar.includes("missing.png") ? acc.avatar : "";
    const avatarDhash = avatarUrl ? await fetchAvatarDhash(avatarUrl, ctx.signal) : null;
    const allFieldUrls = fields.flatMap((f) => f.urls);

    const corr =
      isDirectlyLinked(ctx.entity)
        ? { corroborated: true, reasons: ["هدف/رابط مباشر"] }
        : corroborateAgainstAnchor(ctx.anchor, {
            displayName: acc.display_name,
            bio: cleanBio,
            emails: extractEmails(cleanBio),
            links: [...allFieldUrls, ...extractUrls(cleanBio)],
            avatarDhash,
          });
    const allow = corr.corroborated || ctx.entity.depth === 0;

    const cands: Candidate[] = [];
    if (allow) {
      if (acc.display_name && looksLikeRealName(acc.display_name)) {
        cands.push({ type: "name", value: acc.display_name, relation: "الاسم في Mastodon", confidence: 86, origin: "self", corroborated: true });
      }
      if (avatarUrl) {
        cands.push({ type: "image", value: avatarUrl, label: `صورة @${user}@${host}`, relation: "صورة الحساب", confidence: 88, origin: "self", corroborated: true, data: { kind: "avatar", dhash: avatarDhash } });
      }
      for (const f of fields) {
        for (const u of f.urls) {
          // الحقول التي تحمل verified_at موثّقة برابط عكسي rel="me" من الخادم نفسه!
          const c = urlToCandidate(u, f.verified_at ? 95 : 82, f.verified_at ? "self" : "link", f.verified_at ? `رابط موثّق بـ rel=me (${f.name})` : `حقل ملف (${f.name})`);
          if (c) cands.push({ ...c, corroborated: Boolean(f.verified_at) || allow });
        }
      }
      cands.push(...textCandidates(cleanBio, 82, "link", "السيرة في Mastodon"));
    }

    return ok(
      {
        acct: `${acc.username}@${host}`,
        url: acc.url,
        display_name: acc.display_name,
        bio: cleanBio,
        followers: acc.followers_count,
        following: acc.following_count,
        statuses_count: acc.statuses_count,
        created_at: acc.created_at,
        last_status_at: acc.last_status_at,
        profile_fields: fields,
        recent_statuses: (Array.isArray(statuses?.data) ? statuses.data : []).slice(0, 15).map((s) => ({
          at: s.created_at,
          text: s.content.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " ").replace(/[ \t]+/g, " ").trim().slice(0, 6000),
          url: s.url,
          likes: s.favourites_count,
          boosts: s.reblogs_count,
        })),
        corroborated: allow,
      },
      dedupeCandidates(cands),
      {
        engine: "mastodon-api",
        entityPatch: {
          platform: "mastodon",
          displayName: acc.display_name || undefined,
          bio: cleanBio || undefined,
          avatar: avatarUrl || undefined,
          followers: acc.followers_count,
          following: acc.following_count,
          posts: acc.statuses_count,
          created: acc.created_at,
          lastActive: acc.last_status_at ?? undefined,
          url: acc.url,
          corroborated: allow,
          corroboration_reasons: corr.reasons,
          ...(avatarDhash ? { avatarDhash } : {}),
        },
      },
    );
  },
};

/* =============================== 7. linkhub_osint (تفكيك مجمّعات الروابط Linktree/Beacons/Bento...) =============================== */

export function isLinkhubCandidateUrl(url: string, platform?: unknown): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  const cls = classifyUrl(url);
  if (cls?.linkHub || LINKHUB_PLATFORMS.has(String(platform ?? ""))) return true;
  if (/(^|\.)(linktr\.ee|beacons\.ai|bento\.me|solo\.to|bio\.link|carrd\.co|allmylinks\.com|taplink\.cc|taplink\.at|lnk\.bio|campsite\.bio|heylink\.me|lit\.link|direct\.me|mez\.ink|milkshake\.app|stan\.store|about\.me)$/i.test(hostOf(url))) return true;
  return /\/(accounts|links|bio|socials|my-links)\/?(?:[?#].*)?$/i.test(url);
}

const linkhubOsint: ModuleDef = {
  id: "linkhub_osint",
  name: "تفكيك صفحات تجميع الروابط (Linktree · Beacons · Bento · صفحات الحسابات المخصّصة)",
  category: "profile",
  accepts: ["account", "url"],
  acceptsValue: (v) => isLinkhubCandidateUrl(v),
  description:
    "يفكك بيانات JSON المضمّنة (__NEXT_DATA__) وبنية DOM في صفحات Link-in-Bio وصفحات تجميع الحسابات المخصّصة (/accounts · /links) ليستخرج كل حسابات الهدف ومتاجره وهواتفه وبريده بدقة عالية.",
  async run(ctx) {
    const url = ctx.entity.value;
    if (!isLinkhubCandidateUrl(url, ctx.entity.data?.platform)) {
      return ok({ skipped: "ليست صفحة مجمّع روابط" }, [], { engine: "linkhub" });
    }
    const cls = classifyUrl(url);

    const r = await http(url, { timeout: 14000, signal: ctx.signal, maxBytes: 1_200_000 });
    if (!r.ok) return fail(`صفحة الروابط غير متاحة (HTTP ${r.status})`, { url });

    const $ = cheerio.load(r.text);
    let displayName = "";
    let bio = "";
    let avatar = "";
    const extractedLinks: { title: string; url: string }[] = [];

    // 1. Linktree / Beacons / Bento عبر __NEXT_DATA__
    const ndRaw = $("script#__NEXT_DATA__").first().contents().text();
    if (ndRaw) {
      try {
        const nd = JSON.parse(ndRaw);
        const pp = nd?.props?.pageProps;
        const acc = pp?.account ?? pp?.user ?? pp?.profile;
        if (acc) {
          displayName = safeStr(acc.pageTitle || acc.displayName || acc.name || acc.username, 80);
          bio = safeStr(acc.description || acc.bio, 400);
          avatar = safeStr(acc.profilePictureUrl || acc.avatarUrl || acc.avatar, 350);
        }
        for (const l of pp?.links ?? pp?.socialLinks ?? []) {
          if (typeof l?.url === "string" && /^https?:\/\//i.test(l.url)) {
            extractedLinks.push({ title: safeStr(l.title || l.type, 80), url: l.url });
          }
        }
        for (const s of acc?.socialLinks ?? []) {
          if (typeof s?.url === "string" && /^https?:\/\//i.test(s.url)) {
            extractedLinks.push({ title: safeStr(s.type, 40), url: s.url });
          }
        }
      } catch {
        /* fallback to DOM */
      }
    }

    // 2. مسار DOM النظيف لمجمّعات الروابط الأخرى (Carrd / Solo.to / Bio.link / About.me)
    if (!extractedLinks.length) {
      $("nav, footer").remove();
      displayName = displayName || ($('meta[property="og:title"]').attr("content") ?? $("h1").first().text().trim());
      bio = bio || ($('meta[property="og:description"]').attr("content") ?? "");
      avatar = avatar || ($('meta[property="og:image"]').attr("content") ?? "");
      $("a[href]").each((_, el) => {
        const h = ($(el).attr("href") || "").trim();
        if (!/^https?:\/\//i.test(h)) return;
        // استبعاد روابط ترويج المنصة نفسها مثل linktr.ee/?utm_source=...
        if (/linktr\.ee|beacons\.ai|bento\.me|solo\.to|bio\.link|carrd\.co|allmylinks\.com/i.test(h)) return;
        extractedLinks.push({ title: $(el).text().replace(/\s+/g, " ").trim().slice(0, 80), url: h });
      });
    }

    if (isBoilerplate(bio)) bio = "";
    if (avatar && !/^https?:\/\//i.test(avatar)) {
      try {
        avatar = new URL(avatar, url).toString();
      } catch {
        avatar = "";
      }
    }
    const avatarDhash = avatar ? await fetchAvatarDhash(avatar, ctx.signal) : null;
    const allUrls = extractedLinks.map((x) => x.url);
    const corr =
      isDirectlyLinked(ctx.entity)
        ? { corroborated: true, reasons: ["رابط معلن مباشرة"] }
        : corroborateAgainstAnchor(ctx.anchor, {
            displayName,
            bio,
            emails: extractEmails(r.text),
            links: allUrls,
            avatarDhash,
          });
    const allow = corr.corroborated || ctx.entity.depth === 0;

    const cands: Candidate[] = [];
    if (allow) {
      if (displayName && !isGenericName(displayName, cls?.handle) && looksLikeRealName(displayName)) {
        cands.push({ type: "name", value: displayName, relation: `الاسم في ${cls?.platform ?? "صفحة الروابط"}`, confidence: 88, origin: "self", corroborated: true });
      }
      if (avatar) {
        cands.push({ type: "image", value: avatar, label: "صورة مجمّع الروابط", relation: "صورة الحساب", confidence: 88, origin: "self", corroborated: true, data: { kind: "avatar", dhash: avatarDhash } });
      }
      for (const item of extractedLinks.slice(0, 35)) {
        const c = urlToCandidate(item.url, 92, "self", item.title ? `رابط معلن (${item.title})` : "رابط في صفحة الهوية");
        if (c) cands.push({ ...c, corroborated: true });
      }
      cands.push(...textCandidates(bio, 88, "self", "سيرة مجمّع الروابط"));
    }

    return ok(
      {
        hub_platform: cls?.platform ?? "linkhub",
        url,
        display_name: displayName || null,
        bio: bio || null,
        links_count: extractedLinks.length,
        links: extractedLinks,
        corroborated: allow,
      },
      dedupeCandidates(cands),
      {
        engine: "linkhub-json",
        entityPatch: {
          displayName: displayName || undefined,
          bio: bio || undefined,
          avatar: avatar || undefined,
          corroborated: allow,
          corroboration_reasons: corr.reasons,
          ...(avatarDhash ? { avatarDhash } : {}),
        },
      },
    );
  },
};

/* =============================== 8. crypto_osint (البيتكوين · الإيثيريوم · ENS) =============================== */

const cryptoOsint: ModuleDef = {
  id: "crypto_osint",
  name: "تحليل المحافظ الرقمية وWeb3 (Bitcoin · Ethereum · ENS)",
  category: "crypto",
  accepts: ["crypto"],
  description: "يفحص عناوين Bitcoin وEthereum ونطاقات ENS (.eth): الأرصدة، عدد المعاملات، أول وآخر نشاط، الرموز المملوكة، وهوية ENS المرتبطة.",
  async run(ctx) {
    const val = ctx.entity.value.trim();
    const cands: Candidate[] = [];

    // 1. Ethereum أو نطاق ENS (.eth)
    if (/^0x[a-fA-F0-9]{40}$/.test(val) || /\.eth$/i.test(val)) {
      const ensRes = await getJson<{
        address?: string;
        name?: string;
        displayName?: string;
        avatar?: string;
      }>(`https://api.ensideas.com/ens/resolve/${encodeURIComponent(val)}`, {
        signal: ctx.signal,
        trusted: true,
        timeout: 10000,
      }).catch(() => null);

      const address = (ensRes?.data?.address || (/^0x/i.test(val) ? val : "")).toLowerCase();
      const ensName = ensRes?.data?.name || (/\.eth$/i.test(val) ? val.toLowerCase() : null);

      if (!address) return fail("تعذّر حل عنوان المحفظة أو اسم ENS", { input: val });

      const [addrInfo, counters] = await Promise.all([
        getJson<{
          coin_balance?: string;
          is_contract?: boolean;
          ens_domain_name?: string;
          has_tokens?: boolean;
          exchange_rate?: string;
        }>(`https://eth.blockscout.com/api/v2/addresses/${address}`, { signal: ctx.signal, trusted: true, timeout: 12000 }).catch(() => null),
        getJson<{ transactions_count?: string; token_transfers_count?: string }>(
          `https://eth.blockscout.com/api/v2/addresses/${address}/counters`,
          { signal: ctx.signal, trusted: true, timeout: 10000 },
        ).catch(() => null),
      ]);

      const resolvedEns = ensName || addrInfo?.data?.ens_domain_name || null;
      const wei = BigInt(addrInfo?.data?.coin_balance || "0");
      const ethBalance = Number(wei / BigInt(1e12)) / 1e6;

      if (resolvedEns && resolvedEns.toLowerCase() !== val.toLowerCase()) {
        cands.push({ type: "crypto", value: resolvedEns.toLowerCase(), label: "ENS", relation: "اسم ENS مرتبط بالمحفظة", confidence: 95, origin: "self", corroborated: true, terminal: true });
        const baseHandle = resolvedEns.replace(/\.eth$/i, "");
        if (baseHandle.length >= 4 && /^[a-z0-9_\-]+$/i.test(baseHandle)) {
          cands.push({ type: "username", value: baseHandle, relation: "مشتق من اسم ENS (.eth)", confidence: 76, origin: "self" });
        }
      }
      if (address !== val.toLowerCase()) {
        cands.push({ type: "crypto", value: address, label: "ETH", relation: "عنوان محفظة ENS", confidence: 96, origin: "self", corroborated: true, terminal: true });
      }
      if (ensRes?.data?.avatar && /^https?:\/\//i.test(ensRes.data.avatar)) {
        cands.push({ type: "image", value: ensRes.data.avatar, label: `صورة ${resolvedEns ?? address.slice(0, 10)}`, relation: "صورة ENS", confidence: 88, origin: "self", corroborated: true, data: { kind: "avatar" } });
      }

      return ok(
        {
          chain: "ethereum",
          address,
          ens_name: resolvedEns,
          eth_balance: +ethBalance.toFixed(6),
          is_contract: Boolean(addrInfo?.data?.is_contract),
          has_erc20_tokens: Boolean(addrInfo?.data?.has_tokens),
          transactions_count: Number(counters?.data?.transactions_count ?? 0),
          token_transfers_count: Number(counters?.data?.token_transfers_count ?? 0),
          avatar: ensRes?.data?.avatar ?? null,
          explorer: `https://eth.blockscout.com/address/${address}`,
        },
        dedupeCandidates(cands),
        { engine: "blockscout+ens", entityPatch: { label: resolvedEns ? `${resolvedEns} (${ethBalance.toFixed(3)} ETH)` : `${ethBalance.toFixed(3)} ETH` } },
      );
    }

    // 1.5 TRON (TRX / TRC-20 USDT — شائع جداً في المنطقة العربية!)
    if (/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(val)) {
      const tronRes = await getJson<{
        balance?: number;
        totalTransactionCount?: number;
        date_created?: number;
        latest_operation_time?: number;
        trc20token_balances?: { tokenAbbr?: string; tokenName?: string; balance?: string; tokenDecimal?: number }[];
      }>(`https://apilist.tronscanapi.com/api/accountv2?address=${encodeURIComponent(val)}`, {
        signal: ctx.signal,
        trusted: true,
        timeout: 12000,
      }).catch(() => null);
      const td = tronRes?.data;
      if (!td) return fail("تعذّر جلب بيانات عنوان TRON من TronScan", { address: val, chain: "tron" });
      const trxBal = Number(td.balance ?? 0) / 1e6;
      const trc20 = (td.trc20token_balances ?? []).slice(0, 12).map((t) => ({
        symbol: t.tokenAbbr,
        name: t.tokenName,
        amount: +(Number(t.balance ?? 0) / 10 ** Number(t.tokenDecimal ?? 6)).toFixed(4),
      }));
      const usdt = trc20.find((t) => t.symbol === "USDT")?.amount ?? 0;
      return ok(
        {
          chain: "tron",
          address: val,
          trx_balance: +trxBal.toFixed(6),
          usdt_trc20_balance: usdt,
          trc20_tokens: trc20,
          transactions_count: Number(td.totalTransactionCount ?? 0),
          created_at: td.date_created ? new Date(td.date_created).toISOString() : null,
          latest_tx_at: td.latest_operation_time ? new Date(td.latest_operation_time).toISOString() : null,
          explorer: `https://tronscan.org/#/address/${val}`,
        },
        [],
        { engine: "tronscan", entityPatch: { label: `TRON: ${trxBal.toFixed(2)} TRX${usdt ? ` · ${usdt.toFixed(2)} USDT` : ""}` } },
      );
    }

    // 1.6 TON (Telegram Open Network — شائع مع قنوات وبوتات تيليجرام)
    if (/^(?:UQ|EQ)[A-Za-z0-9_-]{46}$/.test(val)) {
      const tonRes = await getJson<{ balance?: number; status?: string; last_activity?: number; name?: string; interfaces?: string[] }>(
        `https://tonapi.io/v2/accounts/${encodeURIComponent(val)}`,
        { signal: ctx.signal, trusted: true, timeout: 12000 },
      ).catch(() => null);
      const t = tonRes?.data;
      if (!t) return fail("تعذّر جلب بيانات محفظة TON", { address: val, chain: "ton" });
      const tonBal = Number(t.balance ?? 0) / 1e9;
      return ok(
        {
          chain: "ton",
          address: val,
          ton_balance: +tonBal.toFixed(6),
          status: t.status ?? null,
          name: t.name ?? null,
          interfaces: t.interfaces ?? [],
          last_activity: t.last_activity ? new Date(t.last_activity * 1000).toISOString() : null,
          explorer: `https://tonviewer.com/${val}`,
        },
        [],
        { engine: "tonapi", entityPatch: { label: `TON: ${tonBal.toFixed(3)} TON${t.name ? ` (${t.name})` : ""}` } },
      );
    }

    // 1.7 Solana (base58 length 32..44 not matching Bitcoin prefixes 1/3/bc1)
    if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(val) && !/^(bc1|[13][a-km-zA-HJ-NP-Z1-9]{25,34}$)/.test(val)) {
      const rpcRes = await http("https://api.mainnet-beta.solana.com", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [val] }),
        trusted: true,
        timeout: 10000,
        signal: ctx.signal,
      }).catch(() => null);
      const sigRes = await http("https://api.mainnet-beta.solana.com", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "getSignaturesForAddress", params: [val, { limit: 5 }] }),
        trusted: true,
        timeout: 10000,
        signal: ctx.signal,
      }).catch(() => null);
      if (!rpcRes?.ok) return fail("تعذّر جلب بيانات عنوان Solana", { address: val, chain: "solana" });
      try {
        const balJson = JSON.parse(rpcRes.text) as { result?: { value?: number } };
        const sigJson = sigRes?.ok ? (JSON.parse(sigRes.text) as { result?: { signature?: string; blockTime?: number }[] }) : null;
        const solBal = Number(balJson.result?.value ?? 0) / 1e9;
        const sigs = sigJson?.result ?? [];
        return ok(
          {
            chain: "solana",
            address: val,
            sol_balance: +solBal.toFixed(6),
            recent_signatures_count: sigs.length,
            latest_tx_at: sigs[0]?.blockTime ? new Date(sigs[0].blockTime * 1000).toISOString() : null,
            sample_transactions: sigs.map((s) => ({ signature: s.signature, at: s.blockTime ? new Date(s.blockTime * 1000).toISOString() : null })),
            explorer: `https://solscan.io/account/${val}`,
          },
          [],
          { engine: "solana-rpc", entityPatch: { label: `SOL: ${solBal.toFixed(4)} SOL` } },
        );
      } catch {
        return fail("تعذّر تحليل استجابة Solana", { address: val, chain: "solana" });
      }
    }

    // 2. Bitcoin (Mempool.space + Blockchain.info)
    const [mempool, rawAddr] = await Promise.all([
      getJson<{
        address?: string;
        chain_stats?: { funded_txo_count?: number; funded_txo_sum?: number; spent_txo_sum?: number; tx_count?: number };
      }>(`https://mempool.space/api/address/${encodeURIComponent(val)}`, { signal: ctx.signal, trusted: true, timeout: 12000 }).catch(() => null),
      getJson<{
        n_tx?: number;
        total_received?: number;
        total_sent?: number;
        final_balance?: number;
        txs?: { hash?: string; time?: number }[];
      }>(`https://blockchain.info/rawaddr/${encodeURIComponent(val)}?limit=5`, { signal: ctx.signal, trusted: true, timeout: 12000 }).catch(() => null),
    ]);

    const cs = mempool?.data?.chain_stats;
    if (!cs && !rawAddr?.data) return fail("تعذّر جلب بيانات عنوان البيتكوين", { address: val });

    const satReceived = cs?.funded_txo_sum ?? rawAddr?.data?.total_received ?? 0;
    const satSent = cs?.spent_txo_sum ?? rawAddr?.data?.total_sent ?? 0;
    const satBal = satReceived - satSent;
    const txCount = cs?.tx_count ?? rawAddr?.data?.n_tx ?? 0;
    const txs = rawAddr?.data?.txs ?? [];

    return ok(
      {
        chain: "bitcoin",
        address: val,
        btc_balance: +(satBal / 1e8).toFixed(8),
        total_received_btc: +(satReceived / 1e8).toFixed(8),
        total_sent_btc: +(satSent / 1e8).toFixed(8),
        transactions_count: txCount,
        latest_tx_at: txs[0]?.time ? isoDate(txs[0].time) : null,
        sample_transactions: txs.map((t) => ({ hash: t.hash, at: t.time ? isoDate(t.time) : null })),
        explorer: `https://mempool.space/address/${val}`,
      },
      [],
      { engine: "mempool+blockchain.info", entityPatch: { label: `${(satBal / 1e8).toFixed(4)} BTC (${txCount} معاملة)` } },
    );
  },
};

/* =============================== 9. person_osint (ORCID الأكاديمي + Wikidata الموثّق) =============================== */

const personOsint: ModuleDef = {
  id: "person_osint",
  name: "السجل الأكاديمي والمعرفي الموثّق (ORCID + Wikidata)",
  category: "identity",
  accepts: ["name"],
  collect: "contacts",
  description:
    "يبحث في السجل الأكاديمي العالمي ORCID وقاعدة Wikidata (بتطابق صارم للاسم الكامل مع سياق التحقيق) لاستخراج الانتماءات المؤسسية والحسابات الرسمية الموثّقة فقط.",
  async run(ctx) {
    const fullName = ctx.entity.value.trim();
    if (fullName.split(/\s+/).length < 2) return ok({ skipped: "يتطلب اسماً ثنائياً فأكثر لمنع التشابه العشوائي" }, [], { engine: "orcid+wikidata" });

    const cands: Candidate[] = [];
    const out: Record<string, unknown> = { name: fullName };

    // 1. ORCID Expanded Search (فقط المطابقة التامة للاسم الأول والأخير)
    const parts = fullName.split(/\s+/);
    const given = parts[0];
    const family = parts[parts.length - 1];
    const orcidRes = await getJson<{
      "expanded-result"?: {
        "orcid-id"?: string;
        "given-names"?: string;
        "family-names"?: string;
        "institution-name"?: string[];
        email?: string[];
      }[];
    }>(
      `https://pub.orcid.org/v3.0/expanded-search/?q=given-names:${encodeURIComponent(given)}+AND+family-names:${encodeURIComponent(family)}&rows=5`,
      { headers: { accept: "application/json" }, signal: ctx.signal, trusted: true, timeout: 10000 },
    ).catch(() => null);

    const exactOrcid = (orcidRes?.data?.["expanded-result"] ?? []).filter(
      (x) =>
        `${x["given-names"] ?? ""} ${x["family-names"] ?? ""}`.trim().toLowerCase() === fullName.toLowerCase(),
    );
    if (exactOrcid.length) {
      out.orcid_records = exactOrcid.map((x) => ({
        orcid: x["orcid-id"],
        url: `https://orcid.org/${x["orcid-id"]}`,
        institutions: x["institution-name"] ?? [],
        emails: x.email ?? [],
      }));
      // لا نضيف حساب ORCID تلقائياً ككيان إلا إذا كان هناك باحث واحد فقط بهذا الاسم الدقيق أو تطابق مع البريد/النطاق المرجعي
      if (exactOrcid.length === 1) {
        const rec = exactOrcid[0];
        cands.push({
          type: "account",
          value: `https://orcid.org/${rec["orcid-id"]}`,
          label: "ORCID",
          relation: "سجل باحث أكاديمي مطابق بالاسم",
          confidence: ctx.entity.depth === 0 ? 74 : 64,
          origin: "search",
          data: { platform: "orcid", institutions: rec["institution-name"] },
        });
        for (const em of rec.email ?? []) {
          if (isValidExtractedEmail(em)) cands.push({ type: "email", value: em.toLowerCase(), relation: "بريد عام في سجل ORCID", confidence: 78, origin: "link" });
        }
      }
    }

    // 2. Wikidata Verified Official Accounts — يدعم العربية والإنجليزية معاً!
    const hasAr = /[\u0600-\u06FF]/.test(fullName);
    const wdLangs = hasAr ? ["ar", "en"] : ["en", "ar"];
    const wdSearches = await Promise.all(
      wdLangs.map((lg) =>
        getJson<{ search?: { id: string; label?: string; description?: string; match?: { text?: string } }[] }>(
          `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(fullName)}&language=${lg}&uselang=${lg}&format=json&limit=5`,
          { signal: ctx.signal, trusted: true, timeout: 9000 },
        ).catch(() => null),
      ),
    );
    const wdAll = wdSearches.flatMap((s) => s?.data?.search ?? []);
    const fnNorm = normAr(fullName);
    const topWd = wdAll.find((s) => normAr(s.label ?? "") === fnNorm || normAr(s.match?.text ?? "") === fnNorm);
    if (topWd) {
      const entRes = await getJson<{
        entities?: Record<
          string,
          {
            claims?: Record<string, { mainsnak?: { datavalue?: { value?: unknown } } }[]>;
          }
        >;
      }>(`https://www.wikidata.org/wiki/Special:EntityData/${topWd.id}.json`, {
        signal: ctx.signal,
        trusted: true,
        timeout: 10000,
      }).catch(() => null);

      const claims = entRes?.data?.entities?.[topWd.id]?.claims;
      if (claims) {
        const claimStr = (pid: string): string | null => {
          const v = claims[pid]?.[0]?.mainsnak?.datavalue?.value;
          return typeof v === "string" ? v : null;
        };
        // التحقق من أنه كيان إنسان (P31 = Q5)
        const isHuman = (claims.P31 ?? []).some((c) => (c.mainsnak?.datavalue?.value as { id?: string } | undefined)?.id === "Q5");
        if (isHuman) {
          const wdAccounts = {
            x: claimStr("P2002"),
            instagram: claimStr("P2003"),
            github: claimStr("P2037"),
            youtube: claimStr("P2397"),
            telegram: claimStr("P3789"),
            bluesky: claimStr("P12361"),
            mastodon: claimStr("P4033"),
            website: claimStr("P856"),
            orcid: claimStr("P496"),
          };
          out.wikidata = { id: topWd.id, description: topWd.description, verified_identifiers: wdAccounts };

          // شرط الأمان الصارم ضد تشابه أسماء المشاهير مع أشخاص عاديين:
          // إذا كان البحث بدأ من الاسم مباشرة (depth === 0) نقبل الحسابات الرسمية للشخصية،
          // أما إذا بدأ من حساب/معرّف فلا نقبل بيانات Wikidata إلا إذا طابق أحد معرّفات Wikidata معرّفات الهدف المؤكدة!
          const matchesAnchorHandle = [wdAccounts.x, wdAccounts.instagram, wdAccounts.github, wdAccounts.telegram]
            .filter(Boolean)
            .some((h) => ctx.anchor.handles.has(String(h).toLowerCase()));

          if (ctx.entity.depth === 0 || matchesAnchorHandle) {
            const conf = matchesAnchorHandle ? 94 : 80;
            if (wdAccounts.x) cands.push({ type: "x_account", value: wdAccounts.x, relation: "حساب رسمي موثّق في Wikidata", confidence: conf, origin: "link", corroborated: matchesAnchorHandle });
            if (wdAccounts.github) cands.push({ type: "github_account", value: wdAccounts.github, relation: "حساب GitHub في Wikidata", confidence: conf, origin: "link", corroborated: matchesAnchorHandle });
            if (wdAccounts.instagram) cands.push({ type: "instagram_account", value: wdAccounts.instagram, relation: "حساب Instagram في Wikidata", confidence: conf, origin: "link", corroborated: matchesAnchorHandle });
            if (wdAccounts.youtube) cands.push({ type: "youtube_channel", value: wdAccounts.youtube, relation: "قناة YouTube في Wikidata", confidence: conf, origin: "link", corroborated: matchesAnchorHandle });
            if (wdAccounts.telegram) cands.push({ type: "telegram_account", value: wdAccounts.telegram, relation: "قناة Telegram في Wikidata", confidence: conf, origin: "link", corroborated: matchesAnchorHandle });
            if (wdAccounts.website) {
              const c = urlToCandidate(wdAccounts.website, conf, "link", "الموقع الرسمي في Wikidata");
              if (c) cands.push(c);
            }
          }
        }
      }
    }

    return ok(out, dedupeCandidates(cands), { engine: "orcid+wikidata" });
  },
};

export const DEEP_MODULES: ModuleDef[] = [
  keybasePgp,
  devPackages,
  telegramOsint,
  youtubeOsint,
  blueskyOsint,
  fediverseOsint,
  linkhubOsint,
  cryptoOsint,
  personOsint,
];

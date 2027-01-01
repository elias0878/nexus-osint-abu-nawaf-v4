// وحدات منصات بلا مفتاح API: إنستغرام (مصادر متعددة) وسناب شات (__NEXT_DATA__ العام)
import { classifyUrl } from "@/lib/detect";
import { flagsIn, igMediaIdDate, igShortcodeDate, pinnedPlace } from "./extract";
import { activityProfile, dedupeCandidates, isPlatformSuggestionDenied, textCandidates } from "./helpers";
import { fail, ok, type Candidate, type ModuleCtx, type ModuleDef } from "./types";
import { getJson, http, isBoilerplate, looksLikeRealName, LOGIN_WALL_RE } from "./util";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

/** «2,804 Followers, 21 Following, 9 Posts - See Instagram photos and videos from NAME (@h)» (+ اختصارات K/M) */
function parseIgCounts(text: string) {
  const num = (s?: string) => {
    if (!s) return null;
    const m = s.replace(/,/g, "").match(/^([\d.]+)\s*([KkMm])?$/);
    if (!m) return null;
    const v = Number(m[1]) * (m[2] ? (/k/i.test(m[2]) ? 1e3 : 1e6) : 1);
    return Number.isFinite(v) ? Math.round(v) : null;
  };
  const f = text.match(/([\d.,]+\s*[KkMm]?)\s+Followers?/i)?.[1];
  const g = text.match(/([\d.,]+\s*[KkMm]?)\s+Following/i)?.[1];
  const p = text.match(/([\d.,]+\s*[KkMm]?)\s+Posts?/i)?.[1];
  const name = text.match(/(?:photos and videos from|on Instagram:?)\s+(.+?)\s+\(@([\w.]+)\)/i) ?? text.match(/^(.+?)\s+\(@([\w.]+)\)/);
  return { followers: num(f?.trim()), following: num(g?.trim()), posts: num(p?.trim()), name: name?.[1]?.trim() ?? null, handle: name?.[2] ?? null };
}

interface IgUser {
  id?: string;
  full_name?: string;
  biography?: string;
  external_url?: string | null;
  is_private?: boolean;
  is_verified?: boolean;
  is_business_account?: boolean;
  category_name?: string | null;
  business_email?: string | null;
  business_phone_number?: string | null;
  profile_pic_url_hd?: string;
  profile_pic_url?: string;
  edge_followed_by?: { count?: number };
  edge_follow?: { count?: number };
  edge_owner_to_timeline_media?: { count?: number };
  bio_links?: { url?: string; title?: string }[];
}

/* ------------------------------- بوابة العرض المجهول لإنستغرام (Instaloader-equivalent بلا حساب) ------------------------------- */
// خدمة عرض مجهول عامة تجلب الملف عبر خوادمها: الملف + آخر 12 منشوراً + القصص النشطة + سجل يومي للعدادات.
// صاحب الحساب لا يرى أي أثر للمشاهدة (لا تسجيل دخول ولا «مشاهدة قصة» باسمنا). الوسائط تُقدَّم عبر وكيل الخدمة المشفّر.
const IGV = "https://insta-stories-viewer.com";
const IGV_IMG = "https://cdn.iqsaved.com/img2.php?url=";
interface IgvEdge {
  id?: string;
  display_url?: string;
  thumbnail_src?: string;
  is_video?: boolean | string;
  video_url?: string;
  edge_media_preview_like?: number | string;
  video_view_count?: number | string;
  taken_at?: number;
  display_url_filename?: string;
}
interface IgvUser {
  id?: string | number;
  username?: string;
  full_name?: string;
  biography?: string;
  external_url?: string;
  category_name?: string;
  business_category_name?: string;
  profile_pic_url?: string;
  edge_follow?: number | string;
  edge_followed_by?: number | string;
  edges_count?: number | string;
  is_verified?: boolean | string;
  is_private?: boolean | string;
  edges?: IgvEdge[];
  reels?: string | IgvEdge[];
}
const truthy = (v: unknown) => v === true || v === "True" || v === "true";
const n0 = (v: unknown) => (v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
/** القصص تصل كنص بصيغة بايثون (repr) — تحليل متسامح بالتعابير النمطية */
function parseReels(r: IgvUser["reels"]): IgvEdge[] {
  if (Array.isArray(r)) return r;
  if (typeof r !== "string" || r.length < 5) return [];
  const out: IgvEdge[] = [];
  for (const chunk of r.split(/\},\s*\{/)) {
    const g = (k: string) => chunk.match(new RegExp(`'${k}':\\s*'([^']*)'`))?.[1];
    const gn = (k: string) => chunk.match(new RegExp(`'${k}':\\s*(\\d+|True|False)`))?.[1];
    if (!g("display_url") && !g("video_url")) continue;
    out.push({ id: g("id") ?? gn("id"), display_url: g("display_url"), thumbnail_src: g("thumbnail_src"), video_url: g("video_url") || undefined, is_video: gn("is_video") === "True", taken_at: gn("taken_at") ? Number(gn("taken_at")) : undefined, display_url_filename: g("display_url_filename") });
  }
  return out;
}
async function igvSession(h: string, serverType: string, H: Record<string, string>, signal: AbortSignal, until: number): Promise<{ user: IgvUser | null; error?: string }> {
  const t0 = Date.now();
  const r = await igvSessionInner(h, serverType, H, signal, until);
  if (process.env.IGV_DEBUG) console.error(`[igv] ${h} ${serverType} ${Date.now() - t0}ms budget=${until - t0} ${r.user ? "OK" : r.error}`);
  return r;
}
async function igvSessionInner(h: string, serverType: string, H: Record<string, string>, signal: AbortSignal, until: number): Promise<{ user: IgvUser | null; error?: string }> {
  try {
    const tok = await getJson<{ token?: string }>(`${IGV}/connect/`, { timeout: 10000, signal, trusted: true, headers: H });
    if (!tok.data?.token) return { user: null, error: `تعذّر الحصول على رمز الجلسة (HTTP ${tok.status})` };
    const open = await fetch(`${IGV}/socket.io/?EIO=4&transport=polling&t=${Date.now()}`, { headers: H, signal });
    const ot = await open.text();
    const sid = (JSON.parse(ot.slice(ot.indexOf("{"))) as { sid?: string }).sid;
    if (!sid) return { user: null, error: "فشل فتح الجلسة" };
    const ck = open.headers.get("set-cookie");
    const H2: Record<string, string> = { ...H, ...(ck ? { cookie: ck.split(";")[0] } : {}) };
    const base = `${IGV}/socket.io/?EIO=4&transport=polling&sid=${sid}`;
    const post = (body: string) => fetch(base, { method: "POST", headers: { ...H2, "content-type": "text/plain;charset=UTF-8" }, body, signal }).then((r) => r.text());
    await post("40");
    await fetch(`${base}&t=${Date.now()}`, { headers: H2, signal }).then((r) => r.text());
    await post(`42${JSON.stringify(["search", { username: h, date: Date.now(), token: tok.data.token, serverType }])}`);
    while (Date.now() < until) {
      let pollErr = "";
      const r = await fetch(`${base}&t=${Date.now()}`, { headers: H2, signal: AbortSignal.any([signal, AbortSignal.timeout(Math.max(1000, until - Date.now()))]) }).catch((e: Error) => ((pollErr = e.name === "TimeoutError" ? "" : e.message), null));
      if (!r) {
        if (pollErr) return { user: null, error: `انقطاع الاستطلاع: ${pollErr}` };
        break;
      }
      if (r.status !== 200) return { user: null, error: `الجلسة رُفضت (HTTP ${r.status}: ${(await r.text().catch(() => "")).slice(0, 60)})` };
      const payload = await r.text();
      for (const pkt of payload.split("\x1e")) {
        if (pkt === "2") await post("3");
        if (!pkt.startsWith("42")) continue;
        try {
          const [ev, body] = JSON.parse(pkt.slice(2)) as [string, { data?: { status?: string; user?: IgvUser; code?: string | number } }];
          if (ev !== "searchResult") continue;
          if (body?.data?.status === "success" && body.data.user) return { user: body.data.user };
          return { user: null, error: `الخدمة: ${body?.data?.status ?? "?"} (${body?.data?.code ?? ""})` };
        } catch {
          /* حزمة غير قابلة للتحليل */
        }
      }
    }
    return { user: null, error: "لا استجابة من الخدمة ضمن المهلة" };
  } catch (e) {
    return { user: null, error: e instanceof Error ? e.message : "فشل" };
  }
}
let igvTail: Promise<unknown> = Promise.resolve();
function igvExclusive<T>(fn: () => Promise<T>): Promise<T> {
  const next = igvTail.then(fn, fn);
  igvTail = next.catch(() => undefined);
  return next;
}
let igvCircuitUntil = 0;
let igvConsecutiveFails = 0;

async function igViewer(h: string, signal: AbortSignal, budgetMs = 16000) {
  if (Date.now() < igvCircuitUntil) {
    return { user: null, history: [], error: "الخدمة الوسيطة في تهدئة مؤقتة" };
  }
  const until = Date.now() + budgetMs;
  const H: Record<string, string> = { "user-agent": UA, referer: `${IGV}/${h}/`, origin: IGV, "accept-language": "en-US,en;q=0.9" };
  const out: { user: IgvUser | null; history: { date: string; followers: number | null; following: number | null; posts: number | null }[]; error?: string } = { user: null, history: [] };
  // 1) الصفحة المخزّنة: سجل العدادات اليومي (CHART_DATA) — مراقبة تغيّر على غرار instagram_monitor
  const page = await http(`${IGV}/${encodeURIComponent(h)}/`, { timeout: 8000, signal, trusted: true, maxBytes: 600_000, headers: H }).catch(() => null);
  const chart = page?.text.match(/var CHART_DATA = (\{[\s\S]*?\});/)?.[1];
  if (chart) {
    try {
      const cd = JSON.parse(chart) as Record<string, { followers?: number; followings?: number; posts?: number }>;
      out.history = Object.entries(cd)
        .map(([ts, v]) => ({ date: new Date(Number(ts) * 1000).toISOString().slice(0, 10), followers: n0(v.followers), following: n0(v.followings), posts: n0(v.posts) }))
        .sort((a, b) => a.date.localeCompare(b.date));
    } catch {
      /* ignore */
    }
  }
  // 2) جلسة سريعة محددة السقف (11ث بدل 45ث) مع قاطع دائرة تلقائي لمنع تعليق الطابور
  const r1 = await igvExclusive(() => igvSession(h, "stories-posts", H, signal, Math.min(until, Date.now() + 11000)));
  const results = [r1];
  if (!r1.user && !/private|not.?found|غير موجود/i.test(r1.error ?? "")) {
    igvConsecutiveFails++;
    if (igvConsecutiveFails >= 3) igvCircuitUntil = Date.now() + 4 * 60_000;
  } else if (r1.user) {
    igvConsecutiveFails = 0;
  }
  const merged: IgvUser = {};
  for (const res of results) {
    if (!res.user) {
      if (!out.error) out.error = res.error;
      continue;
    }
    for (const [k, v] of Object.entries(res.user)) {
      const cur = (merged as Record<string, unknown>)[k];
      if (k === "edges") merged.edges = [...(merged.edges ?? []), ...((v as IgvEdge[]) ?? [])];
      else if (k === "reels") merged.reels = [...parseReels(merged.reels), ...parseReels(v as IgvUser["reels"])];
      else if (cur == null || cur === "" || cur === "0" || cur === 0) (merged as Record<string, unknown>)[k] = v;
    }
  }
  if (merged.username || merged.id) {
    out.user = merged;
    out.error = undefined;
  }
  return out;
}

const instagramOsint: ModuleDef = {
  id: "instagram_osint",
  name: "Instagram OSINT (واجهة عامة + فهرسة البحث + الأرشيف)",
  category: "social",
  accepts: ["instagram_account"],
  description:
    "يجمع ملف إنستغرام بلا تسجيل دخول من ثلاثة مصادر متتالية: واجهة web_profile_info العامة، ثم مقتطفات محركات البحث المفهرسة (المتابِعون/المتابَعون/المنشورات/الاسم)، ثم آخر لقطة أرشيفية (og:description). لا يقرأ صفحة الدخول كأنها ملف الهدف.",
  async run(ctx: ModuleCtx) {
    // الحساب غير المؤكّد (تطابق معرّف) لا يمنح ما يُستخرج منه صفة «مؤكّد»
    const trusted = ctx.entity.depth === 0 || ctx.entity.data?.corroborated === true;
    const h = ctx.entity.value.replace(/^@/, "").replace(/\/$/, "");
    const tried: Record<string, string> = {};
    const data: Record<string, unknown> = { handle: h, url: `https://www.instagram.com/${h}/` };
    let user: IgUser | null = null;
    let viewer: Record<string, unknown> | null = null;

    // 0) بوابة العرض المجهول: الملف + آخر المنشورات + القصص النشطة + سجل العدادات اليومي
    const gv = await igViewer(h, ctx.signal).catch((e: Error) => ({ user: null, history: [], error: e.message }));
    if (gv.user) {
      const u = gv.user;
      tried.viewer = "ok";
      const px = (v?: string) => (v ? IGV_IMG + encodeURIComponent(v) : undefined);
      user = {
        id: u.id != null ? String(u.id) : undefined,
        full_name: u.full_name || undefined,
        biography: u.biography || undefined,
        external_url: u.external_url || null,
        is_private: truthy(u.is_private),
        is_verified: truthy(u.is_verified),
        category_name: u.category_name || u.business_category_name || null,
        profile_pic_url: px(u.profile_pic_url),
        edge_followed_by: { count: n0(u.edge_followed_by) ?? undefined },
        edge_follow: { count: n0(u.edge_follow) ?? undefined },
        edge_owner_to_timeline_media: { count: n0(u.edges_count) ?? undefined },
      };
      const posts = (u.edges ?? []).map((e) => ({
        id: e.id,
        url: e.id ? `https://www.instagram.com/p/${e.id}/` : undefined,
        at: e.id ? igShortcodeDate(e.id) : null,
        kind: truthy(e.is_video) ? "فيديو/ريل" : "صورة",
        thumbnail: px(e.thumbnail_src ?? e.display_url),
        video: truthy(e.is_video) && e.video_url ? px(e.video_url) : undefined,
        likes: n0(e.edge_media_preview_like) ?? undefined,
        views: n0(e.video_view_count) || undefined,
        text: truthy(e.is_video) ? "منشور فيديو" : "منشور صورة",
      }));
      const stories = parseReels(u.reels).map((e) => ({
        id: e.id,
        at: e.taken_at ? new Date(e.taken_at * 1000).toISOString() : e.id ? igMediaIdDate(e.id) : null,
        kind: truthy(e.is_video) ? "قصة فيديو" : "قصة صورة",
        thumbnail: px(e.thumbnail_src ?? e.display_url),
        video: truthy(e.is_video) && e.video_url ? px(e.video_url) : undefined,
        text: `${truthy(e.is_video) ? "قصة فيديو" : "قصة صورة"} نشطة — نُشرت خلال آخر 24 ساعة${e.taken_at ? "" : " (التوقيت الدقيق غير متاح)"}`,
      }));
      const hist = gv.history;
      const changes: string[] = [];
      for (let i = 1; i < hist.length; i++) {
        const a = hist[i - 1];
        const b = hist[i];
        if (a.posts != null && b.posts != null && b.posts !== a.posts) changes.push(`${b.date}: المنشورات ${a.posts} → ${b.posts}`);
        if (a.following != null && b.following != null && b.following !== a.following) changes.push(`${b.date}: المتابَعون ${a.following} → ${b.following}`);
      }
      viewer = {
        posts,
        stories,
        profile_history: hist.slice(-60),
        profile_history_changes: changes.slice(-30),
        account_signals: {
          has_active_story: stories.length > 0,
          latest_story_at: stories.map((x) => x.at).filter(Boolean).sort().pop() ?? null,
          latest_post_at: posts.map((x) => x.at).filter(Boolean).sort().pop() ?? null,
          platform_user_id: user.id ?? null,
          private_account: user.is_private,
          verified: user.is_verified,
        },
      };
    } else tried.viewer = gv.error ?? "فشل";

    // 1) الواجهة العامة (تنجح أحياناً من بعض عناوين الخوادم)
    const api = user ? null : await getJson<{ data?: { user?: IgUser | null }; status?: string }>(`https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(h)}`, {
      timeout: 12000,
      signal: ctx.signal,
      trusted: true,
      headers: { "x-ig-app-id": "936619743392459", "user-agent": UA, accept: "application/json" },
    }).catch(() => null);
    if (user) {
      /* من البوابة */
    } else if (api?.data?.data?.user) {
      user = api.data.data.user;
      tried.api = "ok";
    } else if (api?.data && api.data.data && api.data.data.user === null) {
      tried.api = "user=null";
      data.exists = false;
    } else tried.api = `محجوب (HTTP ${api?.status ?? "—"})`;

    // 2) مقتطفات البحث المفهرسة لصفحة الملف نفسها
    let snippet: ReturnType<typeof parseIgCounts> | null = null;
    if (!user) {
      const { multiSearch, OPERATOR_ENGINES } = await import("./search-engines");
      const { hits } = await multiSearch(`site:instagram.com "${h}"`, { signal: ctx.signal, term: h, keys: ctx.keys, pages: 1, useLocal: true, only: OPERATOR_ENGINES });
      const own = hits.find((x) => classifyUrl(x.url)?.platform === "instagram" && classifyUrl(x.url)?.handle.toLowerCase() === h.toLowerCase());
      // المنشورات المفهرسة للحساب نفسه: نصوصها تُنقَّب مثل أي منشور (إنستغرام يغلق قراءتها مباشرة)
      const clean = (s: string) => s.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim();
      const hx = h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const mine = new RegExp(`\\(@${hx}\\)|(?:^|[-–—]\\s*)@?${hx} on [A-Z]`, "i");
      const indexed = hits
        .filter((x) => x !== own && /instagram\.com\/(?:[^/]+\/)?(?:p|reel|tv)\//i.test(x.url) && mine.test(clean(`${x.title} ${x.snippet}`)))
        .slice(0, 12)
        .map((x) => {
          const d = clean(`${x.title} ${x.snippet}`).match(/\b(?:on|·)\s+([A-Z][a-z]+ \d{1,2}, \d{4})/)?.[1];
          return { url: x.url, text: clean(`${x.title.replace(/^(?:Reel|Post|Photo|Video) (?:shared )?by .*$/i, "")} ${x.snippet}`), at: d && !Number.isNaN(Date.parse(d)) ? new Date(`${d} UTC`).toISOString() : undefined };
        });
      if (indexed.length) data.indexed_posts = indexed;
      if (own) {
        own.title = clean(own.title);
        if (own.snippet && !isBoilerplate(own.snippet) && !/^\d[\d.,KkMm]* Followers/.test(own.snippet)) data.biography = clean(own.snippet).slice(0, 400);
        const parsed = parseIgCounts(`${own.title} ${own.snippet}`);
        if (parsed.followers != null || parsed.name) {
          snippet = parsed;
          data.search_snippet = { title: own.title, snippet: own.snippet.slice(0, 300), url: own.url };
        }
      }
      tried.search = snippet ? "ok" : hits.length ? "لا مقتطف لهذا الملف" : "لا نتائج";
    }

    // 3) آخر لقطة أرشيفية لصفحة الملف
    let archived: ReturnType<typeof parseIgCounts> & { ts?: string; avatar?: string | null; bio?: string | null } = { followers: null, following: null, posts: null, name: null, handle: null };
    if (!user && !snippet) {
      const cdx = await getJson<string[][]>(`https://web.archive.org/cdx/search/cdx?url=instagram.com/${encodeURIComponent(h)}/&output=json&filter=statuscode:200&limit=-3&fl=timestamp,original`, {
        timeout: 15000,
        signal: ctx.signal,
        trusted: true,
      }).catch(() => null);
      const rows = (cdx?.data ?? []).slice(1);
      const last = rows[rows.length - 1];
      if (last) {
        const snap = await http(`https://web.archive.org/web/${last[0]}id_/${last[1]}`, { timeout: 15000, signal: ctx.signal, trusted: true, maxBytes: 1_500_000 }).catch(() => null);
        const html = snap?.text ?? "";
        const og = (p: string) => html.match(new RegExp(`<meta[^>]+property="og:${p}"[^>]+content="([^"]*)"`, "i"))?.[1] ?? null;
        const desc = og("description") ?? "";
        if (desc && !LOGIN_WALL_RE.test(desc)) {
          archived = { ...parseIgCounts(desc), ts: last[0], avatar: og("image"), bio: null };
          data.archive_snapshot = `https://web.archive.org/web/${last[0]}/${last[1]}`;
        }
      }
      tried.archive = archived.ts ? `لقطة ${archived.ts.slice(0, 8)}` : rows.length ? "لقطة بلا بيانات ملف" : "لا لقطات";
    }

    data.sources = tried;
    const cands: Candidate[] = [];
    let patch: Record<string, unknown> | undefined;
    if (user) {
      const bio = user.biography && !isBoilerplate(user.biography) ? user.biography : "";
      Object.assign(data, {
        exists: true,
        source: viewer ? "anonymous-viewer" : "web_profile_info",
        id: user.id,
        full_name: user.full_name,
        biography: bio,
        followers: user.edge_followed_by?.count ?? null,
        following: user.edge_follow?.count ?? null,
        posts: user.edge_owner_to_timeline_media?.count ?? null,
        is_private: user.is_private,
        is_verified: user.is_verified,
        is_business: user.is_business_account,
        category: user.category_name,
        business_email: user.business_email,
        business_phone: user.business_phone_number,
        external_url: user.external_url,
        bio_links: (user.bio_links ?? []).map((l) => l.url).filter(Boolean),
        avatar: user.profile_pic_url_hd ?? user.profile_pic_url,
      });
      if (viewer) {
        Object.assign(data, viewer);
        const dates = [...(viewer.posts as { at: string | null }[]), ...(viewer.stories as { at: string | null }[])].map((x) => x.at);
        if (dates.filter(Boolean).length >= 3) data.activity = activityProfile(dates);
        if (ctx.opts.scope.collect.media) {
          for (const st of (viewer.stories as { thumbnail?: string; at: string | null }[]).slice(0, 4)) {
            if (st.thumbnail) cands.push({ type: "image", value: st.thumbnail, label: `قصة إنستغرام ${st.at?.slice(0, 10) ?? ""}`, relation: "وسائط قصة نشطة", confidence: trusted ? 80 : 50, origin: "media", corroborated: trusted, terminal: true, data: { kind: "media", story: true, at: st.at } });
          }
          for (const po of (viewer.posts as { thumbnail?: string; at: string | null; url?: string }[]).slice(0, 6)) {
            if (po.thumbnail) cands.push({ type: "image", value: po.thumbnail, label: `منشور إنستغرام ${po.at?.slice(0, 10) ?? ""}`, relation: "وسائط منشور", confidence: trusted ? 78 : 48, origin: "media", corroborated: trusted, terminal: true, data: { kind: "media", post_url: po.url, at: po.at } });
          }
        }
      }
      // تحليل السيرة: أعلام الدول (📍 = مكان معلن) والحسابات المذكورة (اهتمامات لا هوية)
      const flags = flagsIn(bio);
      const place = pinnedPlace(bio);
      const mentioned = [...new Set([...bio.matchAll(/@([A-Za-z0-9_.]{2,30}[A-Za-z0-9_])/g)].map((m) => m[1].toLowerCase()))];
      data.bio_signals = {
        flags: flags.map((f) => `${f.country}${f.pinned ? " 📍 (مكان معلن)" : ""}`),
        pinned_place: place,
        mentioned_accounts: mentioned,
        hashtags: [...bio.matchAll(/#([\p{L}\p{N}_]{2,40})/gu)].map((m) => m[1]),
      };
      data.mentioned_accounts = mentioned.map((m) => ({ handle: `@${m}`, count: 1 }));
      for (const f of flags) {
        cands.push({ type: "location", value: f.country, relation: f.pinned ? "علم دولة مع 📍 في سيرة إنستغرام (مكان معلن)" : "علم دولة في سيرة إنستغرام (انتماء/جنسية محتملة)", confidence: f.pinned ? (trusted ? 74 : 50) : trusted ? 55 : 40, origin: "self", corroborated: trusted && f.pinned, terminal: true });
      }
      if (place && !flags.some((f) => f.country === place)) cands.push({ type: "location", value: place, relation: "مكان معلن بـ 📍 في سيرة إنستغرام", confidence: trusted ? 72 : 48, origin: "self", terminal: true });
      for (const m of mentioned.slice(0, 8)) {
        if (m === h.toLowerCase()) continue;
        cands.push({ type: "instagram_account", value: m, label: `@${m}`, relation: isPlatformSuggestionDenied("instagram_account", m) ? "حساب مشهور مذكور في السيرة (اهتمام)" : "حساب مذكور في سيرة إنستغرام", confidence: 46, origin: "link", corroborated: false, terminal: true, data: { platform: "instagram", mentioned_in_bio: true } });
      }
      if (user.full_name && looksLikeRealName(user.full_name)) cands.push({ type: "name", value: user.full_name.slice(0, 80), relation: "الاسم في ملف إنستغرام", confidence: 80, origin: "self", corroborated: trusted });
      const linkText = [bio, user.external_url ?? "", ...(user.bio_links ?? []).map((l) => l.url ?? "")].join("\n");
      cands.push(...textCandidates(linkText, 80, "link", "سيرة/روابط ملف إنستغرام"));
      if (user.business_email) cands.push({ type: "email", value: user.business_email, relation: "بريد الحساب التجاري في إنستغرام", confidence: 88, origin: "self", corroborated: trusted });
      if (user.business_phone_number) cands.push({ type: "phone", value: user.business_phone_number, relation: "هاتف الحساب التجاري في إنستغرام", confidence: 86, origin: "self", corroborated: trusted });
      const av = user.profile_pic_url_hd ?? user.profile_pic_url;
      if (av) cands.push({ type: "image", value: av, label: "صورة إنستغرام", relation: "الصورة الشخصية", confidence: 80, origin: "self", corroborated: trusted, data: { kind: "avatar" } });
      patch = { displayName: user.full_name || undefined, bio: bio || undefined, avatar: av, ig_user_id: user.id, followers: user.edge_followed_by?.count, following: user.edge_follow?.count, posts: user.edge_owner_to_timeline_media?.count, private: user.is_private, verified: user.is_verified, platform_id: user.id };
    } else {
      const src = snippet ?? (archived.ts ? archived : null);
      if (src) {
        Object.assign(data, { exists: true, source: snippet ? "search-index" : "wayback", full_name: src.name, followers: src.followers, following: src.following, posts: src.posts, as_of: archived.ts ?? "حديث (فهرسة البحث)" });
        if (src.name && looksLikeRealName(src.name)) cands.push({ type: "name", value: src.name.slice(0, 80), relation: `الاسم في ملف إنستغرام (${snippet ? "فهرسة البحث" : "لقطة أرشيفية"})`, confidence: 72, origin: "self" });
        if (archived.avatar) cands.push({ type: "image", value: archived.avatar, label: "صورة إنستغرام (أرشيف)", relation: "og:image مؤرشفة", confidence: 70, origin: "self", data: { kind: "avatar", archived: true } });
        patch = { displayName: src.name ?? undefined, followers: src.followers ?? undefined, following: src.following ?? undefined, posts: src.posts ?? undefined };
      } else {
        return ok(
          {
            ...data,
            empty: true,
            empty_reason: "إنستغرام يحجب القراءة دون تسجيل دخول، والملف غير مفهرس في البحث ولا مؤرشف",
            manual_check: [`https://www.instagram.com/${h}/`, `https://greatfon.io/v/${h}`, `https://imginn.com/${h}/`, `https://www.picuki.com/profile/${h}`],
          },
          [],
          { engine: "instagram-multi" },
        );
      }
    }
    return ok(data, dedupeCandidates(cands), { engine: `instagram:${(data.source as string) ?? "?"}`, entityPatch: patch });
  },
};

/* ------------------------------- Snapchat ------------------------------- */

interface SnapPublic {
  username?: string;
  title?: string;
  bio?: string;
  websiteUrl?: string;
  address?: string;
  subscriberCount?: string | number;
  profilePictureUrl?: string;
  snapcodeImageUrl?: string;
  creationTimestampMs?: { value?: string | number };
  lastUpdateTimestampMs?: { value?: string | number };
  businessProfileId?: string;
  hostUserId?: string;
  categoryStringId?: string;
  subcategoryStringId?: string;
  hasStory?: boolean;
  hasCuratedHighlights?: boolean;
  hasSpotlightHighlights?: boolean;
}
interface SnapUserInfo {
  username?: string;
  displayName?: string;
  snapcodeImageUrl?: string;
  bitmoji3d?: { avatarImage?: { url?: string }; backgroundImage?: { url?: string } };
}

async function fetchSnap(h: string, signal: AbortSignal) {
  const r = await http(`https://www.snapchat.com/add/${encodeURIComponent(h)}`, { timeout: 14000, signal, trusted: true, maxBytes: 2_500_000, headers: { "user-agent": UA, "accept-language": "en-US,en;q=0.9" } }).catch(() => null);
  if (!r) return { status: 0, pub: null as SnapPublic | null, info: null as SnapUserInfo | null, meta: null as Record<string, unknown> | null };
  const m = r.text.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (m) {
    try {
      const pp = JSON.parse(m[1])?.props?.pageProps ?? {};
      const up = pp.userProfile ?? {};
      return {
        status: r.status,
        pp,
        pub: (up.publicProfileInfo as SnapPublic) ?? null,
        info: (up.userInfo as SnapUserInfo) ?? null,
        meta: { spotlight: Array.isArray(pp.spotlightHighlights) ? pp.spotlightHighlights.length : 0, highlights: Array.isArray(pp.curatedHighlights) ? pp.curatedHighlights.length : 0, lenses: Array.isArray(pp.lenses) ? pp.lenses.length : 0, story: Boolean(pp.story?.snapList?.length) },
      };
    } catch {
      /* fallback to RSC / OG below */
    }
  }
  // ترقية v3: بديل App Router RSC (self.__next_f.push) + OpenGraph عندما يغيب __NEXT_DATA__
  const chunks = [...r.text.matchAll(/self\.__next_f\.push\(\[\d+,\s*(".*?")\]\)/g)].map((x) => {
    try {
      return JSON.parse(x[1]) as string;
    } catch {
      return "";
    }
  });
  const rscBlob = chunks.join("");
  const profileHit = rscBlob.match(/"userProfile"\s*:\s*(\{[\s\S]*?"(?:publicProfileInfo|userInfo)"[\s\S]{0,6000}?\})\s*(?:,\s*"(?:story|spotlight|curated|lenses)|\}\s*\])/);
  if (profileHit) {
    try {
      const parsed = JSON.parse(profileHit[1]) as { publicProfileInfo?: SnapPublic; userInfo?: SnapUserInfo };
      if (parsed.publicProfileInfo || parsed.userInfo) {
        return {
          status: r.status,
          pp: { userProfile: parsed } as Record<string, unknown>,
          pub: parsed.publicProfileInfo ?? null,
          info: parsed.userInfo ?? null,
          meta: { source: "rsc" },
        };
      }
    } catch {
      /* fallback to OG */
    }
  }
  const ogTitle = r.text.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/i)?.[1]?.trim() ?? "";
  const ogDesc = r.text.match(/<meta[^>]+(?:property="og:description"|name="description")[^>]+content="([^"]+)"/i)?.[1]?.trim() ?? "";
  const ogImg = r.text.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i)?.[1]?.trim() ?? "";
  if (ogTitle && !/snapchat\s*[-–|]?\s*(page not found|404)/i.test(ogTitle) && !/^snapchat$/i.test(ogTitle)) {
    const cleanTitle = ogTitle.replace(/\s*\(@?[^)]+\)\s*on Snapchat$/i, "").replace(/\s*on Snapchat$/i, "").trim();
    return {
      status: r.status,
      pp: { description: ogDesc },
      pub: { title: cleanTitle, username: h, bio: ogDesc || undefined, squareHeroImageUrl: ogImg || undefined } as unknown as SnapPublic,
      info: { displayName: cleanTitle, username: h } as unknown as SnapUserInfo,
      meta: { source: "og_fallback" },
    };
  }
  // ترقية v4 (2026): استخراج اسم منشئ المحتوى وفيديوهات Spotlight وصور المعاينة من صفحات سناب شات الحديثة حتى عند غياب __NEXT_DATA__
  if (r.status === 200) {
    const exploreRaw = r.text.match(/\/explore\/([^/"'?#]+)\/spotlight/i)?.[1];
    let creatorName = "";
    if (exploreRaw) {
      try {
        creatorName = decodeURIComponent(exploreRaw).replace(/\+/g, " ").trim();
      } catch {
        creatorName = exploreRaw;
      }
    }
    const spotIds = [...new Set([...r.text.matchAll(new RegExp(`/@${h.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")}/spotlight/([A-Za-z0-9_-]{8,})`, "gi"))].map((x) => x[1]))];
    const thumbs = [...new Set([...r.text.matchAll(/https:\/\/cf-st\.sc-cdn\.net\/d\/[A-Za-z0-9._-]+/g)].map((x) => x[0]))];
    if (creatorName || spotIds.length) {
      const synthSpot = spotIds.slice(0, 12).map((id, idx) => ({
        videoMetadata: {
          contentUrl: `https://www.snapchat.com/@${h}/spotlight/${id}`,
          thumbnailUrl: thumbs[idx] ?? undefined,
          description: creatorName ? `Spotlight بواسطة ${creatorName} (@${h})` : `Spotlight (@${h})`,
        },
      }));
      return {
        status: 200,
        pp: {
          spotlightHighlights: spotIds.map((id) => ({ storyId: { value: id } })),
          spotlightStoryMetadata: synthSpot,
        },
        pub: {
          username: h,
          title: creatorName || undefined,
          profilePictureUrl: thumbs[0] ?? undefined,
          hasSpotlightHighlights: spotIds.length > 0,
        } as unknown as SnapPublic,
        info: {
          username: h,
          displayName: creatorName || undefined,
        } as unknown as SnapUserInfo,
        meta: { source: "html_spotlight_v4", spotlight: spotIds.length, thumbnails: thumbs.length },
      };
    }
  }
  return { status: r.status, pub: null, info: null, meta: null };
}

/* ----------------- محتوى سناب شات العام: القصة، Spotlight، المختارات، العدسات، التعليقات ----------------- */
type SnapPP = Record<string, unknown>;
type SnapSnap = { snapIndex?: number; snapMediaType?: number; snapUrls?: { mediaUrl?: string; mediaPreviewUrl?: { value?: string } }; timestampInSec?: { value?: string }; snapTitle?: string | null; lat?: number | null; lng?: number | null };
type SnapStory = { storyTitle?: { value?: string } | string | null; thumbnailUrl?: { value?: string }; snapList?: SnapSnap[] };
interface SnapContentOut {
  page_description?: string | null;
  story?: { count: number; snaps: { index: number; kind: string; media: string | null; preview: string | null; at: string | null; title: string | null; lat: number | null; lng: number | null }[] } | null;
  spotlight?: { id: string | null; at: string | null; duration_s: number | null; views: number | null; shares: number | null; comments: number | null; boosts: number | null; description: string; ai_title: string | null; ai_description: string | null; keywords: string[]; hashtags: string[]; video: string | null; thumbnail: string | null }[];
  highlights?: { title: string | null; snaps: number; thumbnail: string | null }[];
  lenses?: { name: string; preview: string | null; updated: string | null }[];
  comments?: { on_snap: string | null; text: string; by: string | null; at: string | null }[];
  declared_links?: string[];
  related_accounts?: { username: string; title: string | null; note: string }[];
  activity?: ReturnType<typeof activityProfile>;
}
const snapStoryTitle = (t: SnapStory["storyTitle"]) => (typeof t === "string" ? t : t?.value) ?? null;
function snapContent(pp: SnapPP, handle: string): SnapContentOut {
  const num = (v: unknown) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const story = pp.story as SnapStory | undefined;
  const snaps = (story?.snapList ?? []).map((s) => ({
    index: Number(s.snapIndex ?? 0),
    kind: s.snapMediaType === 1 ? "فيديو" : "صورة",
    media: s.snapUrls?.mediaUrl ?? null,
    preview: s.snapUrls?.mediaPreviewUrl?.value ?? null,
    at: Number(s.timestampInSec?.value) > 1e8 ? new Date(Number(s.timestampInSec?.value) * 1000).toISOString() : null,
    title: s.snapTitle ?? null,
    lat: typeof s.lat === "number" && s.lat !== 0 ? s.lat : null,
    lng: typeof s.lng === "number" && s.lng !== 0 ? s.lng : null,
  }));
  type SpotMeta = { videoMetadata?: { description?: string; thumbnailUrl?: string; uploadDateMs?: string; contentUrl?: string; durationMs?: string; viewCount?: string; shareCount?: string }; engagementStats?: { viewCount?: string; shareCount?: string; commentCount?: string; boostCount?: string }; description?: string; llmTitle?: string; llmDescription?: string; llmKeywords?: string[]; textMetadataKeywords?: string[]; hashtags?: (string | { name?: string })[] };
  const spotHL = (Array.isArray(pp.spotlightHighlights) ? pp.spotlightHighlights : []) as { storyId?: { value?: string } }[];
  const spotlight = ((Array.isArray(pp.spotlightStoryMetadata) ? pp.spotlightStoryMetadata : []) as SpotMeta[]).map((m, i) => {
    const v = m.videoMetadata ?? {};
    const e = m.engagementStats ?? {};
    const desc = [m.description, v.description].map((x) => (x ?? "").trim()).find((x) => x && !/^Another Spotlight Snap brought to you by Snapchat$/i.test(x)) ?? "";
    return {
      id: spotHL[i]?.storyId?.value ?? null,
      at: Number(v.uploadDateMs) > 1e11 ? new Date(Number(v.uploadDateMs)).toISOString() : null,
      duration_s: v.durationMs ? Math.round(Number(v.durationMs) / 1000) : null,
      views: num(e.viewCount ?? v.viewCount),
      shares: num(e.shareCount ?? v.shareCount),
      comments: num(e.commentCount),
      boosts: num(e.boostCount),
      description: desc,
      ai_title: m.llmTitle ?? null,
      ai_description: m.llmDescription ?? null,
      keywords: [...new Set([...(m.llmKeywords ?? []), ...(m.textMetadataKeywords ?? [])])].slice(0, 12),
      hashtags: (m.hashtags ?? []).map((x) => (typeof x === "string" ? x : x?.name ?? "")).filter(Boolean),
      video: v.contentUrl ?? null,
      thumbnail: v.thumbnailUrl ?? null,
    };
  });
  const highlights = ((Array.isArray(pp.curatedHighlights) ? pp.curatedHighlights : []) as SnapStory[]).map((x) => ({ title: snapStoryTitle(x.storyTitle), snaps: x.snapList?.length ?? 0, thumbnail: x.thumbnailUrl?.value ?? x.snapList?.[0]?.snapUrls?.mediaPreviewUrl?.value ?? null }));
  const lenses = ((Array.isArray(pp.lenses) ? pp.lenses : []) as { lensName?: string; lensPreviewImageUrl?: string; lastUpdatedEpoch?: string }[]).map((l) => ({ name: l.lensName ?? "", preview: l.lensPreviewImageUrl ?? null, updated: l.lastUpdatedEpoch ? new Date(Number(l.lastUpdatedEpoch) * (Number(l.lastUpdatedEpoch) > 1e11 ? 1 : 1000)).toISOString() : null })).filter((l) => l.name);
  let comments: SnapContentOut["comments"] = [];
  try {
    const raw = typeof pp.encodedSpotlightComments === "string" ? JSON.parse(pp.encodedSpotlightComments) : pp.encodedSpotlightComments;
    comments = ((Array.isArray(raw) ? raw.flat(2) : []) as { snapId?: string; replyText?: string; replyPosterDisplayName?: string; replyTimestampMs?: string }[])
      .filter((c) => c && c.replyText)
      .slice(0, 60)
      .map((c) => ({ on_snap: c.snapId ?? null, text: String(c.replyText).slice(0, 300), by: c.replyPosterDisplayName ?? null, at: Number(c.replyTimestampMs) > 1e11 ? new Date(Number(c.replyTimestampMs)).toISOString() : null }));
  } catch {
    /* تعليقات بصيغة غير متوقعة */
  }
  const up = (pp.userProfile ?? {}) as { publicProfileInfo?: { sameAsLinks?: unknown[]; relatedAccountsInfo?: { publicProfileInfo?: { username?: string; title?: string } }[] } };
  const declared = (up.publicProfileInfo?.sameAsLinks ?? []).map((x) => (typeof x === "string" ? x : String((x as { url?: string })?.url ?? ""))).filter((x) => /^https?:\/\//i.test(x));
  const related = (up.publicProfileInfo?.relatedAccountsInfo ?? []).map((r) => r.publicProfileInfo).filter((r): r is { username: string; title?: string } => Boolean(r?.username) && r?.username !== handle).map((r) => ({ username: r.username, title: r.title ?? null, note: "اقتراح منصة (ليس دليلاً على علاقة)" }));
  const pm = pp.pageMetadata as { pageDescription?: { value?: string } } | undefined;
  return {
    page_description: pm?.pageDescription?.value ?? null,
    story: snaps.length ? { count: snaps.length, snaps } : null,
    spotlight,
    highlights,
    lenses,
    comments,
    declared_links: declared,
    related_accounts: related,
    activity: activityProfile([...snaps.map((s) => s.at), ...spotlight.map((s) => s.at)]),
  };
}

const tsIso = (v?: string | number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 1e11 ? new Date(n).toISOString() : null;
};

const snapchatOsint: ModuleDef = {
  id: "snapchat_osint",
  name: "Snapchat OSINT (الملف العام: تاريخ الإنشاء، آخر تحديث، المعرّفات الداخلية)",
  category: "social",
  accepts: ["account", "username"],
  acceptsValue: (v, t) => t === "username" || classifyUrl(v)?.platform === "snapchat",
  description:
    "يقرأ بيانات صفحة سناب شات العامة (__NEXT_DATA__): الاسم الظاهر، السيرة، الموقع، عدد المشتركين، تاريخ إنشاء الحساب وآخر تحديث، معرّف المستخدم الداخلي ومعرّف الملف التجاري، الصورة/البتموجي والـSnapcode. للمعرّف (username) يتحقق من وجود حساب سناب بنفس الاسم.",
  async run(ctx: ModuleCtx) {
    const { type, value } = ctx.entity;
    let h = value;
    if (type === "account") {
      const c = classifyUrl(value);
      if (c?.platform !== "snapchat") return ok({ skipped: "ليس رابط سناب شات" }, [], { engine: "snapchat" });
      h = c.handle;
    }
    h = h.replace(/^@/, "");
    if (!/^[A-Za-z][\w.-]{2,14}$/.test(h)) return ok({ skipped: "صيغة لا تصلح كمعرّف سناب شات (3-15 حرفاً تبدأ بحرف)" }, [], { engine: "snapchat" });
    const s = await fetchSnap(h, ctx.signal);
    if (!s.pub && !s.info) {
      // بنية الصفحة الجديدة (RSC) لا تُضمّن بيانات الملف في HTML — وجود الحساب يُثبت بحالة الصفحة (200/404) لا بفشل التحليل
      if (s.status === 200) {
        if (type === "username") {
          return ok({ handle: h, exists: true, via: "http_status", url: `https://www.snapchat.com/add/${h}` }, [
            { type: "account", value: `https://www.snapchat.com/add/${h}`, label: "snapchat", relation: "حساب سناب شات موجود (حالة الصفحة 200)", confidence: 66, origin: "handle_match", data: { platform: "snapchat", existence_checked: true, url: `https://www.snapchat.com/add/${h}` } },
          ], { engine: "snapchat" });
        }
        return ok({ handle: h, exists: true, via: "http_status", skipped: "الحساب موجود لكن بنية الصفحة الحالية لا تُظهر بيانات الملف عبر الخادم" }, [], { engine: "snapchat" });
      }
      if (s.status === 404) {
        if (type === "username") return ok({ handle: h, exists: false, empty: true, empty_reason: "لا حساب سناب شات عام بهذا المعرّف" }, [], { engine: "snapchat" });
        return ok({ handle: h, exists: false, empty: true, empty_reason: "الحساب غير موجود على سناب شات" }, [], { engine: "snapchat" });
      }
      return fail(`تعذّر جلب صفحة سناب شات (HTTP ${s.status || "—"})`, { handle: h });
    }
    const p = s.pub ?? {};
    const i = s.info ?? {};
    const display = (p.title ?? i.displayName ?? "").trim();
    const avatar = p.profilePictureUrl ?? i.bitmoji3d?.avatarImage?.url ?? null;
    const created = tsIso(p.creationTimestampMs?.value);
    const updated = tsIso(p.lastUpdateTimestampMs?.value);
    const data = {
      handle: h,
      exists: true,
      url: `https://www.snapchat.com/add/${h}`,
      profile_kind: s.pub ? "public_profile" : "personal",
      display_name: display || null,
      bio: p.bio && !isBoilerplate(p.bio) ? p.bio : null,
      website: p.websiteUrl ?? null,
      address: p.address ?? null,
      subscribers: p.subscriberCount != null ? Number(p.subscriberCount) : null,
      account_created: created,
      last_update: updated,
      user_id: p.hostUserId ?? null,
      business_profile_id: p.businessProfileId ?? null,
      category: p.categoryStringId ?? null,
      avatar,
      snapcode: p.snapcodeImageUrl ?? i.snapcodeImageUrl ?? null,
      content: s.meta,
      ...(type === "account" ? snapContent((s as { pp?: SnapPP }).pp ?? {}, h) : {}),
    };
    const cands: Candidate[] = [];
    if (type === "username") {
      // وجود حساب بنفس المعرّف ليس دليلاً على أنه للهدف — يُقدَّم كتطابق معرّف غير مؤكّد
      cands.push({ type: "account", value: `https://www.snapchat.com/add/${h}`, label: "snapchat", relation: "حساب سناب شات بنفس المعرّف", confidence: 64, origin: "handle_match", data: { platform: "snapchat", displayName: display || undefined, avatar, account_created: created } });
    } else {
      if (display && display.length > 1 && looksLikeRealName(display)) cands.push({ type: "name", value: display.slice(0, 80), relation: "الاسم الظاهر في سناب شات", confidence: 76, origin: "self", corroborated: ctx.entity.depth === 0 || ctx.entity.data?.corroborated === true });
      if (avatar) cands.push({ type: "image", value: avatar, label: "صورة سناب شات", relation: "الصورة/البتموجي", confidence: 76, origin: "self", data: { kind: "avatar" } });
      cands.push(...textCandidates(`${p.bio ?? ""}\n${p.websiteUrl ?? ""}`, 74, "link", "سيرة/موقع سناب شات"));
      const trusted = ctx.entity.depth === 0 || ctx.entity.data?.corroborated === true;
      const sc = data as unknown as SnapContentOut;
      // روابط «sameAs» المعلنة من صاحب الحساب نفسه
      for (const l of sc.declared_links ?? []) cands.push(...textCandidates(l, trusted ? 80 : 62, trusted ? "self" : "link", "رابط معلن في ملف سناب شات"));
      // نصوص Spotlight (الوصف + الوسوم) — بريد/روابط/هواتف معلنة
      cands.push(...textCandidates((sc.spotlight ?? []).map((x) => x.description).filter(Boolean).join("\n"), trusted ? 72 : 58, "link", "نص Spotlight في سناب شات"));
      // الموقع الجغرافي المرفق بلقطة القصة
      for (const g of (sc.story?.snaps ?? []).filter((x) => x.lat != null && x.lng != null).slice(0, 3)) {
        cands.push({ type: "location", value: `${g.lat},${g.lng}`, relation: "إحداثيات مرفقة بقصة سناب شات", confidence: trusted ? 74 : 56, origin: "media", data: { at: g.at, source: "snapchat_story" } });
      }
      if (ctx.opts.scope.collect.media) {
        const media = [
          ...(sc.story?.snaps ?? []).map((x) => ({ img: x.preview || (x.kind === "صورة" ? x.media : null), label: `قصة سناب شات ${x.at?.slice(0, 10) ?? ""}`, src: x.media, at: x.at })),
          ...(sc.spotlight ?? []).map((x) => ({ img: x.thumbnail, label: (x.ai_title || x.description || "Spotlight").slice(0, 80), src: x.video, at: x.at })),
          ...(sc.highlights ?? []).map((x) => ({ img: x.thumbnail, label: `مختارات: ${x.title ?? ""}`.slice(0, 80), src: null, at: null })),
        ].filter((x) => x.img);
        for (const m of media.slice(0, 30)) {
          cands.push({ type: "image", value: m.img as string, label: m.label, relation: "وسائط سناب شات", confidence: 74, origin: "media", terminal: true, data: { kind: "media", source: m.src ?? undefined, at: m.at ?? undefined } });
        }
      }
    }
    return ok(data, dedupeCandidates(cands), {
      engine: "snapchat-next-data",
      entityPatch: type === "account" ? { displayName: display || undefined, avatar: avatar ?? undefined, followers: data.subscribers ?? undefined, created: created ?? undefined, lastActive: updated ?? undefined, platform: "snapchat", platform_id: data.user_id ?? undefined } : undefined,
    });
  },
};

export const PLATFORM2_MODULES: ModuleDef[] = [instagramOsint, snapchatOsint];

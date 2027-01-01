"use client";
// عرض موحّد لمحتوى الحسابات المستخرج (منشورات/فيديوهات/قصص/تعليقات/رسائل) بدل JSON الخام،
// مع لوحة «نمط النشاط» و«إشارات الحساب». يعمل مع مخرجات: tiktok_social، snapchat_osint، x_osint/x_engagement،
// telegram_osint، reddit_osint، instagram_osint… بالتعرّف على شكل العناصر لا على اسم الوحدة.
import { useState } from "react";
import { fmtTs } from "@/lib/format";

type Item = Record<string, unknown>;
const str = (v: unknown) => (v == null ? "" : String(v));
const firstOf = (o: Item, keys: string[]) => {
  for (const k of keys) {
    const v = o[k];
    if (v != null && v !== "" && !(Array.isArray(v) && !v.length)) return v;
  }
  return undefined;
};

const LISTS: { key: string; path?: string[]; title: string; icon: string }[] = [
  { key: "videos", title: "الفيديوهات", icon: "🎬" },
  { key: "tweets", title: "التغريدات", icon: "🐦" },
  { key: "latest_messages", title: "الرسائل/المنشورات", icon: "✉️" },
  { key: "posts", title: "المنشورات", icon: "📝" },
  { key: "spotlight", title: "Spotlight", icon: "✨" },
  {
    key: "snaps",
    path: ["story", "snaps"],
    title: "القصة الحالية",
    icon: "⏳",
  },
  { key: "stories", title: "القصص النشطة", icon: "⏳" },
  { key: "highlights", title: "المختارات", icon: "📌" },
  { key: "comments", title: "التعليقات", icon: "💬" },
  { key: "replies", title: "الردود", icon: "↩️" },
  { key: "lenses", title: "العدسات", icon: "🔮" },
  { key: "media", title: "الوسائط", icon: "🖼" },
];

const STAT_KEYS: [string, string][] = [
  ["plays", "▶"],
  ["views", "👁"],
  ["likes", "♥"],
  ["reposts", "⟳"],
  ["shares", "↗"],
  ["replies", "💬"],
  ["comments", "💬"],
  ["boosts", "⚡"],
  ["score", "▲"],
  ["quotes", "❝"],
];

function getList(d: Item, l: (typeof LISTS)[number]): Item[] {
  let v: unknown = d;
  for (const p of l.path ?? [l.key])
    v = v && typeof v === "object" ? (v as Item)[p] : undefined;
  return Array.isArray(v)
    ? (v.filter((x) => x && typeof x === "object") as Item[])
    : [];
}

function Thumb({ src, href }: { src: string; href?: string }) {
  const [bad, setBad] = useState(false);
  if (bad) return null;
  const img = (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt=""
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setBad(true)}
      className="h-16 w-16 shrink-0 rounded-md border border-slate-800 object-cover"
    />
  );
  return href ? (
    <a href={href} target="_blank" rel="noreferrer noopener">
      {img}
    </a>
  ) : (
    img
  );
}

function FeedItem({ it }: { it: Item }) {
  const [full, setFull] = useState(false);
  const text = str(
    firstOf(it, [
      "text",
      "desc",
      "description",
      "full_text",
      "body",
      "title",
      "replyText",
      "name",
    ]),
  );
  const ai = str(firstOf(it, ["ai_title"]));
  const aiDesc = str(firstOf(it, ["ai_description"]));
  const at0 = str(
    firstOf(it, [
      "at",
      "date",
      "created_at",
      "created",
      "published",
      "timestamp",
    ]),
  );
  const at = at0.startsWith("1970") ? "" : at0;
  const mediaArr = Array.isArray(it.media)
    ? (it.media as unknown[]).map(String).filter((x) => /^https?:\/\//.test(x))
    : [];
  const url0 =
    firstOf(it, ["url", "link", "permalink", "video"]) ??
    (typeof it.media === "string" ? it.media : undefined);
  const url = str(url0);
  const img =
    str(
      firstOf(it, [
        "cover",
        "thumbnail",
        "preview",
        "photo",
        "image",
        "media_url",
        "thumbnailUrl",
      ]),
    ) ||
    mediaArr[0] ||
    (it.kind === "image" ? url : "");
  const snap = str(it.snapshot);
  const by = str(firstOf(it, ["by", "author", "forwardedFrom"]));
  const replyTo = str(firstOf(it, ["reply_to", "replyToAuthor", "quoted_author"]));
  const parentText = str(firstOf(it, ["parent_text", "replyToText", "quoted_text"]));
  const whyReason = str(it.why_reason);
  const deviceSource = str(it.device_source);
  const addrClues = Array.isArray(it.addresses_mentioned) ? (it.addresses_mentioned as unknown[]).map(String) : [];
  const numClues = Array.isArray(it.numbers_mentioned) ? (it.numbers_mentioned as unknown[]).map(String) : [];
  const tags = (Array.isArray(it.hashtags) ? it.hashtags : [])
    .map(String)
    .slice(0, 8);
  const kws = (Array.isArray(it.keywords) ? it.keywords : [])
    .map(String)
    .slice(0, 6);
  const stats = STAT_KEYS.filter(
    ([k]) =>
      typeof it[k] === "number" ||
      (typeof it[k] === "string" && /^\d+$/.test(it[k] as string)),
  ).map(([k, ic]) => `${ic} ${Number(it[k]).toLocaleString("en")}`);
  if (!text && !ai && !aiDesc && !url && !img && !tags.length && !kws.length)
    return null;
  const isLong = text.length > 900;
  return (
    <div className="flex min-w-0 gap-2 overflow-hidden rounded-lg border border-slate-800 bg-slate-900/50 p-2 text-[11px]">
      {/^https?:\/\//.test(img) && <Thumb src={img} href={url || undefined} />}
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2 text-[10px] text-slate-500">
          {at && <span className="mono">{fmtTs(at)}</span>}
          {by && <span className="text-violet-300">{by}</span>}
          {replyTo && (
            <span className="rounded bg-violet-950/60 px-1.5 text-violet-200" dir="ltr">
              ↩️ @{replyTo.replace(/^@/, "")}
            </span>
          )}
          {deviceSource && (
            <span className="rounded bg-slate-800/80 px-1 text-slate-400">
              📱 {deviceSource}
            </span>
          )}
          {typeof it.source === "string" && (
            <span className="rounded bg-slate-800/70 px-1 text-slate-400">
              {it.source}
            </span>
          )}
          {typeof it.location === "string" && it.location && (
            <span className="text-emerald-300">📍 {it.location}</span>
          )}
          {snap && (
            <a
              href={snap}
              target="_blank"
              rel="noreferrer noopener"
              className="rounded bg-amber-950/50 px-1 text-amber-300 hover:underline"
            >
              📦 لقطة {str(it.archived_at).slice(0, 10)}
            </a>
          )}
          {typeof it.kind === "string" && (
            <span className="rounded bg-slate-800 px-1">{it.kind}</span>
          )}
          {stats.length > 0 && (
            <span className="mono text-slate-400">{stats.join(" · ")}</span>
          )}
          {url && /^https?:\/\//.test(url) && (
            <a
              href={url}
              target="_blank"
              rel="noreferrer noopener"
              className="mr-auto text-cyan-400 hover:underline"
            >
              فتح ↗
            </a>
          )}
        </div>
        {parentText && (
          <div className="rounded border-r-2 border-violet-400 bg-slate-950/70 px-2 py-1 text-[10px] text-slate-300" dir="auto">
            <b className="text-violet-300">نص الطرف الآخر:</b> «{parentText}»
          </div>
        )}
        {whyReason && (
          <div className="text-[10px] text-amber-200/90">
            🎯 <b>لماذا:</b> {whyReason}
          </div>
        )}
        {ai && <div className="font-bold text-amber-200">🤖 {ai}</div>}
        {typeof it.title === "string" &&
          it.title &&
          text !== it.title &&
          !text.startsWith(it.title) && (
            <div className="font-bold text-slate-100">{it.title}</div>
          )}
        {text && (
          <div className="whitespace-pre-wrap break-words text-slate-200" dir="auto">
            {!isLong || full ? text : `${text.slice(0, 900)}…`}
            {isLong && (
              <button
                type="button"
                onClick={() => setFull((v) => !v)}
                className="mr-1.5 text-[10px] font-bold text-cyan-300 hover:underline"
              >
                {full ? "طيّ النص ▲" : `عرض النص الكامل (${text.length} حرف) ▼`}
              </button>
            )}
          </div>
        )}
        {(addrClues.length > 0 || numClues.length > 0) && (
          <div className="flex flex-wrap gap-1 pt-0.5">
            {addrClues.map((c, idx) => (
              <span key={`ac-${idx}`} className="rounded bg-emerald-950/50 px-1.5 py-0.5 text-[10px] text-emerald-200">
                📍 {c}
              </span>
            ))}
            {numClues.map((n, idx) => (
              <span key={`nc-${idx}`} className="mono rounded bg-amber-950/50 px-1.5 py-0.5 text-[10px] text-amber-200" dir="auto">
                🔢 {n}
              </span>
            ))}
          </div>
        )}
        {aiDesc && <div className="break-words text-slate-400">{aiDesc}</div>}
        {(tags.length > 0 || kws.length > 0) && (
          <div className="flex flex-wrap gap-1">
            {tags.map((t) => (
              <span
                key={t}
                className="rounded bg-cyan-950/50 px-1 text-cyan-300"
              >
                {t.startsWith("#") ? t : `#${t}`}
              </span>
            ))}
            {kws.map((t) => (
              <span
                key={t}
                className="rounded bg-slate-800 px-1 text-slate-400"
              >
                {t}
              </span>
            ))}
          </div>
        )}
        {it.lat != null && it.lng != null && (
          <a
            className="text-emerald-300 hover:underline"
            target="_blank"
            rel="noreferrer noopener"
            href={`https://www.google.com/maps?q=${str(it.lat)},${str(it.lng)}`}
          >
            📍 {str(it.lat)}, {str(it.lng)}
          </a>
        )}
      </div>
    </div>
  );
}

function Activity({ a }: { a: Item }) {
  const hours = Array.isArray(a.by_hour_utc) ? (a.by_hour_utc as number[]) : [];
  const max = Math.max(1, ...hours);
  const days =
    a.by_weekday && typeof a.by_weekday === "object"
      ? Object.entries(a.by_weekday as Record<string, number>)
      : [];
  return (
    <div className="space-y-1.5 rounded-lg border border-slate-800 bg-slate-950/60 p-2 text-[11px]">
      <div className="font-bold text-slate-300">
        📈 نمط النشاط ({str(a.count)} طابع زمني)
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-slate-400">
        <span>
          أول: <b className="mono text-slate-200">{fmtTs(str(a.first))}</b>
        </span>
        <span>
          آخر: <b className="mono text-slate-200">{fmtTs(str(a.last))}</b>
        </span>
        <span>
          المعدل: <b className="text-slate-200">{str(a.per_week)}</b> / أسبوع
        </span>
        {Array.isArray(a.peak_hours) && a.peak_hours.length > 0 && (
          <span>
            الذروة:{" "}
            <b className="mono text-slate-200">
              {(a.peak_hours as string[]).join("، ")}
            </b>
          </span>
        )}
      </div>
      {hours.length === 24 && (
        <div>
          <div className="flex h-10 items-end gap-px" dir="ltr">
            {hours.map((n, h) => (
              <div
                key={h}
                title={`${h}:00 UTC — ${n}`}
                className="flex-1 rounded-t bg-cyan-600/70"
                style={{
                  height: `${Math.max(4, (n / max) * 100)}%`,
                  opacity: n ? 1 : 0.15,
                }}
              />
            ))}
          </div>
          <div
            className="mono flex justify-between text-[9px] text-slate-600"
            dir="ltr"
          >
            <span>00</span>
            <span>06</span>
            <span>12</span>
            <span>18</span>
            <span>23 UTC</span>
          </div>
        </div>
      )}
      {days.length > 0 && (
        <div className="text-slate-400">
          {days.map(([d, n]) => `${d} ${n}`).join(" · ")}
        </div>
      )}
      {a.timezone_estimate != null && (
        <div className="text-amber-300">
          🕒 المنطقة الزمنية المرجّحة: {str(a.timezone_estimate)}
        </div>
      )}
      {a.note != null && <div className="text-slate-500">{str(a.note)}</div>}
    </div>
  );
}

const SIGNAL_LABELS: Record<string, string> = {
  nickname_changed_at: "آخر تغيير للاسم الظاهر",
  handle_changed_at: "آخر تغيير للمعرّف",
  handle_never_changed: "المعرّف لم يتغيّر قط",
  has_active_story: "قصة نشطة الآن",
  following_list: "قائمة المتابَعين",
  favorites_public: "المفضّلة علنية",
  comments_from: "التعليقات مسموحة من",
  duet_from: "الدويتو من",
  stitch_from: "الدمج من",
  downloads_allowed: "تنزيل الفيديوهات مسموح",
  organization: "حساب منظمة",
  seller: "بائع",
  business_account: "حساب تجاري",
  business_category: "فئة النشاط",
  live_now: "بثّ مباشر الآن",
  under_13_account: "حساب قاصر (FTC)",
  profile_tabs: "تبويبات الملف",
  events: "فعاليات",
  user_id: "المعرّف الرقمي الثابت",
  sec_uid: "المعرّف الآمن (secUid)",
  created_at: "تاريخ إنشاء الحساب",
  language: "لغة الحساب",
  region: "منطقة الحساب",
  private: "حساب خاص",
  protected: "تغريدات محمية",
  friends: "الأصدقاء (متابعة متبادلة)",
  location: "الموقع المعلن",
  listed: "عدد القوائم",
  verified: "موثّق",
};

const fmtN = (v: unknown) =>
  typeof v === "number"
    ? v.toLocaleString("en")
    : v == null || v === ""
      ? "—"
      : String(v);
const arr = (v: unknown): Item[] =>
  Array.isArray(v)
    ? (v.filter((x) => x && typeof x === "object") as Item[])
    : [];
const Box = ({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) => (
  <div className="min-w-0 space-y-1 overflow-hidden rounded-lg border border-slate-800 bg-slate-950/60 p-2 text-[11px]">
    <div className="font-bold text-slate-300">{title}</div>
    {children}
  </div>
);
const ext = (href: string, label: string) => (
  <a
    href={href}
    target="_blank"
    rel="noreferrer noopener"
    className="text-cyan-400 hover:underline"
  >
    {label}
  </a>
);

/** تاريخ الملف الشخصي (لقطات الأرشيف / سجل الإحصاءات) + التغييرات */
function ProfileHistory({
  rows,
  changes,
}: {
  rows: Item[];
  changes: (Item | string)[];
}) {
  const [all, setAll] = useState(false);
  const shown = all ? rows : rows.slice(-12);
  const hasBio = rows.some((r) => r.bio || r.name);
  return (
    <Box title={`🕰 تاريخ الملف الشخصي (${rows.length} نقطة زمنية)`}>
      <div className="overflow-x-auto">
        <table className="w-full text-right text-[10.5px]">
          <thead className="text-slate-500">
            <tr>
              <th className="px-1 font-normal">التاريخ</th>
              {hasBio && <th className="px-1 font-normal">الاسم</th>}
              <th className="px-1 font-normal">متابِعون</th>
              <th className="px-1 font-normal">يتابع</th>
              <th className="px-1 font-normal">منشورات</th>
              {hasBio && <th className="px-1 font-normal">السيرة</th>}
              <th className="px-1 font-normal"></th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r, i) => (
              <tr key={i} className="border-t border-slate-800/70 align-top">
                <td className="mono whitespace-nowrap px-1 text-slate-300">
                  {str(r.date)}
                </td>
                {hasBio && (
                  <td className="px-1 text-slate-200">{str(r.name)}</td>
                )}
                <td className="mono px-1 text-slate-200">
                  {fmtN(r.followers)}
                </td>
                <td className="mono px-1 text-slate-200">
                  {fmtN(r.following)}
                </td>
                <td className="mono px-1 text-slate-200">{fmtN(r.posts)}</td>
                {hasBio && (
                  <td className="max-w-[260px] break-words px-1 text-slate-400">
                    {str(r.bio).slice(0, 160)}
                  </td>
                )}
                <td className="px-1">
                  {typeof r.snapshot === "string"
                    ? ext(r.snapshot, `📦 ${str(r.archive) || "لقطة"}`)
                    : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > 12 && (
        <button
          type="button"
          onClick={() => setAll(!all)}
          className="text-cyan-400 hover:underline"
        >
          {all ? "عرض أقل" : `عرض الكل (${rows.length})`}
        </button>
      )}
      {changes.length > 0 && (
        <div className="space-y-0.5 border-t border-slate-800 pt-1">
          <div className="text-amber-300">
            ⚠ تغييرات مرصودة ({changes.length})
          </div>
          {changes.slice(0, 20).map((c, i) =>
            typeof c === "string" ? (
              <div key={i} className="break-words text-slate-300">
                {c}
              </div>
            ) : (
              <div key={i} className="break-words text-slate-300">
                <span className="mono text-slate-500">{str(c.date)}</span> ·{" "}
                <b>{str(c.field)}</b>
                {c.from != null && (
                  <>
                    :{" "}
                    <span className="text-rose-300 line-through">
                      {str(c.from).slice(0, 140)}
                    </span>{" "}
                    ←{" "}
                    <span className="text-emerald-300">
                      {str(c.to).slice(0, 140)}
                    </span>
                  </>
                )}
                {c.delta != null && (
                  <span className="mono">
                    {" "}
                    ({Number(c.delta) > 0 ? "+" : ""}
                    {fmtN(c.delta)})
                  </span>
                )}
              </div>
            ),
          )}
        </div>
      )}
    </Box>
  );
}

function ArchiveSnapshots({ d }: { d: Item }) {
  const snaps = arr(d.snapshots_read);
  const ghost = arr(d.ghostarchive);
  const diff =
    d.text_diff && typeof d.text_diff === "object"
      ? (d.text_diff as Item)
      : null;
  const per =
    d.per_year && typeof d.per_year === "object"
      ? Object.entries(d.per_year as Record<string, number>)
      : [];
  const by =
    d.by_archive && typeof d.by_archive === "object"
      ? Object.entries(d.by_archive as Record<string, number>)
      : [];
  if (!snaps.length && !ghost.length && !per.length) return null;
  return (
    <Box
      title={`🗄 لقطات الأرشيف المقروءة (${snaps.length} من ${fmtN(d.snapshots_total)})`}
    >
      <div className="flex flex-wrap gap-x-3 text-slate-400">
        {d.first_seen != null && (
          <span>
            أول ظهور:{" "}
            <b className="mono text-slate-200">{fmtTs(str(d.first_seen))}</b>
          </span>
        )}
        {d.last_seen != null && (
          <span>
            آخر لقطة:{" "}
            <b className="mono text-slate-200">{fmtTs(str(d.last_seen))}</b>
          </span>
        )}
        {by.length > 0 && (
          <span>{by.map(([k, v]) => `${k}: ${v}`).join(" · ")}</span>
        )}
      </div>
      {per.length > 0 && (
        <div className="flex h-8 items-end gap-0.5" dir="ltr">
          {per.map(([y, n]) => (
            <div
              key={y}
              title={`${y}: ${n}`}
              className="flex flex-1 flex-col items-center"
            >
              <div
                className="w-full rounded-t bg-amber-600/70"
                style={{
                  height: `${Math.max(8, (n / Math.max(...per.map((p) => p[1]))) * 22)}px`,
                }}
              />
              <span className="mono text-[8px] text-slate-500">
                {y.slice(2)}
              </span>
            </div>
          ))}
        </div>
      )}
      {snaps.map((s, i) => (
        <div
          key={i}
          className="flex flex-wrap items-center gap-2 border-t border-slate-800/60 pt-0.5"
        >
          <span className="mono text-slate-300">{fmtTs(str(s.at))}</span>
          <span className="rounded bg-slate-800 px-1 text-slate-400">
            {str(s.archive)}
          </span>
          {s.ok ? (
            <span className="text-slate-400">
              {s.posts ? `📝 ${str(s.posts)} منشور · ` : ""}
              {s.media ? `🖼 ${str(s.media)} · ` : ""}
              {s.words ? `${str(s.words)} كلمة` : ""}{" "}
              {Array.isArray(s.sources) && s.sources.length ? (
                <span className="text-slate-500">
                  ({(s.sources as string[]).join("، ")})
                </span>
              ) : null}
            </span>
          ) : (
            <span className="text-rose-400">✕ {str(s.error)}</span>
          )}
          {typeof s.url === "string" && (
            <span className="mr-auto">{ext(s.url, "فتح ↗")}</span>
          )}
        </div>
      ))}
      {diff && (Array.isArray(diff.added) || Array.isArray(diff.removed)) && (
        <details className="border-t border-slate-800 pt-1">
          <summary className="cursor-pointer text-slate-300">
            ± الفروقات النصية {str(diff.from)} → {str(diff.to)} (تشابه{" "}
            {str(diff.similarity)}%)
          </summary>
          {(diff.added as string[] | undefined)?.slice(0, 10).map((x, i) => (
            <div key={`a${i}`} className="break-words text-emerald-300">
              + {x.slice(0, 220)}
            </div>
          ))}
          {(diff.removed as string[] | undefined)?.slice(0, 10).map((x, i) => (
            <div key={`r${i}`} className="break-words text-rose-300">
              − {x.slice(0, 220)}
            </div>
          ))}
        </details>
      )}
      {ghost.length > 0 && (
        <div className="border-t border-slate-800 pt-1">
          <div className="text-slate-400">ghostarchive ({ghost.length}):</div>
          {ghost.slice(0, 10).map((g, i) => (
            <div key={i} className="break-all">
              {ext(str(g.link), str(g.url) || str(g.link))}{" "}
              <span className="text-slate-500">{str(g.archived)}</span>
            </div>
          ))}
        </div>
      )}
    </Box>
  );
}

function Documents({ docs }: { docs: Item[] }) {
  return (
    <Box title={`📄 المستندات (${docs.length})`}>
      {docs.slice(0, 12).map((x, i) => {
        const meta = [
          "format",
          "pages",
          "author",
          "last_modified_by",
          "creator_tool",
          "producer",
          "company",
          "created",
          "modified",
          "revision",
          "editing_minutes",
          "words",
        ]
          .filter((k) => x[k] != null && x[k] !== "")
          .map(
            (k) =>
              `${k}: ${/^\d{4}-\d\d-\d\dT/.test(str(x[k])) ? fmtTs(str(x[k])) : str(x[k])}`,
          );
        return (
          <div
            key={i}
            className="space-y-0.5 border-t border-slate-800/60 pt-0.5"
          >
            <div className="break-all">
              {ext(
                str(x.url),
                str(x.label) || str(x.url).split("/").pop() || "مستند",
              )}
            </div>
            {x.error != null && (
              <div className="text-rose-400">✕ {str(x.error)}</div>
            )}
            {meta.length > 0 && (
              <div className="mono break-words text-slate-400">
                {meta.join(" · ")}
              </div>
            )}
            {typeof x.text_excerpt === "string" && x.text_excerpt && (
              <div className="break-words text-slate-500">
                {x.text_excerpt.slice(0, 280)}…
              </div>
            )}
          </div>
        );
      })}
    </Box>
  );
}

function BioSignals({ b }: { b: Item }) {
  const flags = Array.isArray(b.flags) ? (b.flags as string[]) : [];
  const ments = Array.isArray(b.mentioned_accounts)
    ? (b.mentioned_accounts as string[])
    : [];
  const tags = Array.isArray(b.hashtags) ? (b.hashtags as string[]) : [];
  if (!flags.length && !ments.length && !tags.length && !b.pinned_place)
    return null;
  return (
    <Box title="🧬 تحليل السيرة">
      {flags.length > 0 && (
        <div>
          أعلام الدول: <b className="text-emerald-300">{flags.join("، ")}</b>
        </div>
      )}
      {b.pinned_place != null && (
        <div>
          مكان معلن 📍:{" "}
          <b className="text-emerald-300">{str(b.pinned_place)}</b>
        </div>
      )}
      {ments.length > 0 && (
        <div>
          حسابات مذكورة:{" "}
          <span className="mono text-violet-300">
            {ments.map((m) => `@${m}`).join(" · ")}
          </span>
        </div>
      )}
      {tags.length > 0 && (
        <div>
          وسوم: <span className="text-cyan-300">{tags.join(" ")}</span>
        </div>
      )}
    </Box>
  );
}

function Trackers({ d }: { d: Item }) {
  const t = arr(d.trackers);
  const v = arr(d.verifications);
  const feed = d.feed && typeof d.feed === "object" ? (d.feed as Item) : null;
  if (!t.length && !v.length && !feed && !d.generator) return null;
  return (
    <Box title="🛰 بصمات الموقع (معرّفات التتبع والتحقق)">
      {t.length > 0 && (
        <div className="mono break-words text-slate-200">
          {t.map((x) => `${str(x.kind)}: ${str(x.id)}`).join(" · ")}
        </div>
      )}
      {v.length > 0 && (
        <div className="mono break-words text-slate-400">
          تحقق:{" "}
          {v.map((x) => `${str(x.kind)}=${str(x.id).slice(0, 40)}`).join(" · ")}
        </div>
      )}
      {d.generator ? (
        <div className="text-slate-400">المولّد/المنصة: {str(d.generator)}</div>
      ) : null}
      {feed && (
        <div className="text-slate-400">
          الخلاصة: {ext(str(feed.url), str(feed.title) || str(feed.url))} (
          {str(feed.items)} عنصر)
        </div>
      )}
      {t.length > 0 && (
        <div className="text-slate-500">
          نفس معرّف التتبع على موقع آخر = نفس المالك غالباً (ابحث عنه في المحركات
          أو publicwww).
        </div>
      )}
    </Box>
  );
}

/** الخلاصات الاستخبارية المستنتجة (insights) */
function Insights({ items }: { items: string[] }) {
  return (
    <div className="rounded-lg border border-amber-900/50 bg-amber-950/20 p-2 text-[11px]">
      <div className="mb-1 font-bold text-amber-200">🧠 أهم ما استُخرج</div>
      <ul className="list-disc space-y-0.5 pr-4 text-slate-200">
        {items.map((x, i) => (
          <li key={i} className="break-words">
            {x}
          </li>
        ))}
      </ul>
    </div>
  );
}

const ENG_LABELS: Record<string, string> = {
  videos_measured: "فيديوهات مقاسة",
  tweets_measured: "تغريدات مقاسة",
  total_views: "إجمالي المشاهدات",
  avg_views: "متوسط المشاهدات",
  median_views: "وسيط المشاهدات",
  avg_likes: "متوسط الإعجابات",
  avg_comments: "متوسط التعليقات",
  avg_shares: "متوسط المشاركات",
  avg_interactions: "متوسط التفاعلات",
  median_interactions: "وسيط التفاعلات",
  engagement_rate_by_views: "معدل التفاعل/المشاهدات %",
  median_engagement_rate: "وسيط معدل التفاعل %",
  engagement_rate_by_followers: "معدل التفاعل/المتابعين %",
  views_to_followers: "المشاهدات ÷ المتابعين",
  likes_per_video_from_profile: "إعجابات/فيديو (من الملف)",
  replies_share: "نسبة الردود %",
  top_video: "أعلى فيديو مشاهدةً",
  best_engagement_video: "أعلى فيديو تفاعلاً",
  top_tweet: "أعلى تغريدة تفاعلاً",
};
function Engagement({ e }: { e: Item }) {
  const rows = Object.entries(e).filter(([, v]) => v != null && v !== "");
  return (
    <Box title="📊 معدلات التفاعل (Engagement)">
      <div className="grid gap-x-3 gap-y-0.5 sm:grid-cols-2">
        {rows.map(([k, v]) => (
          <div key={k} className="flex gap-2">
            <span className="w-44 shrink-0 text-slate-500">{ENG_LABELS[k] ?? k}</span>
            <span className="mono break-all text-slate-200">
              {typeof v === "string" && /^https?:\/\//.test(v) ? ext(v, "فتح ↗") : typeof v === "number" ? v.toLocaleString("en") : String(v)}
            </span>
          </div>
        ))}
      </div>
    </Box>
  );
}

/** جداول التوزيع: [{مفتاح, count}] — الدول، المواقع، المعلّقون، النطاقات… */
const COUNT_TABLES: { key: string; title: string; label: (x: Item) => string }[] = [
  { key: "locations", title: "🌍 دول النشر (locationCreated)", label: (x) => `${str(x.country)} (${str(x.code)})` },
  { key: "pois", title: "📍 مواقع موسومة (POI)", label: (x) => str(x.place) },
  { key: "places", title: "📍 أماكن موسومة", label: (x) => str(x.place) },
  { key: "commenters", title: "💬 أكثر المعلّقين", label: (x) => `@${str(x.handle)}` },
  { key: "commenter_regions", title: "🌐 مناطق المعلّقين", label: (x) => `${str(x.country)} (${str(x.code)})` },
  { key: "reply_partners", title: "↩️ أكثر من يرد عليهم", label: (x) => `@${str(x.handle)}` },
  { key: "shared_domains", title: "🔗 النطاقات المشاركة", label: (x) => str(x.domain) },
  { key: "content_labels", title: "🏷 تصنيف المحتوى", label: (x) => str(x.label) },
  { key: "languages", title: "🗣 اللغات", label: (x) => str(x.lang) },
  { key: "music_used", title: "🎵 الأصوات المستخدمة", label: (x) => str(x.author) },
  { key: "source_apps", title: "📱 تطبيقات النشر", label: (x) => str(x.app) },
];
function CountTables({ d }: { d: Item }) {
  const tables = COUNT_TABLES.map((t) => ({ ...t, rows: arr(d[t.key]).filter((x) => typeof x.count === "number") })).filter((t) => t.rows.length);
  if (!tables.length) return null;
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      {tables.map((t) => {
        const max = Math.max(1, ...t.rows.map((r) => Number(r.count)));
        return (
          <Box key={t.key} title={t.title}>
            <div className="space-y-0.5">
              {t.rows.slice(0, 12).map((r, i) => (
                <div key={i} className="flex items-center gap-2">
                  <span className="w-40 shrink-0 truncate text-slate-200" title={t.label(r)}>
                    {t.label(r)}
                  </span>
                  <div className="h-2 flex-1 rounded bg-slate-800">
                    <div className="h-2 rounded bg-cyan-600/70" style={{ width: `${(Number(r.count) / max) * 100}%` }} />
                  </div>
                  <span className="mono w-8 text-left text-slate-400">{str(r.count)}</span>
                </div>
              ))}
            </div>
          </Box>
        );
      })}
    </div>
  );
}

export function ContentFeed({ d }: { d: Item }) {
  const insights = (Array.isArray(d.insights) ? d.insights : []).filter((x): x is string => typeof x === "string");
  const engagement = d.engagement && typeof d.engagement === "object" && !Array.isArray(d.engagement) ? (d.engagement as Item) : null;
  const hasCounts = COUNT_TABLES.some((t) => arr(d[t.key]).length > 0);
  const lists = LISTS.map((l) => ({ ...l, items: getList(d, l) })).filter(
    (l) => l.items.length,
  );
  const activity =
    d.activity && typeof d.activity === "object" ? (d.activity as Item) : null;
  const signals =
    d.account_signals && typeof d.account_signals === "object"
      ? Object.entries(d.account_signals as Item).filter(
          ([, v]) => v != null && v !== "" && !(Array.isArray(v) && !v.length),
        )
      : [];
  const tags = Array.isArray(d.hashtags)
    ? (d.hashtags as { tag?: string; count?: number }[]).filter(
        (x) => x && typeof x === "object" && x.tag,
      )
    : [];
  const ments = Array.isArray(d.mentioned_accounts)
    ? (d.mentioned_accounts as { handle?: string; count?: number }[])
    : [];
  const related = Array.isArray(d.related_accounts)
    ? (d.related_accounts as { username?: string; title?: string }[])
    : [];
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const history = arr(d.profile_history);
  const changes = Array.isArray(d.profile_history_changes)
    ? (d.profile_history_changes as unknown[]).filter(
        (x): x is Item | string =>
          typeof x === "string" || (!!x && typeof x === "object"),
      )
    : [];
  const docs = arr(d.documents).filter((x) => typeof x.url === "string");
  const bio =
    d.bio_signals && typeof d.bio_signals === "object"
      ? (d.bio_signals as Item)
      : null;
  const hasArchive =
    Array.isArray(d.snapshots_read) || Array.isArray(d.ghostarchive);
  const hasTrack =
    arr(d.trackers).length > 0 ||
    arr(d.verifications).length > 0 ||
    Boolean(d.feed && typeof d.feed === "object");
  if (
    !lists.length &&
    !activity &&
    !signals.length &&
    !tags.length &&
    !ments.length &&
    !history.length &&
    !docs.length &&
    !bio &&
    !hasArchive &&
    !hasTrack &&
    !insights.length &&
    !engagement &&
    !hasCounts
  )
    return null;
  return (
    <div className="w-full min-w-0 max-w-full space-y-2 overflow-hidden">
      {signals.length > 0 && (
        <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2 text-[11px]">
          <div className="mb-1 font-bold text-slate-300">🔎 إشارات الحساب</div>
          <div className="grid gap-x-3 gap-y-0.5 sm:grid-cols-2">
            {signals.map(([k, v]) => (
              <div key={k} className="flex gap-2">
                <span className="w-40 shrink-0 text-slate-500">
                  {SIGNAL_LABELS[k] ?? k}
                </span>
                <span className="mono text-slate-200">
                  {typeof v === "boolean"
                    ? v
                      ? "نعم"
                      : "لا"
                    : Array.isArray(v)
                      ? v.join("، ")
                      : /^\d{4}-\d\d-\d\dT/.test(String(v))
                        ? fmtTs(String(v))
                        : String(v)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
      {insights.length > 0 && <Insights items={insights} />}
      {bio && <BioSignals b={bio} />}
      {engagement && <Engagement e={engagement} />}
      {activity && <Activity a={activity} />}
      {hasCounts && <CountTables d={d} />}
      {history.length > 0 && (
        <ProfileHistory rows={history} changes={changes} />
      )}
      {hasArchive && <ArchiveSnapshots d={d} />}
      {(tags.length > 0 || ments.length > 0) && (
        <div className="flex flex-wrap gap-1 text-[11px]">
          {tags.slice(0, 20).map((t) => (
            <span
              key={t.tag}
              className="rounded bg-cyan-950/50 px-1.5 py-0.5 text-cyan-300"
            >
              {t.tag} ×{t.count}
            </span>
          ))}
          {ments.slice(0, 15).map((m) => (
            <span
              key={m.handle}
              className="rounded bg-violet-950/50 px-1.5 py-0.5 text-violet-300"
            >
              {m.handle} ×{m.count}
            </span>
          ))}
        </div>
      )}
      {lists.map((l) => {
        const showAll = open[l.key];
        const items = showAll ? l.items : l.items.slice(0, 6);
        return (
          <div key={l.key} className="space-y-1">
            <div className="text-[11px] font-bold text-slate-300">
              {l.icon} {l.title}{" "}
              <span className="text-slate-500">({l.items.length})</span>
            </div>
            {items.map((it, i) => (
              <FeedItem key={`${l.key}-${i}`} it={it} />
            ))}
            {l.items.length > 6 && (
              <button
                type="button"
                onClick={() => setOpen((o) => ({ ...o, [l.key]: !showAll }))}
                className="text-[11px] text-cyan-400 hover:underline"
              >
                {showAll ? "عرض أقل" : `عرض الكل (${l.items.length})`}
              </button>
            )}
          </div>
        );
      })}
      {docs.length > 0 && <Documents docs={docs} />}
      {hasTrack && <Trackers d={d} />}
      {related.length > 0 && (
        <div className="text-[11px] text-slate-500">
          حسابات تقترحها المنصة (ليست دليلاً على علاقة):{" "}
          <span className="mono text-slate-400">
            {related.map((r) => r.username).join(" · ")}
          </span>
        </div>
      )}
    </div>
  );
}

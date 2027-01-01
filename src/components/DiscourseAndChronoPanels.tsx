"use client";

import { useMemo, useState } from "react";
import type { BiographicalDossierDTO, ChronoEventDTO, DiscourseIntelSummary } from "@/lib/intel-types";
import { Card } from "@/components/ui";

export function DiscourseAndChronoPanels({
  invId,
  discourse,
  chronology,
  biography,
}: {
  invId: number;
  discourse?: DiscourseIntelSummary;
  chronology?: ChronoEventDTO[];
  biography?: BiographicalDossierDTO;
}) {
  const [activeView, setActiveView] = useState<"discourse" | "biography" | "chronology">("discourse");
  const [discFilter, setDiscFilter] = useState<"all" | "replies" | "addresses" | "numbers">("all");
  const [query, setQuery] = useState("");
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [chronoOrder, setChronoOrder] = useState<"asc" | "desc">("asc");
  const [chronoCat, setChronoCat] = useState<string>("all");

  const utterances = useMemo(() => discourse?.utterances ?? [], [discourse]);
  const filteredUtterances = useMemo(() => {
    const q = query.trim().toLowerCase();
    return utterances.filter((u) => {
      if (discFilter === "replies" && u.interaction.kind !== "reply" && u.interaction.kind !== "comment" && u.interaction.kind !== "quote" && !u.interaction.targetHandle) return false;
      if (discFilter === "addresses" && u.clues.addresses.length === 0) return false;
      if (discFilter === "numbers" && u.clues.numbers.length === 0 && u.clues.contacts.length === 0) return false;
      if (q) {
        const hay = `${u.fullText} ${u.interaction.targetHandle ?? ""} ${u.interaction.parentText ?? ""} ${u.why.reasonAr}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [utterances, discFilter, query]);

  const orderedChrono = useMemo(() => {
    const base = (chronology ?? []).filter((ev) => chronoCat === "all" || ev.category === chronoCat);
    return [...base].sort((a, b) => (chronoOrder === "asc" ? a.ts - b.ts : b.ts - a.ts));
  }, [chronology, chronoOrder, chronoCat]);

  const hasAny = utterances.length > 0 || (chronology?.length ?? 0) > 0 || Boolean(biography);
  if (!hasAny) return null;

  const catBadgeCls: Record<string, string> = {
    account_created: "border-emerald-500/40 bg-emerald-950/40 text-emerald-300",
    breach: "border-rose-500/50 bg-rose-950/50 text-rose-200",
    archive: "border-amber-500/40 bg-amber-950/40 text-amber-300",
    git_commit: "border-sky-500/40 bg-sky-950/40 text-sky-300",
    reply: "border-violet-500/40 bg-violet-950/40 text-violet-200",
    post: "border-slate-600 bg-slate-900 text-slate-200",
    domain_infra: "border-cyan-500/40 bg-cyan-950/40 text-cyan-300",
    media_exif: "border-amber-500/40 bg-amber-950/40 text-amber-200",
  };

  return (
    <Card
      title="🧠 مركز تحليل الخطاب الكامل ونمط السِّيَر والتسلسل الزمني الموحّد (v5.0)"
      hint="استخراج النصوص الكاملة بلا اقتطاع · على من رد ولماذا ومتى · العناوين والأرقام المذكورة · السيرة السردية · الخط الزمني الشامل"
    >
      {/* شريط التبديل بين الأنماط التحليلية الثلاثة + اختصارات التصدير المباشر */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2.5">
        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={() => setActiveView("discourse")}
            className={`rounded-lg border px-3 py-1.5 text-xs font-bold transition ${
              activeView === "discourse" ? "border-cyan-400 bg-cyan-500/20 text-cyan-200" : "border-slate-700 bg-slate-900/60 text-slate-300 hover:border-slate-500"
            }`}
          >
            💬 تحليل النصوص الكاملة والردود ({discourse?.stats.totalTexts ?? 0})
          </button>
          <button
            type="button"
            onClick={() => setActiveView("biography")}
            className={`rounded-lg border px-3 py-1.5 text-xs font-bold transition ${
              activeView === "biography" ? "border-emerald-400 bg-emerald-500/20 text-emerald-200" : "border-slate-700 bg-slate-900/60 text-slate-300 hover:border-slate-500"
            }`}
          >
            📖 نمط السِّيَر والملف السردي ({biography?.chapters.length ?? 0} فصول)
          </button>
          <button
            type="button"
            onClick={() => setActiveView("chronology")}
            className={`rounded-lg border px-3 py-1.5 text-xs font-bold transition ${
              activeView === "chronology" ? "border-violet-400 bg-violet-500/20 text-violet-200" : "border-slate-700 bg-slate-900/60 text-slate-300 hover:border-slate-500"
            }`}
          >
            ⏱ نمط التسلسل الزمني الشامل ({chronology?.length ?? 0} حدث)
          </button>
        </div>

        <div className="flex flex-wrap gap-1.5 text-[11px]">
          <a
            href={`/api/investigations/${invId}/pir?format=html&reportMode=biographical`}
            target="_blank"
            rel="noreferrer"
            className="rounded-md border border-emerald-700/60 bg-emerald-950/30 px-2.5 py-1 font-bold text-emerald-200 hover:bg-emerald-900/40"
          >
            📖 فتح تقرير السِّيَر (HTML) ↗
          </a>
          <a
            href={`/api/investigations/${invId}/pir?format=html&reportMode=chronological&order=${chronoOrder}`}
            target="_blank"
            rel="noreferrer"
            className="rounded-md border border-violet-700/60 bg-violet-950/30 px-2.5 py-1 font-bold text-violet-200 hover:bg-violet-900/40"
          >
            ⏱ فتح تقرير التسلسل الزمني (HTML) ↗
          </a>
        </div>
      </div>

      {/* 1) عرض تحليل النصوص الكاملة والردود */}
      {activeView === "discourse" && (
        <div className="space-y-3">
          {!discourse || utterances.length === 0 ? (
            <div className="text-xs text-slate-500">لم تُستخرج نصوص منشورات أو ردود عامة قابلة للتحليل الخطابي في هذا التحقيق بعد.</div>
          ) : (
            <>
              {/* شريط المؤشرات والملخص السريع للعناوين والأرقام والمحاورين */}
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2 text-center">
                  <div className="mono text-sm font-bold text-cyan-300">{discourse.stats.totalTexts}</div>
                  <div className="text-[10px] text-slate-400">نص ومنشور محلَّل بالكامل</div>
                </div>
                <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2 text-center">
                  <div className="mono text-sm font-bold text-slate-200">{discourse.stats.fullChars.toLocaleString("en")}</div>
                  <div className="text-[10px] text-slate-400">إجمالي الأحرف غير المقتطعة</div>
                </div>
                <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2 text-center">
                  <div className="mono text-sm font-bold text-violet-300">{discourse.stats.repliesCount + discourse.stats.quotesCount}</div>
                  <div className="text-[10px] text-slate-400">ردود وتعليقات واقتباسات</div>
                </div>
                <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2 text-center">
                  <div className="mono text-sm font-bold text-emerald-300">{discourse.stats.withAddressesCount + discourse.stats.withNumbersCount}</div>
                  <div className="text-[10px] text-slate-400">نصوص كشفت عنواناً أو رقماً</div>
                </div>
              </div>

              {(discourse.stats.allExtractedAddresses.length > 0 ||
                discourse.stats.allExtractedNumbers.length > 0 ||
                discourse.stats.topRepliedHandles.length > 0 ||
                discourse.stats.deviceClients.length > 0) && (
                <div className="space-y-1.5 rounded-lg border border-slate-800 bg-slate-950/50 p-2.5 text-[11px]">
                  {discourse.stats.topRepliedHandles.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-bold text-violet-300">↩️ أكثر من ردّ عليهم أو حاورهم:</span>
                      {discourse.stats.topRepliedHandles.slice(0, 10).map((r) => (
                        <span key={`${r.platform}:${r.handle}`} className="mono rounded border border-violet-500/30 bg-violet-950/30 px-2 py-0.5 text-[10px] text-violet-200" dir="ltr">
                          @{r.handle} ({r.platform} · {r.count}×)
                        </span>
                      ))}
                    </div>
                  )}
                  {discourse.stats.allExtractedAddresses.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-bold text-emerald-300">📍 عناوين ومواقع وردت داخل النصوص:</span>
                      {discourse.stats.allExtractedAddresses.map((a) => (
                        <span key={a} className="rounded border border-emerald-500/35 bg-emerald-950/30 px-2 py-0.5 text-[10px] text-emerald-200">
                          {a}
                        </span>
                      ))}
                    </div>
                  )}
                  {discourse.stats.allExtractedNumbers.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-bold text-amber-300">🔢 أرقام وهواتف وحسابات مالية وردت نصاً:</span>
                      {discourse.stats.allExtractedNumbers.map((n) => (
                        <span key={n} className="mono rounded border border-amber-500/35 bg-amber-950/30 px-2 py-0.5 text-[10px] text-amber-200" dir="auto">
                          {n}
                        </span>
                      ))}
                    </div>
                  )}
                  {discourse.stats.deviceClients.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-bold text-cyan-300">📱 بصمة الأجهزة والتطبيقات:</span>
                      {discourse.stats.deviceClients.map((d) => (
                        <span key={d.client} className="mono rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-[10px] text-slate-300" dir="ltr">
                          {d.client} ({d.count}×)
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* فلاتر وبحث داخل النصوص الكاملة */}
              <div className="flex flex-wrap items-center gap-1.5">
                {[
                  { id: "all", label: `الكل (${utterances.length})` },
                  { id: "replies", label: `↩️ ردود وتعليقات واقتباسات (${discourse.stats.repliesCount + discourse.stats.quotesCount})` },
                  { id: "addresses", label: `📍 تحوي عنواناً/موقعاً (${discourse.stats.withAddressesCount})` },
                  { id: "numbers", label: `🔢 تحوي رقماً/تواصلاً/مبلغاً (${discourse.stats.withNumbersCount})` },
                ].map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setDiscFilter(f.id as typeof discFilter)}
                    className={`rounded-md border px-2.5 py-1 text-[11px] transition ${
                      discFilter === f.id ? "border-cyan-400 bg-cyan-500/15 text-cyan-200 font-bold" : "border-slate-700 text-slate-400 hover:border-slate-500"
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="ابحث داخل النصوص الكاملة أو الردود أو الأسماء…"
                  className="mr-auto min-w-[210px] rounded-md border border-slate-700 bg-slate-950 px-2.5 py-1 text-[11px] text-slate-200 outline-none focus:border-cyan-500"
                />
              </div>

              {/* بطاقات التفكيك الجنائي لكل منشور / رد */}
              <div className="max-h-[620px] space-y-2.5 overflow-y-auto pr-1">
                {filteredUtterances.slice(0, 60).map((u, idx) => {
                  const isLong = u.fullText.length > 900;
                  const expanded = Boolean(expandedIds[u.id]);
                  const shownText = !isLong || expanded ? u.fullText : `${u.fullText.slice(0, 900)}…`;
                  return (
                    <div key={u.id} className="rounded-xl border border-slate-800 bg-slate-950/75 p-3 text-xs space-y-2">
                      {/* رأس البطاقة: متى · المنصة · نوع الخطاب */}
                      <div className="flex flex-wrap items-center gap-2 border-b border-slate-800/80 pb-1.5 text-[11px]">
                        <span className="mono font-bold text-cyan-400">#{idx + 1}</span>
                        <span
                          className={`rounded px-2 py-0.5 text-[10px] font-bold ${
                            u.interaction.kind === "reply" || u.interaction.kind === "comment"
                              ? "bg-violet-500/20 text-violet-200 border border-violet-500/40"
                              : u.interaction.kind === "quote"
                                ? "bg-amber-500/20 text-amber-200 border border-amber-500/40"
                                : "bg-slate-800 text-slate-200"
                          }`}
                        >
                          {u.interaction.kindAr}
                        </span>
                        <b className="text-cyan-200">{u.platform}</b>
                        <span className="mono text-slate-300" dir="ltr">
                          @{u.handle}
                        </span>
                        {u.when.iso && (
                          <span className="mono text-slate-400" dir="ltr">
                            🕒 {u.when.iso.slice(0, 16).replace("T", " ")} UTC
                            {u.when.dayOfWeekAr ? ` (${u.when.dayOfWeekAr} · ${u.when.timeBucketAr ?? ""})` : ""}
                          </span>
                        )}
                        {u.deviceClient && <span className="rounded bg-slate-900 px-1.5 py-0.5 text-[10px] text-slate-400">📱 {u.deviceClient}</span>}
                        {u.url && (
                          <a href={u.url} target="_blank" rel="noreferrer noopener" className="mr-auto text-cyan-300 hover:underline">
                            المصدر الأصلي ↗
                          </a>
                        )}
                      </div>

                      {/* على من رد + لماذا رد */}
                      <div className="grid gap-1.5 rounded-lg border border-slate-800/90 bg-slate-900/50 p-2 text-[11px]">
                        {u.interaction.targetHandle && (
                          <div>
                            <span className="font-bold text-violet-300">↩️ على من رد / تفاعل: </span>
                            <span className="mono font-bold text-white" dir="ltr">
                              @{u.interaction.targetHandle}
                            </span>
                            {u.interaction.targetName && <span className="text-slate-400"> ({u.interaction.targetName})</span>}
                            {u.interaction.parentUrl && (
                              <a href={u.interaction.parentUrl} target="_blank" rel="noreferrer noopener" className="mr-2 text-[10px] text-cyan-300 hover:underline">
                                [منشور الطرف الآخر ↗]
                              </a>
                            )}
                            {u.interaction.parentText && (
                              <div className="mt-1 rounded border-r-2 border-violet-400 bg-slate-950/80 px-2.5 py-1.5 text-[11px] text-slate-300" dir="auto">
                                <span className="text-[10px] text-violet-300 font-bold">ما قاله الطرف الآخر: </span>«{u.interaction.parentText}»
                              </div>
                            )}
                          </div>
                        )}
                        <div>
                          <span className="font-bold text-amber-300">🎯 لماذا / السياق والقصد: </span>
                          <span className="font-bold text-slate-100">{u.why.intentAr}</span>{" "}
                          <span className="text-slate-400">({u.why.sentimentAr})</span> — <span className="text-slate-200">{u.why.reasonAr}</span>
                        </div>
                      </div>

                      {/* ماذا قال: النص الكامل بلا اقتطاع */}
                      <div className="rounded-lg border border-slate-800/70 bg-slate-950 p-2.5 leading-relaxed text-slate-100 whitespace-pre-wrap break-words" dir="auto">
                        {shownText}
                        {isLong && (
                          <button
                            type="button"
                            onClick={() => setExpandedIds((s) => ({ ...s, [u.id]: !expanded }))}
                            className="mr-2 inline-block text-[11px] font-bold text-cyan-300 hover:underline"
                          >
                            {expanded ? "طيّ النص ▲" : `عرض النص الكامل (${u.fullText.length.toLocaleString("en")} حرف) ▼`}
                          </button>
                        )}
                      </div>

                      {u.altTexts.length > 0 && (
                        <div className="text-[10px] text-slate-400">🖼 النص البديل للوسائط المرفقة (Alt): {u.altTexts.join(" | ")}</div>
                      )}

                      {/* هل ذكر عنواناً أو رقماً أو وسيلة تواصل أو إفصاحاً؟ */}
                      {(u.clues.totalCount > 0 || u.when.mentionedDates.length > 0) && (
                        <div className="flex flex-wrap gap-1.5 pt-0.5">
                          {u.clues.addresses.map((a, i) => (
                            <span key={`a-${i}`} title={a.quote} className="rounded-full border border-emerald-500/40 bg-emerald-950/40 px-2.5 py-0.5 text-[10px] font-bold text-emerald-200">
                              📍 {a.kindAr}: {a.value}
                            </span>
                          ))}
                          {u.clues.numbers.map((n, i) => (
                            <span key={`n-${i}`} title={n.quote} className="mono rounded-full border border-amber-500/40 bg-amber-950/40 px-2.5 py-0.5 text-[10px] font-bold text-amber-200" dir="auto">
                              🔢 {n.label}: {n.value}
                            </span>
                          ))}
                          {u.clues.contacts.map((c, i) => (
                            <span key={`c-${i}`} title={c.quote} className="mono rounded-full border border-cyan-500/35 bg-cyan-950/30 px-2.5 py-0.5 text-[10px] text-cyan-200" dir="ltr">
                              🔗 {c.label ?? c.kind}: {c.value.length > 48 ? `${c.value.slice(0, 46)}…` : c.value}
                            </span>
                          ))}
                          {u.clues.disclosures.map((d, i) => (
                            <span key={`d-${i}`} title={d.quote} className="rounded-full border border-violet-500/35 bg-violet-950/30 px-2.5 py-0.5 text-[10px] text-violet-200">
                              🪪 {d.label}: {d.value}
                            </span>
                          ))}
                          {u.when.mentionedDates.map((dt, i) => (
                            <span key={`t-${i}`} className="rounded-full border border-slate-700 bg-slate-900 px-2 py-0.5 text-[10px] text-slate-300">
                              📅 ذكر زمني: {dt}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}

      {/* 2) عرض نمط السِّيَر والملف السردي */}
      {activeView === "biography" && biography && (
        <div className="space-y-3">
          <div className="rounded-lg border border-emerald-700/40 bg-emerald-950/20 p-3 text-xs text-emerald-100">
            <b>📖 الخلاصة السيرية:</b> {biography.headlineAr}
            {biography.activeSpanYears != null && <span className="mr-2 text-emerald-300">· الامتداد الزمني الموثّق: ~{biography.activeSpanYears} سنة</span>}
          </div>
          <div className="space-y-2.5">
            {biography.chapters.map((ch) => (
              <div key={ch.id} className="rounded-xl border border-slate-800 bg-slate-950/70 p-3 space-y-1.5">
                <div className="text-xs font-bold text-cyan-300">{ch.title}</div>
                <p className="text-xs leading-relaxed text-slate-200">{ch.summaryAr}</p>
                {ch.bullets.length > 0 && (
                  <ul className="list-disc space-y-1 pr-5 text-[11px] text-slate-300">
                    {ch.bullets.map((b, idx) => (
                      <li key={idx} dir="auto">
                        {b}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 3) عرض نمط التسلسل الزمني الشامل */}
      {activeView === "chronology" && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-1">
              {[
                { id: "all", label: "الكل" },
                { id: "account_created", label: "تأسيس الحسابات" },
                { id: "breach", label: "التسريبات والاختراقات" },
                { id: "archive", label: "الأرشيف التاريخي" },
                { id: "post", label: "المنشورات" },
                { id: "reply", label: "الردود والتعليقات" },
                { id: "git_commit", label: "التزامات Git" },
              ].map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setChronoCat(c.id)}
                  className={`rounded-md border px-2 py-1 text-[11px] ${
                    chronoCat === c.id ? "border-violet-400 bg-violet-500/20 text-violet-200 font-bold" : "border-slate-700 text-slate-400 hover:border-slate-500"
                  }`}
                >
                  {c.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => setChronoOrder((o) => (o === "asc" ? "desc" : "asc"))}
              className="rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] font-bold text-cyan-200 hover:border-cyan-500"
            >
              {chronoOrder === "asc" ? "⬆ الترتيب الحالي: الأقدم ← الأحدث (مسار النشأة)" : "⬇ الترتيب الحالي: الأحدث ← الأقدم"}
            </button>
          </div>

          {orderedChrono.length === 0 ? (
            <div className="text-xs text-slate-500">لا أحداث مؤرّخة ضمن هذا التصنيف.</div>
          ) : (
            <div className="max-h-[600px] space-y-2 overflow-y-auto border-r-2 border-cyan-800/60 pr-3">
              {orderedChrono.slice(0, 120).map((ev) => (
                <div key={ev.id} className="rounded-lg border border-slate-800 bg-slate-950/75 p-2.5 text-xs space-y-1">
                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                    <span className="mono rounded bg-slate-900 px-2 py-0.5 font-bold text-cyan-300" dir="ltr">
                      {ev.day} · {ev.timeUtc} UTC
                    </span>
                    <span className={`rounded border px-2 py-0.5 text-[10px] font-bold ${catBadgeCls[ev.category] ?? catBadgeCls.post}`}>{ev.badgeAr}</span>
                    <b className="text-slate-200">{ev.platform}</b>
                    <span className="mono text-slate-400" dir="ltr">
                      {ev.actor}
                    </span>
                    {ev.url && (
                      <a href={ev.url} target="_blank" rel="noreferrer noopener" className="mr-auto text-cyan-300 hover:underline">
                        المصدر ↗
                      </a>
                    )}
                  </div>
                  <div className="font-bold text-slate-100">{ev.title}</div>
                  {ev.whyAr && <div className="text-[11px] text-violet-300">🎯 السياق: {ev.whyAr}</div>}
                  <div className="whitespace-pre-wrap break-words rounded bg-slate-900/60 p-2 text-[11px] text-slate-200" dir="auto">
                    {ev.fullText}
                  </div>
                  {ev.cluesSummary.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {ev.cluesSummary.map((cl, i) => (
                        <span key={i} className="rounded-full border border-emerald-500/35 bg-emerald-950/30 px-2 py-0.5 text-[10px] text-emerald-200">
                          {cl}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

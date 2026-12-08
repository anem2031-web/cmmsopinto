import React, { Fragment, useState } from "react";
import { ChevronDown, Download, Search } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { downloadReportFile } from "@/lib/reportExport";
import { trpc } from "@/lib/trpc";
import {
  ticketCurrentStageText, ticketReportAge, ticketReportDate, ticketReportDuration, ticketReportTime,
  type AchievementTicketJourney, type AchievementTicketRow,
} from "@shared/achievement-ticket";

export function TicketJourneyReport({ journey }: { journey: AchievementTicketJourney }) {
  const age = ticketReportAge(journey);
  const wait = journey.longestWait;
  return <section aria-label={`تقرير متابعة بلاغ صيانة ${journey.ticket.ticketNumber}`} className="space-y-4 rounded-lg border border-t-4 border-t-primary bg-card p-3 sm:p-5">
    <header className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-2 text-sm font-semibold text-primary">
        <span>تقرير متابعة بلاغ صيانة</span><bdi>{journey.ticket.ticketNumber}</bdi>
      </div>
      <h2 dir="auto" className="break-words text-start text-xl font-bold">{journey.ticket.title}</h2>
      {journey.description && <p dir="auto" className="whitespace-pre-wrap break-words text-sm">{journey.description}</p>}
    </header>
    <dl className="grid gap-4 rounded-md border border-s-4 border-s-primary bg-muted/40 p-3 text-sm sm:grid-cols-2">
      <div><dt className="text-muted-foreground">حالة البلاغ الرئيسي</dt><dd className="font-semibold text-primary">{journey.statusLabel}</dd>
        {journey.statusNote && <dd>{journey.statusNote}</dd>}
      </div>
      <div><dt className="text-muted-foreground">{journey.isClosed ? "من إنشاء البلاغ إلى إغلاقه" : "عمر البلاغ منذ إنشائه"}</dt>
        <dd className="font-semibold text-primary">{age === null ? "غير مسجل" : ticketReportDuration(age)}</dd>
      </div>
    </dl>
    <section className="space-y-1.5">
      <h3 className="font-semibold">الحالة الآن</h3>
      <ul className="divide-y rounded-md border px-3 text-sm">
        {journey.currentStages?.length ? journey.currentStages.map((stage, index) => <li key={index} className="break-words py-2">
          {stage.ticketNumber !== journey.ticket.ticketNumber && <span className="me-2 font-semibold text-primary"><bdi dir="ltr">{stage.ticketNumber}</bdi></span>}
          <bdi>{ticketCurrentStageText(stage)}</bdi>
        </li>) : <li className="py-2 text-muted-foreground">تفاصيل المرحلة غير متاحة</li>}
      </ul>
    </section>
    <h3 className="font-semibold">مراحل البلاغ والمسؤول عن كل إجراء</h3>
    {journey.events.length ? <div className="overflow-x-auto">
      <table className="w-full min-w-[28rem] text-start text-sm">
        <thead className="bg-primary text-primary-foreground"><tr>
          <th scope="col" className="p-2 text-center">الوقت</th>
          <th scope="col" className="p-2 text-start">المستخدم</th>
          <th scope="col" className="p-2 text-start">الإجراء المسجّل</th>
        </tr></thead>
        <tbody>{journey.events.map((event, index) => {
          const date = ticketReportDate(event.at);
          const firstOnDate = index === 0 || date !== ticketReportDate(journey.events[index - 1].at);
          return <Fragment key={`${event.ticketNumber}-${event.at}-${index}`}>
            {firstOnDate && <tr><td colSpan={3} className="border-y bg-muted/50 px-2 py-1 font-semibold text-primary">{date}</td></tr>}
            <tr className="border-b align-top">
              <td className="p-2 text-center tabular-nums"><time dir="ltr" dateTime={event.at}>{ticketReportTime(event.at)}</time></td>
              <td className="p-2"><bdi>{event.actorName || event.username || "غير مسجل"}</bdi>
                {event.actorName && event.username && <small className="block text-muted-foreground"><bdi>{event.username}</bdi></small>}
              </td>
              <td className="p-2"><strong>{event.title}</strong>
                {event.detail && <p className="whitespace-pre-wrap break-words">{event.detail}</p>}
                {event.ticketNumber !== journey.ticket.ticketNumber && <bdi className="text-xs text-muted-foreground">{event.ticketNumber}</bdi>}
              </td>
            </tr>
          </Fragment>;
        })}</tbody>
      </table>
    </div> : <p className="text-sm text-muted-foreground">لا توجد إجراءات مسجّلة.</p>}
    {wait && <p className="border-s-2 border-primary ps-3 text-sm">
      <strong className="text-primary">أطول فترة انتظار</strong> بين {wait.from} و{wait.to} في <bdi>{wait.ticketNumber}</bdi>، وبلغت <strong>{ticketReportDuration(wait.durationMs)}</strong>.
    </p>}
  </section>;
}

function TicketJourneyDetails({ id }: { id: number }) {
  const detail = trpc.achievement.ticketJourney.useQuery({ id });
  if (detail.isLoading) return <p role="status" className="p-3">جارٍ تحميل دورة البلاغ…</p>;
  if (detail.error || !detail.data) return <p role="alert" className="p-3 text-destructive">تعذر تحميل دورة البلاغ. حاول مرة أخرى.</p>;
  return <TicketJourneyReport journey={detail.data} />;
}

function TicketDownload({ ticket }: { ticket: AchievementTicketRow }) {
  const [busy, setBusy] = useState(false);
  async function download() {
    setBusy(true);
    try {
      await downloadReportFile({ endpoint: `/api/achievement/tickets/${ticket.id}/pdf`, fallbackFilename: `تقرير البلاغ ${ticket.ticketNumber}.pdf` });
    } catch {
      toast.error("تعذر تنزيل تقرير البلاغ. حاول مرة أخرى.");
    } finally {
      setBusy(false);
    }
  }
  return <Button type="button" variant="outline" size="sm" disabled={busy}
    aria-label={`تنزيل تقرير البلاغ ${ticket.ticketNumber} بصيغة PDF`} onClick={download}>
    <Download aria-hidden="true" />{busy ? "جارٍ التنزيل…" : "تنزيل PDF"}
  </Button>;
}

export function AchievementTickets() {
  const [search, setSearch] = useState("");
  const [term, setTerm] = useState("");
  const [pages, setPages] = useState<Array<number | undefined>>([undefined]);
  const [selected, setSelected] = useState<number | null>(null);
  const result = trpc.achievement.tickets.useQuery({ search: term, beforeId: pages[pages.length - 1] });
  const tickets = result.data?.items ?? [];
  const nextCursor = result.data?.nextCursor;
  return <div className="space-y-4">
    <form className="flex max-w-2xl gap-2" onSubmit={event => {
      event.preventDefault(); setTerm(search.trim()); setPages([undefined]); setSelected(null);
    }}>
      <Input aria-label="البحث عن بلاغ" placeholder="ابحث برقم البلاغ أو عنوانه" maxLength={120} value={search} onChange={event => setSearch(event.target.value)} />
      <Button type="submit"><Search aria-hidden="true" />بحث</Button>
    </form>
    {result.isLoading ? <p role="status">جارٍ تحميل البلاغات…</p> : result.error
      ? <p role="alert" className="text-destructive">تعذر تحميل البلاغات. حاول مرة أخرى.</p>
      : !tickets.length ? <p className="rounded-lg border p-4">لا توجد بلاغات مطابقة.</p>
      : <div className="overflow-hidden rounded-xl border">
        <div aria-hidden="true" className="hidden grid-cols-[10rem_13rem_1fr_8rem] gap-3 bg-muted/60 px-4 py-2 text-sm font-medium md:grid">
          <span>رقم البلاغ</span><span>تاريخ الإنشاء</span><span>عنوان البلاغ</span><span>التقرير</span>
        </div>
        <ul className="divide-y">{tickets.map(ticket => {
          const expanded = selected === ticket.id;
          const stages = ticket.currentStages ?? [];
          const firstStage = stages[0];
          return <li key={ticket.id} className="bg-card">
            <div className="flex items-center gap-2 px-3 py-2 sm:px-4 md:gap-3">
              <button type="button" aria-expanded={expanded} aria-controls={expanded ? `journey-${ticket.id}` : undefined}
                onClick={() => setSelected(expanded ? null : ticket.id)}
                className="grid min-w-0 flex-1 gap-1 rounded-md py-2 text-start hover:bg-accent focus-visible:outline-primary md:grid-cols-[10rem_13rem_1fr] md:items-center md:gap-3">
                <span className="flex items-center gap-1 text-sm font-semibold text-primary">
                  <ChevronDown aria-hidden="true" className={`size-4 shrink-0 ${expanded ? "rotate-180" : ""}`} /><bdi>{ticket.ticketNumber}</bdi>
                </span>
                <time dateTime={ticket.createdAt} className="text-xs text-muted-foreground">{ticketReportDate(ticket.createdAt)} · <bdi>{ticketReportTime(ticket.createdAt)}</bdi></time>
                <span className="break-words font-medium"><bdi>{ticket.title}</bdi></span>
                <span className="min-w-0 break-words text-sm md:col-span-3 md:ps-5">
                  <strong className="text-primary">الحالة الآن </strong>
                  {firstStage ? <>
                    {stages.length > 1 && <span className="me-2"><bdi dir="ltr">{firstStage.ticketNumber}</bdi></span>}
                    <bdi>{ticketCurrentStageText(firstStage)}</bdi>
                    {stages.length > 1 && <span className="ms-2 text-muted-foreground">إجراءات أخرى ({stages.length - 1})</span>}
                  </> : "تفاصيل المرحلة غير متاحة"}
                </span>
              </button>
              <div className="shrink-0 md:w-32"><TicketDownload ticket={ticket} /></div>
            </div>
            {expanded && <div id={`journey-${ticket.id}`} className="border-t bg-muted/20 p-2 sm:p-4"><TicketJourneyDetails id={ticket.id} /></div>}
          </li>;
        })}</ul>
      </div>}
    {(pages.length > 1 || nextCursor != null) && <div className="flex gap-2">
      <Button type="button" variant="outline" disabled={pages.length === 1} onClick={() => { setPages(pages.slice(0, -1)); setSelected(null); }}>السابق</Button>
      <Button type="button" variant="outline" disabled={nextCursor == null} onClick={() => {
        if (nextCursor != null) { setPages([...pages, nextCursor]); setSelected(null); }
      }}>التالي</Button>
    </div>}
  </div>;
}

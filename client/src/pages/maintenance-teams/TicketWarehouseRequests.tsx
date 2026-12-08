import { useAuth } from "@/_core/hooks/useAuth";
import { useTranslation } from "@/contexts/LanguageContext";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ExecutionPanel } from "./ExecutionPanel";
import { useState, useEffect, useRef } from "react";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import type { WarehouseSection } from "@shared/maintenance-team-tickets/warehouse-materials";
import { matchesReturnSearch } from "@/lib/returnSearch";
import { MaterialRequestMeta } from "@/components/inventory/MaterialRequestMeta";
import { LegacyTicketMaterialCard } from "./LegacyTicketMaterialCard";

export default function TicketWarehouseRequests({
  ticketId,
  section: selectedSection,
  embedded = false,
  search = "",
}: {
  ticketId?: number;
  section?: "returns";
  embedded?: boolean;
  search?: string;
} = {}) {
  const returnsOnly = embedded && selectedSection === "returns";
  const { user: projectedUser, authenticatedUser, loading } = useAuth();
  const user = authenticatedUser ?? projectedUser;
  const { language, dir, t } = useTranslation();
  const l = (ar: string, en: string, ur: string) =>
    language === "ar" ? ar : language === "ur" ? ur : en;
  const utils = trpc.useUtils();
  const [sectionState, setSection] = useState<WarehouseSection>(selectedSection ?? "waiting");
  const section = returnsOnly ? "returns" : sectionState;
  const [limit, setLimit] = useState(20);
  const focused = useRef<number | null>(null);
  const workFocused = useRef("");
  const workQuery = typeof window === "undefined" ? null : new URLSearchParams(window.location?.search || "");
  const workAssignment = Number(workQuery?.get("workAssignment")), workNeed = Number(workQuery?.get("workNeed"));
  const hasWorkTarget = Number.isSafeInteger(workAssignment) && workAssignment > 0 && Number.isSafeInteger(workNeed) && workNeed > 0;
  const workReference = hasWorkTarget ? workQuery?.get("workReference")?.trim().slice(0, 200) || "" : "";
  const sections: WarehouseSection[] = returnsOnly ? ["returns"] : ["waiting", "ready", "returns"];
  const labels = [
    l("تحتاج معالجة", "Needs processing", "کارروائی درکار"),
    l("جاهزة للصرف", "Ready to issue", "اجرا کے لیے تیار"),
    l("المرتجعات", "Returns", "واپسی"),
  ];
  const allowed =
    user?.isActive === 1 && ["warehouse", "owner", "admin", "senior_management"].includes(user.role);
  const requests = trpc.ticketTeamAssignments.warehouseRequests.useQuery(
    !returnsOnly && (search || workReference) ? { search: search || workReference } : undefined,
    { enabled: !!allowed, retry: false, refetchOnWindowFocus: false }
  );
  const legacy = trpc.purchaseOrders.legacyTicketMaterials.useQuery(undefined, {
    enabled: !!allowed && !returnsOnly, retry: false, refetchOnWindowFocus: false,
  });
  const materials = (requests.data ?? []).flatMap(ticket =>
    (ticket.materialNeeds ?? []).map(need => ({ ticket, need }))
  );
  const matching = materials.filter(({ ticket, need }) => matchesReturnSearch(search, ticket.ticketNumber, ticket.title, ticket.teamName,
    ticket.warehouseName, ticket.siteName, ticket.sectionName, ticket.description, need.name, need.unit, need.requestCreatorName));
  const purchases = returnsOnly ? [] : (legacy.data ?? []).filter(row =>
    matchesReturnSearch(search || workReference, row.ticketNumber, row.poNumber, row.lotCode,
      row.itemName, row.assignedTechnicianName, row.unit, row.inventoryId)
  );
  const sorted = [
    ...matching.map(({ ticket, need }) => ({ kind: "team" as const, ticketId: ticket.ticketId, section: need.section, ticket, need })),
    ...purchases.map(material => ({ kind: "purchase" as const, ticketId: material.ticketId, section: "ready" as const, material })),
  ].sort((a, b) => Number(b.ticketId === ticketId) - Number(a.ticketId === ticketId));
  useEffect(() => {
    if (returnsOnly || hasWorkTarget || !ticketId || focused.current === ticketId) return;
    const ticket = requests.data?.find(t => t.ticketId === ticketId);
    const legacyTicket = legacy.data?.some(row => row.ticketId === ticketId);
    if (!ticket && (!legacyTicket || requests.isLoading)) return;
    focused.current = ticketId;
    setSection(ticket?.materialNeeds?.[0]?.section ?? (legacyTicket ? "ready" : "waiting"));
    setLimit(20);
  }, [ticketId, requests.data, requests.isLoading, legacy.data, returnsOnly, hasWorkTarget]);
  useEffect(() => {
    if (returnsOnly || !hasWorkTarget || !allowed || typeof document === "undefined") return;
    const key = `${workAssignment}:${workNeed}`;
    if (workFocused.current === key) return;
    const row = sorted.find(m => m.kind === "team" && Number(m.ticket.assignmentId) === workAssignment && Number(m.need.needId) === workNeed);
    if (!row) return;
    const sectionRows = sorted.filter(m => m.section === row.section);
    const requiredLimit = Math.max(20, sectionRows.indexOf(row) + 1);
    if (section !== row.section) { setSection(row.section); setLimit(requiredLimit); return; }
    if (limit < requiredLimit) { setLimit(requiredLimit); return; }
    const target = document.getElementById(`ticket-material-${workAssignment}-${workNeed}`);
    if (!target) return;
    workFocused.current = key; target.setAttribute("tabindex", "-1");
    target.classList.add("ring-2", "ring-violet-400", "scroll-mt-6");
    target.scrollIntoView?.({ block: "center" }); target.focus?.({ preventScroll: true });
  }, [requests.data, legacy.data, section, limit, search, returnsOnly, allowed, hasWorkTarget, workAssignment, workNeed]);
  if (loading || (allowed && requests.isLoading))
    return <p className="p-6">{t.common.loading}</p>;
  if (!allowed)
    return (
      <p role="alert" className="p-6">
        {l(
          "طلبات مواد التذاكر للمستودع فقط",
          "Ticket material requests are for the warehouse only.",
          "ٹکٹ کے مواد کی درخواستیں صرف گودام کے لیے ہیں۔"
        )}
      </p>
    );
  return (
    <div className="space-y-4" dir={dir}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        {!embedded && <div>
          <h1 className="text-2xl font-bold">
            {l(
              "طلبات مواد تذاكر الصيانة",
              "Maintenance ticket material requests",
              "مرمت کے ٹکٹ کے مواد کی درخواستیں"
            )}
          </h1>
          <p className="text-sm text-muted-foreground">
            {l(
              "كل بطاقة تمثل احتياج مادة مرتبطًا بتذكرته وفريقه؛ اختر الإجراء حسب المخزون والحالة.",
              "Each card is a material need linked to its ticket and team; act according to stock and status.",
              "ہر کارڈ اپنے ٹکٹ اور ٹیم سے منسلک مواد کی ضرورت ہے؛ اسٹاک اور حالت کے مطابق کارروائی کریں۔"
            )}
          </p>
        </div>}
        <Button
          variant="outline"
          disabled={requests.isFetching || (!returnsOnly && legacy.isFetching)}
          onClick={() =>
            void Promise.all([
              requests.refetch(),
              utils.ticketTeamExecution.details.invalidate(),
              ...(returnsOnly ? [] : [legacy.refetch(), utils.ticketTeamExecution.balances.invalidate()]),
            ])
          }
        >
          {t.common.refresh}
        </Button>
      </div>
      {requests.error && (
        <p role="alert" className="text-destructive">
          {requests.error.message}
        </p>
      )}
      <Tabs
        value={section}
        onValueChange={value => {
          setSection(value as WarehouseSection);
          setLimit(20);
        }}
      >
        {!returnsOnly && <TabsList className="grid h-auto w-full grid-cols-3">
          {sections.map((value, index) => (
            <TabsTrigger key={value} value={value} className="gap-2 py-3">
              {labels[index]}{" "}
              <Badge variant="secondary">
                {value === "ready" && (legacy.isLoading || legacy.error) ? "—" : sorted.filter(m => m.section === value).length}
              </Badge>
            </TabsTrigger>
          ))}
        </TabsList>}
        {sections.map(value => {
          const rows = sorted.filter(m => m.section === value);
          return (
            <TabsContent key={value} value={value} className="space-y-4">
              {value === "ready" && legacy.isLoading && <p role="status">{t.common.loading}</p>}
              {value === "ready" && legacy.error && <p role="alert" className="text-destructive">
                {l("تعذّر تحميل مواد الشراء المرتبطة بالبلاغات. حدّث القائمة للمحاولة مجددًا.",
                  "Purchase-linked ticket materials could not be loaded. Refresh the list to retry.",
                  "ٹکٹوں سے منسلک خریداری کا مواد لوڈ نہیں ہو سکا۔ دوبارہ کوشش کے لیے فہرست تازہ کریں۔")}
              </p>}
              {!rows.length && !(value === "ready" && (legacy.isLoading || legacy.error || requests.error)) && !(returnsOnly && requests.error) && (
                <p className="rounded-xl border bg-card p-6 text-muted-foreground">
                  {l(
                    "لا توجد طلبات مواد لتذاكر الصيانة في هذا القسم.",
                    "No maintenance ticket material requests in this section.",
                    "اس حصے میں مرمت کے ٹکٹ کے مواد کی کوئی درخواست نہیں ہے۔"
                  )}
                </p>
              )}
              {rows.slice(0, limit).map(row => {
                if (row.kind === "purchase") return <LegacyTicketMaterialCard
                  key={`purchase-${row.material.purchaseItemId}`}
                  material={row.material}
                  readOnly={user!.role === "senior_management"}
                  onIssued={() => {
                    utils.purchaseOrders.legacyTicketMaterials.setData(undefined, current =>
                      current?.filter(material => material.purchaseItemId !== row.material.purchaseItemId)
                    );
                    void Promise.all([legacy.refetch(), requests.refetch(), utils.ticketTeamExecution.balances.invalidate()]);
                  }}
                />;
                const { ticket, need } = row;
                return (
                <div
                  key={`${ticket.assignmentId}:${need.needId}`}
                  id={`ticket-material-${ticket.assignmentId}-${need.needId}`}
                  className={
                    ticket.ticketId === ticketId
                      ? "rounded-xl ring-2 ring-primary/40"
                      : undefined
                  }
                >
                  <div className="rounded-t-xl border border-b-0 bg-muted/20 p-3">
                    <MaterialRequestMeta creatorName={need.requestCreatorName} sentAt={need.requestCreatedAt} language={language} />
                  </div>
                  {user!.role === "senior_management" ? <div className="rounded-b-xl border bg-card p-4 space-y-2">
                    <div className={returnsOnly ? undefined : "rounded-md border border-orange-500 p-3 dark:border-orange-400"}>
                      <p className="font-semibold"><span className={returnsOnly ? undefined : "font-bold text-emerald-700 dark:text-emerald-300"}>{need.name}</span> — {need.unit}</p>
                      <p>{ticket.ticketNumber} · {ticket.title}</p>
                    </div>
                    <p>{ticket.teamName} · {ticket.warehouseName || "—"}</p>
                    <p>{ticket.siteName || "—"} · {ticket.sectionName || "—"}</p>
                    {ticket.description && <p className="text-sm text-muted-foreground">{ticket.description}</p>}
                    <p>{l("المطلوب", "Requested", "درخواست")}: {need.requestedQuantity} {need.unit} · {l("المصروف", "Issued", "جاری")}: {need.issuedQuantity} {need.unit}</p>
                    <p>{l("المستخدم", "Used", "استعمال")}: {need.usedQuantity ?? "—"} · {l("المرتجع", "Returned", "واپسی")}: {need.returnedQuantity} · {l("المتاح", "Available", "دستیاب")}: {need.availableQuantity} {need.unit}</p>
                    {returnsOnly && <details className="rounded-lg border">
                      <summary className="cursor-pointer px-3 py-2 text-sm font-medium text-primary">{l("عرض تفاصيل مرتجع التذكرة", "Show ticket return details", "ٹکٹ کی واپسی کی تفصیلات دیکھیں")}</summary>
                      <div className="space-y-3 border-t p-3 text-sm">
                        {(need.returnDeliveries ?? []).map(delivery => <div key={delivery.id} className="space-y-1 rounded-md border p-3">
                          <p className="font-medium" dir="auto">{delivery.deliveryNumber} — {delivery.itemName}</p>
                          <p dir="auto">{l("اللوت", "Lot", "لاٹ")}: {delivery.lotCode || `#${delivery.lotId}`}</p>
                          <p>{l("المصروف / المستلم", "Issued / received", "جاری / وصول شدہ")}: {delivery.quantity} {delivery.unit}</p>
                          <p>{l("المستلم", "Recipient", "وصول کنندہ")}: {delivery.recipientName || `#${delivery.recipientId}`}</p>
                          <p>{l("المستخدم من السند", "Used from this delivery", "اس رسید سے استعمال شدہ")}: {delivery.usedQuantity == null ? "—" : `${delivery.usedQuantity} ${delivery.unit}`} · {l("المرتجع المؤكد", "Confirmed return", "تصدیق شدہ واپسی")}: {delivery.returnedQuantity} {delivery.unit}</p>
                          {delivery.usedQuantity == null && <p className="text-xs text-muted-foreground">{l("لم يُوزّع الاستخدام على هذا السند بعد؛ كمية الاستخدام الإجمالية موضحة أعلى البطاقة.", "Usage has not been allocated to this delivery yet; the total used quantity appears above.", "استعمال ابھی اس رسید پر تقسیم نہیں ہوا؛ مجموعی استعمال اوپر دکھایا گیا ہے۔")}</p>}
                        </div>)}
                        {!need.returnDeliveries?.length && <p className="text-muted-foreground">{l("لا تتوفر تفاصيل سندات الصرف لهذا المرتجع.", "No delivery details are available for this return.", "اس واپسی کے لیے اجرا کی رسیدوں کی تفصیل دستیاب نہیں۔")}</p>}
                      </div>
                    </details>}
                  </div> : <ExecutionPanel
                    assignmentId={ticket.assignmentId}
                    warehouseNeedId={need.needId}
                    warehouseTicket={ticket}
                    actorId={user!.id}
                    role={user!.role}
                    language={language}
                    mode="warehouse"
                    warehouseSection={value}
                    returnsOnly={returnsOnly}
                    onChanged={() => {
                      void requests.refetch();
                      if (!returnsOnly) void legacy.refetch();
                    }}
                  />}
                </div>
                );
              })}
              {rows.length > limit && (
                <Button
                  variant="outline"
                  className="w-full"
                  onClick={() => setLimit(count => count + 20)}
                >
                  {l(
                    "عرض المزيد من الاحتياجات",
                    "Show more material needs",
                    "مواد کی مزید ضروریات دکھائیں"
                  )}{" "}
                  ({rows.length - limit})
                </Button>
              )}
            </TabsContent>
          );
        })}
      </Tabs>
    </div>
  );
}

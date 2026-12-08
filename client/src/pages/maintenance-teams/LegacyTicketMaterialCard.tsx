import { useState } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../../../server/routers";
import { toast } from "sonner";
import { useTranslation } from "@/contexts/LanguageContext";
import { localizeApiError } from "@/i18n/apiError";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { TechnicianCombobox } from "@/components/tickets/TechnicianCombobox";
import { IssueCostAllocationEditor, buildIssueCostAllocationPayload, createIssueCostAllocationDraft } from "@/components/inventory/IssueCostAllocationEditor";

type Material = inferRouterOutputs<AppRouter>["purchaseOrders"]["legacyTicketMaterials"][number];

export function LegacyTicketMaterialCard({ material, readOnly, onIssued }: {
  material: Material;
  readOnly: boolean;
  onIssued: () => void;
}) {
  const { t, language } = useTranslation();
  const issueLabel = language === "ar" ? "صرف للبلاغ" : language === "ur" ? "ٹکٹ کے لیے اجرا" : "Issue to ticket";
  return <article className="space-y-3 rounded-xl border bg-card p-4">
    <div className="rounded-md border border-orange-500 p-3 dark:border-orange-400">
      <h3 className="font-bold text-emerald-700 dark:text-emerald-300">{material.itemName}</h3>
      <p className="text-sm"><bdi>{material.ticketNumber}</bdi> · <bdi>{material.poNumber}</bdi></p>
    </div>
    <p className="text-sm"><bdi>{material.lotCode}</bdi> · {material.quantity} {material.unit}</p>
    <p className="text-sm">{t.workflow.purchase.assignedResponsibleLabel}: {material.assignedTechnicianName || "—"}</p>
    {!readOnly && <LegacyIssueAction material={material} issueLabel={issueLabel} onIssued={onIssued} />}
  </article>;
}

function LegacyIssueAction({ material, issueLabel, onIssued }: { material: Material; issueLabel: string; onIssued: () => void }) {
  const { language, dir, t } = useTranslation();
  const [open, setOpen] = useState(false);
  const issue = trpc.purchaseOrders.issueLegacyTicketMaterial.useMutation({
    onSuccess: result => {
      toast.success(`${t.common.savedSuccessfully} · ${result.deliveryNumber}`);
      if (result.notificationWarning) toast.warning(language === "ar" ? "تم الصرف وتعذّر إرسال الإشعار." : language === "ur" ? "اجرا مکمل ہو گیا، لیکن اطلاع نہیں بھیجی جا سکی۔" : "Material issued. The notification could not be sent.");
      setOpen(false);
      onIssued();
    },
  });
  return <Dialog open={open} onOpenChange={next => {
    if (issue.isPending) return;
    if (next) issue.reset();
    setOpen(next);
  }}>
    <DialogTrigger asChild><Button>{issueLabel}</Button></DialogTrigger>
    {open && <DialogContent dir={dir} className="max-h-[85vh] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>{issueLabel} · <bdi>{material.ticketNumber}</bdi></DialogTitle>
        <DialogDescription>{material.itemName} · <bdi>{material.poNumber}</bdi> · <bdi>{material.lotCode}</bdi> · {material.quantity} {material.unit}</DialogDescription>
      </DialogHeader>
      <LegacyIssueForm material={material} pending={issue.isPending} error={issue.error?.data?.code === "INTERNAL_SERVER_ERROR"
        ? (language === "ar" ? "تعذّر تأكيد الصرف. حدّث القائمة وتحقق من الحالة." : language === "ur" ? "اجرا کی تصدیق نہیں ہو سکی۔ فہرست تازہ کر کے حالت دیکھیں۔" : "Issue could not be confirmed. Refresh the list to check its status.")
        : issue.error?.message}
        onCancel={() => setOpen(false)}
        onConfirm={(deliveredToId, costAllocations) => issue.mutate({ purchaseItemId: material.purchaseItemId, deliveredToId, costAllocations })} />
    </DialogContent>}
  </Dialog>;
}

function LegacyIssueForm({ material, pending, error, onCancel, onConfirm }: {
  material: Material;
  pending: boolean;
  error?: string;
  onCancel: () => void;
  onConfirm: (deliveredToId: number, allocations: ReturnType<typeof buildIssueCostAllocationPayload>) => void;
}) {
  const { language, t } = useTranslation();
  const [recipient, setRecipient] = useState("");
  const [allocations, setAllocations] = useState(() => [{
    ...createIssueCostAllocationDraft(String(material.quantity)),
    beneficiarySiteId: material.siteId == null ? "" : String(material.siteId),
    beneficiarySectionId: material.sectionId == null ? "" : String(material.sectionId),
    beneficiaryAssetId: material.assetId == null ? "" : String(material.assetId),
  }]);
  const technicians = trpc.users.listTechnicians.useQuery();
  const options = (technicians.data ?? []).filter(user => user.role === "technician" && Number(user.isActive) === 1)
    .map(user => ({ value: String(user.id), label: user.name || `#${user.id}` }));
  const canConfirm = !pending && !technicians.error && options.some(option => option.value === recipient)
    && !!allocations[0]?.beneficiarySiteId && !!allocations[0]?.beneficiarySectionId;
  return <>
    <div className="space-y-2">
      <Label>{t.workflow.purchase.actualRecipientRequired2}</Label>
      <TechnicianCombobox options={options} value={recipient} onValueChange={setRecipient} placeholder={t.workflow.purchase.chooseActualRecipient} />
      {technicians.isLoading && <p role="status">{t.common.loading}</p>}
      {technicians.error && <p role="alert" className="text-destructive">{language === "ar" ? "تعذّر تحميل قائمة الفنيين." : language === "ur" ? "ٹیکنیشنوں کی فہرست لوڈ نہیں ہو سکی۔" : "The technician list could not be loaded."}</p>}
    </div>
    <IssueCostAllocationEditor value={allocations} onChange={setAllocations} totalQuantity={material.quantity}
      lotUnitCost={material.issueUnitCost} unitLabel={material.unit} fixedTicketDestination={material} language={language} />
    {error && <p role="alert" className="text-destructive">{localizeApiError(error, language)}</p>}
    <DialogFooter>
      <Button variant="outline" disabled={pending} onClick={onCancel}>{t.common.cancel}</Button>
      <Button disabled={!canConfirm} onClick={() => {
        if (!canConfirm) return;
        try {
          onConfirm(Number(recipient), buildIssueCostAllocationPayload(allocations, material.quantity));
        } catch (err) {
          toast.error(err instanceof Error ? localizeApiError(err.message, language) : t.workflow.purchase.verifyCostAllocation);
        }
      }}>{pending ? t.common.saving : t.workflow.purchase.confirmDeliveryTechnician}</Button>
    </DialogFooter>
  </>;
}

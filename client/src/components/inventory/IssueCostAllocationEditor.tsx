import { useEffect, useMemo, useState } from "react";
import { trpc } from "@/lib/trpc";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { SupportedLanguage } from "@/contexts/LanguageContext";

let allocationKeyCounter = 0;

export type IssueCostAllocationDraft = {
  ticketItemId?: string;
  key: string;
  beneficiarySiteId: string;
  beneficiarySectionId: string;
  beneficiaryAssetId: string;
  quantity: string;
};

export type IssueCostAllocationPayload = {
  ticketItemId?: number;
  beneficiarySiteId: number;
  beneficiarySectionId: number;
  beneficiaryAssetId?: number | null;
  quantity: number;
};

export function createIssueCostAllocationDraft(quantity = ""): IssueCostAllocationDraft {
  allocationKeyCounter += 1;
  return {
    key: `issue-cost-${allocationKeyCounter}`,
    beneficiarySiteId: "",
    beneficiarySectionId: "",
    beneficiaryAssetId: "",
    quantity,
  };
}

function roundQuantity(value: number): number {
  return Math.round((value + Number.EPSILON) * 1000) / 1000;
}

/**
 * كل عملية تسليم في الواجهة الحالية تخص جهة مستفيدة واحدة فقط.
 * كمية التحميل هي كامل كمية الصرف نفسها، لذلك لا نسمح بتقسيم الحركة
 * على عدة مواقع/أقسام داخل نفس عملية التسليم.
 */
export function buildIssueCostAllocationPayload(
  drafts: IssueCostAllocationDraft[],
  totalQuantity: number,
): IssueCostAllocationPayload[] {
  if (drafts.length !== 1) {
    throw new Error("كل عملية صرف يجب أن تُحمّل على جهة مستفيدة واحدة فقط");
  }

  const row = drafts[0];
  const siteId = Number(row.beneficiarySiteId);
  const sectionId = Number(row.beneficiarySectionId);
  const assetId = row.beneficiaryAssetId ? Number(row.beneficiaryAssetId) : null;
  const quantity = roundQuantity(Number(totalQuantity));

  if (!Number.isFinite(quantity) || quantity < 0.001) {
    throw new Error("أدخل كمية صرف صحيحة أولًا");
  }
  if (!Number.isInteger(siteId) || siteId <= 0) {
    throw new Error("اختر الموقع المستفيد");
  }
  if (!Number.isInteger(sectionId) || sectionId <= 0) {
    throw new Error("اختر القسم المستفيد");
  }
  if (assetId != null && (!Number.isInteger(assetId) || assetId <= 0)) {
    throw new Error("الأصل المحدد غير صالح");
  }

  return [{
    ...(row.ticketItemId ? { ticketItemId: Number(row.ticketItemId) } : {}),
    beneficiarySiteId: siteId,
    beneficiarySectionId: sectionId,
    beneficiaryAssetId: assetId,
    quantity,
  }];
}

function formatMoney(value: number, language: SupportedLanguage): string {
  return new Intl.NumberFormat(language === "ar" ? "ar-SA" : language, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number.isFinite(value) ? value : 0);
}

export function IssueCostAllocationEditor({
  value,
  onChange,
  totalQuantity,
  lotUnitCost,
  unitLabel,
  fixedTicketDestination,
  language = "ar",
}: {
  value: IssueCostAllocationDraft[];
  onChange: (next: IssueCostAllocationDraft[]) => void;
  totalQuantity: number;
  lotUnitCost: number;
  unitLabel?: string;
  fixedTicketDestination?: { siteId: number | null; sectionId: number | null; assetId: number | null };
  language?: SupportedLanguage;
}) {
  const l = (ar: string, en: string, ur: string) => language === "ar" ? ar : language === "ur" ? ur : en;
  const { data: sites = [] } = trpc.sites.list.useQuery();
  const { data: sections = [] } = trpc.sections.list.useQuery(undefined);
  const { data: assets = [] } = trpc.assets.list.useQuery({});
  const status = trpc.materialCosts.status.useQuery(undefined, { enabled: !fixedTicketDestination });
  const [ticketSearch, setTicketSearch] = useState("");
  const [searchValue, setSearchValue] = useState("");
  useEffect(() => { const timer = setTimeout(() => setSearchValue(ticketSearch), 300); return () => clearTimeout(timer); }, [ticketSearch]);
  const allowTicketSelection = !fixedTicketDestination && status.data?.enabled === true;
  const targets = trpc.materialCosts.issueTargets.useQuery({ search: searchValue }, { enabled: allowTicketSelection });
  // حماية من أي state قديم أثناء hot reload: هذه الواجهة تقبل جهة واحدة فقط.
  useEffect(() => {
    if (value.length === 1) return;
    const quantity = roundQuantity(Number(totalQuantity || 0));
    onChange([
      value[0] ?? createIssueCostAllocationDraft(quantity > 0 ? String(quantity) : ""),
    ]);
  }, [value, onChange, totalQuantity]);

  // كمية الجهة هي كامل كمية الصرف؛ تتبع حقل الكمية الرئيسي تلقائيًا.
  useEffect(() => {
    if (value.length !== 1) return;
    const normalizedTotal = roundQuantity(Number(totalQuantity || 0));
    const current = value[0];
    const nextQuantity = normalizedTotal > 0 ? String(normalizedTotal) : "";
    if (current.quantity !== nextQuantity) {
      onChange([{ ...current, quantity: nextQuantity }]);
    }
  }, [totalQuantity, value, onChange]);

  const activeSites = useMemo(
    () => (sites as any[]).filter(site => Number(site.isActive ?? 1) !== 0),
    [sites],
  );

  const row = value[0];
  if (!row) return null;

  const siteId = row.beneficiarySiteId ? Number(row.beneficiarySiteId) : null;
  const sectionId = row.beneficiarySectionId ? Number(row.beneficiarySectionId) : null;

  const availableSections = (sections as any[]).filter(section =>
    Number(section.isActive ?? 1) !== 0 && siteId != null && Number(section.siteId) === siteId,
  );

  const availableAssets = (assets as any[]).filter(asset => {
    if (asset.status === "disposed") return false;
    if (siteId == null || sectionId == null) return false;
    if (Number(asset.siteId) !== siteId) return false;
    if (Number(asset.sectionId) !== sectionId) return false;
    return true;
  });

  const updateRow = (patch: Partial<IssueCostAllocationDraft>) => {
    onChange([{ ...row, ...patch }]);
  };

  const normalizedQuantity = roundQuantity(Number(totalQuantity || 0));
  const totalCost = normalizedQuantity * Number(lotUnitCost || 0);

  return (
    <div className="rounded-lg border bg-muted/20 p-3 space-y-4">
      <div className="space-y-1">
        <p className="text-sm font-semibold">{l("تحميل تكلفة الصرف", "Issue cost allocation", "اجرا کی لاگت")}</p>
        <p className="text-xs text-muted-foreground">
          {l("حدّد الجهة المستفيدة من كامل كمية الصرف. الموقع والقسم إلزاميان، والأصل اختياري. التكلفة تُحسب تلقائيًا من اللوت المصروف.",
            "The full quantity is charged to one site and section at the issued lot’s cost. The asset is optional.",
            "پوری مقدار کی لاگت جاری کردہ لاٹ کے نرخ پر ایک مقام اور شعبے پر عائد ہوتی ہے۔ اثاثہ اختیاری ہے۔")}
        </p>
      </div>

      <div className="rounded-md border bg-background p-3 space-y-3">
        {allowTicketSelection && <div className="space-y-2">
          <Label>مرجع الصرف — بلاغ بالاسم أو صرف مستقل</Label>
          <Input value={ticketSearch} onChange={event => setTicketSearch(event.target.value)} placeholder="بحث برقم البلاغ أو عنوانه" />
          <Select value={row.ticketItemId || "__independent__"} onValueChange={id => {
            const target = targets.data?.find(target => Number(target.itemId) === Number(id));
            if (id === "__independent__") updateRow({ ticketItemId: undefined });
            else if (target) updateRow({ ticketItemId: id, beneficiarySiteId: String(target.siteId), beneficiarySectionId: String(target.sectionId), beneficiaryAssetId: target.assetId ? String(target.assetId) : "" });
          }}>
            <SelectTrigger><SelectValue placeholder="اختر مرجع الصرف" /></SelectTrigger>
            <SelectContent><SelectItem value="__independent__">صرف مستقل / ارتباط مسار B التلقائي إن وُجد</SelectItem>
              {(targets.data || []).map(target => <SelectItem key={target.itemId} value={String(target.itemId)}>{target.ticketNumber} — {target.title}</SelectItem>)}
            </SelectContent>
          </Select>
          {targets.error && <p className="text-xs text-destructive">تعذر قراءة البلاغات. أعد المحاولة قبل اختيار المرجع.</p>}
          <p className="text-xs text-muted-foreground">اختيار بلاغ يثبت جهته المستفيدة. احتياجات الفرق وPMV2 تُصرف من مساراتها الحالية؛ ارتباط B القائم له الأولوية ولا يمكن تحويله لبلاغ آخر.</p>
        </div>}
        <div className="space-y-1">
          <Label className="text-xs">{l("كمية الصرف", "Issue quantity", "اجرا کی مقدار")}</Label>
          <Input
            value={normalizedQuantity > 0 ? `${normalizedQuantity} ${unitLabel || l("وحدة", "unit", "اکائی")}` : l("أدخل الكمية أعلاه أولًا", "Enter the quantity above first", "پہلے اوپر مقدار درج کریں")}
            readOnly
            disabled
            className="bg-muted/40"
          />
        </div>

        <div className="space-y-1">
          <Label className="text-xs">{l("الموقع *", "Site *", "مقام *")}</Label>
          <Select
            disabled={!!row.ticketItemId || !!fixedTicketDestination?.siteId}
            value={row.beneficiarySiteId || undefined}
            onValueChange={site => updateRow({
              beneficiarySiteId: site,
              beneficiarySectionId: fixedTicketDestination?.sectionId ? String(fixedTicketDestination.sectionId) : "",
              beneficiaryAssetId: fixedTicketDestination?.assetId ? String(fixedTicketDestination.assetId) : "",
            })}
          >
            <SelectTrigger><SelectValue placeholder={l("اختر الموقع", "Choose site", "مقام منتخب کریں")}>
              {fixedTicketDestination?.siteId ? sites.find(site => site.id === fixedTicketDestination.siteId)?.name || `#${fixedTicketDestination.siteId}` : undefined}
            </SelectValue></SelectTrigger>
            <SelectContent>
              {activeSites.map((site: any) => (
                <SelectItem key={site.id} value={String(site.id)}>{site.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="space-y-1">
          <Label className="text-xs">{l("القسم *", "Section *", "شعبہ *")}</Label>
          <Select
            disabled={!siteId || !!row.ticketItemId || !!fixedTicketDestination?.sectionId}
            value={row.beneficiarySectionId || undefined}
            onValueChange={section => updateRow({
              beneficiarySectionId: section,
              beneficiaryAssetId: fixedTicketDestination?.assetId ? String(fixedTicketDestination.assetId) : "",
            })}
          >
            <SelectTrigger><SelectValue placeholder={siteId ? l("اختر القسم", "Choose section", "شعبہ منتخب کریں") : l("اختر الموقع أولًا", "Choose a site first", "پہلے مقام منتخب کریں")}>
              {fixedTicketDestination?.sectionId ? sections.find(section => section.id === fixedTicketDestination.sectionId)?.name || `#${fixedTicketDestination.sectionId}` : undefined}
            </SelectValue></SelectTrigger>
            <SelectContent>
              {availableSections.map((section: any) => (
                <SelectItem key={section.id} value={String(section.id)}>{section.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="space-y-1">
          <Label className="text-xs">{l("الأصل (اختياري)", "Asset (optional)", "اثاثہ (اختیاری)")}</Label>
          <Select
            disabled={!siteId || !sectionId || !!row.ticketItemId || !!fixedTicketDestination?.assetId}
            value={row.beneficiaryAssetId || "__none__"}
            onValueChange={asset => updateRow({
              beneficiaryAssetId: asset === "__none__" ? "" : asset,
            })}
          >
            <SelectTrigger><SelectValue placeholder={sectionId ? l("بدون أصل", "No asset", "کوئی اثاثہ نہیں") : l("اختر القسم أولًا", "Choose a section first", "پہلے شعبہ منتخب کریں")}>
              {fixedTicketDestination?.assetId ? assets.find(asset => asset.id === fixedTicketDestination.assetId)?.name || `#${fixedTicketDestination.assetId}` : undefined}
            </SelectValue></SelectTrigger>
            <SelectContent>
              <SelectItem value="__none__">{l("بدون أصل", "No asset", "کوئی اثاثہ نہیں")}</SelectItem>
              {availableAssets.map((asset: any) => (
                <SelectItem key={asset.id} value={String(asset.id)}>
                  {asset.name}{asset.assetNumber ? ` — ${asset.assetNumber}` : ""}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="rounded-md border bg-muted/30 px-3 py-2 text-xs space-y-1">
          <div className="flex items-center justify-between gap-3">
            <span className="text-muted-foreground">{l("تكلفة وحدة اللوت", "Lot unit cost", "لاٹ میں فی اکائی لاگت")}</span>
            <strong>{formatMoney(lotUnitCost, language)} {l("ر.س", "SAR", "ریال")}</strong>
          </div>
          <div className="flex items-center justify-between gap-3">
            <span className="text-muted-foreground">{l("تكلفة الصرف لهذه الجهة", "Cost charged to this beneficiary", "مستفید شعبے کی کل لاگت")}</span>
            <strong className="text-foreground">{formatMoney(totalCost, language)} {l("ر.س", "SAR", "ریال")}</strong>
          </div>
        </div>
      </div>
    </div>
  );
}

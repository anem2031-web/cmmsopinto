import { useState } from "react";
import { useAuth } from "@/_core/hooks/useAuth";
import { useTranslation } from "@/contexts/LanguageContext";
import { trpc } from "@/lib/trpc";
import { canManagePscmDraftPricing } from "@shared/pscm-draft-pricing";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { toast } from "sonner";
export default function PscmDraftPricing() {
  const { user } = useAuth();
  const { language, dir } = useTranslation();
  const t = (ar: string, en: string, ur: string) =>
    language === "ar" ? ar : language === "en" ? en : ur;
  const allowed = canManagePscmDraftPricing(user);
  const utils = trpc.useUtils();
  const [beforeId, setBeforeId] = useState<number>();
  const [selected, setSelected] = useState<number | null>(null);
  const [prices, setPrices] = useState<Record<string, string>>({});
  const list = trpc.pscmDraftPricing.list.useQuery(
    { beforeId },
    { enabled: allowed, retry: false, refetchInterval: 15000 }
  );
  const detail = trpc.pscmDraftPricing.detail.useQuery(
    { id: selected ?? 0 },
    { enabled: allowed && !!selected, retry: false, refetchInterval: 15000 }
  );
  const save = trpc.pscmDraftPricing.price.useMutation({
    onSuccess: async () => {
      toast.success(
        t(
          "تم حفظ السعر؛ سيظهر في PSCM عند المزامنة",
          "Price saved; PSCM updates on synchronization",
          "قیمت محفوظ؛ مطابقت پر PSCM میں ظاہر ہوگی"
        )
      );
      await utils.pscmDraftPricing.invalidate();
    },
    onError: error => toast.error(error.message),
  });
  if (!allowed)
    return (
      <p role="alert">
        {t(
          "هذه الصفحة لمسؤول المناديب فقط.",
          "Delegate manager access required.",
          "صرف نمائندوں کے مینیجر کے لیے۔"
        )}
      </p>
    );
  return (
    <div dir={dir} className="space-y-5">
      <h1 className="text-2xl font-bold">
        {t(
          "مطلوب تسعير — مسودات PSCM",
          "Pricing required — PSCM drafts",
          "قیمت درکار — PSCM مسودے"
        )}
      </h1>
      <p className="text-muted-foreground">
        {t(
          "تسعير تقديري للمسودة قبل اعتمادها. لا ينشئ طلب شراء.",
          "Draft estimates before approval; this does not create a purchase request.",
          "منظوری سے پہلے تخمینی قیمت؛ خریداری کی درخواست نہیں بنتی۔"
        )}
      </p>
      {list.isError ? (
        <p role="alert">{list.error.message}</p>
      ) : list.isLoading ? (
        <p>…</p>
      ) : (
        <Card>
          <CardContent className="p-4 overflow-auto">
            <table className="w-full text-start">
              <thead>
                <tr>
                  <th>{t("رقم المسودة", "Draft number", "مسودہ نمبر")}</th>
                  <th>
                    {t("بانتظار التسعير", "Awaiting pricing", "قیمت کا انتظار")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {list.data?.rows.map(row => (
                  <tr key={row.id}>
                    <td>
                      <Button
                        variant={selected === row.id ? "default" : "ghost"}
                        onClick={() => {
                          setSelected(row.id);
                          setPrices({});
                        }}
                      >
                        <bdi>{row.number}</bdi>
                      </Button>
                    </td>
                    <td>{row.pendingCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!list.data?.rows.length && (
              <p>
                {t(
                  "لا توجد أصناف بانتظار التسعير.",
                  "No items awaiting pricing.",
                  "کوئی آئٹم قیمت کا منتظر نہیں۔"
                )}
              </p>
            )}
            <div className="flex gap-2 mt-3">
              <Button
                variant="outline"
                disabled={!beforeId}
                onClick={() => setBeforeId(undefined)}
              >
                {t("الأحدث", "Latest", "تازہ ترین")}
              </Button>
              <Button
                variant="outline"
                disabled={!list.data?.nextId}
                onClick={() => setBeforeId(list.data!.nextId!)}
              >
                {t("التالي", "Next", "اگلا")}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}
      {selected &&
        (detail.isError ? (
          <p role="alert">{detail.error.message}</p>
        ) : (
          detail.data && (
            <Card>
              <CardHeader>
                <CardTitle>
                  <bdi>{detail.data.number}</bdi>
                </CardTitle>
                <p>
                  {detail.data.projectName}
                  {detail.data.taskName ? " — " + detail.data.taskName : ""}
                </p>
              </CardHeader>
              <CardContent className="space-y-3">
                {!detail.data.items.length && (
                  <p>
                    {t(
                      "اكتمل التسعير أو أُغلقت المسودة.",
                      "Pricing complete or draft closed.",
                      "قیمت مکمل یا مسودہ بند ہو گیا۔"
                    )}
                  </p>
                )}
                {detail.data.items.map(item => (
                  <form
                    key={item.key}
                    className="border rounded-lg p-4 space-y-2"
                    onSubmit={event => {
                      event.preventDefault();
                      const raw = prices[item.key]?.trim();
                      if (!raw || !Number.isFinite(Number(raw))) return;
                      save.mutate({
                        id: detail.data!.id,
                        revision: detail.data!.revision,
                        key: item.key,
                        unitCost: Number(raw),
                      });
                    }}
                  >
                    <h3 className="font-semibold">
                      {item.sequence}. {item.itemName}
                    </h3>
                    <p>
                      <bdi>{item.catalogCode}</bdi> · {item.quantity}{" "}
                      {language === "en"
                        ? item.unit.nameEn
                        : language === "ur"
                          ? item.unit.nameUr
                          : item.unit.nameAr}
                    </p>
                    {item.specifications && <p>{item.specifications}</p>}
                    {item.notes && <p>{item.notes}</p>}
                    <label className="block">
                      {t(
                        "السعر التقديري للوحدة — ريال، قبل الضريبة",
                        "Estimated unit price — SAR, before tax",
                        "تخمینی فی یونٹ قیمت — ریال، ٹیکس سے پہلے"
                      )}
                      <Input
                        type="number"
                        min="0"
                        max="1000000000"
                        step="0.0001"
                        required
                        value={prices[item.key] ?? ""}
                        disabled={save.isPending}
                        onChange={event =>
                          setPrices(current => ({
                            ...current,
                            [item.key]: event.target.value,
                          }))
                        }
                      />
                    </label>
                    <Button disabled={save.isPending}>
                      {save.isPending && save.variables?.key === item.key
                        ? "…"
                        : t("حفظ السعر", "Save price", "قیمت محفوظ کریں")}
                    </Button>
                  </form>
                ))}
              </CardContent>
            </Card>
          )
        ))}
    </div>
  );
}

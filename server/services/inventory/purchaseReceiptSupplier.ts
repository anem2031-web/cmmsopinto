import { eq, or, sql } from "drizzle-orm";
import { catalogSuppliers as suppliers } from "../../../drizzle/schema";
import { normalizeSupplierVat, validSupplierVat } from "../../../shared/purchase-receipt-totals";
import type { getDb } from "../../_core/db";

type Reader = Pick<NonNullable<Awaited<ReturnType<typeof getDb>>>, "select">;

// The ranked supplier search is limited to active suggestions. A VAT conflict
// check must also find inactive records and must never include pending candidates.
export async function reviewPurchaseSupplier(reader: Reader, vat: string, id?: number) {
  const number = normalizeSupplierVat(vat);
  if (!validSupplierVat(number)) return { selected: null, error: "الرقم الضريبي غير صالح." };
  // Fixed digit classes cover legacy Arabic, Persian and mixed-script numbers.
  const pattern = "^" + Array.from(number, digit =>
    `[${digit}${"٠١٢٣٤٥٦٧٨٩"[Number(digit)]}${"۰۱۲۳۴۵۶۷۸۹"[Number(digit)]}]`).join("") + "$";
  const rows = await reader.select({
    id: suppliers.id, nameAr: suppliers.nameAr, nameEn: suppliers.nameEn,
    taxNumber: suppliers.taxNumber, isActive: suppliers.isActive,
  }).from(suppliers).where(or(
    id === undefined ? undefined : eq(suppliers.id, id),
    sql`TRIM(${suppliers.taxNumber}) REGEXP ${pattern}`,
  )).orderBy(suppliers.id);
  const selected = rows.find(row => row.id === id) ?? null;
  if (id !== undefined) {
    if (!selected || !Number(selected.isActive)) {
      return { selected: null, error: "المورد المختار غير موجود أو غير نشط. أعد اختيار المورد." };
    }
    const stored = normalizeSupplierVat(selected.taxNumber ?? "");
    if (!validSupplierVat(stored)) {
      return { selected: null, error: "الرقم الضريبي للمورد مفقود أو غير صحيح. صحّحه في الكتالوج ضمن الموردين، ثم أعد اختيار المورد." };
    }
    if (stored !== number) {
      return { selected: null, error: "الرقم الضريبي لا يطابق سجل المورد في الكتالوج. أعد اختيار المورد لتحديث بياناته." };
    }
  }
  const matches = rows.filter(row => normalizeSupplierVat(row.taxNumber ?? "") === number);
  if (matches.some(row => row.id !== id)) {
    const names = matches.map(row =>
      `${row.nameAr || row.nameEn} (#${row.id})${Number(row.isActive) ? "" : " (غير نشط)"}`).join("، ");
    const message = matches.length === 1
      ? `الرقم الضريبي مسجّل للمورد ${names}. اختره من الكتالوج أو راجع بياناته في قسم الموردين.`
      : `الرقم الضريبي مكرّر لدى الموردين ${names}. صحّح التكرار في الكتالوج ضمن الموردين، ثم أعد الاختيار.`;
    return { selected: null, error: message };
  }
  return { selected, error: null };
}

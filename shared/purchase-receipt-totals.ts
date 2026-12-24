// Match the stored decimal scales. Never round an entered invoice total into agreement.
type LineInput = { receivedQuantity: number; unitCost: string; taxRate: number };
type InvoiceLine = LineInput & { taxAmount: string; lineTotal: string };
type InvoiceHeader = { subtotal?: number; taxAmount?: number; grandTotal?: number };
const maxAmount = BigInt("999999999999");
const hundred = BigInt(100);

function scaled(value: number | string | undefined, places: number): bigint | null {
  const text = String(value ?? "").trim();
  if (text.length > 32 || !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) return null;
  const [whole, fraction = ""] = text.split(".");
  if (/[1-9]/.test(fraction.slice(places))) return null;
  const result = BigInt(whole + fraction.slice(0, places).padEnd(places, "0"));
  return result <= maxAmount ? result : null;
}

function money(halalas: bigint) {
  return String(halalas / hundred) + "." + String(halalas % hundred).padStart(2, "0");
}

function difference(a: bigint, b: bigint) {
  return money(a > b ? a - b : b - a);
}

function taxOn(net: bigint, rate: bigint) {
  return (net * rate + BigInt(5000)) / BigInt(10000);
}

// Preserve the existing editable 15% suggestion on manual invoice entry.
export function suggestedInvoiceAmounts(subtotal?: number, enteredTax?: number) {
  const net = scaled(subtotal, 2);
  const tax = enteredTax === undefined && net != null ? taxOn(net, BigInt(1500)) : scaled(enteredTax, 2);
  return {
    taxAmount: enteredTax ?? (tax == null ? undefined : Number(tax) / 100),
    grandTotal: net == null || tax == null ? undefined : Number(net + tax) / 100,
  };
}

// Round each non-negative purchase line to halalas, then its tax. Issue conversion
// and the estimate on the purchase order do not affect the supplier invoice.
function lineAmounts(line: LineInput) {
  const quantity = scaled(line.receivedQuantity, 3);
  const price = scaled(line.unitCost, 4);
  const rate = scaled(line.taxRate, 2);
  if (!quantity || price == null || rate == null || rate > BigInt(10000)) return null;
  const net = (quantity * price + BigInt(50000)) / BigInt(100000);
  const tax = taxOn(net, rate);
  return { net, tax, gross: net + tax };
}

export function purchaseLineTotals(line: LineInput) {
  const amounts = lineAmounts(line);
  return amounts ? { taxAmount: money(amounts.tax), lineTotal: money(amounts.gross) } : null;
}

// Only item VAT is rounded on entry. Header totals and RPC amounts must already be exact.
export function roundItemVat(value: string | number): string | null {
  const text = String(value).trim()
    .replace(/[٠-٩]/g, c => String("٠١٢٣٤٥٦٧٨٩".indexOf(c)))
    .replace(/[۰-۹]/g, c => String("۰۱۲۳۴۵۶۷۸۹".indexOf(c)))
    .replace(/[٫,]/g, ".");
  if (text.length > 32 || !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) return null;
  const [whole, fraction = ""] = text.split(".");
  const cents = BigInt(whole + fraction.slice(0, 2).padEnd(2, "0")) + BigInt(fraction[2] >= "5" ? 1 : 0);
  return cents <= maxAmount ? money(cents) : null;
}

export function lineWithVat(line: LineInput, value: string) {
  const amounts = lineAmounts(line);
  const taxAmount = roundItemVat(value);
  const tax = scaled(taxAmount ?? undefined, 2);
  return {
    taxAmount: taxAmount ?? value,
    lineTotal: amounts && tax != null ? money(amounts.net + tax) : "",
  };
}

export function normalizeSupplierVat(value: string) {
  return value.trim()
    .replace(/[٠-٩]/g, c => String("٠١٢٣٤٥٦٧٨٩".indexOf(c)))
    .replace(/[۰-۹]/g, c => String("۰۱۲۳۴۵۶۷۸۹".indexOf(c)));
}

// ZATCA BR-KSA-40 checks format only, not the supplier's registration status.
export function validSupplierVat(value: string) {
  return /^3\d{13}3$/.test(normalizeSupplierVat(value));
}

export function purchaseHeaderError(header: InvoiceHeader & {
  vendorName?: string; vendorTaxNumber?: string; invoiceDate?: string; invoiceNumber?: string;
  catalogSupplierId?: number; isNewSupplier?: boolean;
}) {
  if (!header.vendorName?.trim() || !header.vendorTaxNumber?.trim()) return "أدخل اسم المورد والرقم الضريبي.";
  if (!validSupplierVat(header.vendorTaxNumber)) return "أدخل رقمًا ضريبيًا من 15 رقمًا يبدأ وينتهي بالرقم 3.";
  if (!!header.catalogSupplierId === !!header.isNewSupplier) return "اختر المورد المسجل أو حدد موردًا جديدًا.";
  if (!header.invoiceNumber?.trim()) return "أدخل رقم الفاتورة.";
  const date = header.invoiceDate || "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date) return "أدخل تاريخ الفاتورة الصحيح.";
  const net = scaled(header.subtotal, 2), tax = scaled(header.taxAmount, 2), gross = scaled(header.grandTotal, 2);
  if (net == null || tax == null || gross == null) return "أكمل مبالغ الفاتورة بقيم غير سالبة وبمنزلتين عشريتين كحد أقصى.";
  if (net + tax !== gross) return `الإجمالي لا يطابق المبلغ قبل الضريبة مع الضريبة. الفرق ${difference(net + tax, gross)} ريال.`;
  return null;
}

const vatLimit = hundred; // One riyal shared by every line, including multi-PO receipts.
export function purchaseReceiptReview(header: InvoiceHeader, lines: InvoiceLine[]) {
  let net = BigInt(0), tax = BigInt(0), used = BigInt(0);
  let error: string | null = lines.length ? null : "لا توجد أصناف للاستلام.";
  const adjustments = lines.map((line, index) => {
    const amounts = lineAmounts(line);
    const givenTax = scaled(line.taxAmount, 2), givenGross = scaled(line.lineTotal, 2);
    if (!amounts || amounts.net > maxAmount || givenTax == null || givenGross == null) {
      error ??= `راجع البند ${index + 1}. الكمية حتى 3 منازل، وسعر الوحدة حتى 4، والضريبة والإجمالي حتى منزلتين.`;
      return null;
    }
    const expected = amounts.net + givenTax;
    if (givenGross !== expected) {
      error ??= `يوجد اختلاف في البند ${index + 1}. الإجمالي المحسوب ${money(expected)} ريال، والفرق ${difference(givenGross, expected)} ريال.`;
    }
    net += amounts.net;
    tax += givenTax;
    // Compare to the original rounded tax, never to the previous edit. No offsetting.
    const adjustment = givenTax > amounts.tax ? givenTax - amounts.tax : amounts.tax - givenTax;
    used += adjustment;
    return adjustment;
  });
  const invalid = error !== null;
  const exceeded = used > vatLimit;
  if (exceeded) error ??= `تجاوز مجموع تعديلات ضريبة الفاتورة حد 1.00 ريال بمقدار ${money(used - vatLimit)} ريال. تُحسب الزيادات والتخفيضات معًا.`;
  const checks = [
    ["قبل الضريبة", header.subtotal, net],
    ["الضريبة", header.taxAmount, tax],
    ["الإجمالي شامل الضريبة", header.grandTotal, net + tax],
  ] as const;
  const rows = checks.map(([label, value, expected]) => {
    const actual = scaled(value, 2);
    const delta = actual == null || invalid ? null : expected - actual;
    if (actual == null) error ??= `أدخل ${label} بمنزلتين عشريتين كحد أقصى.`;
    if (delta != null && delta !== BigInt(0)) {
      error ??= `إجمالي الأصناف ${label} ${delta > 0 ? "يزيد عن" : "يقل عن"} مبلغ الفاتورة بمقدار ${difference(expected, actual!)} ريال. صحح الفرق قبل التأكيد.`;
    }
    return {
      label, invoice: actual == null ? "—" : money(actual), items: invalid ? "—" : money(expected),
      gap: delta == null ? "—" : (delta < 0 ? "-" : delta > 0 ? "+" : "") + difference(expected, actual!),
      matches: delta === BigInt(0),
    };
  });
  return {
    rows, error, invalid, exceeded, used: money(used), remaining: money(exceeded ? BigInt(0) : vatLimit - used),
    adjustments: adjustments.map(a => a == null ? null : money(a)),
  };
}

export function purchaseReceiptError(header: InvoiceHeader, lines: InvoiceLine[]) {
  return purchaseReceiptReview(header, lines).error;
}

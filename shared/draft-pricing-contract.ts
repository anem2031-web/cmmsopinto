import { z } from "zod";
export const draftPrice = z
  .number()
  .finite()
  .min(0)
  .max(1_000_000_000)
  .refine(n => Math.abs(n * 10000 - Math.round(n * 10000)) < 0.001);
export const pricingLine = z.object({
  key: z.string().regex(/^[a-f0-9]{64}$/),
  sequence: z.number().int().min(1).max(20),
  catalogItemId: z.string().min(1).max(160).nullable(),
  catalogCode: z.string().max(255),
  itemName: z.string().min(1).max(255),
  quantity: z
    .string()
    .regex(/^\d{1,9}(?:\.\d{1,9})?$/)
    .refine(n => Number(n) > 0),
  unit: z.object({
    code: z.string().max(100),
    nameAr: z.string().max(100),
    nameEn: z.string().max(100),
    nameUr: z.string().max(100),
  }),
  specifications: z.string().max(5000),
  notes: z.string().max(5000),
});
export const pricingPayload = z.object({
  instanceId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  requisitionId: z.number().int().positive().max(2147483647),
  number: z.string().min(1).max(50),
  revision: z.number().int().positive(),
  cancelled: z.boolean(),
  projectName: z.string().max(255),
  taskName: z.string().max(255).nullable(),
  items: z
    .array(pricingLine)
    .max(20)
    .refine(
      items => new Set(items.map(item => item.key)).size === items.length
    ),
});
export const pricingReply = z.object({
  revision: z.number().int().positive(),
  // Older servers omit arrivals. A null timestamp acknowledges a pre-tracking line.
  arrivals: z
    .array(
      z.object({
        key: z.string().regex(/^[a-f0-9]{64}$/),
        receivedAt: z.string().datetime().nullable(),
      })
    )
    .max(20)
    .refine(items => new Set(items.map(item => item.key)).size === items.length)
    .optional(),
  items: z
    .array(
      z.object({
        key: z.string().regex(/^[a-f0-9]{64}$/),
        unitCost: draftPrice,
        pricedBy: z.string().max(255),
        pricedAt: z.string().datetime(),
      })
    )
    .max(20)
    .refine(
      items => new Set(items.map(item => item.key)).size === items.length
    ),
});
export type PricingLine = z.infer<typeof pricingLine>;
export type PricingPayload = z.infer<typeof pricingPayload>;
export type PricingReply = z.infer<typeof pricingReply>;
export type PricedLine = PricingLine & {
  unitCost: number | null;
  priceSource: "last_supply" | "cmms_quote" | null;
  sentAt?: string;
  cmmsReceivedAt?: string | null;
  pricedBy?: string;
  pricedAt?: string;
};
export type DraftPricingState = {
  projectName: string;
  taskName: string | null;
  items: PricedLine[];
};
export function pricingComplete(state: DraftPricingState | null | undefined) {
  return (
    !!state &&
    state.items.length > 0 &&
    state.items.every(
      item =>
        item.unitCost !== null && draftPrice.safeParse(item.unitCost).success
    )
  );
}

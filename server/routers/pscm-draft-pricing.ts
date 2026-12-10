import { z } from "zod";
import { protectedProcedure, router } from "./_shared/procedures";
import { draftPrice } from "../../shared/draft-pricing-contract";
import {
  assertPricingManager,
  listDraftPricing,
  detailDraftPricing,
  priceDraftItem,
} from "../services/pscm/draft-pricing";
const manager = protectedProcedure.use(({ ctx, next }) => {
  assertPricingManager(ctx.authenticatedUser ?? ctx.user);
  return next();
});
export const pscmDraftPricingRouter = router({
  list: manager
    .input(
      z.object({ beforeId: z.number().int().positive().optional() }).optional()
    )
    .query(({ ctx, input }) =>
      listDraftPricing(ctx.authenticatedUser ?? ctx.user, input?.beforeId)
    ),
  detail: manager
    .input(z.object({ id: z.number().int().positive() }))
    .query(({ ctx, input }) =>
      detailDraftPricing(ctx.authenticatedUser ?? ctx.user, input.id)
    ),
  price: manager
    .input(
      z.object({
        id: z.number().int().positive(),
        revision: z.number().int().positive(),
        key: z.string().regex(/^[a-f0-9]{64}$/),
        unitCost: draftPrice,
      })
    )
    .mutation(({ ctx, input }) =>
      priceDraftItem(ctx.authenticatedUser ?? ctx.user, input)
    ),
});

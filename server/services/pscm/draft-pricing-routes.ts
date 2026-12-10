import { createHash, timingSafeEqual } from "node:crypto";
import express, {
  type Application,
  type ErrorRequestHandler,
  type Request,
  type Response,
  type NextFunction,
} from "express";
import { pricingPayload } from "../../../shared/draft-pricing-contract";
import { pscmPurchaseToken } from "./purchase-request-contract";
import { receiveDraftPricing } from "./draft-pricing";
const hash = (value: string) => createHash("sha256").update(value).digest();
export function registerPscmDraftPricing(
  app: Application,
  settings: { token?: string; instanceId?: string },
  receive = receiveDraftPricing
) {
  const expected =
    settings.token && pscmPurchaseToken.test(settings.token)
      ? hash(settings.token)
      : null;
  app.all(
    "/api/v1/pscm/draft-pricing",
    (req: Request, res: Response, next: NextFunction) => {
      res.set("Cache-Control", "private, no-store").vary("Authorization");
      const received = /^Bearer (\S+)$/i.exec(
        req.get("Authorization") ?? ""
      )?.[1];
      if (!expected) return res.status(503).json({ error: "not_configured" });
      if (
        !received ||
        !pscmPurchaseToken.test(received) ||
        !timingSafeEqual(hash(received), expected)
      )
        return res.status(401).json({ error: "unauthorized" });
      if (req.method !== "POST")
        return res.set("Allow", "POST").status(405).end();
      if (!req.is("application/json"))
        return res.status(400).json({ error: "invalid_content_type" });
      next();
    },
    express.json({ limit: 500_000, inflate: false }),
    async (req: Request, res: Response) => {
      const parsed = pricingPayload.safeParse(req.body);
      if (!parsed.success)
        return res.status(400).json({ error: "invalid_payload" });
      if (parsed.data.instanceId !== (settings.instanceId ?? "pscm"))
        return res.status(403).json({ error: "invalid_source" });
      try {
        return res.json(await receive(parsed.data));
      } catch (error) {
        return res
          .status((error as { code?: string }).code === "CONFLICT" ? 409 : 503)
          .json({ error: "pricing_unavailable" });
      }
    },
    ((error, _req, res, _next) =>
      res
        .status(error.status === 413 ? 413 : 400)
        .json({ error: "invalid_body" })) as ErrorRequestHandler
  );
}

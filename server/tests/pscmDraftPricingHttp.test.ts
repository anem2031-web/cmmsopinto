import express from "express";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { registerPscmDraftPricing } from "../services/pscm/draft-pricing-routes";
const token = "cmms_pr_" + "x".repeat(43);
const payload = {
  instanceId: "pscm",
  requisitionId: 7,
  number: "MR-7",
  revision: 1,
  cancelled: false,
  projectName: "P",
  taskName: null,
  items: [],
};
async function withServer(
  run: (
    request: (
      body: unknown,
      auth?: string,
      method?: string
    ) => Promise<Response>,
    receive: ReturnType<typeof vi.fn>
  ) => Promise<void>
) {
  const app = express();
  const receive = vi.fn().mockResolvedValue({ revision: 1, items: [] });
  registerPscmDraftPricing(app, { token, instanceId: "pscm" }, receive);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  try {
    await run(
      (body, auth = token, method = "POST") =>
        fetch(
          `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/pscm/draft-pricing`,
          {
            method,
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${auth}`,
            },
            ...(method === "POST"
              ? { body: typeof body === "string" ? body : JSON.stringify(body) }
              : {}),
          }
        ),
      receive
    );
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
describe("Draft pricing HTTP contract", () => {
  it("authenticates before processing and binds all requests to the configured PSCM instance", async () => {
    await withServer(async (request, receive) => {
      expect((await request(payload, "wrong")).status).toBe(401);
      expect(receive).not.toHaveBeenCalled();
      expect(
        (await request({ ...payload, instanceId: "another" })).status
      ).toBe(403);
      expect(receive).not.toHaveBeenCalled();
      const response = await request(payload);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toContain("no-store");
      expect(await response.json()).toEqual({ revision: 1, items: [] });
      expect(receive).toHaveBeenCalledOnce();
    });
  });
  it("rejects unsupported methods, malformed data and excessive request bodies", async () => {
    await withServer(async (request, receive) => {
      expect((await request(payload, token, "GET")).status).toBe(405);
      expect((await request("{")).status).toBe(400);
      expect((await request({ ...payload, revision: -1 })).status).toBe(400);
      expect((await request("x".repeat(500001))).status).toBe(413);
      expect(receive).not.toHaveBeenCalled();
    });
  });
});

import { describe, expect, it } from "vitest";
import { ticketElapsedMs, ticketFridayKey } from "../../shared/achievement-ticket-time";

const hour = 3_600_000;
const noAction = new Set<string>();

describe("Friday in the ticket achievement report", () => {
  it("keys actions by Riyadh calendar date across both UTC midnight boundaries", () => {
    expect(ticketFridayKey("2026-12-03T20:59:59.999Z")).toBeNull();
    expect(ticketFridayKey("2026-12-03T21:00:00Z")).toBe("2026-12-04");
    expect(ticketFridayKey(new Date("2026-12-04T20:59:59.999Z"))).toBe("2026-12-04");
    expect(ticketFridayKey("2026-12-04T21:00:00Z")).toBeNull();
  });

  it("counts 3 hours without a Friday action and 27 with any family action that Friday", () => {
    const start = "2026-12-03T22:00:00+03:00";
    const end = "2026-12-05T01:00:00+03:00";
    expect(ticketElapsedMs(start, end, noAction)).toBe(3 * hour);
    expect(ticketElapsedMs(start, end, new Set(["2026-12-04"]))).toBe(27 * hour);
  });

  it("restores only the part of an active Friday inside the stage, even for stages within Friday", () => {
    const start = "2026-12-04T16:00:00+03:00";
    const end = "2026-12-04T17:30:00+03:00";
    expect(ticketElapsedMs(start, end, noAction)).toBe(0);
    expect(ticketElapsedMs(start, end, new Set(["2026-12-04"]))).toBe(1.5 * hour);
    expect(ticketElapsedMs(start, "2026-12-05T02:00:00+03:00", noAction)).toBe(2 * hour);
    expect(ticketElapsedMs("2026-12-03T23:00:00+03:00", end, noAction)).toBe(hour);
  });

  it("treats separate Fridays independently and ignores actions outside the period", () => {
    const start = "2026-12-03T22:00:00+03:00";
    const end = "2026-12-12T01:00:00+03:00";
    expect(ticketElapsedMs(start, end, noAction)).toBe(147 * hour);
    expect(ticketElapsedMs(start, end, new Set(["2026-11-27", "2026-12-11"]))).toBe(171 * hour);
    expect(ticketElapsedMs(start, end, new Set(["2026-12-04", "2026-12-11"]))).toBe(195 * hour);
  });

  it("keeps exact milliseconds and does not turn invalid timestamps or reversed periods into valid waits", () => {
    const instant = new Date("2026-12-03T21:00:00Z");
    expect(ticketElapsedMs(new Date(instant.getTime() - 1), instant, noAction)).toBe(1);
    expect(ticketElapsedMs(instant, instant, noAction)).toBe(0);
    expect(ticketElapsedMs(new Date(instant.getTime() + 1), instant, noAction)).toBeNaN();
    expect(ticketElapsedMs("unknown", instant, noAction)).toBeNaN();
    expect(ticketFridayKey("unknown")).toBeNull();
  });
});

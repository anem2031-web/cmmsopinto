const SESSION_CHECK_PATH = "/api/trpc/auth.me";

/**
 * auth.me is a read-only session probe used before the application can render.
 * It receives its own limiter so ordinary API traffic cannot make a valid
 * session look unavailable. A tRPC batch that contains any other procedure is
 * deliberately excluded and remains subject to the general API limiter.
 */
export function isDedicatedSessionCheckRequest(method: string, originalUrl: string) {
  if (method.toUpperCase() !== "GET") return false;
  const pathname = originalUrl.split("?", 1)[0].replace(/\/$/, "");
  return pathname === SESSION_CHECK_PATH;
}

/** Reserved, shared application quotas. The total is the sum, not a preceding
 * IP counter: rejected traffic from another group must not spend a reservation.
 */
export const API_QUOTA_LIMITS = {
  majed: 1000,
  accounting: 500,
  others: 3500,
} as const;

export const API_RATE_LIMIT = {
  windowMs: 15 * 60 * 1000,
  max: API_QUOTA_LIMITS.majed + API_QUOTA_LIMITS.accounting + API_QUOTA_LIMITS.others,
} as const;

export const ANONYMOUS_API_RATE_LIMIT = {
  windowMs: API_RATE_LIMIT.windowMs,
  max: 500,
} as const;

export type ApiQuotaGroup = keyof typeof API_QUOTA_LIMITS;
export type ApiQuotaUser = {
  id: number;
  username?: string | null;
  role: string;
  isActive: number;
};

/** Only a profile returned by server authentication may be passed here.
 * The reserved warehouse identity is an explicit numeric server configuration.
 * Names, usernames, request headers and submitted IDs cannot select a quota.
 */
export function getApiQuotaGroup(user: ApiQuotaUser, majedUserId?: number): ApiQuotaGroup {
  if (Number.isSafeInteger(user.id) && user.id > 0 && user.isActive === 1) {
    if (user.id === majedUserId && user.role === "warehouse") return "majed";
    if (user.role === "accountant") return "accounting";
  }
  return "others";
}

export function parseApiQuotaUserId(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  if (!/^[1-9]\d*$/.test(value)) throw new Error("API_QUOTA_MAJED_USER_ID must be a positive user ID");
  const id = Number(value);
  if (!Number.isSafeInteger(id)) throw new Error("API_QUOTA_MAJED_USER_ID must be a safe integer");
  return id;
}

export const SESSION_CHECK_RATE_LIMIT = {
  windowMs: 15 * 60 * 1000,
  max: 300,
} as const;

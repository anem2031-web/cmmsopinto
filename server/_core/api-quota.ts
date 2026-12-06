import type { NextFunction, Request, RequestHandler, Response } from "express";
import rateLimit, { ipKeyGenerator, type Store } from "express-rate-limit";
import { createHash } from "node:crypto";
import {
  ANONYMOUS_API_RATE_LIMIT,
  API_QUOTA_LIMITS,
  API_RATE_LIMIT,
  getApiQuotaGroup,
  isDedicatedSessionCheckRequest,
  type ApiQuotaGroup,
  type ApiQuotaUser,
} from "./rate-limit-policy";

export type ApiQuotaCategory = ApiQuotaGroup | "anonymous" | "subject";
type Limits = Record<ApiQuotaCategory, number>;

export type ApiQuotaOptions = {
  majedUserId?: number;
  verifySession: (req: Request) => Promise<{ openId: string } | null>;
  /** Must reuse successes AND failures within this HTTP request only. */
  authenticate: (req: Request) => Promise<ApiQuotaUser>;
  isSessionAuthenticationError: (error: unknown) => boolean;
  limits?: Partial<Limits>;
  stores?: { anonymous?: Store; subject?: Store; groups?: Store };
  onBlocked?: (req: Request, res: Response, category: ApiQuotaCategory) => void;
  onAuthenticationUnavailable?: (req: Request) => void;
};

/** Keep a throttled tRPC response inside the same SuperJSON error envelope.
 * Other HTTP consumers retain the existing {error: message} response shape.
 * HTTP batches count once, but each member receives its expected error envelope.
 */
export function sendApiQuotaExceeded(req: Request, res: Response) {
  const message = "تم تجاوز الحد الأقصى للطلبات. يرجى المحاولة بعد انتهاء المدة المحددة";
  const pathname = req.originalUrl.split("?", 1)[0];
  if (pathname.startsWith("/api/trpc/")) {
    const error = { error: { json: {
      message,
      code: -32029,
      data: { code: "TOO_MANY_REQUESTS", httpStatus: 429 },
    } } };
    const url = new URL(req.originalUrl, "http://localhost");
    const count = pathname.slice("/api/trpc/".length).split(",").length;
    return res.status(429).json(url.searchParams.get("batch") === "1"
      ? Array.from({ length: count }, () => error) : error);
  }
  return res.status(429).json({ error: message });
}

/** HTTP-level quotas, before routes/body parsing. Business authorization still
 * runs normally afterwards; selecting a quota never grants access to a route.
 */
export function createApiQuotaMiddleware(options: ApiQuotaOptions): RequestHandler {
  const limits: Limits = {
    ...API_QUOTA_LIMITS,
    anonymous: ANONYMOUS_API_RATE_LIMIT.max,
    // A signed subject cannot force unlimited DB lookups after its group is full.
    // This bound is no lower than any authenticated allocation.
    subject: Math.max(...Object.values(API_QUOTA_LIMITS)),
    ...options.limits,
  };
  if (Object.values(limits).some(value => !Number.isSafeInteger(value) || value < 1)) {
    throw new Error("API quota limits must be positive finite integers");
  }
  const groups = new WeakMap<Request, ApiQuotaGroup>();
  const subjects = new WeakMap<Request, string>();
  const blocked = (category: (req: Request) => ApiQuotaCategory) =>
    (req: Request, res: Response) => {
      options.onBlocked?.(req, res, category(req));
      if (!res.headersSent) sendApiQuotaExceeded(req, res);
    };
  const common = {
    windowMs: API_RATE_LIMIT.windowMs,
    standardHeaders: true,
    legacyHeaders: false,
    passOnStoreError: false,
  } as const;
  const anonymousLimiter = rateLimit({
    ...common,
    max: limits.anonymous,
    keyGenerator: req => ipKeyGenerator(req.ip ?? req.socket.remoteAddress ?? ""),
    handler: blocked(() => "anonymous"),
    ...(options.stores?.anonymous ? { store: options.stores.anonymous } : {}),
  });
  const subjectLimiter = rateLimit({
    ...common,
    max: limits.subject,
    keyGenerator: req => subjects.get(req)!,
    handler: blocked(() => "subject"),
    ...(options.stores?.subject ? { store: options.stores.subject } : {}),
  });
  const groupLimiter = rateLimit({
    ...common,
    max: req => limits[groups.get(req)!],
    keyGenerator: req => `v1:${groups.get(req)!}`,
    handler: blocked(req => groups.get(req)!),
    ...(options.stores?.groups ? { store: options.stores.groups } : {}),
  });

  return (req: Request, res: Response, next: NextFunction) => {
    if (isDedicatedSessionCheckRequest(req.method, req.originalUrl)) return next();
    void (async () => {
      let session: { openId: string } | null;
      try {
        session = await options.verifySession(req);
      } catch (error) {
        if (!options.isSessionAuthenticationError(error)) throw error;
        session = null;
      }
      if (!session) return anonymousLimiter(req, res, next);
      subjects.set(req, createHash("sha256").update(session.openId).digest("hex"));
      return subjectLimiter(req, res, error => {
        if (error) return next(error);
        void options.authenticate(req).then(user => {
          groups.set(req, getApiQuotaGroup(user, options.majedUserId));
          return groupLimiter(req, res, next);
        }, error => {
          if (!options.isSessionAuthenticationError(error)) {
            options.onAuthenticationUnavailable?.(req);
          }
          // Preserve the cached authentication rejection for the existing route
          // guard/context. A dependency outage must not become a false logout.
          return anonymousLimiter(req, res, next);
        });
      });
    })().catch(next);
  };
}

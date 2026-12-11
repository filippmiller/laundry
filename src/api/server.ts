import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import rateLimit from "@fastify/rate-limit";
import { existsSync } from "node:fs";
import { createHmac, timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { assertRole, hasRole, type Principal, type Role, ROLE_GROUPS } from "../core/context.js";
import { AppError } from "../core/errors.js";
import { hashRequest, isUniqueViolation } from "../core/idempotency.js";
import {
  PREVIEW_GRANT_COOKIE,
  demoLogin,
  getUserIdentityProfile,
  logout,
  previewDemoLogin,
  principalFromToken,
  previewKeyRequired,
  signPreviewGrant,
  verifyPreviewGrant,
} from "../services/auth.js";
import { isPreviewProfileEnabled } from "../core/preview.js";
import { listBuildings, listServices, listWindows, resolveAddress } from "../services/catalog.js";
import { createQuote, getQuote } from "../services/quotes.js";
import { cancelOrder, createOrder, getOrderTimeline, loadOrderView, repeatOrder, rescheduleOrder, scheduleOrder } from "../services/orders.js";
import {
  checkCourierDeviceOwnership, listCourierDevices, listUsableSeals, recordIntake, registerCourierDevice, syncScanEvents,
} from "../services/intake.js";
import {
  assignOrderToPartner, completeProcessing, decideAdjustment, listHubCustody, proposeAdjustment, receiveHandoff,
  recordQualityCheck, reportSealBroken, returnUnprocessedOrder, startInspection, startProcessing, partnerWorkspace,
} from "../services/partner.js";
import {
  arriveStop, assignDelivery, assignPickup, closeOrder, currentCourierStops, listDriverTransportStops,
  recordDeliveryAttempt, startStop, dispatchOverview,
} from "../services/delivery.js";
import { decideClaim, getClaim, listClaimsPage, openClaim, reopenClaim } from "../services/claims.js";
import {
  approvePartnerCreditNote, approvePartnerPayout, cancelPartnerPayout, capturePayment, createCustomerInvoice,
  createPartnerInvoice, createPartnerPayout, disputePartnerLine, drainOutbox, expireDueHolds, handlePaymentWebhook,
  listChargebacks, listPartnerCreditNotes, listPartnerDisputes, listPartnerPayouts, listPartnerScopedCreditNotes,
  listPartnerScopedDisputes, listPartnerScopedPayouts, orderFinance, partnerAccruals, processPendingRefunds,
  refundPayment, resolvePartnerDispute, settleClaimCompensation,
} from "../services/finance.js";
import { holdSlot, holdSlotPair, reconcileCapacity, releaseSlot } from "../domain/slot-reservation.js";
import { MAX_DECLARED_ROWS, MAX_PICKED_QUANTITY } from "../../shared/garment-taxonomy.js";
import {
  grantRole, listAuditEvents, listMembersPage, memberRoles, revokeRole, revokeSession, setMembershipState,
} from "../services/admin.js";
import { fraudSignals } from "../services/fraud.js";
import { closeThread, deleteThreadDraft, getThread, getThreadDraft, listThreadsPage, openThread, postMessage, putThreadDraft, reopenThread } from "../services/support.js";
import { createReview, hideReview, likeReview, listReviews, unlikeReview } from "../services/reviews.js";
import { markChargeback, paymentDrift } from "../services/payment-inbox.js";
import {
  addAddress, countUnreadNotifications, listAddresses, listNotificationsPage, markNotificationsRead,
  removeAddress as removeAddressRoute, trackOrder,
} from "../services/customer.js";
import { completeShift, currentShift, getShiftReconciliation, openShift } from "../services/courier-shift.js";
import {
  decideCompensation, deleteEvidence, exportMyPrivacyData, listEvidence, listMySessions, opsMetrics,
  probeEvidenceStorageWritable, proposeCompensation, readEvidence, readEvidenceContent, registerEvidence,
  revokeOwnSession, searchOrders, uploadEvidence,
} from "../services/workspace.js";
import { getBuildIdentity, queryAppliedMigrationsCount } from "../lib/build-identity.js";
import { seedDemo } from "../services/seed.js";
import { escalateOrder, listStuckOrders, resolveEscalation } from "../services/escalation.js";
import { apiFinanceOverview } from "../services/api-overview.js";
import { financeAnalytics } from "../services/finance-analytics.js";
import { customerFinance } from "../services/customer-finance.js";
import { itemMix } from "../services/item-mix.js";
import { chronometry } from "../services/chronometry.js";
import { churnSignal } from "../services/churn.js";
import { renderDocument, type DocumentKind } from "../services/documents.js";
import { fakeOtpEnabled, requestOtpChallenge, unlockPreviewAccess, verifyOtpChallenge } from "../services/otp.js";
import { and, desc, eq, sql } from "drizzle-orm";
import { fiscalReceipts, intakeManifests, orders, routeStops } from "../db/schema.js";

const SESSION_COOKIE = "laundry_session";

/**
 * Provider webhooks are authenticated outside the session cookie. The signature covers the
 * provider, event id, event type and a canonical hash of the payload, so a session cannot
 * forge an event and a replayed body cannot be re-signed without the shared secret.
 */
function verifyPaymentWebhookSignature(
  provider: string,
  body: { eventId: string; eventType: string; payload: Record<string, unknown> },
  header: string | undefined,
) {
  const secret = process.env.PAYMENT_WEBHOOK_SECRET;
  if (!secret) throw new AppError("DEPENDENCY_UNAVAILABLE", "PAYMENT_WEBHOOK_SECRET_MISSING");
  if (typeof header !== "string" || !header) throw new AppError("UNAUTHORIZED", "WEBHOOK_SIGNATURE_REQUIRED");
  const canonical = `${provider}:${body.eventId}:${body.eventType}:${hashRequest(body.payload)}`;
  const expected = createHmac("sha256", secret).update(canonical).digest("hex");
  const given = header.startsWith("sha256=") ? header.slice("sha256=".length) : header;
  const givenBuffer = Buffer.from(given, "utf8");
  const expectedBuffer = Buffer.from(expected, "utf8");
  if (givenBuffer.length !== expectedBuffer.length || !timingSafeEqual(givenBuffer, expectedBuffer)) {
    throw new AppError("UNAUTHORIZED", "WEBHOOK_SIGNATURE_INVALID");
  }
}

type Ctx = {
  principal: Principal;
  // Parsed JSON is validated per route; the service layer owns the concrete DTO types.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
  params: Record<string, string>;
  query: Record<string, unknown>;
  request: FastifyRequest;
  reply: FastifyReply;
};
type RouteDef = {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  summary: string;
  tags: string[];
  roles?: Role[];
  /** Per-route abuse limit; falls back to the global limiter. */
  rateLimit?: { max: number; timeWindow: string };
  /** Optional per-route body size override (e.g. evidence upload). */
  bodyLimit?: number;
  public?: boolean;
  body?: z.ZodType;
  query?: z.ZodType;
  params?: z.ZodType;
  handler: (ctx: Ctx) => Promise<unknown> | unknown;
};

function idempotencyKey(ctx: Ctx) {
  const header = ctx.request.headers["idempotency-key"];
  const key = (typeof header === "string" ? header : undefined) ?? ctx.body?.key;
  if (!key || typeof key !== "string") throw new AppError("VALIDATION_ERROR", "IDEMPOTENCY_KEY_REQUIRED");
  return key;
}

/**
 * Parses optimistic-concurrency version expectations from either the HTTP `If-Match` header
 * (accepts `*`, `"3"`, or `3`; rejects weak ETags per RFC 9110 strong comparison) or the JSON
 * body (`expectedVersion` / `expected_version`). Rejects malformed headers and disagreements
 * between header and body.
 */
function parseExpectedVersion(
  req: FastifyRequest,
  body?: { expectedVersion?: number; expected_version?: number },
): number | undefined {
  let headerVersion: number | undefined;
  const rawIfMatch = req.headers["if-match"];
  if (rawIfMatch !== undefined) {
    if (typeof rawIfMatch !== "string") {
      throw new AppError("VALIDATION_ERROR", "INVALID_IF_MATCH");
    }
    const trimmed = rawIfMatch.trim();
    if (trimmed !== "*") {
      const match = /^(?:"([1-9]\d*)"|([1-9]\d*))$/.exec(trimmed);
      if (!match) {
        throw new AppError("VALIDATION_ERROR", "INVALID_IF_MATCH");
      }
      const parsed = Number(match[1] ?? match[2]);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new AppError("VALIDATION_ERROR", "INVALID_IF_MATCH");
      }
      headerVersion = parsed;
    }
  }

  if (
    body?.expectedVersion !== undefined
    && body?.expected_version !== undefined
    && body.expectedVersion !== body.expected_version
  ) {
    throw new AppError("VALIDATION_ERROR", "CONFLICTING_EXPECTED_VERSION");
  }
  const bodyVersion = body?.expectedVersion ?? body?.expected_version;

  if (headerVersion !== undefined && bodyVersion !== undefined && headerVersion !== bodyVersion) {
    throw new AppError("VALIDATION_ERROR", "CONFLICTING_EXPECTED_VERSION");
  }
  return headerVersion ?? bodyVersion;
}

export function buildApp(db: Db) {
  // Behind the project's own Caddy/Traefik the socket address is the proxy, so a limiter that
  // keys on the socket address counts every internet client as one and the per-client budgets
  // become a single shared bucket. The number of trusted hops is an operator decision, because a
  // trusted hop that does not exist is a header any client can forge: the default trusts nothing
  // and the deployments that really run behind the proxy say so (infra/docker-compose*.yml).
  const trustedProxyHops = Number(process.env.TRUSTED_PROXY_HOPS ?? 0);
  const trustProxy = Number.isFinite(trustedProxyHops) && trustedProxyHops > 0
    ? (_address: string, hop: number) => hop < trustedProxyHops
    : false;
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? "warn" },
    trustProxy,
    bodyLimit: 1_048_576,
  });
  const openapiPaths: Record<string, Record<string, unknown>> = {};
  // Extra origins the API may be embedded behind; the serving host itself is always trusted.
  const allowedOrigins = new Set(process.env.WEB_ORIGIN ? [process.env.WEB_ORIGIN] : []);

  /**
   * Cookie-authenticated state-changing requests get an origin check on top of sameSite=lax:
   * browsers always send Origin on cross-site requests, so a mismatch proves the request was not
   * initiated by this site even if a legacy browser ignores SameSite. An absent Origin (curl,
   * integration tests) carries no ambient-cookie risk and stays allowed. Signature-authenticated
   * webhooks are exempt: payment providers are not browsers.
   *
   * The check covers every unsafe method — POST, PUT, PATCH and DELETE. It used to apply to POST
   * only, which left the cookie-authenticated DELETE routes (addresses, review likes, admin role
   * removals) open to a cross-site request.
   */
  const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

  function assertTrustedOrigin(request: FastifyRequest) {
    if (SAFE_METHODS.has(request.method)) return;
    const origin = request.headers.origin;
    if (typeof origin !== "string" || !origin) return;
    let authority: string;
    try {
      authority = new URL(origin).host;
    } catch {
      throw new AppError("FORBIDDEN", "ORIGIN_INVALID");
    }
    const host = request.headers.host ?? "";
    if (authority !== host && !allowedOrigins.has(origin)) {
      throw new AppError("FORBIDDEN", "ORIGIN_MISMATCH", { origin });
    }
  }

  async function originHook(request: FastifyRequest) {
    assertTrustedOrigin(request);
  }

  app.register(cookie);
  // External, maintained abuse control (MIT): baseline per-IP limit, stricter overrides below.
  app.register(rateLimit, { global: true, max: 600, timeWindow: "1 minute" });
  app.register(cors, {
    origin: process.env.WEB_ORIGIN ?? false,
    credentials: true,
    exposedHeaders: ["X-Total-Unread", "X-Next-Cursor", "X-Has-More", "X-Total-Count"],
  });
  const webDir = resolve(process.cwd(), "dist/web");
  if (existsSync(webDir)) {
    app.register(fastifyStatic, { root: webDir, prefix: "/" });
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith("/api/")) {
        reply.status(404).send({ error: { code: "NOT_FOUND", message: "NOT_FOUND", request_id: request.id } });
        return;
      }
      reply.sendFile("index.html");
    });
  }

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof AppError) {
      reply.status(error.status).send({
        error: { code: error.code, message: error.message, request_id: _request.id, details: error.details },
      });
      return;
    }
    if (error instanceof z.ZodError) {
      reply.status(400).send({
        error: { code: "VALIDATION_ERROR", message: "VALIDATION_ERROR", request_id: _request.id, details: { issues: error.issues } },
      });
      return;
    }
    // Abuse control and body parsing failures carry their own status; the envelope stays the same.
    const status = (error as { statusCode?: unknown }).statusCode;
    if (status === 429) {
      reply.status(429).send({
        error: { code: "RATE_LIMITED", message: "RATE_LIMITED", request_id: _request.id },
      });
      return;
    }
    if (status === 400) {
      reply.status(400).send({
        error: { code: "VALIDATION_ERROR", message: "VALIDATION_ERROR", request_id: _request.id },
      });
      return;
    }
    // A unique violation is a conflict with a row that already exists, not an unavailable
    // dependency: the client can correct it. Reporting it as a 500 hides the cause.
    if (isUniqueViolation(error)) {
      // The conflict itself is the interesting part: without the constraint name the log says
      // only "CONFLICT", which is not enough to find the row that collides.
      app.log.warn({ err: error, constraint: (error as { constraint?: string }).constraint }, "unique violation");
      reply.status(409).send({
        error: { code: "CONFLICT", message: "CONFLICT", request_id: _request.id },
      });
      return;
    }
    // Any other client error keeps its own status. A body that is too large or a media type we
    // do not accept is a mistake on the caller's side, not an outage of ours.
    if (typeof status === "number" && status >= 400 && status < 500) {
      app.log.info(error);
      reply.status(status).send({
        error: {
          code: status === 413 ? "PAYLOAD_TOO_LARGE" : status === 415 ? "UNSUPPORTED_MEDIA_TYPE" : "REQUEST_REJECTED",
          message: "REQUEST_REJECTED", request_id: _request.id,
        },
      });
      return;
    }
    app.log.error(error);
    reply.status(500).send({
      error: { code: "DEPENDENCY_UNAVAILABLE", message: "INTERNAL_ERROR", request_id: _request.id },
    });
  });

  async function authHook(request: FastifyRequest) {
    assertTrustedOrigin(request);
    const token = (request.cookies as Record<string, string | undefined>)[SESSION_COOKIE];
    const principal = await principalFromToken(db, token, request.id);
    const actualScope = `${principal.organizationId}:${principal.userId}`;

    // Enforce expected actor/session headers BEFORE any route handler, idempotency insert,
    // DB mutation, audit event, or outbox write (LND-REL-01 / N00-C01..C02).
    const rawActorScope = request.headers["x-actor-scope"];
    if (rawActorScope !== undefined) {
      const expectedScope = typeof rawActorScope === "string" ? rawActorScope.trim() : "";
      if (!expectedScope || expectedScope !== actualScope) {
        throw new AppError("SESSION_ACTOR_MISMATCH", "SESSION_ACTOR_MISMATCH");
      }
    }

    const rawSessionId = request.headers["x-session-id"];
    if (rawSessionId !== undefined) {
      const expectedSessionId = typeof rawSessionId === "string" ? rawSessionId.trim() : "";
      if (!expectedSessionId || !principal.sessionId || expectedSessionId !== principal.sessionId) {
        throw new AppError("SESSION_ACTOR_MISMATCH", "SESSION_ACTOR_MISMATCH");
      }
    }

    const rawExpectedActor = request.headers["x-expected-actor"];
    if (rawExpectedActor !== undefined) {
      const expectedActor = typeof rawExpectedActor === "string" ? rawExpectedActor.trim() : "";
      if (!expectedActor || expectedActor !== actualScope) {
        // Preserve Wave 11 error message contract ("ACTOR_SESSION_MISMATCH") with 409 status.
        throw new AppError("SESSION_ACTOR_MISMATCH", "ACTOR_SESSION_MISMATCH");
      }
    }

    (request as FastifyRequest & { principal?: Principal }).principal = principal;
  }

  function add(def: RouteDef) {
    // The route is mounted during the boot sequence: the abuse control plugin decorates the
    // instance while it boots, so its per route hooks only reach routes that exist by then.
    app.after(() => {
      app.route({
        method: def.method,
        url: `/api/v1${def.path}`,
        bodyLimit: def.bodyLimit,
        config: def.rateLimit ? { rateLimit: def.rateLimit } : undefined,
        preHandler: def.public
          ? (def.method === "POST" && def.path !== "/webhooks/payments/:provider" ? originHook : undefined)
          : authHook,
        handler: async (request, reply) => {
          const principal = (request as FastifyRequest & { principal?: Principal }).principal;
          if (def.roles) assertRole(principal!, ...def.roles);
          const ctx: Ctx = {
            principal: principal!,
            body: def.body ? def.body.parse(request.body ?? {}) : request.body,
            params: (def.params ? def.params.parse(request.params) : request.params) as Record<string, string>,
            query: (def.query ? def.query.parse(request.query) : request.query) as Record<string, unknown>,
            request,
            reply,
          };
          return def.handler(ctx);
        },
      });
    });

    const jsonSchema = (schema?: z.ZodType) => {
      if (!schema) return undefined;
      try { return z.toJSONSchema(schema as z.ZodType); } catch { return undefined; }
    };
    const operation: Record<string, unknown> = {
      summary: def.summary,
      tags: def.tags,
      responses: {
        200: { description: "OK" },
        400: { description: "VALIDATION_ERROR" },
        401: { description: "UNAUTHORIZED" },
        403: { description: "FORBIDDEN" },
        404: { description: "NOT_FOUND" },
        409: { description: "CONFLICT" },
        429: { description: "RATE_LIMITED" },
        500: { description: "INTERNAL_ERROR" },
      },
    };
    const bodySchema = jsonSchema(def.body);
    if (bodySchema) operation.requestBody = { required: true, content: { "application/json": { schema: bodySchema } } };
    const parameters: Array<Record<string, unknown>> = [];
    for (const [source, schema] of [["path", def.params], ["query", def.query]] as const) {
      const converted = jsonSchema(schema);
      if (converted && "properties" in converted) {
        const jsonSchemaObject = converted as { properties: Record<string, unknown>; required?: string[] };
        // The `required` flag has to come from the schema itself. Marking every parameter
        // required made generated clients force callers to send optional query parameters.
        const requiredNames = new Set(jsonSchemaObject.required ?? []);
        for (const [name, property] of Object.entries(jsonSchemaObject.properties)) {
          parameters.push({
            name, in: source,
            required: source === "path" ? true : requiredNames.has(name),
            schema: property,
          });
        }
      }
    }
    if (parameters.length) operation.parameters = parameters;
    if (!def.public) {
      operation.security = [{ sessionCookie: [] }];
    }
    openapiPaths[def.path] ??= {};
    openapiPaths[def.path][def.method.toLowerCase()] = operation;
  }

  const idSchema = z.object({ id: z.uuid() });
  const keyed = z.object({ key: z.string().min(1) });
  const roleSchema = z.enum([
    "customer", "courier", "driver", "hub_worker", "laundry_operator", "laundry_supervisor",
    "partner_finance", "dispatcher", "customer_support", "claims_investigator", "claims_approver",
    "platform_finance", "platform_admin", "security_auditor", "system_worker",
  ]);

  add({
    method: "GET", path: "/health", summary: "Liveness", tags: ["System"], public: true,
    handler: () => ({ status: "ok", service: "laundry", buildId: getBuildIdentity("api").buildId, time: new Date().toISOString() }),
  });
  add({
    // The landing page used to guess whether a preview access key was needed from the mere
    // presence of demo data, so the key field never appeared and the backend accepted any key.
    // The server states the truth instead: the field shows up exactly when a key is enforced.
    method: "GET", path: "/preview/config", summary: "Whether the isolated preview is enabled and whether it needs an access key", tags: ["System"], public: true,
    handler: ctx => {
      const cookies = ctx.request.cookies as Record<string, string | undefined> | undefined;
      return {
        previewEnabled: isPreviewProfileEnabled(),
        requiresPreviewKey: previewKeyRequired(),
        previewUnlocked: previewKeyRequired() ? verifyPreviewGrant(cookies?.[PREVIEW_GRANT_COOKIE]) : true,
        otpEnabled: fakeOtpEnabled(),
      };
    },
  });
  add({
    method: "GET", path: "/health/ready", summary: "Readiness", tags: ["System"], public: true,
    handler: async ctx => {
      try {
        await db.execute(sql`SELECT 1`);
        const evidenceStorageWritable = await probeEvidenceStorageWritable();
        if (!evidenceStorageWritable) {
          ctx.reply.status(503);
          return {
            status: "error",
            service: "laundry",
            buildId: getBuildIdentity("api").buildId,
            evidenceStorageWritable: false,
          };
        }
        return {
          status: "ok",
          service: "laundry",
          buildId: getBuildIdentity("api").buildId,
          evidenceStorageWritable: true,
        };
      } catch {
        // The orchestrator reads the status code: answering 200 while the database is down would
        // keep the instance in rotation even though every request fails. The driver error is
        // logged, never returned — it carries schema and table internals.
        ctx.reply.status(503);
        return { status: "error", service: "laundry" };
      }
    },
  });
  add({
    method: "GET", path: "/ops/build-identity", summary: "Non-secret runtime build & migration identity", tags: ["Ops"],
    roles: [...ROLE_GROUPS.admin, "security_auditor"],
    handler: async () => ({
      ...getBuildIdentity("api"),
      appliedMigrationsCount: await queryAppliedMigrationsCount(db),
      providerModes: {
        payment: process.env.PAYMENT_PROVIDER?.trim() || "fake",
        fiscal: process.env.FISCAL_PROVIDER?.trim() || "stub",
        otp: process.env.OTP_PROVIDER?.trim() || "fake",
      },
    }),
  });
  add({
    method: "GET", path: "/openapi.json", summary: "OpenAPI contract", tags: ["System"], public: true,
    handler: () => ({
      openapi: "3.1.0",
      info: { title: "Laundry API", version: "1.0.0", description: "Договор API; суммы в копейках, время UTC." },
      servers: [{ url: "/api/v1" }],
      paths: openapiPaths,
      components: {
        securitySchemes: { sessionCookie: { type: "apiKey", in: "cookie", name: SESSION_COOKIE } },
      },
    }),
  });
  add({
    method: "POST", path: "/auth/demo-login", summary: "Local demo login (disabled in production)", tags: ["Auth"], public: true,
    rateLimit: { max: 20, timeWindow: "1 minute" },
    body: z.object({
      organizationId: z.uuid(), phone: z.string().min(6), displayName: z.string().optional(),
      roles: z.array(z.enum([
        "customer", "courier", "driver", "hub_worker", "laundry_operator", "laundry_supervisor",
        "partner_finance", "dispatcher", "customer_support", "claims_investigator", "claims_approver",
        "platform_finance", "platform_admin", "security_auditor", "system_worker",
      ])).min(1),
      partnerId: z.uuid().nullable().optional(),
      previewKey: z.string().optional(),
    }),
    handler: async ctx => {
      // The isolated preview profile signs a visitor in as one of the seeded demo personas;
      // everywhere else the ordinary demo login applies and refuses to run in production.
      const cookies = ctx.request.cookies as Record<string, string | undefined> | undefined;
      const headerPreviewKey = typeof ctx.request.headers["x-preview-access-key"] === "string"
        ? ctx.request.headers["x-preview-access-key"]
        : undefined;
      const previewKey = ctx.body.previewKey ?? headerPreviewKey;
      const previewGrantCookie = cookies?.[PREVIEW_GRANT_COOKIE];
      const result = isPreviewProfileEnabled()
        ? await previewDemoLogin(db, {
          ...ctx.body,
          previewKey,
          previewGrantCookie,
        })
        : await demoLogin(db, {
          ...ctx.body,
          previewKey,
          previewGrantCookie,
        });
      ctx.reply.setCookie(SESSION_COOKIE, result.token, {
        httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/",
        maxAge: 12 * 60 * 60,
      });
      return result;
    },
  });
  add({
    method: "POST", path: "/auth/logout", summary: "Revoke session", tags: ["Auth"],
    handler: async ctx => {
      const token = (ctx.request.cookies as Record<string, string | undefined>)[SESSION_COOKIE];
      const result = await logout(db, token);
      ctx.reply.clearCookie(SESSION_COOKIE, {
        httpOnly: true,
        sameSite: "lax",
        secure: process.env.NODE_ENV === "production",
        path: "/",
      });
      return result;
    },
  });
  add({
    method: "POST", path: "/auth/otp/request", summary: "Request a phone OTP (fake provider, absent in production)", tags: ["Auth"],
    public: true,
    // Per IP budget for the OTP surface; the per phone budget lives in the service.
    rateLimit: { max: Number(process.env.OTP_IP_RATE_LIMIT ?? 60), timeWindow: "1 minute" },
    body: z.object({ organizationId: z.uuid(), phone: z.string().min(6).max(24) }),
    handler: ctx => requestOtpChallenge(db, ctx.body),
  });
  add({
    method: "POST", path: "/auth/otp/verify", summary: "Verify a phone OTP and open a session", tags: ["Auth"],
    public: true,
    rateLimit: { max: Number(process.env.OTP_IP_RATE_LIMIT ?? 60), timeWindow: "1 minute" },
    body: z.object({ organizationId: z.uuid(), phone: z.string().min(6).max(24), code: z.string().min(4).max(12) }),
    handler: async ctx => {
      const result = await verifyOtpChallenge(db, ctx.body);
      ctx.reply.setCookie(SESSION_COOKIE, result.token, {
        httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/",
        maxAge: 12 * 60 * 60,
      });
      return {
        sessionId: result.sessionId,
        userId: result.userId,
        organizationId: result.organizationId,
        roles: result.roles,
        provider: result.provider,
      };
    },
  });
  add({
    method: "POST", path: "/auth/preview-unlock", summary: "Unlock the isolated demo preview (absent in production)", tags: ["Auth"],
    public: true,
    rateLimit: { max: 20, timeWindow: "10 minutes" },
    body: z.object({
      key: z.string().min(1).max(200),
      organizationId: z.uuid().optional(),
      phone: z.string().min(6).max(24).optional(),
      role: z.string().min(2).max(40).optional(),
    }),
    handler: async ctx => {
      const result = await unlockPreviewAccess(db, { ...ctx.body, requestId: ctx.request.id });
      if (result.sessionToken) {
        ctx.reply.setCookie(SESSION_COOKIE, result.sessionToken, {
          httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/",
          maxAge: 12 * 60 * 60,
        });
      }
      if (result.unlocked && previewKeyRequired()) {
        const isHttps = process.env.NODE_ENV === "production" || ctx.request.protocol === "https";
        ctx.reply.setCookie(PREVIEW_GRANT_COOKIE, signPreviewGrant(), {
          httpOnly: true,
          sameSite: "lax",
          secure: isHttps,
          path: "/",
          maxAge: 8 * 3600,
        });
      }
      return {
        unlocked: result.unlocked,
        previewEnabled: result.previewEnabled,
        organizationId: result.organizationId,
        previewRoles: result.previewRoles,
        ...(result.sessionId ? { sessionId: result.sessionId } : {}),
      };
    },
  });
  add({
    method: "GET", path: "/me", summary: "Current principal", tags: ["Auth"],
    handler: async ctx => {
      const profile = await getUserIdentityProfile(db, ctx.principal.userId);
      return {
        ...ctx.principal,
        displayName: profile.displayName,
        phone: profile.phone,
      };
    },
  });
  add({
    method: "GET", path: "/me/privacy-export", summary: "Export signed-in user's non-internal personal data", tags: ["Auth", "Customer"],
    handler: ctx => exportMyPrivacyData(db, ctx.principal),
  });
  add({
    method: "GET", path: "/auth/sessions", summary: "My active sessions", tags: ["Auth"],
    handler: ctx => listMySessions(db, ctx.principal),
  });
  add({
    method: "POST", path: "/auth/sessions/:id/revoke", summary: "Revoke one of my own sessions", tags: ["Auth"],
    params: idSchema,
    body: z.object({ key: z.string().min(1).optional() }),
    handler: ctx => revokeOwnSession(db, ctx.principal, {
      sessionId: ctx.params.id, key: ctx.body.key ?? idempotencyKey(ctx),
    }),
  });
  add({
    method: "GET", path: "/track/:publicNumber", summary: "No-login tracking (public number + exact phone + tenant id)", tags: ["System"], public: true,
    rateLimit: { max: 30, timeWindow: "1 minute" },
    params: z.object({ publicNumber: z.string().min(3).max(40) }),
    query: z.object({ organizationId: z.uuid(), phone: z.string().min(6).max(24) }),
    handler: ctx => trackOrder(db, ctx.query.organizationId as string, {
      publicNumber: ctx.params.publicNumber, phone: ctx.query.phone as string,
    }),
  });
  add({
    method: "POST", path: "/dev/seed", summary: "Create demo data (never in production)", tags: ["System"], public: true,
    handler: () => {
      // The isolated preview profile may seed its own demo tenant in production; it creates
      // synthetic rows only and never touches a real tenant.
      if (isPreviewProfileEnabled()) return seedDemo(db, { previewAuthorized: true });
      if (process.env.NODE_ENV === "production" || process.env.ALLOW_DEMO_SEED === "false") throw new AppError("NOT_FOUND");
      return seedDemo(db);
    },
  });

  add({
    method: "GET", path: "/catalog", summary: "Published services", tags: ["Customer"],
    handler: ctx => listServices(db, ctx.principal),
  });
  add({
    method: "GET", path: "/addresses", summary: "My address book", tags: ["Customer"],
    handler: ctx => listAddresses(db, ctx.principal),
  });
  add({
    method: "POST", path: "/addresses", summary: "Add an address inside a known building", tags: ["Customer"],
    body: z.object({
      buildingId: z.uuid(), entranceId: z.uuid().optional(),
      apartment: z.string().max(40).optional(), notes: z.string().max(200).optional(),
      key: z.string().min(1).optional(),
    }),
    handler: ctx => addAddress(db, ctx.principal, {
      buildingId: ctx.body.buildingId, entranceId: ctx.body.entranceId,
      apartment: ctx.body.apartment, notes: ctx.body.notes, key: ctx.body.key ?? idempotencyKey(ctx),
    }),
  });
  add({
    method: "DELETE", path: "/addresses/:id", summary: "Remove one of my addresses", tags: ["Customer"],
    params: idSchema,
    handler: ctx => removeAddressRoute(db, ctx.principal, ctx.params.id),
  });
  add({
    method: "GET", path: "/notifications", summary: "My notification feed", tags: ["Customer"],
    query: z.object({
      limit: z.coerce.number().int().min(1).max(200).optional(),
      offset: z.coerce.number().int().min(0).max(100_000).optional(),
      cursor: z.string().min(1).max(256).optional(),
    }),
    handler: async ctx => {
      const [page, totalUnread] = await Promise.all([
        listNotificationsPage(db, ctx.principal, {
          limit: ctx.query.limit as number | undefined,
          offset: ctx.query.offset as number | undefined,
          cursor: ctx.query.cursor as string | undefined,
        }),
        countUnreadNotifications(db, ctx.principal),
      ]);
      ctx.reply.header("X-Total-Unread", String(totalUnread));
      ctx.reply.header("X-Has-More", String(page.hasMore));
      if (page.nextCursor) {
        ctx.reply.header("X-Next-Cursor", page.nextCursor);
      }
      return page.items;
    },
  });
  add({
    method: "POST", path: "/notifications/read", summary: "Mark notifications read", tags: ["Customer"],
    body: z.object({
      ids: z.array(z.uuid()).max(100).optional(),
      all: z.boolean().optional(),
    }).refine(
      data => data.all === true || Array.isArray(data.ids),
      { message: "Either all=true or ids array is required" },
    ),
    handler: ctx => markNotificationsRead(db, ctx.principal, {
      ids: ctx.body.ids,
      all: ctx.body.all,
    }),
  });
  add({
    method: "GET", path: "/buildings", summary: "Active buildings and entrances for the tenant", tags: ["Customer"],
    roles: [...ROLE_GROUPS.customer, ...ROLE_GROUPS.dispatcher],
    handler: ctx => listBuildings(db, ctx.principal),
  });
  add({
    method: "GET", path: "/service-areas/resolve", summary: "Resolve building and city", tags: ["Customer"],
    query: z.object({ buildingId: z.uuid() }),
    handler: ctx => resolveAddress(db, ctx.principal, ctx.query.buildingId as string),
  });
  add({
    method: "GET", path: "/windows", summary: "Available shared/off-schedule windows", tags: ["Customer"],
    query: z.object({ buildingId: z.uuid(), kind: z.enum(["pickup", "delivery"]) }),
    handler: ctx => listWindows(db, ctx.principal, {
      buildingId: ctx.query.buildingId as string,
      kind: ctx.query.kind as "pickup" | "delivery",
    }),
  });
  add({
    method: "POST", path: "/slots/holds", summary: "Hold shared-window capacity (internal: the UI books a pickup+delivery pair)", tags: ["Customer"],
    body: z.object({ windowId: z.uuid(), key: z.string().min(1).optional(), ttlMinutes: z.number().int().min(1).max(60).default(10) }),
    handler: ctx => holdSlot(db, {
      principal: ctx.principal,
      windowId: ctx.body.windowId,
      key: idempotencyKey(ctx),
      // The lifetime, not an absolute instant: an instant derived from the wall clock differs on
      // every retry of the same request, so the hold could never be replayed.
      ttlMinutes: ctx.body.ttlMinutes,
    }),
  });
  add({
    method: "POST", path: "/slots/holds/pair", summary: "Atomically hold pickup and delivery windows together", tags: ["Customer"],
    body: z.object({
      pickupWindowId: z.uuid(),
      deliveryWindowId: z.uuid(),
      quoteId: z.uuid().optional(),
      releaseReservationIds: z.array(z.uuid()).max(10).optional(),
      key: z.string().min(1).optional(),
      ttlMinutes: z.number().int().min(1).max(60).default(10),
    }),
    handler: ctx => holdSlotPair(db, {
      principal: ctx.principal,
      pickupWindowId: ctx.body.pickupWindowId,
      deliveryWindowId: ctx.body.deliveryWindowId,
      quoteId: ctx.body.quoteId,
      releaseReservationIds: ctx.body.releaseReservationIds,
      key: idempotencyKey(ctx),
      ttlMinutes: ctx.body.ttlMinutes,
    }),
  });
  add({
    method: "POST", path: "/slots/holds/:id/release", summary: "Release an unattached held slot reservation", tags: ["Customer"],
    params: idSchema,
    body: z.object({ reason: z.string().min(3).max(200).default("Released by customer"), key: z.string().min(1).optional() }),
    handler: ctx => releaseSlot(db, {
      principal: ctx.principal,
      reservationId: ctx.params.id,
      reason: ctx.body.reason,
      key: idempotencyKey(ctx),
      heldOnly: true,
    }),
  });
  add({
    method: "POST", path: "/quotes", summary: "Create immutable quote", tags: ["Customer"],
    body: z.object({
      buildingId: z.uuid(), addressId: z.uuid().optional(), tariffVersionId: z.uuid().optional(),
      pickupWindowId: z.uuid(), deliveryWindowId: z.uuid(),
      offSchedulePickup: z.boolean().optional(), offScheduleDelivery: z.boolean().optional(),
      lines: z.array(z.object({
        serviceId: z.uuid(), tier: z.enum(["economy", "protected"]),
        quantity: z.number().int().positive(), unit: z.enum(["piece", "gram"]),
      })).min(1),
      declaredItems: z.array(z.object({
        subtypeId: z.string().min(1), quantity: z.number().int().min(1).max(MAX_PICKED_QUANTITY),
        // The customer's own statement of what a piece is worth. It is optional — a customer
        // may hand things over without stating a value — but a negative or fractional number
        // is a client mistake: it is rejected here instead of being silently dropped.
        declaredValueKopeks: z.number().int().nonnegative().optional(),
      })).max(MAX_DECLARED_ROWS).optional(),
      releaseReservationIds: z.array(z.uuid()).max(10).optional(),
    }),
    handler: ctx => createQuote(db, ctx.principal, {
      ...ctx.body, key: idempotencyKey(ctx),
    }),
  });
  add({
    method: "POST", path: "/orders", summary: "Accept quote and create order", tags: ["Customer"],
    body: z.object({
      quoteId: z.uuid(), acceptedQuoteHash: z.string().length(64), termsVersion: z.string().min(1), key: z.string().min(1).optional(),
    }),
    handler: ctx => createOrder(db, ctx.principal, { ...ctx.body, key: idempotencyKey(ctx) }),
  });
  add({
    method: "GET", path: "/quotes/:id", summary: "Read an immutable quote", tags: ["Customer"],
    params: idSchema,
    roles: ["customer", ...ROLE_GROUPS.dispatcher, ...ROLE_GROUPS.finance],
    handler: ctx => getQuote(db, ctx.principal, ctx.params.id),
  });
  add({
    method: "POST", path: "/orders/:id/schedule", summary: "Attach capacity reservations", tags: ["Customer"],
    params: idSchema,
    body: z.object({ pickupReservationId: z.uuid().optional(), deliveryReservationId: z.uuid().optional(), key: z.string().optional() }),
    handler: ctx => scheduleOrder(db, ctx.principal, {
      orderId: ctx.params.id, pickupReservationId: ctx.body.pickupReservationId,
      deliveryReservationId: ctx.body.deliveryReservationId, key: idempotencyKey(ctx),
    }),
  });
  add({
    method: "POST", path: "/orders/:id/cancel", summary: "Cancel an order and release its capacity", tags: ["Customer"],
    params: idSchema,
    body: z.object({
      reason: z.string().min(3),
      retainedKopeks: z.number().int().nonnegative().optional(),
      deferRefundSettlement: z.boolean().optional(),
      expectedVersion: z.number().int().positive().optional(),
      expected_version: z.number().int().positive().optional(),
      key: z.string().optional(),
    }),
    handler: ctx => {
      const expectedVersion = parseExpectedVersion(ctx.request, ctx.body);
      return cancelOrder(db, ctx.principal, {
        orderId: ctx.params.id,
        reason: ctx.body.reason,
        retainedKopeks: ctx.body.retainedKopeks,
        deferRefundSettlement: ctx.body.deferRefundSettlement,
        key: idempotencyKey(ctx),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      });
    },
  });
  add({
    method: "POST", path: "/orders/:id/reschedule", summary: "Swap both capacity reservations atomically", tags: ["Customer"],
    params: idSchema,
    body: z.object({
      pickupReservationId: z.uuid(),
      deliveryReservationId: z.uuid(),
      expectedVersion: z.number().int().positive().optional(),
      expected_version: z.number().int().positive().optional(),
      key: z.string().optional(),
    }),
    handler: ctx => {
      const expectedVersion = parseExpectedVersion(ctx.request, ctx.body);
      return rescheduleOrder(db, ctx.principal, {
        orderId: ctx.params.id,
        pickupReservationId: ctx.body.pickupReservationId,
        deliveryReservationId: ctx.body.deliveryReservationId,
        key: idempotencyKey(ctx),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      });
    },
  });
  add({
    method: "GET", path: "/orders/:id", summary: "Order detail (role-scoped projection)", tags: ["Customer"],
    params: idSchema,
    roles: ["customer", "courier", ...ROLE_GROUPS.dispatcher, ...ROLE_GROUPS.support, ...ROLE_GROUPS.finance, ...ROLE_GROUPS.partner],
    handler: ctx => loadOrderView(db, ctx.principal, ctx.params.id),
  });
  add({
    method: "GET", path: "/orders/:id/finance", summary: "Invoice, payments, refunds and fiscal state", tags: ["Customer", "Finance"],
    params: idSchema,
    roles: ["customer", ...ROLE_GROUPS.support, ...ROLE_GROUPS.finance],
    handler: ctx => orderFinance(db, ctx.principal, ctx.params.id),
  });
  add({
    method: "GET", path: "/orders/:id/timeline", summary: "Order domain events", tags: ["Customer"],
    params: idSchema,
    handler: ctx => getOrderTimeline(db, ctx.principal, ctx.params.id),
  });
  add({
    method: "GET", path: "/claims", summary: "Scoped claims list", tags: ["Support"],
    roles: ["customer", ...ROLE_GROUPS.support, ...ROLE_GROUPS.admin],
    query: z.object({
      limit: z.coerce.number().int().min(1).max(100).optional(),
      cursor: z.string().min(1).max(256).optional(),
      query: z.string().max(120).optional(),
      state: z.enum([
        "opened", "triage", "investigating", "decision_pending",
        "resolved", "denied_with_reason", "escalated", "reopened",
      ]).optional(),
    }),
    handler: async ctx => {
      const page = await listClaimsPage(db, ctx.principal, {
        limit: ctx.query.limit as number | undefined,
        cursor: ctx.query.cursor as string | undefined,
        query: ctx.query.query as string | undefined,
        state: ctx.query.state as string | undefined,
      });
      ctx.reply.header("X-Total-Count", String(page.totalCount));
      ctx.reply.header("X-Has-More", String(page.hasMore));
      if (page.nextCursor) ctx.reply.header("X-Next-Cursor", page.nextCursor);
      return page.items;
    },
  });
  add({
    method: "POST", path: "/orders/:id/claims", summary: "Open a claim", tags: ["Customer", "Support"],    params: idSchema,
    body: z.object({
      claimType: z.string().min(2), description: z.string().min(5),
      garmentIds: z.array(z.uuid()).optional(), evidenceIds: z.array(z.uuid()).optional(), key: z.string().optional(),
    }),
    handler: ctx => openClaim(db, ctx.principal, {
      orderId: ctx.params.id, ...ctx.body, key: idempotencyKey(ctx),
    }),
  });

  add({
    method: "POST", path: "/support/threads", summary: "Open a support thread", tags: ["Support", "Customer"],
    body: z.object({
      orderId: z.uuid().optional(), subject: z.string().min(3), body: z.string().min(3), key: z.string().optional(),
    }),
    handler: ctx => openThread(db, ctx.principal, {
      orderId: ctx.body.orderId, subject: ctx.body.subject, body: ctx.body.body, key: idempotencyKey(ctx),
    }),
  });
  add({
    method: "GET", path: "/support/threads", summary: "Scoped support threads", tags: ["Support"],
    query: z.object({
      limit: z.coerce.number().int().min(1).max(100).optional(),
      cursor: z.string().min(1).max(256).optional(),
      query: z.string().max(120).optional(),
      state: z.enum(["open", "closed"]).optional(),
    }),
    handler: async ctx => {
      const page = await listThreadsPage(db, ctx.principal, {
        limit: ctx.query.limit as number | undefined,
        cursor: ctx.query.cursor as string | undefined,
        query: ctx.query.query as string | undefined,
        state: ctx.query.state as string | undefined,
      });
      ctx.reply.header("X-Total-Count", String(page.totalCount));
      ctx.reply.header("X-Has-More", String(page.hasMore));
      if (page.nextCursor) ctx.reply.header("X-Next-Cursor", page.nextCursor);
      return page.items;
    },
  });
  add({
    method: "GET", path: "/support/threads/:id", summary: "Thread with messages", tags: ["Support"],
    params: idSchema,
    query: z.object({
      limit: z.coerce.number().int().min(1).max(500).optional(),
      beforeCursor: z.string().min(1).max(256).optional(),
    }),
    handler: ctx => getThread(db, ctx.principal, ctx.params.id, {
      limit: ctx.query.limit as number | undefined,
      beforeCursor: ctx.query.beforeCursor as string | undefined,
    }),
  });
  add({
    method: "POST", path: "/support/threads/:id/messages", summary: "Reply in a thread", tags: ["Support", "Customer"],
    params: idSchema,
    body: z.object({ body: z.string().min(1), key: z.string().optional() }),
    handler: ctx => postMessage(db, ctx.principal, {
      threadId: ctx.params.id, body: ctx.body.body, key: idempotencyKey(ctx),
    }),
  });
  add({
    method: "POST", path: "/support/threads/:id/close", summary: "Close a support thread", tags: ["Support"],
    params: idSchema,
    body: z.object({ reason: z.string().min(3), key: z.string().optional() }),
    handler: ctx => closeThread(db, ctx.principal, {
      threadId: ctx.params.id, reason: ctx.body.reason, key: idempotencyKey(ctx),
    }),
  });
  add({
    method: "POST", path: "/support/threads/:id/reopen", summary: "Reopen a closed support thread", tags: ["Support"],
    params: idSchema,
    body: z.object({ key: z.string().optional() }),
    handler: ctx => reopenThread(db, ctx.principal, {
      threadId: ctx.params.id, key: ctx.body.key ?? idempotencyKey(ctx),
    }),
  });
  add({
    method: "GET", path: "/support/threads/:id/draft", summary: "Read my own draft reply for a support thread", tags: ["Support"],
    params: idSchema,
    handler: ctx => getThreadDraft(db, ctx.principal, { threadId: ctx.params.id }),
  });
  add({
    method: "PUT", path: "/support/threads/:id/draft", summary: "Save my own draft reply for a support thread", tags: ["Support"],
    params: idSchema,
    body: z.object({
      body: z.string().max(20_000),
      expectedVersion: z.string().min(1).max(128).nullable().optional(),
      key: z.string().min(1).optional(),
    }),
    handler: ctx => putThreadDraft(db, ctx.principal, {
      threadId: ctx.params.id,
      body: ctx.body.body,
      expectedVersion: ctx.body.expectedVersion,
      key: ctx.body.key ?? idempotencyKey(ctx),
    }),
  });
  add({
    method: "DELETE", path: "/support/threads/:id/draft", summary: "Delete my own draft reply for a support thread", tags: ["Support"],
    params: idSchema,
    query: z.object({
      expectedVersion: z.string().min(1).max(128).optional(),
      forceDiscard: z.enum(["true", "false"]).optional(),
    }),
    handler: ctx => deleteThreadDraft(db, ctx.principal, {
      threadId: ctx.params.id,
      key: idempotencyKey(ctx),
      expectedVersion: ctx.query.expectedVersion as string | undefined,
      forceDiscard: ctx.query.forceDiscard === "true",
    }),
  });

  add({
    method: "POST", path: "/reviews", summary: "Review a completed order", tags: ["Customer"],
    body: z.object({ orderId: z.uuid(), rating: z.number().int().min(1).max(5), body: z.string().max(2_000).default(""), key: z.string().optional() }),
    handler: ctx => createReview(db, ctx.principal, {
      orderId: ctx.body.orderId, rating: ctx.body.rating, body: ctx.body.body, key: idempotencyKey(ctx),
    }),
  });
  add({
    method: "GET", path: "/reviews", summary: "Published reviews with likes", tags: ["Customer"],
    query: z.object({ limit: z.coerce.number().int().min(1).max(100).optional() }),
    handler: ctx => listReviews(db, ctx.principal, { limit: ctx.query.limit as number | undefined }),
  });
  add({
    method: "POST", path: "/reviews/:id/like", summary: "Like a review", tags: ["Customer"],
    params: idSchema, body: keyed.partial(),
    handler: ctx => likeReview(db, ctx.principal, { reviewId: ctx.params.id, key: idempotencyKey(ctx) }),
  });
  add({
    method: "DELETE", path: "/reviews/:id/like", summary: "Remove a like", tags: ["Customer"],
    params: idSchema,
    handler: ctx => unlikeReview(db, ctx.principal, { reviewId: ctx.params.id }),
  });
  add({
    method: "POST", path: "/reviews/:id/hide", summary: "Hide a review with an audit reason", tags: ["Support"],
    params: idSchema,
    body: z.object({ reason: z.string().min(5), key: z.string().optional() }),
    handler: ctx => hideReview(db, ctx.principal, {
      reviewId: ctx.params.id, reason: ctx.body.reason, key: idempotencyKey(ctx),
    }),
  });

  add({
    method: "GET", path: "/courier/routes/current", summary: "Assigned stops for the courier", tags: ["Courier"],
    handler: ctx => currentCourierStops(db, ctx.principal),
  });
  add({
    method: "POST", path: "/courier/shifts", summary: "Open my shift (reuse the running one)", tags: ["Courier"],
    body: z.object({
      startsAt: z.string().datetime().optional(), endsAt: z.string().datetime().optional(),
      key: z.string().min(1).optional(),
    }),
    handler: ctx => openShift(db, ctx.principal, {
      startsAt: ctx.body.startsAt, endsAt: ctx.body.endsAt, key: ctx.body.key ?? idempotencyKey(ctx),
    }),
  });
  add({
    method: "GET", path: "/courier/shifts/current", summary: "My running shift", tags: ["Courier"],
    handler: ctx => currentShift(db, ctx.principal),
  });
  add({
    method: "POST", path: "/courier/shifts/:id/complete", summary: "Close my shift with a stop/scan reconciliation", tags: ["Courier"],
    params: idSchema,
    body: z.object({ key: z.string().min(1).optional() }),
    handler: ctx => completeShift(db, ctx.principal, {
      shiftId: ctx.params.id, key: ctx.body.key ?? idempotencyKey(ctx),
    }),
  });
  add({
    method: "GET", path: "/courier/shifts/:id/reconciliation", summary: "Close snapshot and late-scan reconciliation adjustments for a shift", tags: ["Courier"],
    params: idSchema,
    handler: ctx => getShiftReconciliation(db, ctx.principal, ctx.params.id),
  });
  add({
    method: "GET", path: "/courier/devices", summary: "List scanning devices bound to the courier", tags: ["Courier"],
    roles: ["courier", "dispatcher", "platform_admin"],
    handler: ctx => listCourierDevices(db, ctx.principal),
  });
  add({
    method: "GET", path: "/courier/devices/:id", summary: "Read-only check whether a scanning device is already bound to the courier", tags: ["Courier"],
    params: idSchema,
    handler: ctx => checkCourierDeviceOwnership(db, ctx.principal, ctx.params.id),
  });
  add({
    method: "POST", path: "/courier/devices", summary: "Bind a scanning device to the courier", tags: ["Courier"],
    body: z.object({ deviceId: z.uuid(), label: z.string().min(1).max(120).optional() }),
    handler: ctx => registerCourierDevice(db, ctx.principal, {
      deviceId: ctx.body.deviceId, label: ctx.body.label,
    }),
  });
  add({
    method: "POST", path: "/courier/scan-events/sync", summary: "Offline scan sync", tags: ["Courier"],
    body: z.object({
      events: z.array(z.object({
        clientEventId: z.uuid(), deviceId: z.uuid(), scannedType: z.enum(["order", "container", "seal"]),
        scannedId: z.string().min(1), capturedAt: z.iso.datetime(),
        context: z.record(z.string(), z.unknown()).default({}), payloadHash: z.string().min(1),
      })).max(500),
    }),
    handler: ctx => syncScanEvents(db, ctx.principal, ctx.body.events),
  });
  add({
    method: "POST", path: "/courier/stops/:id/start", summary: "Start a stop (en route)", tags: ["Courier"],
    params: idSchema, body: keyed.partial(),
    handler: ctx => startStop(db, ctx.principal, { stopId: ctx.params.id, key: idempotencyKey(ctx) }),
  });
  add({
    method: "POST", path: "/courier/stops/:id/arrive", summary: "Arrive at stop", tags: ["Courier"],
    params: idSchema, body: keyed.partial(),
    handler: ctx => arriveStop(db, ctx.principal, { stopId: ctx.params.id, key: idempotencyKey(ctx) }),
  });
  add({
    method: "POST", path: "/courier/stops/:id/intake", summary: "Bag/seal intake with dual confirmation", tags: ["Courier"],
    params: idSchema,
    body: z.object({
      mode: z.enum(["economy_bag", "protected_items", "mixed"]),
      bags: z.array(z.object({
        containerCode: z.string().min(2), sealSerial: z.string().min(2),
        weightGrams: z.number().int().nonnegative(),
      })).min(1),
      items: z.array(z.object({
        itemCode: z.string().min(2), category: z.string().min(2), description: z.string().min(1),
        subtypeId: z.string().min(1).optional(),
        declaredValueKopeks: z.number().int().nonnegative().optional(),
        // How the courier settled the value the customer declared for this piece:
        // "confirmed" — the piece matches the declaration, "discrepancy" — the courier
        // recorded a different value. Without it a differing value would look like a
        // silent overwrite of the customer's declaration.
        declaredValueSettlement: z.enum(["confirmed", "discrepancy"]).optional(),
        condition: z.record(z.string(), z.unknown()).optional(),
        evidenceAssetIds: z.array(z.uuid()).optional(),
      })).max(MAX_DECLARED_ROWS).optional(),
      // The customer's hand-over PIN: the service compares it with the order's handoff code.
      // Without this key the schema stripped it and the PIN check never ran.
      handoffCode: z.string().min(1).max(64).optional(),
      customerConfirmation: z.literal(true), courierConfirmation: z.literal(true), key: z.string().optional(),
    }),
    handler: async ctx => {
      const [stop] = await db.select().from(routeStops).where(eq(routeStops.id, ctx.params.id)).limit(1);
      if (!stop || stop.organizationId !== ctx.principal.organizationId) throw new AppError("NOT_FOUND");
      type IntakeItemBody = {
        itemCode: string;
        category: string;
        description: string;
        subtypeId?: string;
        declaredValueKopeks?: number;
        declaredValueSettlement?: "confirmed" | "discrepancy";
        condition?: Record<string, unknown>;
        evidenceAssetIds?: string[];
      };
      // The settlement rides along with the piece in the free-form condition record: the
      // garment keeps the accepted value, and the record says whether the courier confirmed
      // the customer's declaration or recorded a different one.
      const items: IntakeItemBody[] | undefined = ctx.body.items?.map((item: IntakeItemBody) => {
        const { declaredValueSettlement, ...rest } = item;
        if (!declaredValueSettlement) return rest;
        return { ...rest, condition: { ...(rest.condition ?? {}), declaredValueSettlement } };
      });
      return recordIntake(db, ctx.principal, {
        orderId: stop.orderId, ...ctx.body, ...(items ? { items } : {}), key: idempotencyKey(ctx),
      });
    },
  });
  add({
    method: "POST", path: "/courier/deliveries/:id/attempts", summary: "Record delivery attempt", tags: ["Courier"],
    params: idSchema,
    body: z.object({
      outcome: z.enum(["delivered", "partial", "recipient_unavailable", "wrong_recipient", "refused", "damaged"]),
      deliveredGarmentIds: z.array(z.uuid()).optional(),
      recipientProof: z.object({
        pin: z.string().min(1).optional(),
        signature: z.string().min(1).optional(),
        evidenceAssetIds: z.array(z.uuid()).min(1).optional(),
      }).optional(),
      reason: z.string().optional(),
      expectedVersion: z.number().int().positive().optional(),
      expected_version: z.number().int().positive().optional(),
      key: z.string().optional(),
    }),
    handler: ctx => {
      const expectedVersion = parseExpectedVersion(ctx.request, ctx.body);
      return recordDeliveryAttempt(db, ctx.principal, {
        stopId: ctx.params.id,
        outcome: ctx.body.outcome,
        deliveredGarmentIds: ctx.body.deliveredGarmentIds,
        recipientProof: ctx.body.recipientProof,
        reason: ctx.body.reason,
        key: idempotencyKey(ctx),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      });
    },
  });

  add({
    method: "GET", path: "/partner/accruals", summary: "This partner's accruals and invoices", tags: ["Partner"],
    roles: [...ROLE_GROUPS.partner],
    query: z.object({ limit: z.coerce.number().int().min(1).max(100).optional() }),
    handler: ctx => partnerAccruals(db, ctx.principal, { limit: ctx.query.limit as number | undefined }),
  });
  add({
    method: "POST", path: "/partner/receipts", summary: "Partner receipt with discrepancy guard", tags: ["Partner"],
    body: z.object({
      orderId: z.uuid(), manifestId: z.uuid(),
      actual: z.array(z.object({
        containerCode: z.string().min(2), sealSerial: z.string().min(2), actualWeightGrams: z.number().int().nonnegative(),
      })).min(1),
      key: z.string().optional(),
    }),
    handler: ctx => receiveHandoff(db, ctx.principal, { ...ctx.body, key: idempotencyKey(ctx) }),
  });
  add({
    method: "GET", path: "/custody/seals", summary: "List available seals and scoped active-assignment seals", tags: ["Courier", "Partner", "Hub"],
    roles: ["courier", "dispatcher", ...ROLE_GROUPS.partner, "platform_admin", "hub_worker"],
    handler: ctx => listUsableSeals(db, ctx.principal),
  });
  add({
    method: "POST", path: "/custody/seals/broken", summary: "Report a broken seal and open an incident", tags: ["Partner", "Hub"],
    body: z.object({ orderId: z.uuid(), sealSerial: z.string().min(2), reason: z.string().min(3), key: z.string().optional() }),
    handler: ctx => reportSealBroken(db, ctx.principal, { ...ctx.body, key: idempotencyKey(ctx) }),
  });
  add({
    method: "POST", path: "/partner/orders/:id/inspection", summary: "Open inspection", tags: ["Partner"],
    params: idSchema, body: keyed.partial(),
    handler: ctx => startInspection(db, ctx.principal, { orderId: ctx.params.id, key: idempotencyKey(ctx) }),
  });
  add({
    method: "POST", path: "/partner/orders/:id/adjustments", summary: "Propose price/technology change", tags: ["Partner"],
    params: idSchema,
    body: z.object({ deltaKopeks: z.number().int().positive(), reason: z.string().min(5), key: z.string().optional() }),
    handler: ctx => proposeAdjustment(db, ctx.principal, { orderId: ctx.params.id, ...ctx.body, key: idempotencyKey(ctx) }),
  });
  add({
    method: "POST", path: "/partner/orders/:id/return-unprocessed", summary: "Return an order to the customer without processing", tags: ["Partner"],
    params: idSchema,
    roles: [...ROLE_GROUPS.partner, ...ROLE_GROUPS.dispatcher],
    body: z.object({ reason: z.string().min(3).max(500), key: z.string().optional() }),
    handler: ctx => returnUnprocessedOrder(db, ctx.principal, {
      orderId: ctx.params.id, reason: ctx.body.reason, key: idempotencyKey(ctx),
    }),
  });
  add({
    method: "POST", path: "/adjustments/:id/decision", summary: "Customer decision on an adjustment", tags: ["Customer"],
    params: idSchema,
    body: z.object({ accept: z.boolean(), quoteHash: z.string().length(64), key: z.string().optional() }),
    handler: ctx => decideAdjustment(db, ctx.principal, { adjustmentId: ctx.params.id, ...ctx.body, key: idempotencyKey(ctx) }),
  });
  add({
    method: "POST", path: "/partner/batches", summary: "Start processing batch", tags: ["Partner"],
    body: z.object({ orderId: z.uuid(), processType: z.string().min(2), key: z.string().optional() }),
    handler: ctx => startProcessing(db, ctx.principal, { ...ctx.body, key: idempotencyKey(ctx) }),
  });
  add({
    method: "POST", path: "/partner/orders/:id/complete-processing", summary: "Complete processing batch before QC", tags: ["Partner"],
    params: idSchema,
    roles: [...ROLE_GROUPS.partner],
    body: z.object({ batchId: z.string().uuid().optional(), notes: z.string().max(1000).optional(), key: z.string().optional() }).optional(),
    handler: ctx => completeProcessing(db, ctx.principal, {
      orderId: ctx.params.id, batchId: ctx.body?.batchId, notes: ctx.body?.notes, key: idempotencyKey(ctx),
    }),
  });
  add({
    method: "POST", path: "/partner/orders/:id/quality-check", summary: "QC, rewash or pack", tags: ["Partner"],
    params: idSchema,
    body: z.object({
      results: z.array(z.object({ garmentId: z.uuid(), passed: z.boolean(), note: z.string().optional() })),
      bagPassed: z.boolean().optional(),
      note: z.string().max(500).optional(),
      outboundContainerCode: z.string().min(1).max(120).optional(),
      outboundSealCode: z.string().min(1).max(120).optional(),
      key: z.string().optional(),
    }),
    handler: ctx => recordQualityCheck(db, ctx.principal, { orderId: ctx.params.id, ...ctx.body, key: idempotencyKey(ctx) }),
  });

  add({
    method: "GET", path: "/admin/members", summary: "Tenant memberships with roles", tags: ["Admin"],
    roles: ["platform_admin", "security_auditor"],
    query: z.object({
      limit: z.coerce.number().int().min(1).max(200).optional(),
      cursor: z.string().min(1).max(256).optional(),
      query: z.string().max(120).optional(),
      state: z.enum(["active", "suspended", "revoked"]).optional(),
    }),
    handler: async ctx => {
      const page = await listMembersPage(db, ctx.principal, {
        limit: ctx.query.limit as number | undefined,
        cursor: ctx.query.cursor as string | undefined,
        query: ctx.query.query as string | undefined,
        state: ctx.query.state as string | undefined,
      });
      ctx.reply.header("X-Total-Count", String(page.totalCount));
      ctx.reply.header("X-Has-More", String(page.hasMore));
      if (page.nextCursor) ctx.reply.header("X-Next-Cursor", page.nextCursor);
      return page.items;
    },
  });
  add({
    method: "GET", path: "/admin/members/:id/roles", summary: "Roles of one member", tags: ["Admin"],
    params: idSchema,
    roles: ["platform_admin"],
    handler: ctx => memberRoles(db, ctx.principal, ctx.params.id),
  });
  add({
    method: "POST", path: "/admin/members/:id/roles", summary: "Grant a role with an audit trail", tags: ["Admin"],
    params: idSchema,
    roles: ["platform_admin"],
    body: z.object({ role: roleSchema, reason: z.string().min(5), key: z.string().optional() }),
    handler: ctx => grantRole(db, ctx.principal, {
      userId: ctx.params.id, role: ctx.body.role, reason: ctx.body.reason, key: idempotencyKey(ctx),
    }),
  });
  add({
    method: "DELETE", path: "/admin/members/:id/roles/:role", summary: "Revoke a role with an audit trail", tags: ["Admin"],
    params: z.object({ id: z.uuid(), role: roleSchema }),
    roles: ["platform_admin"],
    query: z.object({ reason: z.string().min(5), key: z.string().min(1) }),
    handler: ctx => revokeRole(db, ctx.principal, {
      userId: ctx.params.id, role: ctx.params.role as Role, reason: ctx.query.reason as string, key: ctx.query.key as string,
    }),
  });
  add({
    method: "POST", path: "/admin/members/:id/state", summary: "Suspend or reactivate a member", tags: ["Admin"],
    params: idSchema,
    roles: ["platform_admin"],
    body: z.object({
      state: z.enum(["active", "suspended", "revoked"]),
      reason: z.string().min(5).max(500),
      key: z.string().min(1).optional(),
    }),
    handler: ctx => setMembershipState(db, ctx.principal, {
      userId: ctx.params.id, state: ctx.body.state, reason: ctx.body.reason, key: idempotencyKey(ctx),
    }),
  });
  add({
    method: "POST", path: "/admin/sessions/:id/revoke", summary: "Revoke another member's session", tags: ["Admin"],
    params: idSchema,
    roles: ["platform_admin"],
    body: z.object({ reason: z.string().min(5), key: z.string().optional() }),
    handler: ctx => revokeSession(db, ctx.principal, {
      sessionId: ctx.params.id, reason: ctx.body.reason, key: idempotencyKey(ctx),
    }),
  });
  add({
    method: "GET", path: "/admin/audit-events", summary: "Recent audit events", tags: ["Admin"],
    roles: ["platform_admin", "security_auditor"],
    query: z.object({ limit: z.coerce.number().int().min(1).max(200).optional() }),
    handler: ctx => listAuditEvents(db, ctx.principal, { limit: ctx.query.limit as number | undefined }),
  });
  add({
    method: "GET", path: "/ops/metrics", summary: "Read-only counts for the ops console", tags: ["Admin"],
    handler: ctx => opsMetrics(db, ctx.principal),
  });
  add({
    method: "GET", path: "/ops/transport/stops", summary: "Active transport stops projection without customer PII", tags: ["Ops", "Dispatch"],
    roles: ["driver", "dispatcher", "platform_admin"],
    handler: ctx => listDriverTransportStops(db, ctx.principal),
  });
  add({
    method: "GET", path: "/ops/hub/custody", summary: "Hub custody projection without customer PII", tags: ["Ops", "Hub"],
    roles: ["hub_worker", "dispatcher", "platform_admin"],
    handler: ctx => listHubCustody(db, ctx.principal),
  });
  add({
    method: "POST", path: "/ops/expire-holds", summary: "Release slot holds whose TTL has expired", tags: ["Admin"],
    roles: ["system_worker", "platform_admin"],
    body: z.object({ key: z.string().min(1).optional() }),
    handler: ctx => expireDueHolds(db, ctx.principal),
  });
  add({
    method: "POST", path: "/ops/outbox/drain", summary: "Deliver pending outbox events to the notification feed", tags: ["Admin"],
    roles: ["system_worker", "platform_admin"],
    body: z.object({ key: z.string().min(1).optional() }),
    handler: ctx => drainOutbox(db, ctx.principal),
  });
  add({
    // Two queues in one answer. `items` is the jam queue: every order that is not in a terminal
    // state and has not been touched for longer than the threshold. `escalations` is the queue
    // of the open escalations of the tenant — they stay reachable even when the order moved on
    // or was completed, so an open escalation can always be closed explicitly.
    method: "GET", path: "/ops/stuck-orders", summary: "Orders that stopped moving, with their open escalations", tags: ["Ops", "Dispatcher"],
    roles: [...ROLE_GROUPS.dispatcher, ...ROLE_GROUPS.finance],
    query: z.object({
      minutes: z.coerce.number().int().min(1).max(1440).optional(),
      escalated: z.enum(["true", "false"]).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
      itemsLimit: z.coerce.number().int().min(0).max(100).optional(),
      itemsCursor: z.string().min(1).max(256).optional(),
      escalationsLimit: z.coerce.number().int().min(0).max(100).optional(),
      escalationsCursor: z.string().min(1).max(256).optional(),
    }),
    handler: ctx => listStuckOrders(db, ctx.principal, {
      minutes: ctx.query.minutes as number | undefined,
      onlyEscalated: ctx.query.escalated === "true",
      limit: ctx.query.limit as number | undefined,
      itemsLimit: ctx.query.itemsLimit as number | undefined,
      itemsCursor: ctx.query.itemsCursor as string | undefined,
      escalationsLimit: ctx.query.escalationsLimit as number | undefined,
      escalationsCursor: ctx.query.escalationsCursor as string | undefined,
    }),
  });
  add({
    method: "POST", path: "/orders/:id/escalations", summary: "Escalate a stuck order: name the reason and the owner of the fix", tags: ["Ops", "Dispatcher"],
    params: idSchema,
    roles: [...ROLE_GROUPS.dispatcher],
    body: z.object({
      reason: z.string().min(3), assigneeId: z.uuid().optional(), key: z.string().optional(),
    }),
    handler: ctx => escalateOrder(db, ctx.principal, {
      orderId: ctx.params.id,
      reason: ctx.body.reason,
      assigneeId: ctx.body.assigneeId ?? null,
      key: idempotencyKey(ctx),
    }),
  });
  add({
    method: "POST", path: "/escalations/:id/resolve", summary: "Close an escalation with the resolution text", tags: ["Ops", "Dispatcher"],
    params: idSchema,
    roles: [...ROLE_GROUPS.dispatcher],
    body: z.object({ resolution: z.string().min(3), key: z.string().optional() }),
    handler: ctx => resolveEscalation(db, ctx.principal, {
      escalationId: ctx.params.id,
      resolution: ctx.body.resolution,
      key: idempotencyKey(ctx),
    }),
  });
  add({
    method: "POST", path: "/evidence", summary: "Register photo evidence metadata (hash, object key)", tags: ["Customer"],
    body: z.object({
      ownerType: z.enum(["order", "claim", "custody_event"]), ownerId: z.uuid(),
      objectKey: z.string().min(3).max(300), sha256: z.string().length(64),
      purpose: z.string().min(3).max(60), mimeType: z.string().max(80).optional(),
      sizeBytes: z.number().int().min(0).max(52_428_800).optional(), key: z.string().min(1).optional(),
    }),
    handler: ctx => registerEvidence(db, ctx.principal, {
      ownerType: ctx.body.ownerType, ownerId: ctx.body.ownerId, objectKey: ctx.body.objectKey,
      sha256: ctx.body.sha256, purpose: ctx.body.purpose, mimeType: ctx.body.mimeType,
      sizeBytes: ctx.body.sizeBytes, key: ctx.body.key ?? idempotencyKey(ctx),
    }),
  });
  add({
    method: "GET", path: "/evidence/:ownerType/:ownerId", summary: "Evidence registered for an order or claim", tags: ["Customer"],
    params: z.object({ ownerType: z.enum(["order", "claim", "custody_event"]), ownerId: z.uuid() }),
    handler: ctx => listEvidence(db, ctx.principal, ctx.params.ownerType, ctx.params.ownerId),
  });
  add({
    method: "GET", path: "/evidence/:id", summary: "Read single evidence metadata by id", tags: ["Customer"],
    params: idSchema,
    handler: ctx => readEvidence(db, ctx.principal, ctx.params.id),
  });
  add({
    method: "GET", path: "/evidence/:id/content", summary: "Download verified evidence content bytes", tags: ["Customer"],
    params: idSchema,
    handler: async ctx => {
      const result = await readEvidenceContent(db, ctx.principal, ctx.params.id);
      return ctx.reply
        .type(result.mimeType)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "private, no-store")
        .send(result.bytes);
    },
  });
  add({
    method: "POST", path: "/evidence/:id/upload", summary: "Upload and verify evidence bytes against SHA-256, MIME allowlist and size ceiling", tags: ["Customer", "Support"],
    params: idSchema,
    bodyLimit: 22 * 1024 * 1024,
    body: z.object({
      contentBase64: z.string().min(1),
      mimeType: z.string().max(80).optional(),
      key: z.string().min(1).optional(),
    }),
    handler: ctx => uploadEvidence(db, ctx.principal, {
      evidenceId: ctx.params.id,
      contentBase64: ctx.body.contentBase64,
      mimeType: ctx.body.mimeType,
      key: ctx.body.key ?? idempotencyKey(ctx),
    }),
  });
  add({
    method: "DELETE", path: "/evidence/:id", summary: "Delete evidence asset unless under legal hold", tags: ["Customer", "Support"],
    params: idSchema,
    handler: ctx => deleteEvidence(db, ctx.principal, {
      evidenceId: ctx.params.id,
      key: idempotencyKey(ctx),
    }),
  });
  add({
    method: "POST", path: "/claims/:id/compensations", summary: "Propose a compensation on a decided claim", tags: ["Support"],
    params: idSchema,
    body: z.object({ amountKopeks: z.number().int().min(1), key: z.string().min(1).optional() }),
    handler: ctx => proposeCompensation(db, ctx.principal, {
      claimId: ctx.params.id, amountKopeks: ctx.body.amountKopeks, key: ctx.body.key ?? idempotencyKey(ctx),
    }),
  });
  add({
    method: "POST", path: "/claims/:id/compensation/settle", summary: "Finance settles an approved claim compensation", tags: ["Finance"],
    params: idSchema,
    roles: [...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin],
    body: z.object({ compensationId: z.uuid().optional(), key: z.string().min(1).optional() }),
    handler: ctx => settleClaimCompensation(db, ctx.principal, {
      claimId: ctx.params.id,
      compensationId: ctx.body.compensationId,
      key: ctx.body.key ?? idempotencyKey(ctx),
    }),
  });
  add({
    method: "POST", path: "/compensations/:id/decision", summary: "Finance approves or denies a compensation", tags: ["Finance"],
    params: idSchema,
    body: z.object({ approve: z.boolean(), key: z.string().min(1).optional() }),
    handler: ctx => decideCompensation(db, ctx.principal, {
      compensationId: ctx.params.id, approve: ctx.body.approve, key: ctx.body.key ?? idempotencyKey(ctx),
    }),
  });
  add({
    method: "GET", path: "/support/orders", summary: "Find orders by public number or phone", tags: ["Support"],
    query: z.object({ query: z.string().min(4).max(64) }),
    handler: ctx => searchOrders(db, ctx.principal, ctx.query.query as string),
  });
  add({
    method: "GET", path: "/admin/fraud/signals", summary: "Read-only fraud review queue", tags: ["Admin"],
    roles: ["platform_admin", "security_auditor", "claims_investigator", "platform_finance"],
    query: z.object({ limit: z.coerce.number().int().min(1).max(200).optional() }),
    handler: ctx => fraudSignals(db, ctx.principal, { limit: ctx.query.limit as number | undefined }),
  });

  add({
    method: "POST", path: "/dispatch/orders/:id/partner", summary: "Assign custody to a laundry partner", tags: ["Dispatch"],
    params: idSchema,
    body: z.object({
      partnerId: z.uuid(),
      expectedVersion: z.number().int().positive().optional(),
      expected_version: z.number().int().positive().optional(),
      key: z.string().optional(),
    }),
    handler: ctx => {
      const expectedVersion = parseExpectedVersion(ctx.request, ctx.body);
      return assignOrderToPartner(db, ctx.principal, {
        orderId: ctx.params.id,
        partnerId: ctx.body.partnerId,
        key: idempotencyKey(ctx),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      });
    },
  });
  add({
    method: "POST", path: "/dispatch/pickups/assign", summary: "Assign a pickup stop to an active courier shift", tags: ["Dispatch"],
    body: z.object({
      orderId: z.uuid(),
      shiftId: z.uuid(),
      windowStart: z.iso.datetime().optional(),
      windowEnd: z.iso.datetime().optional(),
      overrideShiftWindowMismatch: z.boolean().optional(),
      overrideReason: z.string().max(500).optional(),
      key: z.string().optional(),
    }),
    handler: ctx => assignPickup(db, ctx.principal, {
      orderId: ctx.body.orderId,
      shiftId: ctx.body.shiftId,
      windowStart: ctx.body.windowStart ? new Date(ctx.body.windowStart) : undefined,
      windowEnd: ctx.body.windowEnd ? new Date(ctx.body.windowEnd) : undefined,
      overrideShiftWindowMismatch: ctx.body.overrideShiftWindowMismatch,
      overrideReason: ctx.body.overrideReason,
      key: idempotencyKey(ctx),
    }),
  });
  add({
    method: "POST", path: "/dispatch/deliveries", summary: "Assign delivery route", tags: ["Dispatch"],
    body: z.object({
      orderId: z.uuid(),
      shiftId: z.uuid(),
      windowStart: z.iso.datetime().optional(),
      windowEnd: z.iso.datetime().optional(),
      overrideShiftWindowMismatch: z.boolean().optional(),
      overrideReason: z.string().max(500).optional(),
      key: z.string().optional(),
    }),
    handler: ctx => assignDelivery(db, ctx.principal, {
      orderId: ctx.body.orderId,
      shiftId: ctx.body.shiftId,
      windowStart: ctx.body.windowStart ? new Date(ctx.body.windowStart) : undefined,
      windowEnd: ctx.body.windowEnd ? new Date(ctx.body.windowEnd) : undefined,
      overrideShiftWindowMismatch: ctx.body.overrideShiftWindowMismatch,
      overrideReason: ctx.body.overrideReason,
      key: idempotencyKey(ctx),
    }),
  });
  add({
    method: "POST", path: "/orders/:id/close", summary: "Close delivered order", tags: ["Finance", "System"],
    params: idSchema, body: keyed.partial(),
    handler: ctx => closeOrder(db, ctx.principal, { orderId: ctx.params.id, key: idempotencyKey(ctx) }),
  });
  add({
    method: "GET", path: "/claims/:id", summary: "Claim detail with items, decisions and holds", tags: ["Support", "Customer"],
    params: idSchema,
    roles: ["customer", ...ROLE_GROUPS.support, ...ROLE_GROUPS.dispatcher],
    handler: ctx => getClaim(db, ctx.principal, ctx.params.id),
  });
  add({
    method: "POST", path: "/claims/:id/decision", summary: "Approve or deny a claim", tags: ["Support"],
    params: idSchema,
    body: z.object({
      outcome: z.enum(["resolved", "denied_with_reason"]),
      rationale: z.string().min(10),
      releaseLegalHold: z.boolean().optional(),
      key: z.string().optional(),
    }),
    handler: ctx => decideClaim(db, ctx.principal, { claimId: ctx.params.id, ...ctx.body, key: idempotencyKey(ctx) }),
  });
  add({
    method: "POST", path: "/claims/:id/reopen", summary: "Reopen a claim with preserved history", tags: ["Support"],
    params: idSchema, body: z.object({ reason: z.string().min(5), key: z.string().optional() }),
    handler: ctx => reopenClaim(db, ctx.principal, { claimId: ctx.params.id, ...ctx.body, key: idempotencyKey(ctx) }),
  });

  add({
    method: "POST", path: "/finance/invoices", summary: "Create customer invoice from quote snapshot", tags: ["Finance"],
    body: z.object({ orderId: z.uuid(), key: z.string().optional() }),
    handler: ctx => createCustomerInvoice(db, ctx.principal, { orderId: ctx.body.orderId, key: idempotencyKey(ctx) }),
  });
  add({
    method: "POST", path: "/finance/payments/capture", summary: "Capture a fake-provider payment", tags: ["Finance"],
    body: z.object({ orderId: z.uuid(), amountKopeks: z.number().int().positive(), providerEventId: z.string().optional(), key: z.string().optional() }),
    handler: ctx => capturePayment(db, ctx.principal, { ...ctx.body, key: idempotencyKey(ctx) }),
  });
  add({
    method: "POST", path: "/finance/refunds", summary: "Refund within captured balance", tags: ["Finance"],
    body: z.object({ paymentIntentId: z.uuid(), amountKopeks: z.number().int().positive(), reason: z.string().min(3), key: z.string().optional() }),
    handler: ctx => refundPayment(db, ctx.principal, { ...ctx.body, key: idempotencyKey(ctx) }),
  });
  add({
    method: "POST", path: "/finance/refunds/process-pending", summary: "Settle pending or errored refund obligations idempotently", tags: ["Finance"],
    roles: [...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin, ...ROLE_GROUPS.worker],
    body: z.object({ orderId: z.uuid().optional(), refundId: z.uuid().optional(), limit: z.number().int().min(1).max(200).optional() }),
    handler: ctx => processPendingRefunds(db, ctx.principal, ctx.body),
  });
  add({
    method: "POST", path: "/webhooks/payments/:provider", summary: "Signature-verified provider webhook inbox", tags: ["Integrations"], public: true,
    rateLimit: { max: 120, timeWindow: "1 minute" },
    body: z.object({ eventId: z.string().min(1), eventType: z.string().min(1), payload: z.record(z.string(), z.unknown()) }),
    params: z.object({ provider: z.string().min(1) }),
    handler: ctx => {
      const signature = ctx.request.headers["x-provider-signature"];
      verifyPaymentWebhookSignature(ctx.params.provider, ctx.body, typeof signature === "string" ? signature : undefined);
      return handlePaymentWebhook(db, {
        provider: ctx.params.provider, providerEventId: ctx.body.eventId,
        eventType: ctx.body.eventType, payload: ctx.body.payload,
      });
    },
  });
  add({
    method: "GET", path: "/finance/payment-drift", summary: "Intent state versus completed refunds", tags: ["Finance"],
    roles: [...ROLE_GROUPS.finance, "security_auditor"],
    handler: ctx => paymentDrift(db, ctx.principal),
  });
  add({
    method: "GET", path: "/finance/chargebacks", summary: "Paginated chargeback queue", tags: ["Finance"],
    roles: [...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin],
    query: z.object({
      limit: z.coerce.number().int().min(1).max(100).optional(),
      cursor: z.string().min(1).optional(),
      q: z.string().max(200).optional(),
      state: z.enum(["all", "disputed", "chargeback_lost"]).optional(),
    }),
    handler: ctx => listChargebacks(db, ctx.principal, {
      limit: ctx.query.limit as number | undefined,
      cursor: ctx.query.cursor as string | undefined,
      q: ctx.query.q as string | undefined,
      state: ctx.query.state as "all" | "disputed" | "chargeback_lost" | undefined,
    }),
  });
  add({
    method: "POST", path: "/finance/chargebacks", summary: "Mark a capture as disputed by the provider", tags: ["Finance"],
    body: z.object({ paymentIntentId: z.uuid(), reason: z.string().min(3), key: z.string().optional() }),
    handler: ctx => markChargeback(db, ctx.principal, {
      paymentIntentId: ctx.body.paymentIntentId, reason: ctx.body.reason, key: idempotencyKey(ctx),
    }),
  });
  add({
    method: "POST", path: "/finance/partner-invoices", summary: "Accrue partner invoice", tags: ["Finance"],
    body: z.object({
      partnerId: z.uuid(), periodStart: z.iso.datetime(), periodEnd: z.iso.datetime(), key: z.string().optional(),
    }),
    handler: ctx => createPartnerInvoice(db, ctx.principal, {
      partnerId: ctx.body.partnerId, periodStart: new Date(ctx.body.periodStart),
      periodEnd: new Date(ctx.body.periodEnd), key: idempotencyKey(ctx),
    }),
  });
  add({
    method: "GET", path: "/dispatch/overview", summary: "Dispatcher overview", tags: ["Dispatch"],
    roles: [...ROLE_GROUPS.dispatcher],
    handler: ctx => dispatchOverview(db, ctx.principal),
  });
  add({
    method: "GET", path: "/partner/workspace", summary: "Partner workspace", tags: ["Partner"],
    roles: [...ROLE_GROUPS.partner],
    handler: ctx => partnerWorkspace(db, ctx.principal),
  });
  add({
    method: "POST", path: "/finance/partner-invoice-lines/:id/disputes", summary: "Dispute an accrual line", tags: ["Finance"],
    params: idSchema, body: z.object({ reason: z.string().min(5), key: z.string().optional() }),
    handler: ctx => disputePartnerLine(db, ctx.principal, {
      lineId: ctx.params.id, reason: ctx.body.reason, key: idempotencyKey(ctx),
    }),
  });
  add({
    method: "POST", path: "/finance/partner-disputes/:id/resolve", summary: "Resolve an open partner invoice line dispute", tags: ["Finance"],
    params: idSchema,
    roles: [...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin],
    body: z.object({
      outcome: z.enum(["upheld", "rejected", "partial"]),
      creditKopeks: z.number().int().positive().optional(),
      reason: z.string().min(3).max(500),
      key: z.string().min(1).optional(),
    }),
    handler: ctx => resolvePartnerDispute(db, ctx.principal, {
      disputeId: ctx.params.id,
      outcome: ctx.body.outcome,
      creditKopeks: ctx.body.creditKopeks,
      reason: ctx.body.reason,
      key: ctx.body.key ?? idempotencyKey(ctx),
    }),
  });
  add({
    method: "GET", path: "/finance/partner-disputes", summary: "Paginated partner invoice-line disputes", tags: ["Finance"],
    roles: [...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin],
    query: z.object({
      state: z.enum(["open", "investigating", "resolved"]).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
      cursor: z.string().min(1).optional(),
    }),
    handler: ctx => listPartnerDisputes(db, ctx.principal, {
      state: ctx.query.state as "open" | "investigating" | "resolved" | undefined,
      limit: ctx.query.limit as number | undefined,
      cursor: ctx.query.cursor as string | undefined,
    }),
  });
  add({
    method: "GET", path: "/partner/disputes", summary: "Disputes opened on my partner's invoice lines", tags: ["Partner"],
    roles: [...ROLE_GROUPS.partner],
    // The partner reads its own disputes with the same contract as the finance list, so the
    // panel can page through them and tell how many there are in total.
    query: z.object({
      state: z.enum(["open", "investigating", "resolved"]).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
      cursor: z.string().min(1).optional(),
    }),
    handler: ctx => listPartnerScopedDisputes(db, ctx.principal, {
      state: ctx.query.state as "open" | "investigating" | "resolved" | undefined,
      limit: ctx.query.limit as number | undefined,
      cursor: ctx.query.cursor as string | undefined,
    }),
  });
  add({
    method: "GET", path: "/partner/payouts", summary: "My partner payouts (active queue or history)", tags: ["Partner"],
    roles: [...ROLE_GROUPS.partner],
    query: z.object({
      bucket: z.enum(["active", "history", "all"]).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
      cursor: z.string().min(1).optional(),
    }),
    handler: ctx => listPartnerScopedPayouts(db, ctx.principal, {
      bucket: ctx.query.bucket as "active" | "history" | "all" | undefined,
      limit: ctx.query.limit as number | undefined,
      cursor: ctx.query.cursor as string | undefined,
    }),
  });
  add({
    method: "GET", path: "/partner/credit-notes", summary: "My partner credit notes (active queue or history)", tags: ["Partner"],
    roles: [...ROLE_GROUPS.partner],
    query: z.object({
      bucket: z.enum(["active", "history", "all"]).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
      cursor: z.string().min(1).optional(),
    }),
    handler: ctx => listPartnerScopedCreditNotes(db, ctx.principal, {
      bucket: ctx.query.bucket as "active" | "history" | "all" | undefined,
      limit: ctx.query.limit as number | undefined,
      cursor: ctx.query.cursor as string | undefined,
    }),
  });
  add({
    method: "GET", path: "/finance/partner-credit-notes", summary: "Paginated partner credit notes (active queue or history)", tags: ["Finance"],
    roles: [...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin],
    query: z.object({
      bucket: z.enum(["active", "history", "all"]).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
      cursor: z.string().min(1).optional(),
    }),
    handler: ctx => listPartnerCreditNotes(db, ctx.principal, {
      bucket: ctx.query.bucket as "active" | "history" | "all" | undefined,
      limit: ctx.query.limit as number | undefined,
      cursor: ctx.query.cursor as string | undefined,
    }),
  });
  add({
    method: "POST", path: "/finance/partner-credit-notes/:id/approve", summary: "Approve a partner credit note", tags: ["Finance"],
    params: idSchema,
    roles: [...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin],
    body: z.object({ key: z.string().min(1).optional() }),
    handler: ctx => approvePartnerCreditNote(db, ctx.principal, {
      creditNoteId: ctx.params.id,
      key: ctx.body.key ?? idempotencyKey(ctx),
    }),
  });
  add({
    method: "GET", path: "/finance/partner-payouts", summary: "Paginated partner payouts (active queue or history)", tags: ["Finance"],
    roles: [...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin],
    query: z.object({
      bucket: z.enum(["active", "history", "all"]).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
      cursor: z.string().min(1).optional(),
    }),
    handler: ctx => listPartnerPayouts(db, ctx.principal, {
      bucket: ctx.query.bucket as "active" | "history" | "all" | undefined,
      limit: ctx.query.limit as number | undefined,
      cursor: ctx.query.cursor as string | undefined,
    }),
  });
  add({
    method: "POST", path: "/finance/partner-payouts", summary: "Schedule a partner payout (requires second approver)", tags: ["Finance"],
    roles: [...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin],
    body: z.object({
      partnerId: z.uuid(),
      amountKopeks: z.number().int().positive(),
      reference: z.string().max(120).optional(),
      key: z.string().min(1).optional(),
    }),
    handler: ctx => createPartnerPayout(db, ctx.principal, {
      partnerId: ctx.body.partnerId,
      amountKopeks: ctx.body.amountKopeks,
      reference: ctx.body.reference,
      key: ctx.body.key ?? idempotencyKey(ctx),
    }),
  });
  add({
    method: "POST", path: "/finance/partner-payouts/:id/approve", summary: "Approve a scheduled partner payout (dual-control)", tags: ["Finance"],
    params: idSchema,
    roles: [...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin],
    body: z.object({ key: z.string().min(1).optional() }),
    handler: ctx => approvePartnerPayout(db, ctx.principal, {
      payoutId: ctx.params.id,
      key: ctx.body.key ?? idempotencyKey(ctx),
    }),
  });
  add({
    method: "POST", path: "/finance/partner-payouts/:id/cancel", summary: "Cancel a scheduled partner payout", tags: ["Finance"],
    params: idSchema,
    roles: ["platform_finance", "platform_admin"],
    body: z.object({ reason: z.string().min(3).max(500), key: z.string().min(1).optional() }),
    handler: ctx => cancelPartnerPayout(db, ctx.principal, {
      payoutId: ctx.params.id,
      reason: ctx.body.reason,
      idempotencyKey: ctx.body.key ?? idempotencyKey(ctx),
    }),
  });
  add({
    method: "GET", path: "/dispatch/capacity-reconciliation", summary: "Capacity drift report", tags: ["Dispatch"],
    roles: [...ROLE_GROUPS.dispatcher],
    handler: ctx => reconcileCapacity(db, ctx.principal.organizationId),
  });
  add({
    method: "GET", path: "/finance/reconciliation", summary: "posted journal and payment counts", tags: ["Finance"],
    roles: [...ROLE_GROUPS.finance],
    handler: async ctx => {
      const result = await db.execute(sql`
        SELECT
          (SELECT count(*)::int FROM ledger_journals WHERE organization_id = ${ctx.principal.organizationId}) AS journals,
          (SELECT count(*)::int FROM payment_events WHERE organization_id = ${ctx.principal.organizationId}) AS payment_events,
          (SELECT count(*)::int FROM refunds WHERE organization_id = ${ctx.principal.organizationId}) AS refunds
      `);
      return result.rows[0];
    },
  });
  add({
    method: "GET", path: "/finance/overview", summary: "Finance dashboard aggregate of this tenant", tags: ["Finance"],
    roles: [...ROLE_GROUPS.finance],
    handler: ctx => apiFinanceOverview(db, ctx.principal),
  });
  add({
    method: "GET", path: "/documents/:kind/:id", summary: "Russian business document (never a fiscal receipt)", tags: ["Finance", "Customer"],
    params: z.object({
      kind: z.enum(["customer_invoice", "intake_receipt", "partner_act", "upd_draft"]),
      id: z.uuid(),
    }),
    roles: ["customer", ...ROLE_GROUPS.partner, ...ROLE_GROUPS.finance, ...ROLE_GROUPS.support, ...ROLE_GROUPS.admin],
    handler: ctx => renderDocument(db, ctx.principal, {
      kind: ctx.params.kind as DocumentKind,
      id: ctx.params.id,
    }),
  });
  add({
    method: "GET", path: "/dispatch/pickup-queue", summary: "Scheduled orders awaiting courier assignment", tags: ["Dispatch"],
    roles: [...ROLE_GROUPS.dispatcher],
    handler: async ctx => db.select({
      orderId: orders.id, publicNumber: orders.publicNumber, state: orders.lifecycleState,
      createdAt: orders.createdAt,
    }).from(orders)
      .where(and(eq(orders.organizationId, ctx.principal.organizationId), eq(orders.lifecycleState, "scheduled")))
      .limit(50),
  });
  add({
    method: "GET", path: "/partner/expected-receipts", summary: "Manifests awaiting this partner's receipt", tags: ["Partner"],
    roles: [...ROLE_GROUPS.partner],
    handler: async ctx => {
      if (!ctx.principal.partnerId) return [];
      return db.select({
        manifestId: intakeManifests.id, orderId: intakeManifests.orderId,
        weightGrams: intakeManifests.weightGrams, state: intakeManifests.state,
        createdAt: intakeManifests.createdAt,
      }).from(intakeManifests)
        .innerJoin(orders, eq(orders.id, intakeManifests.orderId))
        .where(and(
          eq(intakeManifests.organizationId, ctx.principal.organizationId),
          eq(orders.assignedPartnerId, ctx.principal.partnerId),
        ))
        .orderBy(intakeManifests.createdAt)
        .limit(50);
    },
  });
  add({
    method: "GET", path: "/finance/fiscal-receipts", summary: "Fiscal adapter state (never a replacement for a cash receipt)", tags: ["Finance"],
    roles: [...ROLE_GROUPS.finance, ...ROLE_GROUPS.worker],
    handler: async ctx => db.select().from(fiscalReceipts)
      .where(eq(fiscalReceipts.organizationId, ctx.principal.organizationId)).limit(50),
  });
  add({
    method: "GET", path: "/finance/analytics", summary: "Receivables, payables, margin and money at risk for this tenant", tags: ["Finance"],
    roles: [...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin],
    handler: ctx => financeAnalytics(db, ctx.principal),
  });
  add({
    method: "GET", path: "/customer/finance", summary: "My own spend, outstanding balance and refunds", tags: ["Customer"],
    roles: ["customer"],
    handler: ctx => customerFinance(db, ctx.principal),
  });
  add({
    method: "GET", path: "/ops/item-mix", summary: "Items received by category and weight variance against the quote", tags: ["Dispatch", "Partner"],
    roles: [...ROLE_GROUPS.dispatcher, ...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin, ...ROLE_GROUPS.partner],
    query: z.object({ days: z.coerce.number().int().min(1).max(365).optional() }),
    handler: ctx => itemMix(db, ctx.principal, { days: ctx.query.days as number | undefined }),
  });
  add({
    method: "GET", path: "/ops/chronometry", summary: "How long an order takes at every stage: median and tail", tags: ["Dispatch", "Partner"],
    roles: [...ROLE_GROUPS.dispatcher, ...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin, ...ROLE_GROUPS.support, ...ROLE_GROUPS.partner],
    query: z.object({ days: z.coerce.number().int().min(1).max(365).optional() }),
    handler: ctx => chronometry(db, ctx.principal, { days: ctx.query.days as number | undefined }),
  });
  add({
    method: "GET", path: "/ops/churn", summary: "Customers whose deliveries keep failing", tags: ["Dispatch", "Support"],
    roles: [...ROLE_GROUPS.dispatcher, ...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin, ...ROLE_GROUPS.support],
    query: z.object({
      days: z.coerce.number().int().min(1).max(365).optional(),
      threshold: z.coerce.number().int().min(1).max(20).optional(),
    }),
    handler: ctx => churnSignal(db, ctx.principal, {
      days: ctx.query.days as number | undefined,
      threshold: ctx.query.threshold as number | undefined,
    }),
  });
  add({
    method: "GET", path: "/orders/:id/repeat", summary: "Service lines of a past order, to order the same thing again", tags: ["Customer"],
    params: idSchema,
    roles: ["customer", ...ROLE_GROUPS.dispatcher],
    handler: ctx => repeatOrder(db, ctx.principal, ctx.params.id),
  });

  add({
    method: "GET", path: "/orders", summary: "Scoped order list", tags: ["Customer", "Dispatch"],
    roles: ["customer", ...ROLE_GROUPS.dispatcher, ...ROLE_GROUPS.support, ...ROLE_GROUPS.finance, ...ROLE_GROUPS.partner],
    handler: async ctx => {
      const scope = eq(orders.organizationId, ctx.principal.organizationId);
      const staff = hasRole(ctx.principal, ...ROLE_GROUPS.dispatcher, ...ROLE_GROUPS.support, ...ROLE_GROUPS.finance);
      let where = scope;
      if (!staff && hasRole(ctx.principal, "customer")) {
        where = and(scope, eq(orders.customerId, ctx.principal.userId)) ?? scope;
      } else if (!staff && hasRole(ctx.principal, ...ROLE_GROUPS.partner)) {
        if (!ctx.principal.partnerId) return [];
        where = and(scope, eq(orders.assignedPartnerId, ctx.principal.partnerId)) ?? scope;
      }
      // Projection excludes accepted terms hash and other fields a list view does not need.
      return db.select({
        id: orders.id,
        publicNumber: orders.publicNumber,
        state: orders.lifecycleState,
        version: orders.version,
        customerId: orders.customerId,
        assignedPartnerId: orders.assignedPartnerId,
        createdAt: orders.createdAt,
      }).from(orders).where(where).orderBy(desc(orders.createdAt)).limit(100);
    },
  });

  return app;
}

export async function startServer(db: Db) {
  const app = buildApp(db);
  const port = Number(process.env.PORT ?? 3000);
  await app.listen({ port, host: "0.0.0.0" });
  return app;
}

if (process.argv[1]?.endsWith("server.ts")) {
  const { createDb, requireDatabaseUrl } = await import("../db/client.js");
  const { db } = createDb(requireDatabaseUrl());
  startServer(db).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}

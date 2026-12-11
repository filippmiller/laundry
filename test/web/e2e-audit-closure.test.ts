import { describe, expect, it } from "vitest";
import { ApiError } from "../../apps/web/src/api.js";
import {
  CLAIM_TYPE_LABELS,
  EVENT_LABELS,
  MANIFEST_STATE_LABELS,
  NOTIFICATION_CHANNEL_LABELS,
  NOTIFICATION_LABELS,
  PARTNER_ACCRUAL_LINE_STATE_LABELS,
  PARTNER_ADJUSTMENT_STATE_LABELS,
  eventLabel,
  formatError,
  providerLabel,
  stateLabel,
} from "../../apps/web/src/labels.js";
import { NON_PHYSICAL_CLAIM_TYPES } from "../../src/services/claims.js";
import { grantRole, setMembershipState } from "../../src/services/admin.js";
import { cancelPartnerPayout } from "../../src/services/finance.js";
import type { Principal } from "../../src/core/context.js";

const adminPrincipal: Principal = {
  userId: "11111111-1111-4111-8111-111111111111",
  organizationId: "22222222-2222-4222-8222-222222222222",
  partnerId: null,
  roles: ["platform_admin"],
  sessionId: "33333333-3333-4333-8333-333333333333",
  requestId: "req-test",
};

describe("E2E live audit closure regressions (labels, errors, RBAC & domain guards)", () => {
  it("formatError prioritizes ApiError.serverMessage over generic category error.code", () => {
    const payoutErr = new ApiError("FINANCIAL_HOLD", 409, undefined, "PAYOUT_EXCEEDS_PAYABLE");
    expect(formatError(payoutErr)).toContain("превышает доступный остаток");

    const sealErr = new ApiError("CUSTODY_CONFLICT", 409, undefined, "SEAL_NOT_AVAILABLE");
    expect(formatError(sealErr)).toContain("Пломба не найдена");

    const proofErr = new ApiError("EVIDENCE_REQUIRED", 409, undefined, "RECIPIENT_PROOF_REQUIRED");
    expect(formatError(proofErr)).toContain("PIN-код");

    const claimErr = new ApiError("INVALID_TRANSITION", 409, undefined, "CLAIM_NOT_ELIGIBLE_FOR_ORDER_STATE");
    expect(formatError(claimErr)).toContain("после передачи заказа курьеру");

    const selfErr = new ApiError("FORBIDDEN", 403, undefined, "SELF_ACTION_FORBIDDEN");
    expect(formatError(selfErr)).toContain("собственные роли");
  });

  it("localizes every audited raw machine code without falling back to 'Прочее' or English", () => {
    expect(providerLabel("stub")).toContain("Тестовый");
    expect(providerLabel("fake")).toContain("Тестовый");
    expect(stateLabel(MANIFEST_STATE_LABELS, "accepted")).toBe("Принят курьером");
    expect(stateLabel(PARTNER_ADJUSTMENT_STATE_LABELS, "proposed")).toBe("Ожидает решения клиента");
    expect(stateLabel(CLAIM_TYPE_LABELS, "not_returned")).not.toBe("not_returned");
    expect(stateLabel(CLAIM_TYPE_LABELS, "not_returned")).not.toBe("Прочее");
    expect(stateLabel(NOTIFICATION_CHANNEL_LABELS, "push")).not.toBe("push");
    expect(NOTIFICATION_LABELS.order_propose_change).toBeTruthy();
    expect(NOTIFICATION_LABELS.order_partner_receive).toBeTruthy();
    expect(NOTIFICATION_LABELS.order_qc_passed).toBeTruthy();
    expect(PARTNER_ACCRUAL_LINE_STATE_LABELS.estimated).toBeTruthy();
    expect(PARTNER_ACCRUAL_LINE_STATE_LABELS.matched).toBeTruthy();
    expect(PARTNER_ACCRUAL_LINE_STATE_LABELS.discrepancy).toBeTruthy();

    for (const ev of [
      "processing.completed",
      "order.qc_started",
      "order.hub_receive",
      "order.pack",
      "partner_payout.approved",
      "partner_payout.cancelled",
    ]) {
      const rendered = eventLabel(ev);
      expect(rendered, `eventLabel(${ev})`).not.toContain("Прочее");
      expect(rendered, `eventLabel(${ev})`).not.toBe("Событие · завершение");
      expect(rendered, `eventLabel(${ev})`).not.toBe("Событие · одобрение");
    }
    expect(EVENT_LABELS["processing.completed"]).toBeTruthy();
  });

  it("blocks physical claim types on pre-handoff/cancelled orders via explicit allowlist", () => {
    expect(NON_PHYSICAL_CLAIM_TYPES.has("billing")).toBe(true);
    expect(NON_PHYSICAL_CLAIM_TYPES.has("delay")).toBe(true);
    expect(NON_PHYSICAL_CLAIM_TYPES.has("service_quality")).toBe(true);
    expect(NON_PHYSICAL_CLAIM_TYPES.has("damage")).toBe(false);
    expect(NON_PHYSICAL_CLAIM_TYPES.has("missing_item")).toBe(false);
    expect(NON_PHYSICAL_CLAIM_TYPES.has("not_returned")).toBe(false);
    expect(NON_PHYSICAL_CLAIM_TYPES.has("quality_issue")).toBe(false);
  });

  it("blocks admin self-grant and self-state-change before touching the DB", async () => {
    const neverDb = {} as Parameters<typeof grantRole>[0];
    await expect(
      grantRole(neverDb, adminPrincipal, {
        userId: adminPrincipal.userId,
        role: "customer_support",
        reason: "self-test",
        key: "k1",
      }),
    ).rejects.toThrow("SELF_ACTION_FORBIDDEN");

    await expect(
      grantRole(neverDb, adminPrincipal, {
        userId: adminPrincipal.userId,
        role: "platform_admin",
        reason: "self-test",
        key: "k2",
      }),
    ).rejects.toThrow("SELF_ROLE_GRANT");

    await expect(
      setMembershipState(neverDb, adminPrincipal, {
        userId: adminPrincipal.userId,
        state: "suspended",
        reason: "self-test",
        key: "k3",
      }),
    ).rejects.toThrow("SELF_SUSPENSION");
  });

  it("rejects cancelPartnerPayout with short reason or unauthorized role before DB access", async () => {
    const neverDb = {} as Parameters<typeof cancelPartnerPayout>[0];
    const customerPrincipal: Principal = { ...adminPrincipal, roles: ["customer"] };
    await expect(
      cancelPartnerPayout(neverDb, customerPrincipal, {
        payoutId: "44444444-4444-4444-8444-444444444444",
        reason: "valid reason",
        idempotencyKey: "k-unauth",
      }),
    ).rejects.toThrow();

    await expect(
      cancelPartnerPayout(neverDb, adminPrincipal, {
        payoutId: "44444444-4444-4444-8444-444444444444",
        reason: "no",
        idempotencyKey: "k-short",
      }),
    ).rejects.toThrow("CANCEL_REASON_REQUIRED");
  });
});

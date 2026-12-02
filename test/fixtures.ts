import type { Db } from "../src/db/client.js";
import {
  buildings, cities, customerAddresses, documentVersions, organizations,
  priceRules, serviceWindows, services, tariffPlans, tariffVersions, users,
} from "../src/db/schema.js";
import type { Principal, Role } from "../src/core/context.js";

/**
 * Single clock anchor captured once per test-runner process so related pickup, delivery,
 * shift, route, and hold fixtures never split across a UTC midnight boundary and never expire
 * as calendar time advances (LND-PRE-01).
 */
const TEST_CLOCK_ANCHOR = new Date();
const ANCHOR_UTC_YEAR = TEST_CLOCK_ANCHOR.getUTCFullYear();
const ANCHOR_UTC_MONTH = TEST_CLOCK_ANCHOR.getUTCMonth();
const ANCHOR_UTC_DAY = TEST_CLOCK_ANCHOR.getUTCDate();

/** Returns a UTC Date offset by `offsetDays` from the process clock anchor's UTC date. */
export function fixtureUtcDate(offsetDays: number, hour: number, minute = 0, second = 0): Date {
  return new Date(Date.UTC(ANCHOR_UTC_YEAR, ANCHOR_UTC_MONTH, ANCHOR_UTC_DAY + offsetDays, hour, minute, second, 0));
}

export const DEFAULT_PICKUP_STARTS_AT = fixtureUtcDate(1, 10, 0);
export const DEFAULT_PICKUP_ENDS_AT = fixtureUtcDate(1, 12, 0);
export const DEFAULT_DELIVERY_STARTS_AT = fixtureUtcDate(2, 10, 0);
export const DEFAULT_DELIVERY_ENDS_AT = fixtureUtcDate(2, 12, 0);

export function makePrincipal(
  organizationId: string,
  userId: string,
  roles: Role[],
  extra: Partial<Principal> = {},
): Principal {
  return {
    organizationId,
    userId,
    roles,
    requestId: `req-${Math.random().toString(36).slice(2)}`,
    ...extra,
  };
}

export async function seedUser(db: Db, _organizationId: string) {
  const [user] = await db.insert(users).values({
    phone: `+79${Math.floor(Math.random() * 1e9).toString().padStart(9, "0")}`,
  }).returning();
  return user.id;
}

export async function seedAddress(db: Db, organizationId: string, customerId: string, buildingId: string) {
  const [address] = await db.insert(customerAddresses).values({
    organizationId, customerId, buildingId, apartment: "42",
  }).returning();
  return address.id;
}

export async function seedCatalog(db: Db, organizationId: string, termsVersion = "offer-2026-11") {
  const [service] = await db.insert(services).values({
    organizationId, code: "wash", name: "Стирка", unit: "gram",
  }).returning();
  const [plan] = await db.insert(tariffPlans).values({ organizationId, code: "base", name: "Базовый" }).returning();
  const [version] = await db.insert(tariffVersions).values({
    planId: plan.id,
    version: "v1",
    effectiveFrom: new Date("2026-01-01T00:00:00Z"),
    termsVersion,
    snapshotJson: { organizationId, offSchedulePickupKopeks: 50_000 },
    published: true,
  }).returning();
  await db.insert(priceRules).values([
    {
      tariffVersionId: version.id,
      serviceId: service.id,
      tier: "economy",
      unitPriceKopeks: 10,
      minQuantity: 1,
      roundingRule: "gram_up_to_100",
    },
    {
      tariffVersionId: version.id,
      serviceId: service.id,
      tier: "protected",
      unitPriceKopeks: 15,
      minQuantity: 1,
      roundingRule: "gram_up_to_100",
    },
  ]);
  await db.insert(documentVersions).values({
    organizationId,
    kind: "offer",
    version: termsVersion,
    contentHash: "hash",
    bodyText: "Оферта (тест)",
    publishedAt: new Date("2026-01-01T00:00:00Z"),
  });
  return { serviceId: service.id, tariffVersionId: version.id, termsVersion };
}

export async function seedWindow(
  db: Db,
  options: { capacity?: number; startsAt?: Date; endsAt?: Date; feeKopeks?: number } = {},
) {
  const [org] = await db.insert(organizations).values({ name: `Org ${Math.random().toString(36).slice(2)}` }).returning();
  const [city] = await db.insert(cities).values({ organizationId: org.id, name: "Москва" }).returning();
  const [building] = await db.insert(buildings).values({
    organizationId: org.id, cityId: city.id, address: `ул. Тестовая, ${Math.random().toString(36).slice(2)}`,
  }).returning();
  const customerPhone = `+79${Math.floor(Math.random() * 1e9).toString().padStart(9, "0")}`;
  const [customer] = await db.insert(users).values({ phone: customerPhone }).returning();
  const [window] = await db.insert(serviceWindows).values({
    organizationId: org.id,
    buildingId: building.id,
    kind: "pickup",
    startsAt: options.startsAt ?? DEFAULT_PICKUP_STARTS_AT,
    endsAt: options.endsAt ?? DEFAULT_PICKUP_ENDS_AT,
    capacityOrders: options.capacity ?? 1,
    feeKopeks: options.feeKopeks ?? 0,
  }).returning();
  return {
    organizationId: org.id, cityId: city.id, buildingId: building.id,
    userId: customer.id, phone: customerPhone, windowId: window.id,
  };
}

export async function seedDeliveryWindow(
  db: Db,
  seed: { organizationId: string; buildingId: string },
  capacity = 5,
  options: { startsAt?: Date; endsAt?: Date } = {},
) {
  const [window] = await db.insert(serviceWindows).values({
    organizationId: seed.organizationId,
    buildingId: seed.buildingId,
    kind: "delivery",
    startsAt: options.startsAt ?? DEFAULT_DELIVERY_STARTS_AT,
    endsAt: options.endsAt ?? DEFAULT_DELIVERY_ENDS_AT,
    capacityOrders: capacity,
  }).returning();
  return window.id;
}

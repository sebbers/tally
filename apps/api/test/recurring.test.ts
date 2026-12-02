/**
 * Track F: which rows recurring detection reads, on a small seeded company. The demo test
 * covers the detection itself; this covers pending rows, transfers, currencies, lapsed
 * series and company scoping.
 */
import { addMonths } from "@tally/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listRecurring } from "../src/services/recurring.js";
import { createTestDb, seedBasics, type TestDb } from "./helpers.js";

let t: TestDb;
let n = 0;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t?.drop();
});

async function charges(
  orgId: string,
  accountId: string,
  start: string,
  count: number,
  cents: number,
  description: string,
  extra: { currency?: string; pending?: boolean; category_id?: string | null } = {},
) {
  await t.db
    .insertInto("transactions")
    .values(
      Array.from({ length: count }, (_, i) => ({
        org_id: orgId,
        account_id: accountId,
        provider_txn_id: `t${++n}`,
        posted_date: addMonths(start, i),
        amount_cents: -cents,
        currency: extra.currency ?? "USD",
        description,
        merchant_name: null,
        category_id: extra.category_id ?? null,
        pending: extra.pending ?? false,
      })),
    )
    .execute();
}

describe("listRecurring", () => {
  it("is empty for a company with no transactions", async () => {
    const { orgId } = await seedBasics(t.db);
    expect(await listRecurring(t.db, orgId, "2026-12-01")).toEqual({ today: "2026-12-01", totals: [], series: [] });
  });

  it("leaves out pending rows and transfers, keeps currencies apart, and doesn't total lapsed series", async () => {
    const { orgId, accountId } = await seedBasics(t.db);
    const transfer = await t.db
      .insertInto("categories")
      .values({ org_id: orgId, key: null, name: "Card payment", kind: "transfer" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const software = await t.db
      .insertInto("categories")
      .values({ org_id: orgId, key: null, name: "Software", kind: "expense" })
      .returning("id")
      .executeTakeFirstOrThrow();

    await charges(orgId, accountId, "2026-06-05", 6, 8_900, "BREWLOG", { category_id: software.id });
    // A pending charge a day after a posted one would otherwise look like a duplicate.
    await charges(orgId, accountId, "2026-11-06", 1, 8_900, "BREWLOG", { pending: true });
    await charges(orgId, accountId, "2026-06-15", 6, 250_000, "CARD AUTOPAY", { category_id: transfer.id });
    await charges(orgId, accountId, "2026-06-10", 6, 2_000, "MAPLEHOST", { currency: "CAD" });
    await charges(orgId, accountId, "2025-01-20", 5, 1_200, "OLDSTREAM"); // stopped in May 2025

    const out = await listRecurring(t.db, orgId, "2026-12-01");
    expect(out.series.map((s) => [s.displayName, s.currency, s.lapsed])).toEqual([
      ["MAPLEHOST", "CAD", false],
      ["BREWLOG", "USD", false],
      ["OLDSTREAM", "USD", true],
    ]);
    const brewlog = out.series[1]!;
    expect(brewlog.charges).toHaveLength(6);
    expect(brewlog.duplicates).toEqual([]);
    expect(out.totals).toEqual([
      { currency: "CAD", monthlyCents: 2_000, series: 1 },
      { currency: "USD", monthlyCents: 8_900, series: 1 },
    ]);

    // Another company's charges never show up.
    const other = await seedBasics(t.db);
    await charges(other.orgId, other.accountId, "2026-06-05", 6, 4_500, "STEAMLINE");
    const again = await listRecurring(t.db, orgId, "2026-12-01");
    expect(again.series.map((s) => s.displayName)).toEqual(["MAPLEHOST", "BREWLOG", "OLDSTREAM"]);
  });
});

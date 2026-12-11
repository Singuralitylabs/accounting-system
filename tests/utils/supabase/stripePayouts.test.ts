import { beforeEach, describe, expect, it, vi } from "vitest";

const { createServerSupabase } = vi.hoisted(() => ({
  createServerSupabase: vi.fn(),
}));
vi.mock("@/app/utils/supabase/clients", () => ({ createServerSupabase }));

import { getStripePayoutList } from "@/app/utils/supabase/stripePayouts";
import { PAGE_SIZE } from "@/app/utils/supabase/paging";

type Row = Record<string, unknown>;

// Minimal PostgREST stand-in that applies in / gt / limit to in-memory rows, so paging and linking
// can be checked. Other filters (date range, order) are accepted and ignored.
const setupSupabase = (
  tables: Record<string, Row[]>,
  failTable?: string,
) => {
  const queries: { table: string; filters: unknown[][] }[] = [];
  const from = vi.fn((table: string) => {
    const filters: unknown[][] = [];
    queries.push({ table, filters });
    let rows = [...(tables[table] ?? [])];
    let limit = Infinity;
    const builder: Record<string, unknown> = {
      select: () => builder,
      gte: () => builder,
      lt: () => builder,
      order: () => builder,
      returns: () => builder,
      in: (column: string, values: unknown[]) => {
        filters.push(["in", column, values]);
        rows = rows.filter((r) => values.includes(r[column]));
        return builder;
      },
      gt: (column: string, value: string) => {
        filters.push(["gt", column, value]);
        rows = rows
          .filter((r) => String(r[column]) > value)
          .sort((a, b) => String(a[column]).localeCompare(String(b[column])));
        return builder;
      },
      limit: (n: number) => {
        limit = n;
        return builder;
      },
      then: (onFulfilled: (value: unknown) => unknown) =>
        Promise.resolve(
          failTable === table
            ? { data: null, error: { message: "boom" } }
            : { data: rows.slice(0, limit), error: null },
        ).then(onFulfilled),
    };
    return builder;
  });
  createServerSupabase.mockReturnValue({ from });
  return { queries };
};

const payout = {
  id: "po_1",
  amount: 4400,
  status: "paid",
  automatic: true,
  arrival_at: "2027-01-01T00:00:00+00:00",
  transactions_synced_at: "2027-01-01T00:00:00+00:00",
};

const tx = (id: string, overrides: Row = {}) => ({
  id,
  payout_id: "po_1",
  charge_id: null,
  source_id: null,
  transacted_at: "2026-12-01T00:00:00+00:00",
  ...overrides,
});

describe("getStripePayoutList", () => {
  beforeEach(() => {
    createServerSupabase.mockReset();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("入金と内訳を取得し、決済は Charge、返金は返金テーブル経由で紐づける", async () => {
    setupSupabase({
      stripe_payouts: [payout],
      stripe_payout_transactions: [
        tx("txn_b", {
          charge_id: "ch_1",
          source_id: "ch_1",
          transacted_at: "2026-12-02T00:00:00+00:00",
        }),
        tx("txn_a", { source_id: "re_1" }),
        tx("txn_other", { payout_id: "po_other" }),
      ],
      stripe_payments: [
        { id: 1, charge_id: "ch_1", customer_name: "山田" },
        { id: 2, charge_id: "ch_2", customer_name: "鈴木" },
      ],
      stripe_refunds: [{ id: "re_1", payment_id: 2 }],
      stripe_disputes: [],
    });
    const { data, error } = await getStripePayoutList("2027-01");
    expect(error).toBeNull();
    // Oldest transaction first.
    expect(data?.payouts[0].transactions.map((t) => t.id)).toEqual([
      "txn_a",
      "txn_b",
    ]);
    expect(data?.linkedPayments.map((p) => p.id).sort()).toEqual([1, 2]);
    expect(data?.sourceLinks).toEqual([{ id: "re_1", payment_id: 2 }]);
  });

  it("内訳が PAGE_SIZE を超えても全件取得する", async () => {
    const many = Array.from({ length: PAGE_SIZE + 5 }, (_, i) =>
      tx(`txn_${String(i).padStart(5, "0")}`),
    );
    const { queries } = setupSupabase({
      stripe_payouts: [payout],
      stripe_payout_transactions: many,
    });
    const { data } = await getStripePayoutList("2027-01");
    expect(data?.payouts[0].transactions).toHaveLength(PAGE_SIZE + 5);
    expect(
      queries.filter((q) => q.table === "stripe_payout_transactions"),
    ).toHaveLength(2);
  });

  it("入金が無い月は内訳を問い合わせない", async () => {
    const { queries } = setupSupabase({ stripe_payouts: [] });
    const { data } = await getStripePayoutList("2027-01");
    expect(data?.payouts).toEqual([]);
    expect(queries.map((q) => q.table)).toEqual(["stripe_payouts"]);
  });

  it("取得に失敗したらエラーを返す", async () => {
    setupSupabase(
      {
        stripe_payouts: [payout],
        stripe_payout_transactions: [tx("txn_a", { source_id: "re_1" })],
      },
      "stripe_refunds",
    );
    const { data, error } = await getStripePayoutList("2027-01");
    expect(data).toBeNull();
    expect(error).toEqual({ message: "boom" });
  });

  it("対象月の形式が不正ならエラーを返す", async () => {
    const { data, error } = await getStripePayoutList("2027-1");
    expect(data).toBeNull();
    expect(error?.message).toBe("対象月の形式が不正です。");
    expect(createServerSupabase).not.toHaveBeenCalled();
  });
});

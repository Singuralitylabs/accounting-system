import { describe, expect, it } from "vitest";
import {
  StripeItemMappingRow,
  StripePLPayment,
  StripePLSource,
  StripePaymentAssignmentRow,
  buildStripeMappingIndex,
  buildStripeMonthLines,
  collectStripeUnassigned,
  jstMonthKeyOf,
  normalizeStripeAssignmentInput,
  parseStripePLPayment,
  resolveStripePayment,
  stripePaymentName,
  summarizeStripeUnassigned,
} from "@/app/utils/stripeAssignment";

const mapping = (
  override: Partial<StripeItemMappingRow> &
    Pick<StripeItemMappingRow, "product_id">,
): StripeItemMappingRow => ({
  id: 1,
  price_id: null,
  team: "シンラボ",
  matter_id: null,
  matters: null,
  ...override,
});

const assignment = (
  paymentId: number,
  team: string,
  matterId: number | null = null,
): StripePaymentAssignmentRow => ({
  payment_id: paymentId,
  team,
  matter_id: matterId,
  matters: matterId !== null ? { title: `案件${matterId}`, team } : null,
});

const item = (
  productId: string | null,
  priceId: string | null = null,
  name = "体験会",
) => ({
  line_no: 0,
  product_id: productId,
  price_id: priceId,
  name,
  amount: 5000,
});

// 2026-11-10 10:00 JST
const payment = (override: Partial<StripePLPayment> = {}): StripePLPayment => ({
  id: 1,
  paid_at: "2026-11-10T01:00:00Z",
  amount: 5000,
  fee: 180,
  items: [item("prod_1")],
  refunds: [],
  ...override,
});

const source = (override: Partial<StripePLSource> = {}): StripePLSource => ({
  payments: [payment()],
  mappings: [mapping({ product_id: "prod_1" })],
  assignments: [],
  ...override,
});

describe("resolveStripePayment（振り分け先の解決）", () => {
  it("商品単位の振り分け表で解決する", () => {
    const index = buildStripeMappingIndex(
      [
        mapping({
          product_id: "prod_1",
          matter_id: 3,
          matters: { title: "体験会案件", team: "シンラボ" },
        }),
      ],
      [],
    );
    expect(resolveStripePayment(payment(), index)).toEqual({
      status: "assigned",
      via: "mapping",
      target: { team: "シンラボ", matterId: 3, matterTitle: "体験会案件" },
    });
  });

  it("案件を指定した振り分けは、保存後に案件のチームが変わると案件の現在のチームで計上する", () => {
    const index = buildStripeMappingIndex(
      [
        mapping({
          product_id: "prod_1",
          team: "シンラボ",
          matter_id: 3,
          matters: { title: "体験会案件", team: "広報" },
        }),
      ],
      [assignment(9, "シンラボ", null)],
    );
    expect(resolveStripePayment(payment(), index)).toMatchObject({
      target: { team: "広報", matterId: 3 },
    });
    // A matter the viewer cannot read keeps the stored team.
    const unreadable = buildStripeMappingIndex(
      [mapping({ product_id: "prod_1", team: "シンラボ", matter_id: 3 })],
      [],
    );
    expect(resolveStripePayment(payment(), unreadable)).toMatchObject({
      target: { team: "シンラボ", matterId: 3, matterTitle: null },
    });
  });

  it("価格単位の行が商品単位の行より優先する", () => {
    const index = buildStripeMappingIndex(
      [
        mapping({ product_id: "prod_1", team: "シンラボ" }),
        mapping({
          id: 2,
          product_id: "prod_1",
          price_id: "price_b",
          team: "広報",
        }),
      ],
      [],
    );
    const resolved = resolveStripePayment(
      payment({ items: [item("prod_1", "price_b")] }),
      index,
    );
    expect(resolved.status === "assigned" && resolved.target.team).toBe("広報");
    const other = resolveStripePayment(
      payment({ items: [item("prod_1", "price_a")] }),
      index,
    );
    expect(other.status === "assigned" && other.target.team).toBe("シンラボ");
  });

  it("決済単位の割り当てが振り分け表より優先する", () => {
    const index = buildStripeMappingIndex(
      [mapping({ product_id: "prod_1" })],
      [assignment(1, "SDGs", 7)],
    );
    expect(resolveStripePayment(payment(), index)).toEqual({
      status: "assigned",
      via: "payment",
      target: { team: "SDGs", matterId: 7, matterTitle: "案件7" },
    });
  });

  it("明細なし・未登録の商品・明細ごとに振り分け先が異なる決済は未振り分け", () => {
    const index = buildStripeMappingIndex(
      [
        mapping({ product_id: "prod_1", team: "シンラボ" }),
        mapping({ id: 2, product_id: "prod_2", team: "広報" }),
      ],
      [],
    );
    expect(resolveStripePayment(payment({ items: [] }), index)).toEqual({
      status: "unassigned",
      reason: "no_items",
    });
    expect(
      resolveStripePayment(payment({ items: [item("prod_9")] }), index),
    ).toEqual({ status: "unassigned", reason: "unmapped" });
    expect(
      resolveStripePayment(
        payment({ items: [item("prod_1"), item("prod_2")] }),
        index,
      ),
    ).toEqual({ status: "unassigned", reason: "conflict" });
  });

  it("明細がすべて同じ振り分け先なら複数明細でも振り分ける", () => {
    const index = buildStripeMappingIndex(
      [
        mapping({ product_id: "prod_1" }),
        mapping({ id: 2, product_id: "prod_2" }),
      ],
      [],
    );
    expect(
      resolveStripePayment(
        payment({ items: [item("prod_1"), item("prod_2")] }),
        index,
      ).status,
    ).toBe("assigned");
  });

  it("読めない案件（タイトルなし）はチームで振り分け、案件名は null", () => {
    const index = buildStripeMappingIndex(
      [mapping({ product_id: "prod_1", matter_id: 3, matters: null })],
      [],
    );
    const resolved = resolveStripePayment(payment(), index);
    expect(resolved.status === "assigned" && resolved.target).toEqual({
      team: "シンラボ",
      matterId: 3,
      matterTitle: null,
    });
  });
});

describe("buildStripeMonthLines（損益計算書の明細）", () => {
  it("決済月に売上と手数料、返金月にマイナスの返金を計上する", () => {
    const src = source({
      payments: [
        payment({
          refunds: [
            {
              id: "re_1",
              amount: 1000,
              status: "succeeded",
              refunded_at: "2026-12-01T00:00:00Z",
            },
            {
              id: "re_2",
              amount: 500,
              status: "pending",
              refunded_at: "2026-12-05T00:00:00Z",
            },
            {
              id: "re_3",
              amount: 700,
              status: "failed",
              refunded_at: "2026-12-06T00:00:00Z",
            },
          ],
        }),
      ],
    });
    const base = {
      paymentId: 1,
      name: "体験会",
      team: "シンラボ",
      matterId: null,
      matterTitle: null,
    };
    expect(buildStripeMonthLines("2026-11", src)).toEqual([
      { ...base, sourceType: "stripe_sale", amount: 5000 },
      { ...base, sourceType: "stripe_fee", amount: 180 },
    ]);
    // Failed refunds return no money.
    expect(buildStripeMonthLines("2026-12", src)).toEqual([
      { ...base, sourceType: "stripe_refund", amount: -1500 },
    ]);
  });

  it("決済日時は JST の月で判定する（UTC では前月）", () => {
    const src = source({
      payments: [payment({ paid_at: "2026-11-30T15:30:00Z" })],
    });
    expect(buildStripeMonthLines("2026-11", src)).toEqual([]);
    expect(buildStripeMonthLines("2026-12", src)).toHaveLength(2);
  });

  it("手数料が未確定（NULL）なら手数料の明細を作らない", () => {
    const src = source({ payments: [payment({ fee: null })] });
    expect(
      buildStripeMonthLines("2026-11", src).map((line) => line.sourceType),
    ).toEqual(["stripe_sale"]);
  });

  it("未振り分けの決済は明細を作らず、未振り分けの件数・金額に出る", () => {
    const src = source({
      mappings: [],
      payments: [
        payment(),
        payment({
          id: 2,
          paid_at: "2026-10-01T00:00:00Z",
          refunds: [
            {
              id: "re_1",
              amount: 1000,
              status: "succeeded",
              refunded_at: "2026-11-02T00:00:00Z",
            },
          ],
        }),
      ],
    });
    expect(buildStripeMonthLines("2026-11", src)).toEqual([]);
    expect(summarizeStripeUnassigned("2026-11", src)).toEqual({
      count: 2,
      amount: 5000 - 1000,
    });
    expect(summarizeStripeUnassigned("2026-09", src)).toEqual({
      count: 0,
      amount: 0,
    });
  });
});

describe("collectStripeUnassigned（未振り分けの一覧）", () => {
  const assignable = (
    id: number,
    items: ReturnType<typeof item>[],
    paidAt = "2026-11-10T01:00:00Z",
  ) => ({ id, paid_at: paidAt, amount: 1000 * id, customer_name: null, items });

  it("未登録の商品ごとにまとめ、商品で直せない決済は個別に出す", () => {
    const index = buildStripeMappingIndex(
      [mapping({ product_id: "prod_ok" })],
      [],
    );
    const result = collectStripeUnassigned(
      [
        assignable(
          1,
          [item("prod_a", "price_1", "体験会")],
          "2026-11-01T00:00:00Z",
        ),
        assignable(
          2,
          [item("prod_a", "price_2", "体験会（割引）")],
          "2026-11-05T00:00:00Z",
        ),
        assignable(3, []),
        assignable(4, [item(null)]),
        assignable(5, [item("prod_ok")]),
      ],
      index,
    );
    expect(result.productGroups).toEqual([
      {
        productId: "prod_a",
        itemName: "体験会（割引）",
        prices: [
          { priceId: "price_2", itemName: "体験会（割引）" },
          { priceId: "price_1", itemName: "体験会" },
        ],
        paymentCount: 2,
        amount: 3000,
        lastPaidAt: "2026-11-05T00:00:00Z",
      },
    ]);
    expect(
      result.payments.map((entry) => [entry.payment.id, entry.reason]),
    ).toEqual([
      [4, "unmapped"],
      [3, "no_items"],
    ]);
  });
});

describe("入力の正規化・変換", () => {
  it("チームは前後の空白を除き、空・型違いは拒否する", () => {
    expect(
      normalizeStripeAssignmentInput({ team: " 広報 ", matterId: null }),
    ).toEqual({
      ok: true,
      value: { team: "広報", matterId: null },
    });
    expect(
      normalizeStripeAssignmentInput({ team: "  ", matterId: null }).ok,
    ).toBe(false);
    expect(normalizeStripeAssignmentInput({ team: 1, matterId: null }).ok).toBe(
      false,
    );
    expect(
      normalizeStripeAssignmentInput({ team: "広報", matterId: 0 }).ok,
    ).toBe(false);
    expect(
      normalizeStripeAssignmentInput({ team: "広報", matterId: "3" }).ok,
    ).toBe(false);
  });

  it("get_stripe_pl_payments の jsonb を型付きにし、壊れた要素は捨てる", () => {
    expect(
      parseStripePLPayment({
        id: 1,
        paid_at: "2026-11-10T01:00:00Z",
        amount: 5000,
        fee: null,
        items: [
          {
            line_no: 0,
            product_id: "prod_1",
            price_id: null,
            name: "体験会",
            amount: 5000,
          },
          "x",
        ],
        refunds: [
          {
            id: "re_1",
            amount: 100,
            status: "succeeded",
            refunded_at: "2026-11-11T00:00:00Z",
          },
          { id: 1 },
        ],
      }),
    ).toEqual({
      id: 1,
      paid_at: "2026-11-10T01:00:00Z",
      amount: 5000,
      fee: null,
      items: [
        {
          line_no: 0,
          product_id: "prod_1",
          price_id: null,
          name: "体験会",
          amount: 5000,
        },
      ],
      refunds: [
        {
          id: "re_1",
          amount: 100,
          status: "succeeded",
          refunded_at: "2026-11-11T00:00:00Z",
        },
      ],
    });
  });

  it("JST の月と項目名", () => {
    expect(jstMonthKeyOf("2026-11-30T15:00:00Z")).toBe("2026-12");
    expect(jstMonthKeyOf("2026-11-30T14:59:59Z")).toBe("2026-11");
    expect(
      stripePaymentName([
        { line_no: 1, name: "教材" },
        { line_no: 0, name: "体験会" },
      ]),
    ).toBe("体験会 / 教材");
    expect(stripePaymentName([{ line_no: 0, name: " " }])).toBe(
      "（項目名なし）",
    );
  });
});

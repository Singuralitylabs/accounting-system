import { describe, expect, it } from "vitest";
import {
  aggregateMonthLines,
  buildLiveMonthLines,
} from "@/app/utils/profitLossLogic";
import {
  buildMonthReport,
  closingRowsToMonthLines,
  monthLinesToClosingRows,
} from "@/app/utils/profitLossClosing";
import {
  annotateDiffMoves,
  buildApplyPayload,
  computeDiffImpact,
  diffClosingLines,
  sanitizeDiffKeys,
} from "@/app/utils/profitLossDiff";
import {
  summarizeStripeUnassigned,
  type StripePLSource,
} from "@/app/utils/stripeAssignment";
import type { PLMonthLines } from "@/app/types/types";

const month = "2026-11";

const stripeSource = (team = "シンラボ"): StripePLSource => ({
  payments: [
    {
      id: 1,
      paid_at: "2026-11-10T01:00:00Z",
      amount: 5000,
      fee: 180,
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
          amount: 1000,
          status: "succeeded",
          refunded_at: "2026-11-20T00:00:00Z",
        },
      ],
    },
    {
      id: 2,
      paid_at: "2026-11-11T01:00:00Z",
      amount: 3000,
      fee: 100,
      items: [],
      refunds: [],
    },
  ],
  mappings: [
    {
      id: 1,
      product_id: "prod_1",
      price_id: null,
      team,
      matter_id: 5,
      matters: { title: "体験会案件", team },
    },
  ],
  assignments: [],
});

const empty = {
  month,
  businessRows: [],
  costRows: [],
  recurringCosts: [],
  extraEntries: [],
  adjustments: [],
};

const liveLines = (team = "シンラボ") =>
  buildLiveMonthLines({ ...empty, stripe: stripeSource(team) });

describe("損益計算書への Stripe 決済の計上", () => {
  it("売上は総額、返金はマイナスの売上、手数料は管理費として計上し、チーム別にも入る", () => {
    const report = aggregateMonthLines({
      month,
      lines: liveLines(),
      includeTeamBreakdown: true,
    });
    expect(report.stripe).toMatchObject({
      sales: 5000,
      refunds: -1000,
      revenue: 4000,
      fee: 180,
    });
    expect(report.stripe.byTarget).toHaveLength(1);
    expect(report.stripe.byTarget[0]).toMatchObject({
      team: "シンラボ",
      matterId: 5,
      matterTitle: "体験会案件",
    });
    expect(report.revenueTotal).toBe(4000);
    expect(report.grossProfitTotal).toBe(4000);
    expect(report.adminCostTotal).toBe(180);
    expect(report.ordinaryProfit).toBe(3820);
    expect(report.byTeam).toEqual([
      {
        team: "シンラボ",
        revenue: 4000,
        matterCost: 0,
        grossProfit: 4000,
        adminCost: 180,
        profit: 3820,
      },
    ]);
  });

  it("未振り分けの決済は計上せず、経理向けの月次表示にだけ件数を出す", () => {
    const input = {
      ...empty,
      stripe: stripeSource(),
      includeTeamBreakdown: true,
      includeAdjustmentDetails: true,
      includeMonthlyDetails: true,
    };
    expect(buildMonthReport(input).stripeUnassigned).toEqual({
      count: 1,
      amount: 3000,
    });
    expect(
      buildMonthReport({ ...input, includeAdjustmentDetails: false })
        .stripeUnassigned,
    ).toBeUndefined();
  });

  it("確定済みの月では、確定明細に残っている売上・返金を未振り分けの金額に含めない", () => {
    const unassigned: StripePLSource = { ...stripeSource(), mappings: [] };
    expect(summarizeStripeUnassigned(month, unassigned)).toEqual({
      count: 2,
      amount: 7000,
    });
    expect(
      summarizeStripeUnassigned(month, unassigned, new Set(["stripe_sale:1"])),
    ).toEqual({ count: 2, amount: 2000 });
    expect(
      summarizeStripeUnassigned(
        month,
        unassigned,
        new Set(["stripe_sale:1", "stripe_refund:1", "stripe_fee:1"]),
      ),
    ).toEqual({ count: 1, amount: 3000 });
  });

  it("確定明細に保存して読み戻しても同じ集計になる", () => {
    const lines = liveLines();
    const rows = monthLinesToClosingRows(lines);
    expect(
      rows.map((row) => [row.source_type, row.actual_amount, row.item]),
    ).toEqual([
      ["stripe_sale", 5000, null],
      ["stripe_refund", -1000, null],
      ["stripe_fee", 180, "支払手数料"],
    ]);
    expect(rows.every((row) => row.category === "Stripe")).toBe(true);
    const restored = closingRowsToMonthLines(rows);
    const live = aggregateMonthLines({
      month,
      lines,
      includeTeamBreakdown: true,
    });
    const closed = aggregateMonthLines({
      month,
      lines: restored,
      includeTeamBreakdown: true,
    });
    expect(closed.stripe).toEqual(live.stripe);
    expect(closed.byTeam).toEqual(live.byTeam);
  });
});

describe("Stripe 決済の確定後の変更検知", () => {
  const closedRows = monthLinesToClosingRows(liveLines("シンラボ"));

  it("振り分け先のチームを変えると区分変更として検知される", () => {
    const result = diffClosingLines({
      liveLines: liveLines("広報"),
      closedLines: closedRows,
      dismissals: [],
    });
    expect(
      result.pending.map((diff) => [
        diff.key,
        diff.kind,
        diff.classificationChanged,
      ]),
    ).toEqual([
      ["stripe_sale:1", "changed", true],
      ["stripe_refund:1", "changed", true],
      ["stripe_fee:1", "changed", true],
    ]);
  });

  it("チームはそのままで振り分け先の案件だけを変えても区分変更として検知される", () => {
    const source = stripeSource("シンラボ");
    const moved: StripePLSource = {
      ...source,
      mappings: source.mappings.map((mapping) => ({
        ...mapping,
        matter_id: 6,
        matters: { title: "別の案件", team: "シンラボ" },
      })),
    };
    const result = diffClosingLines({
      liveLines: buildLiveMonthLines({ ...empty, stripe: moved }),
      closedLines: closedRows,
      dismissals: [],
    });
    expect(
      result.pending.map((diff) => [diff.key, diff.classificationChanged]),
    ).toEqual([
      ["stripe_sale:1", true],
      ["stripe_refund:1", true],
      ["stripe_fee:1", true],
    ]);
  });

  it("未振り分けに戻すと削除として検知され、理由は stripe_excluded", () => {
    const unassigned: PLMonthLines = { ...liveLines(), stripe: [] };
    const result = annotateDiffMoves(
      diffClosingLines({
        liveLines: unassigned,
        closedLines: closedRows,
        dismissals: [],
      }),
      {
        liveLocations: new Map(),
        otherClosedMonths: new Map(),
        closedMonths: new Set(),
      },
    );
    expect(result.pending.map((diff) => diff.removedReason)).toEqual([
      "stripe_excluded",
      "stripe_excluded",
      "stripe_excluded",
    ]);
    // Revenue loses sale + refund, ordinary profit also loses the fee.
    const impact = computeDiffImpact(
      {
        revenueTotal: 4000,
        matterCostTotal: 0,
        grossProfitTotal: 4000,
        ordinaryProfit: 3820,
      },
      result.pending,
    );
    expect(impact.revenue.after).toBe(0);
    expect(impact.grossProfit.after).toBe(0);
    expect(impact.ordinaryProfit.after).toBe(0);
  });

  it("確定後に届いた手数料は追加として検知され、反映で確定明細に入る", () => {
    const withoutFee = monthLinesToClosingRows(liveLines()).filter(
      (row) => row.source_type !== "stripe_fee",
    );
    const result = diffClosingLines({
      liveLines: liveLines(),
      closedLines: withoutFee,
      dismissals: [],
    });
    expect(result.pending.map((diff) => [diff.key, diff.kind])).toEqual([
      ["stripe_fee:1", "added"],
    ]);
    const payload = buildApplyPayload(liveLines(), [
      { sourceType: "stripe_fee", sourceId: 1 },
    ]);
    expect(payload.upsertLines.stripe).toEqual([
      expect.objectContaining({ sourceType: "stripe_fee", amount: 180 }),
    ]);
    expect(payload.deleteKeys).toEqual([]);
  });

  it("Stripe の種別も反映・見送りのキーとして受け付ける", () => {
    expect(
      sanitizeDiffKeys([
        { sourceType: "stripe_sale", sourceId: 1 },
        { sourceType: "stripe_refund", sourceId: 1 },
      ]),
    ).toHaveLength(2);
    expect(
      sanitizeDiffKeys([{ sourceType: "stripe_other", sourceId: 1 }]),
    ).toBeNull();
  });
});

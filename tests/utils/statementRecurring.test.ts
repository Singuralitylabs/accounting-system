import { describe, expect, it } from "vitest";
import type { InboxItem, PastDecision } from "@/app/utils/statementInbox";
import {
  bookedAmount,
  buildLinkSuggestions,
  linkDifference,
  nearestPaymentMonth,
  paymentMonthsAround,
  toStatementLink,
  validateLink,
  type LinkDraft,
  type LinkableCost,
} from "@/app/utils/statementRecurring";

const item = (overrides: Partial<InboxItem> = {}): InboxItem => ({
  id: 1,
  importId: 1,
  sourceId: 1,
  sourceName: "サンプル銀行",
  sourceKind: "bank",
  sourcePaymentMethod: "銀行振込",
  entryType: "expense",
  itemDate: "2026-12-01",
  payee: "フドウサン",
  amount: 165000,
  ...overrides,
});

const cost = (overrides: Partial<LinkableCost> = {}): LinkableCost => ({
  id: 10,
  name: "オフィス家賃",
  price: 150000,
  start_month: "2026-01-01",
  end_month: null,
  payment_cycle: "monthly",
  adjustments: [],
  linkedLines: [],
  ...overrides,
});

const pastLink = (
  itemDate: string,
  month: string,
  overrides: Partial<PastDecision> = {},
): PastDecision => ({
  sourceId: 1,
  itemDate,
  entryType: "expense",
  payee: "フドウサン",
  amount: 165000,
  taxRate: 10,
  decidedAt: `${itemDate}T00:00:00Z`,
  entry: null,
  link: { recurringCostId: 10, month },
  ...overrides,
});

const pastEntry = (): PastDecision =>
  pastLink("2026-11-01", "2026-11", {
    link: null,
    entry: {
      category: "家賃",
      description: "家賃",
      billing_target: null,
      manager_id: 1,
      team: null,
      payment_method: "銀行振込",
      entry_date: "2026-11-01",
      billing_amount: null,
      expense_amount: 150000,
    },
  });

const suggest = (
  target: InboxItem,
  recurringCosts: LinkableCost[],
  decisions: PastDecision[] = [],
) =>
  buildLinkSuggestions([target], { decisions, recurringCosts }).get(target.id);

describe("対象月", () => {
  it("適用期間内の支払月だけを挙げる", () => {
    expect(
      paymentMonthsAround(
        cost({
          payment_cycle: "quarterly",
          start_month: "2026-04-01",
          end_month: "2026-12-01",
        }),
        "2026-12-05",
      ),
    ).toEqual(["2026-04", "2026-07", "2026-10"]);
  });

  it("明細の日付に一番近い支払月を選び、同じ近さなら前の月にする", () => {
    const yearly = cost({
      payment_cycle: "yearly",
      start_month: "2025-09-01",
    });
    expect(nearestPaymentMonth(yearly, "2026-10-02")).toBe("2026-09");
    expect(nearestPaymentMonth(yearly, "2026-03-02")).toBe("2025-09");
    expect(nearestPaymentMonth(cost(), "2026-12-31")).toBe("2026-12");
  });
});

describe("差額", () => {
  it("実績額の修正を含めた、その月の計上額と比べる", () => {
    const adjusted = cost({
      adjustments: [{ month: "2026-12", amount: 5000 }],
    });
    expect(bookedAmount(adjusted, "2026-12")).toBe(155000);
    expect(bookedAmount(adjusted, "2026-11")).toBe(150000);
    expect(linkDifference(170500, 10, 155000)).toBe(0);
    expect(linkDifference(170500, 10, 150000)).toBe(5000);
    expect(linkDifference(150000, 10, 150000)).toBe(-13636);
  });

  it("税の端数だけの違いは差額にしない", () => {
    // 1,005 * 1.1 = 1,105.5
    expect(linkDifference(1105, 10, 1005)).toBe(0);
    expect(linkDifference(1106, 10, 1005)).toBe(0);
  });
});

describe("buildLinkSuggestions", () => {
  it("前回結び付けた定期費用の翌月分で金額も一致すれば、確認のみにする", () => {
    const linked = cost({
      linkedLines: [{ month: "2026-11", payee: "フドウサン" }],
    });
    expect(
      suggest(item(), [linked], [pastLink("2026-11-01", "2026-11")]),
    ).toEqual({
      recurringCostId: 10,
      month: "2026-12",
      taxRate: 10,
      basis: "past",
      isReady: true,
      needsMonthCheck: false,
    });
    expect(
      suggest(
        item({ amount: 170500 }),
        [linked],
        [pastLink("2026-11-01", "2026-11")],
      ),
    ).toMatchObject({ month: "2026-12", isReady: false });
  });

  it("翌月に支払う定期費用は、前回と同じだけずらした月にする", () => {
    const linked = cost({
      linkedLines: [{ month: "2026-10", payee: "フドウサン" }],
    });
    expect(
      suggest(item(), [linked], [pastLink("2026-11-01", "2026-10")]),
    ).toMatchObject({ month: "2026-11", isReady: true });
  });

  it("月が続いていないときは、対象月の確認を求める", () => {
    // Paid on Oct 31, then the Nov payment slipped to Dec 1 over a holiday.
    const linked = cost({
      linkedLines: [{ month: "2026-10", payee: "フドウサン" }],
    });
    expect(
      suggest(item(), [linked], [pastLink("2026-10-31", "2026-10")]),
    ).toMatchObject({
      month: "2026-12",
      isReady: false,
      needsMonthCheck: true,
    });
  });

  it("続く 2 か月分の明細は、それぞれの月に結び付ける", () => {
    const linked = cost({
      linkedLines: [{ month: "2026-10", payee: "フドウサン" }],
    });
    const suggestions = buildLinkSuggestions(
      [item({ id: 2 }), item({ id: 1, itemDate: "2026-11-01" })],
      {
        decisions: [pastLink("2026-10-01", "2026-10")],
        recurringCosts: [linked],
      },
    );
    expect(suggestions.get(1)).toMatchObject({
      month: "2026-11",
      isReady: true,
    });
    expect(suggestions.get(2)).toMatchObject({
      month: "2026-12",
      isReady: true,
    });
  });

  it("同じ支払先に定期費用が複数あれば、金額が一致するものを選ぶ", () => {
    const other = cost({ id: 11, name: "駐車場", price: 20000 });
    expect(
      suggest(
        item({ amount: 22000 }),
        [cost(), other],
        [
          pastLink("2026-11-02", "2026-11"),
          pastLink("2026-11-01", "2026-11", {
            link: { recurringCostId: 11, month: "2026-11" },
          }),
        ],
      ),
    ).toMatchObject({ recurringCostId: 11, basis: "past" });
  });

  it("初めての支払先は名前、金額の順に探し、確認のみにはしない", () => {
    const slack = cost({ id: 11, name: "Slack", price: 8000 });
    expect(
      suggest(item({ payee: "SLACK T01", amount: 9900 }), [cost(), slack]),
    ).toMatchObject({ recurringCostId: 11, basis: "name", isReady: false });
    expect(suggest(item(), [slack, cost()])).toMatchObject({
      recurringCostId: 10,
      basis: "amount",
      isReady: false,
    });
    expect(suggest(item({ amount: 1234 }), [slack, cost()])).toBeUndefined();
  });

  it("支払月でない時期や、結び付け済みの月は、金額の一致だけでは候補にしない", () => {
    expect(
      suggest(item(), [
        cost({ payment_cycle: "yearly", start_month: "2026-06-01" }),
      ]),
    ).toBeUndefined();
    expect(
      suggest(item(), [
        cost({ linkedLines: [{ month: "2026-12", payee: "x" }] }),
      ]),
    ).toBeUndefined();
  });

  it("金額だけで候補にした別の明細があっても、本来の明細は確認のみのままにする", () => {
    const linked = cost({
      linkedLines: [{ month: "2026-11", payee: "フドウサン" }],
    });
    const suggestions = buildLinkSuggestions(
      [
        item({ id: 1, payee: "別の店" }),
        item({ id: 2, itemDate: "2026-12-27" }),
      ],
      {
        decisions: [pastLink("2026-11-27", "2026-11")],
        recurringCosts: [linked],
      },
    );
    expect(suggestions.get(1)).toMatchObject({ basis: "amount" });
    expect(suggestions.get(2)).toMatchObject({
      month: "2026-12",
      isReady: true,
    });
  });

  it("前回は経理追加収支に登録した支払先には、候補を出さない", () => {
    expect(suggest(item(), [cost()], [pastEntry()])).toBeUndefined();
  });

  it("前回は対象外にした支払先でも、候補を出す", () => {
    expect(
      suggest(
        item(),
        [cost()],
        [pastLink("2026-11-01", "2026-11", { link: null })],
      ),
    ).toMatchObject({ basis: "amount" });
  });

  it("収入と返金には候補を出さない", () => {
    expect(suggest(item({ entryType: "income" }), [cost()])).toBeUndefined();
    expect(suggest(item({ amount: -165000 }), [cost()])).toBeUndefined();
  });
});

describe("承認の内容", () => {
  const draft: LinkDraft = {
    recurringCostId: 10,
    month: "2026-12",
    taxRate: 10,
    adjustActual: false,
  };

  it("同じ月に結び付く明細がほかにあれば拒否する", () => {
    expect(validateLink(draft, cost(), new Set())).toBeNull();
    expect(validateLink(draft, cost(), new Set(["10:2026-12"]))).toContain(
      "二重払い",
    );
    expect(
      validateLink(
        draft,
        cost({ linkedLines: [{ month: "2026-12", payee: "A社" }] }),
        new Set(),
      ),
    ).toContain("A社");
    expect(validateLink(draft, undefined, new Set())).toContain("定期費用");
    expect(
      validateLink({ ...draft, month: null }, cost(), new Set()),
    ).toContain("対象月");
  });

  it("実績額は、選んだときだけ税別で送る", () => {
    expect(toStatementLink(item(), draft)).toMatchObject({
      recurring_month: "2026-12-01",
      actual_amount: null,
    });
    expect(
      toStatementLink(item({ amount: 170500 }), {
        ...draft,
        adjustActual: true,
      }),
    ).toMatchObject({ actual_amount: 155000 });
  });
});

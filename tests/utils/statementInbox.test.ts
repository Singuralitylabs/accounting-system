import { describe, expect, it } from "vitest";
import {
  buildSuggestions,
  findDuplicateWarnings,
  payeeKey,
  statementHistoryStart,
  taxExcludedAmount,
  toRegistration,
  validateDraft,
  type InboxDraft,
  type InboxItem,
  type InboxReferences,
  type KnownLine,
  type ManualEntry,
  type PastDecision,
} from "@/app/utils/statementInbox";

const item = (overrides: Partial<InboxItem> = {}): InboxItem => ({
  id: 1,
  importId: 1,
  sourceId: 1,
  sourceName: "サンプルカード",
  sourceKind: "card",
  sourcePaymentMethod: "クレジットカード",
  entryType: "expense",
  itemDate: "2026-12-05",
  payee: "SAMPLE CLOUD",
  amount: 13200,
  ...overrides,
});

const pastEntry = {
  category: "通信費",
  description: "クラウド利用料 11月分",
  billing_target: null,
  manager_id: 3,
  team: "事務局",
  payment_method: "口座引き落とし",
  entry_date: "2026-11-05",
  billing_amount: null,
  expense_amount: 13200,
};

const decision = (overrides: Partial<PastDecision> = {}): PastDecision => ({
  sourceId: 1,
  itemDate: "2026-11-05",
  entryType: "expense",
  payee: "SAMPLE CLOUD",
  amount: 13200,
  taxRate: 0,
  decidedAt: "2026-11-30T00:00:00Z",
  entry: pastEntry,
  link: null,
  ...overrides,
});

const manualEntry = (overrides: Partial<ManualEntry> = {}): ManualEntry => ({
  ...pastEntry,
  id: 9,
  entry_type: "expense",
  billing_amount: null,
  expense_amount: 12000,
  ...overrides,
});

const references = (
  overrides: Partial<InboxReferences> = {},
): InboxReferences => ({
  decisions: [],
  knownLines: [],
  manualEntries: [],
  costs: [],
  businesses: [],
  recurringCosts: [],
  stripePayouts: [],
  cardSourceNames: [],
  ...overrides,
});

const suggest = (target: InboxItem, refs: Partial<InboxReferences> = {}) =>
  buildSuggestions([target], references(refs)).get(target.id)!;

describe("taxExcludedAmount", () => {
  it.each([
    [1100, 10, 1000],
    [1080, 8, 1000],
    [1000, 0, 1000],
    [999, 10, 909],
    [-1100, 10, -1000],
  ] as const)("税込 %d 円・税率 %d%% → 税別 %d 円", (amount, rate, net) => {
    expect(taxExcludedAmount(amount, rate)).toBe(net);
  });
});

describe("payeeKey", () => {
  it("数字・記号・空白・大文字小文字・全角半角の違いを無視する", () => {
    expect(payeeKey("Sample Cloud 202611")).toBe(
      payeeKey("ＳＡＭＰＬＥ　ＣＬＯＵＤ"),
    );
    expect(payeeKey("ﾐﾎﾝｽﾄｱ-123")).toBe(payeeKey("ミホンストア 45"));
  });

  it("文字が残らないときは元の内容で比べる", () => {
    expect(payeeKey("123")).toBe("123");
  });
});

describe("buildSuggestions", () => {
  it("同じ支払先の前回の登録から、分類・チーム・責任者・税率・決済方法を引き継ぐ", () => {
    const result = suggest(item({ payee: "Sample Cloud 12" }), {
      decisions: [decision()],
    });
    expect(result.basis).toBe("past");
    expect(result.draft).toEqual({
      category: "通信費",
      entryDate: "2026-12-05",
      description: "クラウド利用料 12月分",
      billingTarget: null,
      managerId: 3,
      team: "事務局",
      taxRate: 0,
      netAmount: 13200,
      paymentMethod: "口座引き落とし",
    });
  });

  const shiftMonth = (description: string, from: string, to: string) => {
    const result = suggest(item({ itemDate: to }), {
      decisions: [
        decision({ itemDate: from, entry: { ...pastEntry, description } }),
      ],
    });
    return [
      result.draft.description,
      result.checks.includes("内容の月を確認してください"),
    ];
  };

  it.each([
    ["2026年12月分 AWS", "2026-12-05", "2027-01-05", "2027年1月分 AWS"],
    ["11月分 AWS", "2026-12-05", "2027-01-05", "12月分 AWS"],
    ["サーバー代 １１月分", "2026-11-05", "2026-12-05", "サーバー代 12月分"],
    ["令和8年12月度", "2026-12-05", "2027-01-05", "令和9年1月度"],
    ["サービス365 11月分", "2026-11-05", "2026-12-05", "サービス365 12月分"],
    ["３か月プラン", "2026-12-05", "2027-01-05", "３か月プラン"],
  ])(
    "内容の月を進んだ月数だけ動かす: %s（%s → %s）",
    (description, from, to, expected) => {
      expect(shiftMonth(description, from, to)).toEqual([expected, false]);
    },
  );

  it.each([
    "12月31日締め",
    "1〜3月分",
    "10・11月分",
    "10月分・11月分",
    "10月分〜11月分",
    "2026/11月分",
    "11月分（12月末払い）",
    "11月分（10/21-11/20）",
    "11 月分",
    "十一月分",
    "AWS 2026-11",
    "2026年度 年会費",
    "11月分（10.21〜11.20）",
    "FY2026 11月分",
    "2026 11月分",
  ])("月が確実に分からない内容は変えず、確認を求める: %s", (description) => {
    expect(shiftMonth(description, "2026-11-05", "2026-12-05")).toEqual([
      description,
      true,
    ]);
  });

  it("前回から 1 か月・12 か月以外のときは、内容の月の確認を求める", () => {
    // The January withdrawal slipped to February because of a weekend.
    expect(shiftMonth("12月分", "2026-12-31", "2027-02-01")).toEqual([
      "2月分",
      true,
    ]);
    expect(shiftMonth("11月分", "2026-11-03", "2026-11-28")).toEqual([
      "11月分",
      true,
    ]);
    expect(shiftMonth("1月分", "2027-01-05", "2026-12-05")).toEqual([
      "12月分",
      true,
    ]);
    expect(shiftMonth("2026年4月分", "2026-04-05", "2027-04-05")).toEqual([
      "2027年4月分",
      false,
    ]);
  });

  it("月の確認が必要な明細より後の、同じ支払先の明細も確認を求める", () => {
    const lines = [
      item({ id: 1, itemDate: "2027-01-28" }),
      item({ id: 2, itemDate: "2026-12-28" }),
      item({ id: 3, itemDate: "2027-01-28", payee: "別の店" }),
    ];
    // November's payment slipped to December 1, so December has two.
    const result = buildSuggestions(lines, {
      manualEntries: [],
      decisions: [
        decision({
          itemDate: "2026-12-01",
          entry: { ...pastEntry, entry_date: "2026-12-01" },
        }),
      ],
    });
    expect([1, 2, 3].map((id) => result.get(id)?.checks)).toEqual([
      ["内容の月を確認してください"],
      ["内容の月を確認してください"],
      [],
    ]);
  });

  it("前回の税別の金額が税率どおりの計算と違えば、金額の確認を求める", () => {
    const checks = (expense_amount: number, taxRate: number) =>
      suggest(item(), {
        decisions: [
          decision({ taxRate, entry: { ...pastEntry, expense_amount } }),
        ],
      }).checks;
    expect(checks(12000, 10)).toEqual([]);
    expect(checks(12100, 10)).toEqual([
      "前回は税別の金額を直しています。金額を確認してください",
    ]);
  });

  it("計上日を翌月に変えて登録した明細でも、内容の月は明細の日付を基準に進める", () => {
    const result = suggest(item({ itemDate: "2026-12-28" }), {
      decisions: [
        decision({
          itemDate: "2026-11-28",
          entry: { ...pastEntry, entry_date: "2026-12-01" },
        }),
      ],
    });
    expect(result.draft.description).toBe("クラウド利用料 12月分");
    expect(result.checks).toEqual([
      "前回は計上月を変えています。計上日を確認してください",
    ]);
  });

  it("別のカード・口座で払っていた支払先は、今回の取り込み元の決済方法にする", () => {
    const result = suggest(item({ sourceId: 2 }), { decisions: [decision()] });
    expect(result.draft.category).toBe("通信費");
    expect(result.draft.paymentMethod).toBe("クレジットカード");
    // A newer payment from another source does not hide this source's own registration.
    const mixed = suggest(item(), {
      decisions: [
        decision(),
        decision({
          sourceId: 2,
          decidedAt: "2026-12-01T00:00:00Z",
          entry: { ...pastEntry, payment_method: "銀行振込" },
        }),
      ],
    });
    expect(mixed.draft.paymentMethod).toBe("口座引き落とし");
  });

  it("複数あるときは一番新しい判断を使う", () => {
    const result = suggest(item(), {
      decisions: [
        decision({ decidedAt: "2026-11-30T00:00:00Z" }),
        decision({
          decidedAt: "2026-10-30T00:00:00Z",
          entry: { ...pastEntry, category: "会議費" },
        }),
      ],
    });
    expect(result.draft.category).toBe("通信費");
  });

  it("まとめて承認した明細どうしでは、日付が新しい明細の登録を使う", () => {
    const older = decision({
      itemDate: "2026-10-05",
      entry: { ...pastEntry, category: "会議費", entry_date: "2026-10-05" },
    });
    for (const decisions of [
      [older, decision()],
      [decision(), older],
    ]) {
      expect(suggest(item(), { decisions }).draft.category).toBe("通信費");
    }
  });

  it("前回請求先を空にした支払先は、空のままにする", () => {
    const income = item({ entryType: "income" });
    expect(suggest(income).draft.billingTarget).toBe("SAMPLE CLOUD");
    expect(
      suggest(income, { decisions: [decision({ entryType: "income" })] }).draft
        .billingTarget,
    ).toBeNull();
  });

  it("前回対象外にした支払先は、その旨を返して候補を埋めない", () => {
    const result = suggest(item(), { decisions: [decision({ entry: null })] });
    expect(result.previouslyExcluded).toBe(true);
    expect(result.basis).toBe("none");
    expect(result.draft.category).toBe("");
  });

  it("収入と支出の判断は混ぜない", () => {
    expect(
      suggest(item({ entryType: "income" }), { decisions: [decision()] }).basis,
    ).toBe("none");
  });

  it("明細からの登録がなければ、手入力の経理追加収支の内容から探す", () => {
    const result = suggest(item({ payee: "SAMPLE CLOUD JAPAN" }), {
      manualEntries: [manualEntry({ description: "Sample Cloud" })],
    });
    expect(result.basis).toBe("manual");
    expect(result.draft.team).toBe("事務局");
  });

  it("前回の登録が旧分類「その他経費」なら「その他」を提案する", () => {
    const result = suggest(item(), {
      decisions: [
        decision({ entry: { ...pastEntry, category: "その他経費" } }),
      ],
    });
    expect(result.draft.category).toBe("その他");
  });

  it("初めての支払先は分類・チーム・責任者を空のままにし、税率は 10% で計算する", () => {
    const result = suggest(item());
    expect(result.basis).toBe("none");
    expect(result.draft).toMatchObject({
      category: "",
      team: undefined,
      managerId: null,
      taxRate: 10,
      netAmount: 12000,
      description: "SAMPLE CLOUD",
      paymentMethod: "クレジットカード",
    });
  });

  it("前回が全体共通なら、チームは未選択ではなく全体共通になる", () => {
    const result = suggest(item(), {
      decisions: [decision({ entry: { ...pastEntry, team: null } })],
    });
    expect(result.draft.team).toBeNull();
  });

  it("最後に定期費用へ結び付けた支払先でも、経理追加収支の内容は前回の登録から入れて確認を求める", () => {
    const { draft, basis, checks } = suggest(item(), {
      decisions: [
        decision(),
        decision({
          itemDate: "2026-11-20",
          decidedAt: "2026-12-01T00:00:00Z",
          entry: null,
          link: { recurringCostId: 1, month: "2026-11" },
        }),
      ],
    });
    expect(basis).toBe("past");
    expect(draft.category).toBe("通信費");
    expect(checks).toContain("前回は定期費用に結び付けた支払先です");
  });
});

describe("findDuplicateWarnings", () => {
  const bankExpense = item({
    sourceKind: "bank",
    sourceName: "サンプル銀行",
    payee: "ミホンデザイン",
    amount: 55000,
  });
  const bankIncome = item({
    ...bankExpense,
    entryType: "income",
    payee: "カ)ミホン",
  });

  it("疑いがなければ空", () => {
    expect(findDuplicateWarnings(item(), references())).toEqual([]);
  });

  it("別の回に取り込んだ同じ日付・金額の明細があれば、内容が違っても知らせる", () => {
    const target = item({ id: 10, importId: 2 });
    const warn = (overrides: Partial<KnownLine>) =>
      findDuplicateWarnings(
        target,
        references({
          knownLines: [
            {
              ...item(),
              payee: "別の表記",
              status: "registered",
              ...overrides,
            },
          ],
        }),
      );
    expect(warn({})).toEqual([
      "別の回に取り込んだ明細「別の表記」（承認済み）と日付・金額が一致します",
    ]);
    expect(warn({ status: "pending" })).toHaveLength(1);
    // The earlier of two pending lines is not the suspect one.
    expect(warn({ status: "pending", importId: 3 })).toEqual([]);
    expect(warn({ importId: 2 })).toEqual([]);
    expect(warn({ sourceId: 2 })).toEqual([]);
    expect(warn({ sourceId: 2, payee: "Sample Cloud 9" })).toHaveLength(1);
    expect(warn({ amount: 1 })).toEqual([]);
  });

  it("案件の費用と金額（税別→税込）が一致すれば知らせる", () => {
    const cost = {
      name: "デザイン費",
      price: 50000,
      withholding: false,
      date: "2026-11-30",
      matterTitle: "見本サイト制作",
    };
    expect(
      findDuplicateWarnings(bankExpense, references({ costs: [cost] })),
    ).toEqual(["案件「見本サイト制作」の費用（デザイン費）と金額が一致します"]);
    expect(
      findDuplicateWarnings(
        bankExpense,
        references({ costs: [{ ...cost, date: "2026-06-30" }] }),
      ),
    ).toEqual([]);
  });

  it("源泉徴収ありの費用は、差し引いた振込額と比べる", () => {
    const warnings = findDuplicateWarnings(
      { ...bankExpense, amount: 55000 - 5105 },
      references({
        costs: [
          {
            name: "講師料",
            price: 50000,
            withholding: true,
            date: "2026-12-01",
            matterTitle: "見本講座",
          },
        ],
      }),
    );
    expect(warnings).toHaveLength(1);
  });

  it("案件の売上と一致する入金を知らせる", () => {
    expect(
      findDuplicateWarnings(
        bankIncome,
        references({
          businesses: [
            {
              name: "見本商事",
              amount: 50000,
              date: "2026-12-10",
              matterTitle: "見本案件",
            },
          ],
        }),
      ),
    ).toEqual(["案件「見本案件」の売上（見本商事）と金額が一致します"]);
  });

  it("定期費用は、適用期間内で金額か名前が一致すれば知らせる", () => {
    const recurring = {
      name: "Sample Cloud",
      price: 1,
      start_month: "2026-04-01",
      end_month: null as string | null,
    };
    expect(
      findDuplicateWarnings(
        item(),
        references({ recurringCosts: [recurring] }),
      ),
    ).toHaveLength(1);
    expect(
      findDuplicateWarnings(
        item(),
        references({
          recurringCosts: [{ ...recurring, end_month: "2026-11-01" }],
        }),
      ),
    ).toEqual([]);
  });

  it("銀行からのカードの引き落としを知らせ、デビット払いは知らせない", () => {
    const refs = references({ cardSourceNames: ["ミホンペイ（代表）"] });
    const warn = (payee: string) =>
      findDuplicateWarnings({ ...bankExpense, payee }, refs);
    expect(warn("サンプルカード")).toHaveLength(1);
    expect(warn("ミホンペイ（代表）")).toHaveLength(1);
    expect(warn("VISAデビット ミホン書店")).toEqual([]);
    // Spellings of bank statements: "-" for the long vowel and no small kana.
    expect(warn("ﾐﾎﾝｶ-ﾄﾞ (ｶ")).toHaveLength(1);
    expect(warn("ｶ)ｼﾞｴ-ｼ-ﾋﾞ-")).toHaveLength(1);
    expect(warn("VISAﾃﾞﾋﾞﾂﾄ ﾐﾎﾝｼﾖﾃﾝ")).toEqual([]);
    // The bare word is an ATM withdrawal with the cash card.
    expect(warn("ｶ-ﾄﾞ")).toEqual([]);
    expect(warn("キャッシュカード 0123")).toEqual([]);
    expect(
      findDuplicateWarnings(
        { ...bankExpense, payee: "ﾐﾎﾝﾍﾟｲｶﾝﾊﾟﾆ-" },
        references({ cardSourceNames: ["ミホンペイカンパニー"] }),
      ),
    ).toHaveLength(1);
    // Card statements themselves are never card payments.
    expect(
      findDuplicateWarnings(item({ payee: "ポストカード店" }), refs),
    ).toEqual([]);
  });

  it("Stripe の入金と同額・近い日付の入金を知らせる", () => {
    const refs = (date: string) =>
      references({ stripePayouts: [{ amount: 55000, date }] });
    expect(findDuplicateWarnings(bankIncome, refs("2026-12-04"))).toEqual([
      "Stripe の入金の可能性があります",
    ]);
    expect(findDuplicateWarnings(bankIncome, refs("2026-11-20"))).toEqual([]);
  });

  it("同じ月に手入力した経理追加収支と同額なら知らせ、前月の分は知らせない", () => {
    const warn = (entry_date: string) =>
      findDuplicateWarnings(
        item({ itemDate: "2026-12-20" }),
        references({ manualEntries: [manualEntry({ entry_date })] }),
      );
    expect(warn("2026-12-01")).toHaveLength(1);
    expect(warn("2026-11-20")).toEqual([]);
  });
});

describe("validateDraft と toRegistration", () => {
  const draft: InboxDraft = {
    category: "通信費",
    entryDate: "2026-12-05",
    description: " クラウド ",
    billingTarget: null,
    managerId: 3,
    team: null,
    taxRate: 10,
    netAmount: 12000,
    paymentMethod: "クレジットカード",
  };

  it("必須の項目がそろっていれば登録できる", () => {
    expect(validateDraft(item(), draft)).toBeNull();
  });

  it.each([
    [{ category: "" }, "分類"],
    [{ team: undefined }, "チーム"],
    [{ managerId: null }, "責任者"],
    [{ entryDate: null }, "計上日"],
    [{ description: " " }, "内容"],
    [{ netAmount: null }, "金額"],
    [{ netAmount: 0 }, "金額"],
    [{ netAmount: 13201 }, "金額"],
    [{ netAmount: -12000 }, "金額"],
    [{ paymentMethod: null }, "決済方法"],
  ])("%o では登録できない", (updates, word) => {
    expect(validateDraft(item(), { ...draft, ...updates })).toContain(word);
  });

  it("支出は経費、収入は請求額として登録する", () => {
    expect(toRegistration(item(), draft)).toMatchObject({
      item_id: 1,
      description: "クラウド",
      expense_amount: 12000,
      billing_amount: null,
      payment_method: "クレジットカード",
    });
    expect(
      toRegistration(item({ entryType: "income" }), {
        ...draft,
        billingTarget: "見本商事",
      }),
    ).toMatchObject({
      expense_amount: null,
      billing_amount: 12000,
      payment_method: null,
      billing_target: "見本商事",
    });
  });
});

describe("statementHistoryStart", () => {
  it("15 か月前の月初を返す", () => {
    expect(statementHistoryStart("2026-12")).toBe("2025-09-01");
  });
});

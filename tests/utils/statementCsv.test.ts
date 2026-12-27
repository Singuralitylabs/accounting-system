import { describe, expect, it } from "vitest";
import {
  decodeCsv,
  detectHeader,
  extractStatementLines,
  guessMapping,
  isStatementLine,
  matchesSavedLayout,
  parseCsv,
  parseStatementAmount,
  parseStatementDate,
  parseStatementMapping,
} from "@/app/utils/statementCsv";

describe("decodeCsv", () => {
  it("UTF-8（BOM 付き）と Shift_JIS を自動で判別する", () => {
    expect(
      decodeCsv(new Uint8Array([0xef, 0xbb, 0xbf, 0xe6, 0x97, 0xa5])),
    ).toBe("日");
    // "日付" in Shift_JIS.
    expect(decodeCsv(new Uint8Array([0x93, 0xfa, 0x95, 0x74]))).toBe("日付");
  });
});

describe("parseCsv", () => {
  it("引用符内のカンマ・改行・二重の引用符を 1 つのセルとして読む", () => {
    expect(parseCsv('a,"1,980","x\ny","say ""hi"""\r\nb,2\n')).toEqual([
      ["a", "1,980", "x\ny", 'say "hi"'],
      ["b", "2"],
    ]);
  });

  it("空行を除き、末尾の改行がなくても最後の行を読む", () => {
    expect(parseCsv("a,b\n\n,\nc,d")).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
  });
});

describe("parseStatementDate", () => {
  it.each([
    ["2026/11/5", "2026-11-05"],
    ["2026-11-05", "2026-11-05"],
    ["2026年11月5日", "2026-11-05"],
    ["20261105", "2026-11-05"],
    ["２０２６/１１/０５", "2026-11-05"],
    ["2026/11/05 10:30", "2026-11-05"],
    ["R8.11.5", "2026-11-05"],
    ["令和8年11月5日", "2026-11-05"],
  ])("%s を読む", (value, expected) => {
    expect(parseStatementDate(value)).toBe(expected);
  });

  it.each(["", "合計", "2026/02/30", "08/11/05", "1980", "2026/13/01"])(
    "日付でない値（%s）は null",
    (value) => {
      expect(parseStatementDate(value)).toBeNull();
    },
  );
});

describe("parseStatementAmount", () => {
  it.each([
    ["1,980", 1980],
    ["¥1,980", 1980],
    ["1980円", 1980],
    ["-500", -500],
    ["+5,000", 5000],
    ["△500", -500],
    ["(500)", -500],
    ["\u2212500", -500],
    ["1,234-", -1234],
    ["１，９８０", 1980],
    ["1980.00", 1980],
    ["0", 0],
  ])("%s を読む", (value, expected) => {
    expect(parseStatementAmount(value)).toBe(expected);
  });

  it.each(["", "-", "AWS", "12.5", "1回払い", "(500"])(
    "金額でない値（%s）は null",
    (value) => {
      expect(parseStatementAmount(value)).toBeNull();
    },
  );
});

const bankCsv = parseCsv(
  [
    "口座番号,1234567",
    "照会期間,2026/11/01,2026/11/30",
    "取引日,お引出し,お預入れ,お取り扱い内容,残高",
    '2026/11/05,"11,000",,ｶ)ｻﾝﾌﾟﾙ,"89,000"',
    '2026/11/10,,"55,000",ﾌﾘｺﾐ ﾐﾎﾝ,"144,000"',
    "合計,11000,55000,,",
  ].join("\n"),
);
const cardCsv = parseCsv(
  [
    "見本 太郎　様,1234-****-****-5678,サンプルカード",
    "2026/11/03,ＳＡＭＰＬＥ　ＣＬＯＵＤ,13200,１,１,13200,",
    "2026/11/20,見本書店,-1100,１,１,-1100,",
    ",,,,,12100,",
  ].join("\n"),
);

describe("guessMapping と extractStatementLines", () => {
  it("「預かり金額」を入金の列と推測する", () => {
    const rows = parseCsv(
      "日付,摘要,支払い金額,預かり金額,差引残高\n2026/11/05,ミホン,,1000,1000",
    );
    expect(guessMapping(rows, "bank")).toMatchObject({
      withdrawalColumn: 2,
      depositColumn: 3,
    });
  });

  it("見出し付きの銀行 CSV: 出金は支出、入金は収入として読み、前書きと合計行を除く", () => {
    const mapping = guessMapping(bankCsv, "bank");
    expect(mapping).toMatchObject({
      dateColumn: 0,
      payeeColumns: [3],
      amountColumn: null,
      withdrawalColumn: 1,
      depositColumn: 2,
    });
    expect(extractStatementLines(bankCsv, mapping, "bank")).toEqual({
      lines: [
        {
          entryType: "expense",
          itemDate: "2026-11-05",
          payee: "カ)サンプル",
          amount: 11000,
        },
        {
          entryType: "income",
          itemDate: "2026-11-10",
          payee: "フリコミ ミホン",
          amount: 55000,
        },
      ],
      skipped: ["合計, 11000, 55000, , "],
    });
  });

  it("見出しのないカード CSV: 列を中身から推測し、返金はマイナスの支出にする", () => {
    const mapping = guessMapping(cardCsv, "card");
    expect(mapping).toMatchObject({
      dateColumn: 0,
      payeeColumns: [1],
      amountColumn: 2,
      header: null,
    });
    const { lines, skipped } = extractStatementLines(cardCsv, mapping, "card");
    expect(lines).toEqual([
      {
        entryType: "expense",
        itemDate: "2026-11-03",
        payee: "SAMPLE CLOUD",
        amount: 13200,
      },
      {
        entryType: "expense",
        itemDate: "2026-11-20",
        payee: "見本書店",
        amount: -1100,
      },
    ]);
    expect(skipped).toHaveLength(1);
  });

  it("銀行の入出金が 1 列のとき: プラスは収入、マイナスは支出にする", () => {
    const rows = parseCsv(
      "取引日,入出金(円),取引内容\n20261105,-880,手数料\n20261106,1000,利息",
    );
    const mapping = guessMapping(rows, "bank");
    // The header starts with neither a withdrawal nor a deposit title of its own.
    const oneColumn = {
      ...mapping,
      withdrawalColumn: null,
      depositColumn: null,
      amountColumn: 1,
    };
    expect(extractStatementLines(rows, oneColumn, "bank").lines).toMatchObject([
      { entryType: "expense", amount: 880 },
      { entryType: "income", amount: 1000 },
    ]);
  });

  it("出金と入金の両方に金額がある行は読まずに知らせる", () => {
    const rows = parseCsv("2026/11/05,100,200,x");
    const mapping = {
      dateColumn: 0,
      payeeColumns: [3],
      amountColumn: null,
      withdrawalColumn: 1,
      depositColumn: 2,
      header: null,
      columnCount: 4,
    };
    const { lines, skipped } = extractStatementLines(rows, mapping, "bank");
    expect(lines).toEqual([]);
    expect(skipped).toHaveLength(1);
  });
});

describe("matchesSavedLayout", () => {
  it("見出しが同じなら保存した列の対応を使え、変わったら使えない", () => {
    const mapping = guessMapping(bankCsv, "bank");
    expect(detectHeader(bankCsv)?.[0]).toBe("取引日");
    expect(matchesSavedLayout(mapping, bankCsv)).toBe(true);
    const changed = bankCsv.map((row) =>
      row[0] === "取引日" ? ["取引日", "摘要", ...row.slice(1)] : row,
    );
    expect(matchesSavedLayout(mapping, changed)).toBe(false);
  });

  it("見出しに月が入っていて毎月変わる CSV でも、保存した列の対応を使える", () => {
    const csv = (month: string) =>
      parseCsv(
        `利用日,利用店名,利用金額,${month}支払金額\n2026/11/05,X,100,100`,
      );
    const mapping = guessMapping(csv("2026年12月"), "card");
    expect(matchesSavedLayout(mapping, csv("2027年1月"))).toBe(true);

    const numbered = (titles: string) =>
      parseCsv(`利用日,利用店名,${titles}\n2026/11/05,X,100,200`);
    expect(
      matchesSavedLayout(
        guessMapping(numbered("支払金額1,支払金額2"), "card"),
        numbered("支払金額2,支払金額1"),
      ),
    ).toBe(false);
  });

  it("前書きに日付と番号があっても、見出しと列の入れ替わりに気付く", () => {
    const csv = (titles: string) =>
      parseCsv(
        `店番,123,口座番号,1234567,照会日,2026/12/01\n日付,${titles},残高,摘要\n2026/11/05,100,,900,X\n2026/11/06,,50,950,Y`,
      );
    const original = csv("お支払金額,お預り金額");
    const mapping = guessMapping(original, "bank");
    expect(mapping).toMatchObject({
      dateColumn: 0,
      withdrawalColumn: 1,
      depositColumn: 2,
    });
    expect(extractStatementLines(original, mapping, "bank").lines).toHaveLength(
      2,
    );
    expect(matchesSavedLayout(mapping, original)).toBe(true);
    expect(matchesSavedLayout(mapping, csv("お預り金額,お支払金額"))).toBe(
      false,
    );
  });

  it("日本語でない見出し・見出しのない CSV でも、列の変化に気付く", () => {
    const english = parseCsv("Date,Description,Amount\n2026/11/05,X,100");
    const mapping = guessMapping(english, "card");
    expect(mapping).toMatchObject({ payeeColumns: [1], amountColumn: 2 });
    expect(matchesSavedLayout(mapping, english)).toBe(true);
    expect(
      matchesSavedLayout(
        mapping,
        parseCsv("Date,Memo,Amount\n2026/11/05,X,100"),
      ),
    ).toBe(false);

    // A title row with the month is not a header.
    expect(
      detectHeader(parseCsv("ご利用明細,2026年11月分,会員\n2026/11/05,X,100")),
    ).toBeNull();

    const bare = guessMapping(parseCsv("2026/11/05,X,100"), "card");
    expect(matchesSavedLayout(bare, parseCsv("2026/12/05,Y,200"))).toBe(true);
    expect(matchesSavedLayout(bare, parseCsv("2026/12/05,1,Y,200"))).toBe(
      false,
    );
  });
});

describe("parseStatementMapping", () => {
  it("保存した列の対応をそのまま読み、不正な値・金額の列がないものは null", () => {
    const mapping = guessMapping(bankCsv, "bank");
    expect(parseStatementMapping(JSON.parse(JSON.stringify(mapping)))).toEqual(
      mapping,
    );
    expect(parseStatementMapping({ ...mapping, dateColumn: "0" })).toBeNull();
    expect(
      parseStatementMapping({
        ...mapping,
        withdrawalColumn: null,
        depositColumn: null,
      }),
    ).toBeNull();
    expect(parseStatementMapping(null)).toBeNull();
  });
});

describe("isStatementLine", () => {
  const line = {
    entryType: "expense",
    itemDate: "2026-11-05",
    payee: "x",
    amount: 1,
  };
  it("正しい明細だけを受け付ける", () => {
    expect(isStatementLine(line)).toBe(true);
    expect(isStatementLine({ ...line, amount: 0 })).toBe(false);
    expect(isStatementLine({ ...line, amount: 1.5 })).toBe(false);
    expect(isStatementLine({ ...line, itemDate: "2026-02-30" })).toBe(false);
    expect(isStatementLine({ ...line, entryType: "other" })).toBe(false);
    expect(isStatementLine({ ...line, payee: " " })).toBe(false);
  });
});

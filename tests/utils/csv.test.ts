import { describe, expect, it } from "vitest";
import { buildCsv, csvCell } from "@/app/utils/csv";

describe("csvCell", () => {
  it("数値はそのまま、null / undefined は空にする", () => {
    expect(csvCell(-1200)).toBe("-1200");
    expect(csvCell(null)).toBe("");
    expect(csvCell(undefined)).toBe("");
  });

  it("カンマ・ダブルクォート・改行を含む文字列はクォートする", () => {
    expect(csvCell("A, B")).toBe('"A, B"');
    expect(csvCell('5"')).toBe('"5"""');
    expect(csvCell("1行目\n2行目")).toBe('"1行目\n2行目"');
  });

  it("数式として解釈される文字で始まる文字列は先頭に ' を付ける", () => {
    expect(csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvCell("+81")).toBe("'+81");
    expect(csvCell("-")).toBe("'-");
    expect(csvCell("@a")).toBe("'@a");
    expect(csvCell("＝SUM(1)")).toBe("'＝SUM(1)");
    expect(csvCell("＋81")).toBe("'＋81");
    expect(csvCell("\nX")).toBe(`"'\nX"`);
    expect(csvCell("山田")).toBe("山田");
  });
});

describe("buildCsv", () => {
  it("見出しと行を CRLF 区切りで出力する（末尾も CRLF）", () => {
    expect(
      buildCsv(
        ["名前", "金額"],
        [
          ["山田", 100],
          [null, 0],
        ],
      ),
    ).toBe("名前,金額\r\n山田,100\r\n,0\r\n");
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

const { createServerSupabase, getAuthorizedViewer } = vi.hoisted(() => ({
  createServerSupabase: vi.fn(),
  getAuthorizedViewer: vi.fn(),
}));
vi.mock("@/app/utils/supabase/clients", () => ({ createServerSupabase }));
vi.mock("@/app/utils/supabase/viewerAccess", () => ({ getAuthorizedViewer }));

import type { StatementRegistration } from "@/app/utils/statementInbox";
import type { StatementLink } from "@/app/utils/statementRecurring";
import {
  cancelStatementImport,
  importStatement,
  approveStatementItems,
  setStatementItemsExcluded,
  unlinkStatementItem,
} from "@/app/utils/supabase/statementImports";

type Result = {
  data?: unknown;
  error?: { message: string; code?: string } | null;
};

// Chainable PostgREST stand-in: every chain resolves with `table`, rpc with `rpc`.
const setup = ({ table = {}, rpc = {} }: { table?: Result; rpc?: Result }) => {
  const settle = (result: Result) => ({
    data: result.data ?? null,
    error: result.error ?? null,
  });
  const builder: Record<string, unknown> = {
    then: (onFulfilled: (value: unknown) => unknown) =>
      Promise.resolve(settle(table)).then(onFulfilled),
  };
  for (const method of [
    "select",
    "insert",
    "update",
    "delete",
    "eq",
    "in",
    "is",
    "not",
  ]) {
    builder[method] = vi.fn(() => builder);
  }
  const client = {
    from: vi.fn(() => builder),
    rpc: vi.fn(async () => settle(rpc)),
  };
  createServerSupabase.mockReturnValue(client);
  return { client, builder };
};

const registration: StatementRegistration = {
  item_id: 1,
  tax_rate: 10,
  entry_type: "expense",
  category: "通信費",
  entry_date: "2026-12-05",
  description: "クラウド",
  billing_target: null,
  manager_id: 1,
  team: null,
  billing_amount: null,
  expense_amount: 1000,
  payment_method: "クレジットカード",
};

const link: StatementLink = {
  item_id: 2,
  tax_rate: 10,
  recurring_cost_id: 5,
  recurring_month: "2026-12-01",
  actual_amount: null,
  reason: "明細「家賃」（2026年12月1日）に合わせて修正",
};

const approve = (
  entries: StatementRegistration[],
  links: StatementLink[] = [],
) => approveStatementItems({ entries, links });

const source = {
  id: null,
  name: " サンプルカード ",
  kind: "card" as const,
  paymentMethod: "クレジットカード",
  mapping: {
    dateColumn: 0,
    payeeColumns: [1],
    amountColumn: 2,
    withdrawalColumn: null,
    depositColumn: null,
    header: null,
    columnCount: 3,
  },
};
const line = {
  entryType: "expense" as const,
  itemDate: "2026-12-05",
  payee: "x",
  amount: 1100,
};

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  getAuthorizedViewer.mockResolvedValue({ profileInfo: { id: 1 } });
});

describe("権限", () => {
  it("権限がなければ DB に触れずにエラーを返す", async () => {
    const { client } = setup({});
    const error = { kind: "forbidden", message: "権限がありません" };
    getAuthorizedViewer.mockResolvedValue({ error });
    expect(await importStatement(source, "a.csv", [line])).toEqual({ error });
    expect(await approve([registration])).toEqual({ error });
    expect(await unlinkStatementItem(1)).toEqual({ error });
    expect(await setStatementItemsExcluded([1], true)).toEqual({ error });
    expect(await cancelStatementImport(1)).toEqual({ error });
    expect(client.from).not.toHaveBeenCalled();
    expect(client.rpc).not.toHaveBeenCalled();
  });
});

describe("importStatement", () => {
  it("取り込み元を保存してから明細を渡し、件数と除いた明細を返す", async () => {
    const { client, builder } = setup({
      table: { data: [{ id: 5 }] },
      rpc: {
        data: [
          {
            import_id: 1,
            inserted_count: 1,
            skipped_count: 1,
            skipped_lines: [2],
          },
        ],
      },
    });
    const known = { ...line, payee: "y" };
    expect(await importStatement(source, "a.csv", [line, known])).toEqual({
      insertedCount: 1,
      skippedLines: [known],
    });
    expect(builder.insert).toHaveBeenCalledWith(
      expect.objectContaining({ name: "サンプルカード", kind: "card" }),
    );
    expect(client.rpc).toHaveBeenCalledWith(
      "import_statement_items",
      expect.objectContaining({ p_source_id: 5, p_file_name: "a.csv" }),
    );
  });

  it("同じ名前の取り込み元があれば、一覧から選ぶよう伝える", async () => {
    const { client } = setup({
      table: { error: { message: "duplicate", code: "23505" } },
    });
    const result = await importStatement(source, "a.csv", [line]);
    expect(result.error?.message).toContain("同じ名前");
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it("不正な明細・列の対応は保存前に拒否する", async () => {
    const { client } = setup({});
    expect(
      (await importStatement(source, "a.csv", [{ ...line, amount: 0 }])).error,
    ).toBeDefined();
    expect((await importStatement(source, "a.csv", [])).error).toBeDefined();
    expect(
      (
        await importStatement(
          { ...source, mapping: { ...source.mapping, amountColumn: null } },
          "a.csv",
          [line],
        )
      ).error,
    ).toBeDefined();
    expect(client.from).not.toHaveBeenCalled();
  });
});

describe("approveStatementItems", () => {
  it.each([
    [{ message: "NOT_APPLIED", code: "P0001" }, "他の利用者"],
    [{ message: "MONTH_CLOSED", code: "42501" }, "確定"],
    [{ message: "x", code: "23503" }, "何も変更していません"],
    [
      {
        message: 'violates unique constraint "statement_items_recurring_key"',
        code: "23505",
      },
      "同じ定期費用の同じ月",
    ],
    [
      {
        message:
          'violates foreign key constraint "statement_items_recurring_cost_id_fkey"',
        code: "23503",
      },
      "定期費用が削除",
    ],
    [{ message: "fetch failed", code: "" }, "確認できませんでした"],
  ])("失敗の種類ごとに理由を伝える: %o", async (error, text) => {
    setup({ rpc: { error } });
    const result = await approve([registration], [link]);
    expect(result.error?.message).toContain(text);
  });

  it("計上日や金額のない登録は拒否する", async () => {
    const { client } = setup({});
    for (const invalid of [
      { ...registration, entry_date: null },
      { ...registration, expense_amount: null },
      { ...registration, billing_amount: 1 },
      { ...registration, tax_rate: 5 },
    ]) {
      const result = await approve([
        invalid as unknown as StatementRegistration,
      ]);
      expect(result.error).toBeDefined();
    }
    expect(client.rpc).not.toHaveBeenCalled();
  });
});

describe("approveStatementItems の結び付け", () => {
  it("経理追加収支への登録と結び付けを 1 回の呼び出しで送る", async () => {
    const { client } = setup({});
    expect(await approve([registration], [link])).toEqual({});
    expect(client.rpc).toHaveBeenCalledTimes(1);
    expect(client.rpc).toHaveBeenCalledWith("approve_statement_items", {
      p_entries: [registration],
      p_links: [link],
    });
  });

  it("承認する明細がない・結び付けの内容が不正なら拒否する", async () => {
    const { client } = setup({});
    expect((await approve([])).error).toBeDefined();
    for (const invalid of [
      { ...link, recurring_cost_id: null },
      { ...link, recurring_month: "2026-12-05" },
      { ...link, actual_amount: -1 },
      { ...link, actual_amount: undefined },
      { ...link, reason: "" },
    ]) {
      const result = await approve([], [invalid as unknown as StatementLink]);
      expect(result.error).toBeDefined();
    }
    expect(client.rpc).not.toHaveBeenCalled();
  });
});

describe("setStatementItemsExcluded・cancelStatementImport", () => {
  it("更新できた件数が足りなければ成功にしない", async () => {
    setup({ table: { data: [] } });
    expect((await setStatementItemsExcluded([1], true)).error).toBeDefined();
    expect((await cancelStatementImport(1)).error).toBeDefined();
    expect((await unlinkStatementItem(1)).error).toBeDefined();
  });

  it("登録済みの明細がある取り込みは、取り消せない理由を伝える", async () => {
    setup({
      table: { error: { message: "STATEMENT_ITEM_REGISTERED", code: "P0001" } },
    });
    expect((await cancelStatementImport(1)).error?.message).toContain(
      "承認済みの明細",
    );
  });
});

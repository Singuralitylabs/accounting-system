import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtraEntryInListType, ExtraEntryType } from "@/app/types/types";

const { createServerSupabase } = vi.hoisted(() => ({
  createServerSupabase: vi.fn(),
}));
vi.mock("@/app/utils/supabase/clients", () => ({ createServerSupabase }));

import { bulkUpsertExtraEntry } from "@/app/utils/supabase/extraEntries";
import { copyExtraEntriesFromPreviousMonth } from "@/app/utils/supabase/extraEntries";
import { getExtraEntryList } from "@/app/utils/supabase/extraEntries";

const saved = (
  id: number,
  entryDate: string | null,
  override: Partial<ExtraEntryType> = {},
): ExtraEntryType => ({
  id,
  entry_type: "income",
  category: "協賛金",
  entry_date: entryDate,
  invoice_number: null,
  description: `経理追加${id}`,
  billing_target: null,
  manager_id: 1,
  team: null,
  billing_amount: 10000,
  expense_amount: null,
  payment_method: null,
  inserted_at: "",
  updated_at: "",
  ...override,
});
const row = (
  entry: ExtraEntryType,
  flags: Partial<ExtraEntryInListType> = {},
): ExtraEntryInListType => ({
  ...entry,
  isNew: false,
  isRemoved: false,
  ...flags,
});

// Supabase mock that records from (pre-save check select) and rpc (save_extra_entries).
type RpcArgs = {
  p_inserts: Record<string, unknown>[];
  p_updates: Record<string, unknown>[];
  p_delete_ids: number[];
};
const setup = (
  closedMonths: string[],
  originals: ExtraEntryType[],
  rpcError: { message: string; code?: string } | null = null,
) => {
  const calls: RpcArgs[] = [];
  const from = vi.fn((table: string) => {
    if (table === "profit_loss_closings") {
      return {
        select: () => ({
          order: () =>
            Promise.resolve({
              data: closedMonths.map((m) => ({ target_month: `${m}-01` })),
              error: null,
            }),
        }),
      };
    }
    const query = {
      select: () => query,
      in: () => query,
      gt: () => query,
      order: () => query,
      limit: () => Promise.resolve({ data: originals, error: null }),
    };
    return query;
  });
  const rpc = vi.fn((name: string, args: RpcArgs) => {
    expect(name).toBe("save_extra_entries");
    calls.push(args);
    return Promise.resolve({ data: null, error: rpcError });
  });
  createServerSupabase.mockReturnValue({ from, rpc });
  return calls;
};

describe("bulkUpsertExtraEntry（確定済みの月の編集ロック・1 トランザクションの保存）", () => {
  beforeEach(() => {
    createServerSupabase.mockReset();
  });

  it("追加・更新・削除を 1 回の save_extra_entries にまとめる（確定済みの月の行を送らなければ他の月は保存できる）", async () => {
    const august = saved(1, "2026-08-10");
    const september = saved(2, "2026-09-10");
    const october = saved(4, "2026-10-10");
    const calls = setup(["2026-08"], [august, september, october]);
    const result = await bulkUpsertExtraEntry([
      row({ ...september, billing_amount: 20000 }),
      row(saved(3, "2026-09-01"), { isNew: true }),
      row(october, { isRemoved: true }),
    ]);
    expect(result).toEqual({});
    expect(calls).toHaveLength(1);
    expect(calls[0].p_updates).toEqual([
      expect.objectContaining({ id: 2, billing_amount: 20000 }),
    ]);
    expect(calls[0].p_inserts).toEqual([
      expect.objectContaining({ description: "経理追加3" }),
    ]);
    expect(calls[0].p_inserts[0]).not.toHaveProperty("id");
    expect(calls[0].p_delete_ids).toEqual([4]);
  });

  it("編集した行が読み込み後に他の利用者に削除されていたら、何も書き込まずに再読み込みを促す", async () => {
    const september = saved(2, "2026-09-10");
    const calls = setup([], []);
    const result = await bulkUpsertExtraEntry([
      row(saved(10, "2026-09-01"), { isNew: true }),
      row({ ...september, billing_amount: 1 }),
    ]);
    expect(result.error?.kind).toBe("validationFailed");
    expect(result.error?.message).toContain("他の利用者に削除された行");
    expect(result.staleList).toBe(true);
    expect(result.error?.message).toContain("経理追加2");
    expect(calls).toEqual([]);
  });

  it("削除した行が既に削除されていた場合は、その削除だけを省いて他の行を保存する", async () => {
    const september = saved(2, "2026-09-10");
    const calls = setup([], [september]);
    const result = await bulkUpsertExtraEntry([
      row(saved(3, "2026-09-10"), { isRemoved: true }),
      row(september, { isRemoved: true }),
    ]);
    expect(result).toEqual({});
    expect(calls[0].p_delete_ids).toEqual([2]);
    const none = setup([], []);
    expect(
      await bulkUpsertExtraEntry([row(september, { isRemoved: true })]),
    ).toEqual({});
    expect(none).toEqual([]);
  });

  it("保存前の確認の後に月が確定された（RPC が NOT_APPLIED / RLS 違反 / 確定との直列化で MONTH_CLOSED）場合は、何も保存されていないことを伝える", async () => {
    const september = saved(2, "2026-09-10");
    for (const rpcError of [
      { message: "NOT_APPLIED" },
      {
        message: 'new row violates row-level security policy for table "extra_entries"',
        code: "42501",
      },
      { message: "MONTH_CLOSED", code: "42501" },
    ]) {
      setup([], [september], rpcError);
      const result = await bulkUpsertExtraEntry([
        row({ ...september, billing_amount: 1 }),
      ]);
      expect(result.error?.kind).toBe("validationFailed");
      expect(result.error?.message).toContain("何も保存しませんでした");
      expect(result.staleList).toBe(true);
    }
    setup([], [september], { message: "boom", code: "XX000" });
    const failed = await bulkUpsertExtraEntry([
      row({ ...september, billing_amount: 1 }),
    ]);
    expect(failed.error?.kind).toBe("fetchFailed");
    expect(failed.error?.message).toContain("何も保存されていません");
    expect(failed.staleList).toBeUndefined();
  });

  it("通信失敗（code が空の error）は「何も保存されていません」と断定せず、結果不明として throw する", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const september = saved(2, "2026-09-10");
    setup([], [september], { message: "TypeError: fetch failed", code: "" });
    await expect(
      bulkUpsertExtraEntry([row({ ...september, billing_amount: 1 })]),
    ).rejects.toThrow("結果を確認できませんでした");
  });

  it("確定済みの月の行を変更・削除・確定済みの月へ移動しようとすると、何も書き込まずにエラーを返す", async () => {
    const august = saved(1, "2026-08-10");
    const september = saved(2, "2026-09-10");
    for (const entries of [
      [row({ ...august, description: "変更" })],
      [row(august, { isRemoved: true })],
      [row({ ...september, entry_date: "2026-08-31" })],
      [row(saved(3, "2026-08-01"), { isNew: true })],
    ]) {
      const calls = setup(["2026-08"], [august, september]);
      const result = await bulkUpsertExtraEntry(entries);
      expect(result.error?.kind).toBe("validationFailed");
      expect(result.error?.message).toContain("確定済みの月です");
      expect(result.staleList).toBe(true);
      expect(calls).toEqual([]);
    }
  });
});

describe("copyExtraEntriesFromPreviousMonth の対象月検証（Issue #140）", () => {
  beforeEach(() => {
    createServerSupabase.mockReset();
  });

  it("不正な targetMonth は DB に行かずエラーを返す", async () => {
    const result = await copyExtraEntriesFromPreviousMonth([1, 2], "2026-09-15");

    expect(result.insertedCount).toBe(0);
    expect(result.skippedCount).toBe(0);
    expect(result.error).toBeTruthy();
    expect(createServerSupabase).not.toHaveBeenCalled();
  });

  it("空の sourceIds は正常（DB に行かない）", async () => {
    const result = await copyExtraEntriesFromPreviousMonth([], "2026-09");

    expect(result).toEqual({ insertedCount: 0, skippedCount: 0, error: null });
    expect(createServerSupabase).not.toHaveBeenCalled();
  });
});

describe("copyExtraEntriesFromPreviousMonth の書き込み（copy_extra_entries）", () => {
  beforeEach(() => {
    createServerSupabase.mockReset();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  type CopyArgs = { p_target_month: string; p_rows: Record<string, unknown>[] };
  type CopyResponse = {
    data: unknown;
    error: { message: string; code?: string } | null;
  };

  // Mocks the closed-months fetch, the source (previous month) fetch and copy_extra_entries. The existing-row
  // check and INSERT happen inside copy_extra_entries, so fail on any direct INSERT into extra_entries.
  const setupCopy = (
    closedMonths: string[],
    sources: (ExtraEntryType & { statement_items?: { id: number } })[],
    response: CopyResponse,
  ) => {
    const calls: CopyArgs[] = [];
    const from = vi.fn((table: string) => {
      if (table === "profit_loss_closings") {
        return {
          select: () => ({
            order: () =>
              Promise.resolve({
                data: closedMonths.map((m) => ({ target_month: `${m}-01` })),
                error: null,
              }),
          }),
        };
      }
      const query = {
        select: () => query,
        in: () => query,
        gte: () => query,
        lt: () => query,
        returns: () => Promise.resolve({ data: sources, error: null }),
        insert: () => {
          throw new Error("extra_entries へ直接 INSERT してはならない");
        },
      };
      return query;
    });
    const rpc = vi.fn((name: string, args: CopyArgs) => {
      expect(name).toBe("copy_extra_entries");
      calls.push(args);
      return Promise.resolve(response);
    });
    createServerSupabase.mockReturnValue({ from, rpc });
    return calls;
  };
  const counts = (inserted_count: number, skipped_count: number) => ({
    data: [{ inserted_count, skipped_count }],
    error: null,
  });

  it("複製した行と対象月（月初日）を copy_extra_entries に渡し、件数をそのまま返す", async () => {
    const calls = setupCopy(
      [],
      [
        saved(1, "2026-08-10"),
        saved(2, "2026-08-31", {
          entry_type: "expense",
          category: "交通費",
          invoice_number: "INV-1",
          billing_amount: null,
          expense_amount: 500,
          payment_method: "現金",
        }),
      ],
      counts(1, 1),
    );
    const result = await copyExtraEntriesFromPreviousMonth([1, 2], "2026-09");

    expect(result).toEqual({ insertedCount: 1, skippedCount: 1, error: null });
    expect(calls).toHaveLength(1);
    expect(calls[0].p_target_month).toBe("2026-09-01");
    expect(calls[0].p_rows).toEqual([
      expect.objectContaining({ entry_date: "2026-09-10", description: "経理追加1" }),
      expect.objectContaining({
        entry_date: "2026-09-30",
        invoice_number: null,
        expense_amount: 500,
      }),
    ]);
    expect(calls[0].p_rows[0]).not.toHaveProperty("id");
  });

  it("カード・銀行の明細から登録した行はコピーしない", async () => {
    const calls = setupCopy(
      [],
      [
        saved(1, "2026-08-10"),
        { ...saved(2, "2026-08-11"), statement_items: { id: 5 } },
      ],
      counts(1, 0),
    );
    await copyExtraEntriesFromPreviousMonth([1, 2], "2026-09");
    expect(calls[0].p_rows).toEqual([
      expect.objectContaining({ entry_date: "2026-09-10" }),
    ]);
  });

  it("同時に走った他のコピーが先に登録していた（全件スキップ）場合は、登録 0 件・スキップ件数を返す", async () => {
    setupCopy([], [saved(1, "2026-08-10"), saved(2, "2026-08-11")], counts(0, 2));
    const result = await copyExtraEntriesFromPreviousMonth([1, 2], "2026-09");
    expect(result).toEqual({ insertedCount: 0, skippedCount: 2, error: null });
  });

  it("複製元が無い（確認の後に削除された）場合は copy_extra_entries を呼ばない", async () => {
    const calls = setupCopy([], [], counts(0, 0));
    const result = await copyExtraEntriesFromPreviousMonth([1], "2026-09");
    expect(result).toEqual({ insertedCount: 0, skippedCount: 0, error: null });
    expect(calls).toEqual([]);
  });

  it("確定済みの月へのコピーは書き込まずに確定済みのエラーを返す", async () => {
    const calls = setupCopy(["2026-09"], [saved(1, "2026-08-10")], counts(1, 0));
    const result = await copyExtraEntriesFromPreviousMonth([1], "2026-09");
    expect(result.closedMonthError).toContain("確定済みの月です");
    expect(calls).toEqual([]);
  });

  it("確認の後に対象月が確定された（MONTH_CLOSED）場合も、確定済みのエラーを返す", async () => {
    const calls = setupCopy([], [saved(1, "2026-08-10")], {
      data: null,
      error: { message: "MONTH_CLOSED", code: "42501" },
    });
    const result = await copyExtraEntriesFromPreviousMonth([1], "2026-09");
    expect(calls).toHaveLength(1);
    expect(result).toEqual({
      insertedCount: 0,
      skippedCount: 0,
      error: null,
      closedMonthError: expect.stringContaining("確定済みの月です"),
    });
  });

  it("それ以外の失敗はエラーとして返す", async () => {
    const rpcError = { message: "boom" };
    setupCopy([], [saved(1, "2026-08-10")], { data: null, error: rpcError });
    const result = await copyExtraEntriesFromPreviousMonth([1], "2026-09");
    expect(result.error).toBe(rpcError);
    expect(result.closedMonthError).toBeUndefined();
  });

  it("件数を読めない応答は失敗として扱う（件数を 0 件と誤表示しない）", async () => {
    for (const data of [null, [], [{ inserted_count: "1", skipped_count: 0 }]]) {
      setupCopy([], [saved(1, "2026-08-10")], { data, error: null });
      const result = await copyExtraEntriesFromPreviousMonth([1], "2026-09");
      expect(result.error).toBeTruthy();
      expect(result.insertedCount).toBe(0);
    }
  });
});

describe("getExtraEntryList の月条件（Issue #157）", () => {
  beforeEach(() => {
    createServerSupabase.mockReset();
  });

  const setupList = () => {
    let orCondition = "";
    const terminal = Promise.resolve({ data: [], error: null });
    const secondOrder = { order: () => terminal };
    const firstOrder = { order: () => secondOrder };
    const query = {
      select: () => query,
      or: (condition: string) => {
        orCondition = condition;
        return firstOrder;
      },
    };
    createServerSupabase.mockReturnValue({
      from: () => query,
    });
    return () => orCondition;
  };

  it("対象月の期間内 OR NULL で絞る（損益計算書の選択月の明細と同じ範囲）", async () => {
    const getOrCondition = setupList();

    const result = await getExtraEntryList("2026-09");

    expect(result.error).toBeNull();
    expect(getOrCondition()).toBe(
      "and(entry_date.gte.2026-09-01,entry_date.lt.2026-10-01),entry_date.is.null",
    );
  });

  it("不正な月キーは DB に行かずエラーを返す", async () => {
    const result = await getExtraEntryList("2026-09-15");

    expect(result.extraEntryList).toBeNull();
    expect(result.error).toBeTruthy();
    expect(createServerSupabase).not.toHaveBeenCalled();
  });
});

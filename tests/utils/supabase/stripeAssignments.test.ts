import { beforeEach, describe, expect, it, vi } from "vitest";

const { createServerSupabase, getAuthorizedViewer, getSelectOptions } =
  vi.hoisted(() => ({
    createServerSupabase: vi.fn(),
    getAuthorizedViewer: vi.fn(),
    getSelectOptions: vi.fn(),
  }));
vi.mock("@/app/utils/supabase/clients", () => ({ createServerSupabase }));
vi.mock("@/app/utils/supabase/viewerAccess", () => ({ getAuthorizedViewer }));
vi.mock("@/app/utils/supabase/selectOptions", () => ({ getSelectOptions }));

import {
  deleteStripeItemMapping,
  deleteStripePaymentAssignment,
  saveStripeItemMapping,
  saveStripePaymentAssignment,
} from "@/app/utils/supabase/stripeAssignments";

type Result = { data?: unknown; error?: { message: string; code?: string } | null };
type Call = { table: string; op: string; payload?: unknown; filters: unknown[][] };

// Chainable PostgREST stand-in: each terminal op (read / insert / update / upsert / delete)
// resolves with the result registered for "table:op".
const setupSupabase = (results: Record<string, Result>) => {
  const calls: Call[] = [];
  const from = vi.fn((table: string) => {
    const call: Call = { table, op: "read", filters: [] };
    calls.push(call);
    const resolve = () => {
      const result = results[`${table}:${call.op}`] ?? {};
      return Promise.resolve({ data: result.data ?? null, error: result.error ?? null });
    };
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (...args: unknown[]) => {
        call.filters.push(args);
        return builder;
      },
      maybeSingle: resolve,
      insert: (payload: unknown) => {
        call.op = "insert";
        call.payload = payload;
        return builder;
      },
      update: (payload: unknown) => {
        call.op = "update";
        call.payload = payload;
        return builder;
      },
      upsert: (payload: unknown) => {
        call.op = "upsert";
        call.payload = payload;
        return builder;
      },
      delete: () => {
        call.op = "delete";
        return builder;
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
        resolve().then(onFulfilled, onRejected),
    };
    return builder;
  });
  createServerSupabase.mockReturnValue({ from });
  return calls;
};

const writes = (calls: Call[]) => calls.filter((call) => call.op !== "read");

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  getAuthorizedViewer.mockResolvedValue({ profileInfo: { class: "accounting" } });
  getSelectOptions.mockResolvedValue({
    options: [{ value: "広報" }, { value: "教育" }],
    error: null,
  });
});

const newMapping = {
  productId: " prod_1 ",
  priceId: null,
  itemName: "プログラミング体験会支援",
  team: "広報",
  matterId: null,
};

describe("saveStripeItemMapping", () => {
  it("権限がなければ書き込まずにエラーを返す", async () => {
    const calls = setupSupabase({});
    getAuthorizedViewer.mockResolvedValue({
      error: { kind: "forbidden", message: "権限がありません。" },
    });
    const result = await saveStripeItemMapping(newMapping);
    expect(result.error?.kind).toBe("forbidden");
    expect(calls).toHaveLength(0);
  });

  it("新規登録では商品 ID を整えてチームのみで登録する", async () => {
    const calls = setupSupabase({});
    expect(await saveStripeItemMapping(newMapping)).toEqual({});
    expect(writes(calls)).toEqual([
      expect.objectContaining({
        table: "stripe_item_mappings",
        op: "insert",
        payload: {
          product_id: "prod_1",
          price_id: null,
          item_name: "プログラミング体験会支援",
          team: "広報",
          matter_id: null,
        },
      }),
    ]);
  });

  it("有効でないチームは登録できない", async () => {
    const calls = setupSupabase({});
    const result = await saveStripeItemMapping({ ...newMapping, team: "存在しない" });
    expect(result.error).toEqual({
      kind: "validationFailed",
      message: "チームを選択してください。",
    });
    expect(writes(calls)).toHaveLength(0);
  });

  it("商品 ID が空なら登録できない", async () => {
    setupSupabase({});
    const result = await saveStripeItemMapping({ ...newMapping, productId: "  " });
    expect(result.error?.message).toBe("商品 ID がありません。");
  });

  it("案件のチームと振り分け先のチームが違えば登録できない", async () => {
    const calls = setupSupabase({ "matters:read": { data: { team: "教育" } } });
    const result = await saveStripeItemMapping({ ...newMapping, matterId: 5 });
    expect(result.error?.message).toBe(
      "案件のチームと振り分け先のチームが一致しません。",
    );
    expect(writes(calls)).toHaveLength(0);
  });

  it("案件のチームと一致すれば、チームが無効になっていても登録できる", async () => {
    const calls = setupSupabase({ "matters:read": { data: { team: "旧チーム" } } });
    const result = await saveStripeItemMapping({
      ...newMapping,
      team: "旧チーム",
      matterId: 5,
    });
    expect(result).toEqual({});
    expect(getSelectOptions).not.toHaveBeenCalled();
    expect(writes(calls)[0].payload).toMatchObject({ team: "旧チーム", matter_id: 5 });
  });

  it("案件が見つからなければ登録できない", async () => {
    setupSupabase({ "matters:read": { data: null } });
    const result = await saveStripeItemMapping({ ...newMapping, matterId: 5 });
    expect(result.error?.message).toBe(
      "選択した案件が見つかりません。画面を再読み込みしてください。",
    );
  });

  it("重複登録 (23505) と案件の削除 (23503) を分かるメッセージにする", async () => {
    setupSupabase({
      "stripe_item_mappings:insert": { error: { message: "dup", code: "23505" } },
    });
    expect((await saveStripeItemMapping(newMapping)).error?.message).toBe(
      "この商品（価格）はすでに振り分け表に登録されています。画面を再読み込みしてください。",
    );
    setupSupabase({
      "stripe_item_mappings:insert": { error: { message: "fk", code: "23503" } },
    });
    expect((await saveStripeItemMapping(newMapping)).error?.message).toBe(
      "選択した案件が見つかりません。画面を再読み込みしてください。",
    );
  });

  it("不正な id では更新しない", async () => {
    const calls = setupSupabase({});
    const result = await saveStripeItemMapping({ ...newMapping, id: 0 });
    expect(result.error?.message).toBe("振り分け表の指定が不正です。");
    expect(calls).toHaveLength(0);
  });

  it("更新ではチームと案件だけを変更し、商品・価格は変えない", async () => {
    const calls = setupSupabase({
      "stripe_item_mappings:read": { data: { team: "広報" } },
      "stripe_item_mappings:update": { data: [{ id: 3 }] },
    });
    const result = await saveStripeItemMapping({
      ...newMapping,
      id: 3,
      productId: "prod_other",
      priceId: "price_other",
      team: "教育",
    });
    expect(result).toEqual({});
    expect(writes(calls)).toEqual([
      expect.objectContaining({
        op: "update",
        payload: { team: "教育", matter_id: null },
        filters: [["id", 3]],
      }),
    ]);
  });

  it("更新では保存済みのチームが無効になっていても、そのまま保存できる", async () => {
    setupSupabase({
      "stripe_item_mappings:read": { data: { team: "旧チーム" } },
      "stripe_item_mappings:update": { data: [{ id: 3 }] },
    });
    const result = await saveStripeItemMapping({
      ...newMapping,
      id: 3,
      team: "旧チーム",
    });
    expect(result).toEqual({});
    expect(getSelectOptions).not.toHaveBeenCalled();
  });

  it("更新対象が削除済みなら再読み込みを促す", async () => {
    const calls = setupSupabase({ "stripe_item_mappings:read": { data: null } });
    const result = await saveStripeItemMapping({ ...newMapping, id: 3 });
    expect(result.error?.message).toBe(
      "対象の振り分けが見つかりません。画面を再読み込みしてください。",
    );
    expect(writes(calls)).toHaveLength(0);
  });

  it("更新が 0 行に終わったら成功扱いにしない", async () => {
    setupSupabase({
      "stripe_item_mappings:read": { data: { team: "広報" } },
      "stripe_item_mappings:update": { data: [] },
    });
    const result = await saveStripeItemMapping({ ...newMapping, id: 3 });
    expect(result.error?.message).toBe(
      "対象の振り分けが見つかりません。画面を再読み込みしてください。",
    );
  });
});

describe("saveStripePaymentAssignment", () => {
  it("決済 id が不正なら保存しない", async () => {
    const calls = setupSupabase({});
    const result = await saveStripePaymentAssignment({
      paymentId: -1,
      team: "広報",
      matterId: null,
    });
    expect(result.error?.message).toBe("決済の指定が不正です。");
    expect(calls).toHaveLength(0);
  });

  it("決済 id をキーに upsert する", async () => {
    const calls = setupSupabase({ "matters:read": { data: { team: "広報" } } });
    const result = await saveStripePaymentAssignment({
      paymentId: 7,
      team: "広報",
      matterId: 5,
    });
    expect(result).toEqual({});
    expect(writes(calls)).toEqual([
      expect.objectContaining({
        table: "stripe_payment_assignments",
        op: "upsert",
        payload: { payment_id: 7, team: "広報", matter_id: 5 },
      }),
    ]);
  });

  it("保存済みの割り当てのチームは無効になっていても保存できるが、別の無効なチームには変えられない", async () => {
    setupSupabase({ "stripe_payment_assignments:read": { data: { team: "旧チーム" } } });
    expect(
      await saveStripePaymentAssignment({ paymentId: 7, team: "旧チーム", matterId: null }),
    ).toEqual({});
    setupSupabase({ "stripe_payment_assignments:read": { data: { team: "旧チーム" } } });
    expect(
      (
        await saveStripePaymentAssignment({
          paymentId: 7,
          team: "別の旧チーム",
          matterId: null,
        })
      ).error?.message,
    ).toBe("チームを選択してください。");
  });

  it("案件のチームと違うチームには割り当てられない", async () => {
    const calls = setupSupabase({ "matters:read": { data: { team: "教育" } } });
    const result = await saveStripePaymentAssignment({
      paymentId: 7,
      team: "広報",
      matterId: 5,
    });
    expect(result.error?.message).toBe(
      "案件のチームと振り分け先のチームが一致しません。",
    );
    expect(writes(calls)).toHaveLength(0);
  });

  it("決済が削除されていた (23503) ときは再読み込みを促す", async () => {
    setupSupabase({
      "stripe_payment_assignments:upsert": { error: { message: "fk", code: "23503" } },
    });
    const result = await saveStripePaymentAssignment({
      paymentId: 7,
      team: "広報",
      matterId: null,
    });
    expect(result.error?.message).toBe(
      "決済または選択した案件が見つかりません。画面を再読み込みしてください。",
    );
  });
});

describe("削除", () => {
  it("振り分け表の行を id で削除する", async () => {
    const calls = setupSupabase({});
    expect(await deleteStripeItemMapping(3)).toEqual({});
    expect(writes(calls)).toEqual([
      expect.objectContaining({ op: "delete", filters: [["id", 3]] }),
    ]);
  });

  it("決済の割り当てを決済 id で解除する", async () => {
    const calls = setupSupabase({});
    expect(await deleteStripePaymentAssignment(7)).toEqual({});
    expect(writes(calls)).toEqual([
      expect.objectContaining({ op: "delete", filters: [["payment_id", 7]] }),
    ]);
  });

  it("不正な id や権限なしでは削除しない", async () => {
    const calls = setupSupabase({});
    expect((await deleteStripeItemMapping(1.5)).error?.kind).toBe("validationFailed");
    getAuthorizedViewer.mockResolvedValue({
      error: { kind: "forbidden", message: "権限がありません。" },
    });
    expect((await deleteStripePaymentAssignment(7)).error?.kind).toBe("forbidden");
    expect(calls).toHaveLength(0);
  });
});

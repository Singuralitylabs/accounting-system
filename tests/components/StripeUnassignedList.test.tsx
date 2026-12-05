// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import StripeUnassignedList from "@/app/components/stripePayments/StripeUnassignedList";
import { renderWithMantine } from "../testUtils/renderWithMantine";

const mockRefresh = vi.fn();
const mockInvalidateQueries = vi.fn();
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: mockRefresh }),
}));
const saveStripeItemMapping = vi.fn();
vi.mock("@/app/utils/supabase/stripeAssignments", () => ({
  saveStripeItemMapping: (...args: unknown[]) => saveStripeItemMapping(...args),
  saveStripePaymentAssignment: vi.fn(),
}));
vi.mock("@/app/utils/notify", () =>
  import("@/tests/testUtils/mockNotify").then((m) => m.mockNotify()),
);
vi.mock("jotai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("jotai")>()),
  useAtomValue: () => ({ teamList: ["シンラボ", "広報"] }),
}));

const payment = (
  id: number,
  items: { product_id: string | null; price_id: string | null; name: string }[],
) => ({
  id,
  paid_at: "2026-11-10T01:00:00Z",
  amount: 5000,
  customer_name: "山田",
  items: items.map((item, index) => ({ line_no: index, ...item })),
});

const routing = { mappings: [], assignments: [], matters: [] };

describe("StripeUnassignedList", () => {
  it("未登録の商品と個別の割り当てが必要な決済を分けて表示する", () => {
    renderWithMantine(
      <StripeUnassignedList
        payments={[
          payment(1, [
            { product_id: "prod_1", price_id: "price_1", name: "体験会" },
          ]),
          payment(2, []),
        ]}
        routing={routing}
      />,
    );
    expect(
      screen.getByText("振り分け表に未登録の商品（1）"),
    ).toBeInTheDocument();
    expect(screen.getByText("prod_1")).toBeInTheDocument();
    expect(
      screen.getByText("個別の割り当てが必要な決済（1）"),
    ).toBeInTheDocument();
    expect(screen.getByText("商品がない決済")).toBeInTheDocument();
  });

  it("未振り分けが無ければその旨を表示する", () => {
    renderWithMantine(<StripeUnassignedList payments={[]} routing={routing} />);
    expect(
      screen.getByText("未振り分けの決済はありません。"),
    ).toBeInTheDocument();
  });

  it("商品を振り分け表に登録すると再読み込みする", async () => {
    saveStripeItemMapping.mockResolvedValue({});
    renderWithMantine(
      <StripeUnassignedList
        payments={[
          payment(1, [
            { product_id: "prod_1", price_id: null, name: "体験会" },
          ]),
        ]}
        routing={routing}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "振り分け表に登録" }));
    // Mantine Select in a Modal keeps aria-hidden in jsdom; click the option element directly.
    fireEvent.click(await screen.findByRole("textbox", { name: "チーム" }));
    const option = await vi.waitFor(() => {
      const el = document.querySelector('[role="option"][value="広報"]');
      if (!el) throw new Error("option not found");
      return el as HTMLElement;
    });
    fireEvent.click(option);
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(saveStripeItemMapping).toHaveBeenCalledWith({
        productId: "prod_1",
        priceId: null,
        itemName: "体験会",
        team: "広報",
        matterId: null,
      }),
    );
    await waitFor(() => expect(mockRefresh).toHaveBeenCalled());
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: ["profitLoss"],
    });
  });

  it("案件を選ぶとチームは案件のチームになる", async () => {
    saveStripeItemMapping.mockClear().mockResolvedValue({});
    renderWithMantine(
      <StripeUnassignedList
        payments={[
          payment(1, [
            { product_id: "prod_1", price_id: null, name: "体験会" },
          ]),
        ]}
        routing={{
          ...routing,
          matters: [{ id: 5, title: "体験会案件", team: "広報" }],
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "振り分け表に登録" }));
    fireEvent.click(await screen.findByRole("textbox", { name: /案件/ }));
    const option = await vi.waitFor(() => {
      const el = document.querySelector('[role="option"][value="5"]');
      if (!el) throw new Error("option not found");
      return el as HTMLElement;
    });
    fireEvent.click(option);
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(saveStripeItemMapping).toHaveBeenCalledWith(
        expect.objectContaining({ team: "広報", matterId: 5 }),
      ),
    );
  });
});

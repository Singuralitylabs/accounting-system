// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import StripeRoutingTable from "@/app/components/stripePayments/StripeRoutingTable";
import { renderWithMantine } from "../testUtils/renderWithMantine";

vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
const saveStripeItemMapping = vi.fn();
vi.mock("@/app/utils/supabase/stripeAssignments", () => ({
  saveStripeItemMapping: (...args: unknown[]) => saveStripeItemMapping(...args),
  deleteStripeItemMapping: vi.fn(),
  deleteStripePaymentAssignment: vi.fn(),
}));
vi.mock("@/app/utils/notify", () =>
  import("@/tests/testUtils/mockNotify").then((m) => m.mockNotify()),
);

describe("StripeRoutingTable", () => {
  it("案件付きの振り分けも案件を表示せず、編集すると案件なしで保存する", async () => {
    saveStripeItemMapping.mockClear().mockResolvedValue({});
    renderWithMantine(
      <StripeRoutingTable
        routing={{
          mappings: [
            {
              id: 1,
              product_id: "prod_1",
              price_id: null,
              item_name: "体験会",
              team: "広報",
              matter_id: 5,
              matters: { title: "体験会案件", team: "広報" },
              updated_at: "",
            },
          ],
          assignments: [],
        }}
      />,
    );
    expect(
      screen.queryByRole("columnheader", { name: "案件" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/体験会案件/)).not.toBeInTheDocument();
    const row = screen.getByText("prod_1").closest("tr");
    expect(row).not.toBeNull();
    expect(within(row!).getByText("広報")).toBeInTheDocument();

    fireEvent.click(within(row!).getByRole("button", { name: "編集" }));
    expect(await screen.findByRole("textbox", { name: "チーム" })).toHaveValue(
      "広報",
    );
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(saveStripeItemMapping).toHaveBeenCalledWith({
        id: 1,
        productId: "prod_1",
        priceId: null,
        itemName: "体験会",
        team: "広報",
        matterId: null,
      }),
    );
  });
});

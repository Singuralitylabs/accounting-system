import {
  resolveStripePaymentMonth,
  type StripePaymentTab,
} from "@/app/utils/stripePayment";
import { getStripePaymentList } from "@/app/utils/supabase/stripePayments";
import {
  getStripeAssignablePayments,
  getStripeRoutingData,
} from "@/app/utils/supabase/stripeAssignmentData";
import StripePaymentList from "../stripePayments/StripePaymentList";
import StripeUnassignedList from "../stripePayments/StripeUnassignedList";
import StripeRoutingTable from "../stripePayments/StripeRoutingTable";

type Props = {
  tab?: StripePaymentTab;
  monthParam?: string;
  itemParam?: string;
};

// Failures throw to app/stripe-payments/error.tsx: an empty list would read as "no payments".
const DynamicStripePayments = async ({
  tab = "list",
  monthParam,
  itemParam,
}: Props = {}) => {
  if (tab === "unassigned") {
    const [payments, routing] = await Promise.all([
      getStripeAssignablePayments(),
      getStripeRoutingData(),
    ]);
    if (!payments.data || !routing.data) {
      throw new Error("Stripe 決済の取得に失敗しました。");
    }
    return (
      <div className="px-4 pb-8">
        <StripeUnassignedList payments={payments.data} routing={routing.data} />
      </div>
    );
  }

  if (tab === "assignments") {
    const routing = await getStripeRoutingData();
    if (!routing.data) {
      throw new Error("Stripe 決済の振り分けの取得に失敗しました。");
    }
    return (
      <div className="px-4 pb-8">
        <StripeRoutingTable routing={routing.data} />
      </div>
    );
  }

  const month = resolveStripePaymentMonth(monthParam);
  const [{ paymentList, error }, routing] = await Promise.all([
    getStripePaymentList(month),
    getStripeRoutingData(),
  ]);
  if (error || !paymentList || !routing.data) {
    throw new Error("Stripe 決済の取得に失敗しました。");
  }

  return (
    <StripePaymentList
      month={month}
      payments={paymentList}
      routing={routing.data}
      initialItemName={typeof itemParam === "string" ? itemParam : ""}
    />
  );
};

export default DynamicStripePayments;

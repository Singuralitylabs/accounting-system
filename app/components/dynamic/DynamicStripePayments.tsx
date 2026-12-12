import {
  resolveStripePaymentMonth,
  type StripePaymentTab,
} from "@/app/utils/stripePayment";
import { getStripePaymentList } from "@/app/utils/supabase/stripePayments";
import { getStripePayoutList } from "@/app/utils/supabase/stripePayouts";
import {
  getStripeAssignablePayments,
  getStripeRoutingData,
} from "@/app/utils/supabase/stripeAssignmentData";
import { STRIPE_ROUTING_ENABLED } from "@/app/utils/stripeAssignment";
import StripePaymentList from "../stripePayments/StripePaymentList";
import StripeUnassignedList from "../stripePayments/StripeUnassignedList";
import StripeRoutingTable from "../stripePayments/StripeRoutingTable";
import StripePayoutList from "../stripePayments/StripePayoutList";

type Props = {
  tab?: StripePaymentTab;
  monthParam?: string;
};

// Failures throw to app/stripe-payments/error.tsx: an empty list would read as "no payments".
const DynamicStripePayments = async ({
  tab = "list",
  monthParam,
}: Props = {}) => {
  if (tab === "payouts") {
    const month = resolveStripePaymentMonth(monthParam);
    const { data, error } = await getStripePayoutList(month);
    if (error || !data) {
      throw new Error("Stripe 入金の取得に失敗しました。");
    }
    return (
      <StripePayoutList
        month={month}
        payouts={data.payouts}
        linkedPayments={data.linkedPayments}
        sourceLinks={data.sourceLinks}
      />
    );
  }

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
    STRIPE_ROUTING_ENABLED ? getStripeRoutingData() : null,
  ]);
  if (error || !paymentList || (routing && !routing.data)) {
    throw new Error("Stripe 決済の取得に失敗しました。");
  }

  return (
    <StripePaymentList
      month={month}
      payments={paymentList}
      routing={routing?.data ?? undefined}
    />
  );
};

export default DynamicStripePayments;

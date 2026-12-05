import { resolveStripePaymentMonth } from "@/app/utils/stripePayment";
import { getStripePaymentList } from "@/app/utils/supabase/stripePayments";
import StripePaymentList from "../stripePayments/StripePaymentList";

type Props = {
  monthParam?: string;
};

const DynamicStripePayments = async ({ monthParam }: Props = {}) => {
  const month = resolveStripePaymentMonth(monthParam);
  const { paymentList, error } = await getStripePaymentList(month);

  // An empty array on failure would read as "no payments"; throw to app/stripe-payments/error.tsx.
  if (error || !paymentList) {
    throw new Error("Stripe 決済の取得に失敗しました。");
  }

  return <StripePaymentList month={month} payments={paymentList} />;
};

export default DynamicStripePayments;

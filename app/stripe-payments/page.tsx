import Link from "next/link";
import PageTitle from "../components/PageTitle";
import { Suspense } from "react";
import DynamicStripePayments from "../components/dynamic/DynamicStripePayments";
import StripePaymentTabs from "../components/stripePayments/StripePaymentTabs";
import { LoadingSpinner } from "../components/LoadingSpinner";
import { resolveStripePaymentTab } from "../utils/stripePayment";

type Props = {
  searchParams?: { month?: string; tab?: string; item?: string };
};

const StripePaymentsPage = ({ searchParams }: Props) => {
  const tab = resolveStripePaymentTab(searchParams?.tab);
  return (
    <main>
      <div className="px-4 pt-4">
        <Link
          href="/external-payments"
          className="text-sm text-blue-600 hover:underline"
        >
          ← 外部決済サービスに戻る
        </Link>
      </div>
      <PageTitle title="Stripe 決済" className="px-4 pt-2" />
      <StripePaymentTabs tab={tab} />
      {/* key: re-suspend on tab / month change so the spinner shows while the next view loads. */}
      <Suspense
        key={`${tab}:${searchParams?.month ?? ""}`}
        fallback={<LoadingSpinner />}
      >
        <DynamicStripePayments
          tab={tab}
          monthParam={searchParams?.month}
          itemParam={searchParams?.item}
        />
      </Suspense>
    </main>
  );
};

export default StripePaymentsPage;

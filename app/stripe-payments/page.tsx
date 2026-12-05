import PageTitle from "../components/PageTitle";
import { Suspense } from "react";
import DynamicStripePayments from "../components/dynamic/DynamicStripePayments";
import { LoadingSpinner } from "../components/LoadingSpinner";

type Props = {
  searchParams?: { month?: string };
};

const StripePaymentsPage = ({ searchParams }: Props) => {
  return (
    <main>
      <PageTitle title="Stripe 決済" className="px-4 pt-6" />
      {/* key: re-suspend on month change so the spinner shows while the next month loads. */}
      <Suspense key={searchParams?.month ?? ""} fallback={<LoadingSpinner />}>
        <DynamicStripePayments monthParam={searchParams?.month} />
      </Suspense>
    </main>
  );
};

export default StripePaymentsPage;

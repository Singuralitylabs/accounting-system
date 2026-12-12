"use client";

import { Tabs } from "@mantine/core";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  STRIPE_PAYMENT_TABS,
  type StripePaymentTab,
} from "@/app/utils/stripePayment";

type Props = {
  tab: StripePaymentTab;
};

// The tab lives in the URL (?tab=) so the Server Component fetches only that tab's data; the month
// (?month=) is kept and shared by the list and payout tabs.
const StripePaymentTabs = ({ tab }: Props) => {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const handleChange = (value: string | null) => {
    if (!value || value === tab) return;
    const params = new URLSearchParams(searchParams.toString());
    if (value === "list") {
      params.delete("tab");
    } else {
      params.set("tab", value);
    }
    const query = params.toString();
    router.push(query ? `${pathname}?${query}` : pathname);
  };

  return (
    <Tabs value={tab} onChange={handleChange} className="px-4 mb-4">
      <Tabs.List>
        {STRIPE_PAYMENT_TABS.map((item) => (
          <Tabs.Tab key={item.value} value={item.value}>
            {item.label}
          </Tabs.Tab>
        ))}
      </Tabs.List>
    </Tabs>
  );
};

export default StripePaymentTabs;

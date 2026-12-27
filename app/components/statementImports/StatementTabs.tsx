"use client";

import { Tabs } from "@mantine/core";
import { useRouter } from "next/navigation";
import { STATEMENT_TABS, type StatementTab } from "@/app/utils/statementInbox";

type Props = {
  tab: StatementTab;
};

// The tab lives in the URL (?tab=) so the Server Component fetches only that tab's data.
const StatementTabs = ({ tab }: Props) => {
  const router = useRouter();

  const handleChange = (value: string | null) => {
    if (!value || value === tab) return;
    router.push(
      value === "inbox"
        ? "/statement-imports"
        : `/statement-imports?tab=${value}`,
    );
  };

  return (
    <Tabs value={tab} onChange={handleChange} className="px-4 mb-4">
      <Tabs.List>
        {STATEMENT_TABS.map((item) => (
          <Tabs.Tab key={item.value} value={item.value}>
            {item.label}
          </Tabs.Tab>
        ))}
      </Tabs.List>
    </Tabs>
  );
};

export default StatementTabs;

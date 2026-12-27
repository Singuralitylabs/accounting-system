import Link from "next/link";
import { Suspense } from "react";
import DynamicStatementImports from "../components/dynamic/DynamicStatementImports";
import { LoadingSpinner } from "../components/LoadingSpinner";
import PageTitle from "../components/PageTitle";
import StatementTabs from "../components/statementImports/StatementTabs";
import { resolveStatementTab } from "../utils/statementInbox";

type Props = {
  searchParams?: { tab?: string };
};

const StatementImportsPage = ({ searchParams }: Props) => {
  const tab = resolveStatementTab(searchParams?.tab);
  return (
    <main>
      <div className="px-4 pt-4">
        <Link
          href="/profit-loss"
          className="text-sm text-blue-600 hover:underline"
        >
          ← 損益計算書に戻る
        </Link>
      </div>
      <PageTitle title="取り込み箱" className="px-4 pt-2" />
      <StatementTabs tab={tab} />
      {/* key: re-suspend on tab change so the spinner shows while the next view loads. */}
      <Suspense key={tab} fallback={<LoadingSpinner />}>
        <DynamicStatementImports tab={tab} />
      </Suspense>
    </main>
  );
};

export default StatementImportsPage;

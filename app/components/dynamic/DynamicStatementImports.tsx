import type { StatementTab } from "@/app/utils/statementInbox";
import { getAllUserInfo } from "@/app/utils/supabase/profiles";
import { getSelectOptions } from "@/app/utils/supabase/selectOptions";
import {
  getDoneStatementItems,
  getStatementImports,
  getStatementInbox,
  getStatementSources,
} from "@/app/utils/supabase/statementImportData";
import StatementDoneList from "../statementImports/StatementDoneList";
import StatementHistory from "../statementImports/StatementHistory";
import StatementInbox from "../statementImports/StatementInbox";

type Props = {
  tab: StatementTab;
};

// Failures throw to app/statement-imports/error.tsx: an empty inbox would read as "nothing to do".
const DynamicStatementImports = async ({ tab }: Props) => {
  if (tab === "done") {
    const { data, error } = await getDoneStatementItems();
    if (error || !data) {
      throw new Error("処理済みの明細の取得に失敗しました。");
    }
    return <StatementDoneList rows={data} />;
  }

  if (tab === "history") {
    const { data, error } = await getStatementImports();
    if (error || !data) {
      throw new Error("取り込み履歴の取得に失敗しました。");
    }
    return <StatementHistory imports={data} />;
  }

  const [inbox, sources, income, expense, payment, team, users] =
    await Promise.all([
      getStatementInbox(),
      getStatementSources(),
      getSelectOptions("extra_income_category"),
      getSelectOptions("item"),
      getSelectOptions("payment_method"),
      getSelectOptions("team"),
      getAllUserInfo(),
    ]);
  if (inbox.error || !inbox.data || sources.error || !sources.data) {
    throw new Error("取り込み箱の取得に失敗しました。");
  }
  if (income.error || expense.error || payment.error || team.error) {
    throw new Error("選択肢情報の取得に失敗しました。");
  }
  if (users.error || !users.userInfoList) {
    throw new Error("ユーザー情報の取得に失敗しました。");
  }
  return (
    <StatementInbox
      rows={inbox.data.rows}
      recurringCosts={inbox.data.recurringCosts}
      sources={sources.data}
      incomeCategoryList={income.options.map((option) => option.value)}
      expenseCategoryList={expense.options.map((option) => option.value)}
      paymentMethodList={payment.options.map((option) => option.value)}
      teamList={team.options.map((option) => option.value)}
      memberList={users.userInfoList.map((user) => ({
        value: String(user.id),
        label: user.name,
      }))}
    />
  );
};

export default DynamicStatementImports;

import NavigationHub from "../components/NavigationHub";
import PageTitle from "../components/PageTitle";
import { visibleExternalPaymentItems } from "../utils/permissions";
import { getCachedProfileInfo } from "../utils/supabase/requestCache";

const ExternalPaymentsPage = async () => {
  const result = await getCachedProfileInfo();
  // An empty hub would read as "no services"; let error.tsx offer a retry instead.
  if (result.error) throw result.error;
  const { profileInfo } = result;
  const items = visibleExternalPaymentItems(
    profileInfo.class,
    profileInfo.is_teamleader,
  );

  return (
    <main className="px-4 pb-12 pt-6">
      <PageTitle title="外部決済サービス" />
      <NavigationHub items={items} />
    </main>
  );
};

export default ExternalPaymentsPage;

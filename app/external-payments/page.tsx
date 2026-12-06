import { redirect } from "next/navigation";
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
  // Middleware trusts the JWT role, which can lag a demotion by up to ~1 hour; deny like middleware does.
  if (items.length === 0) redirect("/");

  return (
    <main className="px-4 pb-12 pt-6">
      <PageTitle title="外部決済サービス" className="mx-auto max-w-5xl" />
      <NavigationHub items={items} />
    </main>
  );
};

export default ExternalPaymentsPage;

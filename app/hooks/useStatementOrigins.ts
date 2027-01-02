import { useQuery } from "@tanstack/react-query";
import { getStatementOrigins } from "../utils/supabase/statementImports";

// Statement lines the listed extra entries were created from. The key prefix makes it follow the
// ["extraEntries"] invalidation. Auxiliary display: a failure just shows no origin.
export const useStatementOrigins = (month: string, entryIds: number[]) =>
  useQuery({
    queryKey: ["extraEntries", "statementOrigins", month, entryIds],
    queryFn: async () => {
      const { origins, error } = await getStatementOrigins(entryIds);
      if (error) throw new Error(error.message);
      return origins;
    },
    enabled: entryIds.length > 0,
    staleTime: 2 * 60 * 1000,
  });

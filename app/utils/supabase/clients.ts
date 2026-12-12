import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import type { Database } from "@/app/lib/database.types";
import { createPostgrestFetch } from "./postgrestFetch";

/**
 * Supabase client for Server Components / Server Actions / Route Handlers. No `"use server"` here:
 * such files may only export async functions.
 * Cookie sets from RSC fail and are ignored (middleware handles the refresh Set-Cookie); in Route
 * Handlers (`app/auth/callback`) setAll works.
 */
export const createServerSupabase = () => {
  const cookieStore = cookies();

  return createServerClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options),
            );
          } catch {
            // RSC cannot set cookies; middleware handles the refresh.
          }
        },
      },
      global: { fetch: createPostgrestFetch() },
      // postgrest-js retries GETs ~7s by default; fail fast so pages show the error (see middleware.ts).
      db: { retry: false },
    },
  );
};

/**
 * Server-only service-role client for routes without a session cookie, where the publishable key +
 * RLS cannot read: the cron route (`app/api/cron/budget-declaration-reminder/route.ts`, read-only) and the Stripe
 * webhook / backfill (`app/api/stripe/webhook/route.ts`, `scripts/stripe-backfill.ts`; the only
 * writers of stripe_* tables). Bypasses RLS, so never expose the key. Use createServerSupabase
 * everywhere else.
 */
export const createServiceRoleSupabase = () =>
  createClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SECRET_KEY!,
    {
      auth: { persistSession: false },
      global: { fetch: createPostgrestFetch() },
      db: { retry: false },
    },
  );

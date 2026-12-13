import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AuthApiError,
  AuthError,
  AuthRetryableFetchError,
} from "@supabase/supabase-js";
import {
  AUTH_FETCH_TIMEOUT_MS,
  AUTH_GET_USER_TIMEOUT_MS,
  AUTH_PROFILES_TIMEOUT_MS,
  classifyPath,
  createTimeoutFetch,
  decideRoleAccess,
  isAuthRoute,
  isProfilesTimeoutError,
  isPublicSkipPath,
  isTransientAuthError,
  matchesRoute,
  withAuthTimeout,
} from "@/app/utils/routeGuard";

// fetch that never responds and only relays signal aborts (mimics undici); shared by the timeout/abort tests.
const hangingFetch = ((
  _input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) =>
  new Promise<never>((_resolve, reject) => {
    init?.signal?.addEventListener(
      "abort",
      () => {
        reject(
          (init.signal as AbortSignal).reason ??
            new DOMException("Aborted", "AbortError"),
        );
      },
      { once: true },
    );
  })) as typeof fetch;

describe("matchesRoute", () => {
  it("完全一致する", () => {
    expect(matchesRoute("/team", "/team")).toBe(true);
    expect(matchesRoute("/accounting", "/accounting")).toBe(true);
  });

  it("配下パスにマッチする", () => {
    expect(matchesRoute("/team/sub", "/team")).toBe(true);
    expect(matchesRoute("/dashboard/users", "/dashboard")).toBe(true);
  });

  it("前方一致の別パスにはマッチしない", () => {
    expect(matchesRoute("/teamX", "/team")).toBe(false);
    expect(matchesRoute("/accounting2", "/accounting")).toBe(false);
    expect(matchesRoute("/profit-loss-x", "/profit-loss")).toBe(false);
  });

  it("route が / のとき配下にはマッチしない（startsWith('//') になるため）", () => {
    expect(matchesRoute("/", "/")).toBe(true);
    expect(matchesRoute("/matters", "/")).toBe(false);
  });
});

describe("isTransientAuthError", () => {
  it("AuthRetryableFetchError は一時的障害", () => {
    expect(
      isTransientAuthError(new AuthRetryableFetchError("network", 0)),
    ).toBe(true);
  });

  it("AuthApiError の 5xx は一時的障害（500 含む）", () => {
    expect(isTransientAuthError(new AuthApiError("oops", 500, "500"))).toBe(
      true,
    );
    expect(isTransientAuthError(new AuthApiError("oops", 502, "502"))).toBe(
      true,
    );
    expect(isTransientAuthError(new AuthApiError("oops", 503, "503"))).toBe(
      true,
    );
    expect(isTransientAuthError(new AuthApiError("oops", 504, "504"))).toBe(
      true,
    );
  });

  it("401 / 403 など 5xx 以外の AuthApiError は一時的障害ではない", () => {
    expect(
      isTransientAuthError(new AuthApiError("unauthorized", 401, "401")),
    ).toBe(false);
    expect(
      isTransientAuthError(new AuthApiError("forbidden", 403, "403")),
    ).toBe(false);
  });

  it("素の AuthError は一時的障害ではない", () => {
    expect(isTransientAuthError(new AuthError("generic"))).toBe(false);
  });

  it("タイムアウト由来の AuthRetryableFetchError(status 0) は一時的障害", () => {
    expect(
      isTransientAuthError(
        new AuthRetryableFetchError(
          `Supabase Auth request timed out after ${AUTH_FETCH_TIMEOUT_MS}ms`,
          0,
        ),
      ),
    ).toBe(true);
  });

  it("withAuthTimeout の制限超過は一時的障害として拾える", async () => {
    const error = await withAuthTimeout(new Promise<never>(() => {}), 20).then(
      () => {
        throw new Error("withAuthTimeout が reject しませんでした");
      },
      (reason) => reason,
    );
    expect(error).toBeInstanceOf(AuthRetryableFetchError);
    expect(isTransientAuthError(error)).toBe(true);
  });
});

describe("createTimeoutFetch", () => {
  it("正常応答をそのまま返す", async () => {
    const seen: AbortSignal[] = [];
    const baseFetch = (async (
      _input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      seen.push(init?.signal as AbortSignal);
      return new Response("ok");
    }) as typeof fetch;

    const response = await createTimeoutFetch(
      1000,
      baseFetch,
    )("https://example.test/user");
    expect(await response.text()).toBe("ok");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeInstanceOf(AbortSignal);
  });

  it("応答しない fetch をタイムアウトで打ち切る", async () => {
    const error = await createTimeoutFetch(
      20,
      hangingFetch,
    )("https://example.test/user").then(
      () => {
        throw new Error("タイムアウトで reject しませんでした");
      },
      (reason) => reason as Error,
    );
    expect(error.name).toBe("TimeoutError");
    expect(error.message).toContain("timed out after 20ms");
  });

  it("中断済みの signal はそのまま委譲する", async () => {
    const received: (RequestInit["signal"] | undefined)[] = [];
    const baseFetch = (async (
      _input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      received.push(init?.signal);
      return new Response("ok");
    }) as typeof fetch;

    const controller = new AbortController();
    controller.abort(new Error("incoming"));
    const response = await createTimeoutFetch(1000, baseFetch)(
      "https://example.test/user",
      { signal: controller.signal },
    );
    expect(await response.text()).toBe("ok");
    expect(received[0]).toBe(controller.signal);
  });

  it("呼び出し元の signal の中断を内側に伝える", async () => {
    const incomingReason = new Error("incoming abort");
    const controller = new AbortController();
    const pending = createTimeoutFetch(1000, hangingFetch)(
      "https://example.test/user",
      { signal: controller.signal },
    );
    controller.abort(incomingReason);
    const error = await pending.then(
      () => {
        throw new Error("中断で reject しませんでした");
      },
      (reason) => reason as Error,
    );
    expect(error).toBe(incomingReason);
  });

  it("即時失敗型（DNS 解決失敗相当）はタイマーを待たず素通りする", async () => {
    const networkError = new TypeError("fetch failed");
    const failingFetch = ((_input: Parameters<typeof fetch>[0]) =>
      Promise.reject(networkError)) as typeof fetch;

    const start = Date.now();
    const error = await createTimeoutFetch(
      5000,
      failingFetch,
    )("https://unreachable.invalid/user").then(
      () => {
        throw new Error("内側のエラーが伝わりませんでした");
      },
      (reason) => reason,
    );
    // That the call passes through without waiting for the timeout (5s) is strictly guaranteed by the identity
    // assertion below (`toBe(networkError)`). The wall-clock upper bound above is a generous 5000ms so it
    // stays non-flaky on loaded CI.
    expect(Date.now() - start).toBeLessThan(5000);
    expect(error).toBe(networkError);
  });

  it("中断理由を auth-js と同じ包み方にすると一時的障害になる", async () => {
    // auth-js 2.120.0 `_handleRequest` (`lib/fetch.js`) wraps any fetch rejection in
    // `new AuthRetryableFetchError(message, 0)`. If that assumption breaks (on a future update) the error
    // no longer takes middleware's 503 path, so pin the coupling. Re-check the wrapping code when updating.
    const abortReason = await createTimeoutFetch(
      20,
      hangingFetch,
    )("https://example.test/user").then(
      () => {
        throw new Error("タイムアウトで reject しませんでした");
      },
      (reason) => reason as Error,
    );
    const wrapped = new AuthRetryableFetchError(abortReason.message, 0);
    expect(isTransientAuthError(wrapped)).toBe(true);
  });
});

describe("withAuthTimeout", () => {
  it("内側が速ければその値を返す", async () => {
    await expect(withAuthTimeout(Promise.resolve(42), 1000)).resolves.toBe(42);
  });

  it("内側のエラーをそのまま通す", async () => {
    const original = new AuthApiError("unauthorized", 401, "401");
    const error = await withAuthTimeout(Promise.reject(original), 1000).then(
      () => {
        throw new Error("内側のエラーが伝わりませんでした");
      },
      (reason) => reason,
    );
    expect(error).toBe(original);
    expect(isTransientAuthError(error)).toBe(false);
  });

  it("既定の上限と後続取得の合算でも Edge の 25 秒制限に収まる", () => {
    expect(AUTH_GET_USER_TIMEOUT_MS + AUTH_PROFILES_TIMEOUT_MS).toBeLessThan(
      25000,
    );
    // The outer profiles timeout must be longer than the inner one (per-request limit). Promise.resolve(thenable)
    // calls .then in a microtask, so with the same delay the outer registers/fires first and the inner cannot win;
    // the margin makes the order explicit.
    expect(AUTH_FETCH_TIMEOUT_MS).toBeLessThan(AUTH_PROFILES_TIMEOUT_MS);
    expect(AUTH_FETCH_TIMEOUT_MS).toBeLessThan(AUTH_GET_USER_TIMEOUT_MS);
    expect(AUTH_GET_USER_TIMEOUT_MS).toBeLessThanOrEqual(6000);
    expect(AUTH_PROFILES_TIMEOUT_MS).toBeLessThanOrEqual(6000);
  });

  it("期限切れトークンの再試行ループ想定でも全体上限で打ち切る", async () => {
    // Equivalent of auth-js `_refreshAccessToken`: a loop of hanging attempts plus backoff retries is cut off by
    // the outer limit and becomes a transient failure (503).
    const fetchWithTimeout = createTimeoutFetch(50, hangingFetch);
    const refreshLoopLike = (async () => {
      for (let attempt = 0; attempt < 10; attempt++) {
        await fetchWithTimeout("https://unreachable.invalid/token").then(
          () => {
            throw new Error("成功しないはずの試行が解決しました");
          },
          () => {},
        );
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return "unexpectedly-settled" as const;
    })();
    const error = await withAuthTimeout(refreshLoopLike, 300).then(
      () => {
        throw new Error("全体上限で打ち切られませんでした");
      },
      (reason) => reason,
    );
    expect(error).toBeInstanceOf(AuthRetryableFetchError);
    expect(isTransientAuthError(error)).toBe(true);
  });
});

describe("タイムアウト後のタイマー残存", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("createTimeoutFetch の成功時はタイマーが残らない", async () => {
    vi.useFakeTimers();
    const baseFetch = (async () =>
      new Response("ok")) as unknown as typeof fetch;
    const pending = createTimeoutFetch(
      5000,
      baseFetch,
    )("https://example.test/user");
    await pending;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("withAuthTimeout の解決時はタイマーが残らない", async () => {
    vi.useFakeTimers();
    await withAuthTimeout(Promise.resolve(1), 5000);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("isPublicSkipPath / isAuthRoute", () => {
  it("静的ファイル・/_next・/api・/auth/ は認証スキップ", () => {
    expect(isPublicSkipPath("/favicon.ico")).toBe(true);
    expect(isPublicSkipPath("/logo.png")).toBe(true);
    expect(isPublicSkipPath("/_next/static/chunk.js")).toBe(true);
    expect(isPublicSkipPath("/api/health")).toBe(true);
    // Stripe webhook authenticates by signature, not by session (app/api/stripe/webhook/route.ts).
    expect(isPublicSkipPath("/api/stripe/webhook")).toBe(true);
    expect(isPublicSkipPath("/auth/callback")).toBe(true);
  });

  it("/auth-error は /auth/ ではないのでスキップ対象外", () => {
    expect(isPublicSkipPath("/auth-error")).toBe(false);
  });

  it("/login とその配下は認証画面", () => {
    expect(isAuthRoute("/login")).toBe(true);
    expect(isAuthRoute("/login/reset")).toBe(true);
    expect(isAuthRoute("/matters")).toBe(false);
  });
});

describe("classifyPath（public / protected / restricted）", () => {
  it("認証不要で通過するパス", () => {
    expect(classifyPath("/auth/callback")).toEqual({ kind: "public_skip" });
    expect(classifyPath("/auth-error")).toEqual({ kind: "open" });
  });

  it("/login 配下は保護ルートより auth_route を優先する（現行表に /login 制限は無い）", () => {
    expect(classifyPath("/login")).toEqual({ kind: "auth_route" });
    expect(classifyPath("/login/reset")).toEqual({ kind: "auth_route" });
  });

  it("ロール制限なしのログイン必須", () => {
    expect(classifyPath("/")).toEqual({ kind: "auth_only" });
    expect(classifyPath("/matters")).toEqual({ kind: "auth_only" });
    expect(classifyPath("/matters/1")).toEqual({ kind: "auth_only" });
  });

  it("/new は廃止済みのため保護対象外（未定義ルートとして open）", () => {
    expect(classifyPath("/new")).toEqual({ kind: "open" });
  });

  it("ロール制限ルートと許可ロール", () => {
    // /matters/team and /matters/accounting are under /matters (AUTH_ONLY_ROUTES), but a matching
    // ROUTE_PERMISSIONS entry exists, so restricted takes priority.
    expect(classifyPath("/matters/team")).toEqual({
      kind: "restricted",
      route: "/matters/team",
      allowed: ["teamleader", "admin"],
    });
    expect(classifyPath("/matters/accounting")).toEqual({
      kind: "restricted",
      route: "/matters/accounting",
      allowed: ["accounting", "admin"],
    });
    expect(classifyPath("/matters/team/sub")).toEqual({
      kind: "restricted",
      route: "/matters/team",
      allowed: ["teamleader", "admin"],
    });
    expect(classifyPath("/team")).toEqual({
      kind: "restricted",
      route: "/team",
      allowed: ["teamleader", "admin"],
    });
    expect(classifyPath("/accounting")).toEqual({
      kind: "restricted",
      route: "/accounting",
      allowed: ["accounting", "admin"],
    });
    expect(classifyPath("/profit-loss")).toEqual({
      kind: "restricted",
      route: "/profit-loss",
      allowed: ["teamleader", "accounting", "admin"],
    });
    expect(classifyPath("/recurring-costs")).toEqual({
      kind: "restricted",
      route: "/recurring-costs",
      allowed: ["accounting", "admin"],
    });
    expect(classifyPath("/extra-entries")).toEqual({
      kind: "restricted",
      route: "/extra-entries",
      allowed: ["accounting", "admin"],
    });
    expect(classifyPath("/external-payments")).toEqual({
      kind: "restricted",
      route: "/external-payments",
      allowed: ["accounting", "admin"],
    });
    expect(classifyPath("/stripe-payments")).toEqual({
      kind: "restricted",
      route: "/stripe-payments",
      allowed: ["accounting", "admin"],
    });
    expect(classifyPath("/dashboard")).toEqual({
      kind: "restricted",
      route: "/dashboard",
      allowed: ["admin"],
    });
    expect(classifyPath("/dashboard/users")).toEqual({
      kind: "restricted",
      route: "/dashboard",
      allowed: ["admin"],
    });
    expect(classifyPath("/team/sub")).toEqual({
      kind: "restricted",
      route: "/team",
      allowed: ["teamleader", "admin"],
    });
    expect(classifyPath("/teamX")).toEqual({ kind: "open" });
  });
});

describe("isProfilesTimeoutError（Issue #137）", () => {
  it("postgrest-js が包んだ TimeoutError をタイムアウトと判定する", () => {
    // PostgrestBuilder.ts's catch clause wraps errors as `${name}: ${message}`.
    expect(
      isProfilesTimeoutError({
        message: `TimeoutError: Supabase Auth request timed out after ${AUTH_FETCH_TIMEOUT_MS}ms`,
        code: "",
      }),
    ).toBe(true);
  });

  it("AbortError 由来もタイムアウトと判定する", () => {
    expect(
      isProfilesTimeoutError({ message: "AbortError: aborted", code: "" }),
    ).toBe(true);
    expect(isProfilesTimeoutError({ name: "TimeoutError" })).toBe(true);
    expect(isProfilesTimeoutError({ name: "AbortError" })).toBe(true);
  });

  it("通常の取得失敗（RLS 違反等）はタイムアウトではない", () => {
    expect(
      isProfilesTimeoutError({
        message:
          'new row violates row-level security policy for table "profiles"',
        code: "42501",
      }),
    ).toBe(false);
    expect(isProfilesTimeoutError({ message: "boom", code: "PGRST001" })).toBe(
      false,
    );
    expect(isProfilesTimeoutError(null)).toBe(false);
    expect(isProfilesTimeoutError(undefined)).toBe(false);
    expect(isProfilesTimeoutError({})).toBe(false);
  });
});

describe("profiles 取得のタイムアウト合成（Issue #137）", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // Reproduce middleware's composition (Promise.resolve(thenable) + withAuthTimeout) with fake timers to show
  // which path yields the 503 equivalent. postgrest-js equivalent: a fetch abort is wrapped in an
  // { error } return value instead of being thrown.
  const postgrestLike = (fetch: typeof globalThis.fetch) =>
    ({
      then: (
        resolve: (value: unknown) => void,
        reject: (reason: unknown) => void,
      ) => {
        fetch("https://example.test/profiles")
          .then(
            () => resolve({ data: { class: "admin" }, error: null }),
            (fetchError: Error) =>
              resolve({
                data: null,
                error: {
                  message: `${fetchError.name}: ${fetchError.message}`,
                  details: "",
                  hint: "",
                  code: "",
                },
              }),
          )
          .then(undefined, reject);
      },
    }) as unknown as Promise<{
      data: { class: string } | null;
      error: { message: string; code: string } | null;
    }>;

  it("ヘッダ待ちハングでは内側タイマーが先に発火し error オブジェクトで解決する", async () => {
    vi.useFakeTimers();
    const profileQuery = postgrestLike(
      createTimeoutFetch(AUTH_FETCH_TIMEOUT_MS, hangingFetch),
    );
    const pending = withAuthTimeout(
      Promise.resolve(profileQuery),
      AUTH_PROFILES_TIMEOUT_MS,
    );
    const assertion = pending.then(
      (result) => {
        // The inner abort arrives as error, not as an outer throw. With the same delay the outer fires first,
        // so this assertion fails without the AUTH_PROFILES_TIMEOUT_MS margin.
        expect(result.error).not.toBeNull();
        expect(isProfilesTimeoutError(result.error)).toBe(true);
      },
      () => {
        throw new Error("外側タイマーが先に発火しました");
      },
    );
    await vi.advanceTimersByTimeAsync(AUTH_PROFILES_TIMEOUT_MS);
    await assertion;
  });

  it("応答も中断も無い場合（ボディ停滞の想定）は外側タイマーが throw する", async () => {
    vi.useFakeTimers();
    const neverSettling = { then: () => {} } as unknown as Promise<never>;
    const pending = withAuthTimeout(
      Promise.resolve(neverSettling),
      AUTH_PROFILES_TIMEOUT_MS,
    );
    const assertion = pending.then(
      () => {
        throw new Error("解決してはならない");
      },
      (reason) => {
        expect(reason).toBeInstanceOf(AuthRetryableFetchError);
        expect(isTransientAuthError(reason)).toBe(true);
      },
    );
    await vi.advanceTimersByTimeAsync(AUTH_PROFILES_TIMEOUT_MS);
    await assertion;
  });
});

describe("decideRoleAccess（JWT クレームからの権限判定）", () => {
  const teamRoute = ["teamleader", "admin"] as const;
  const accountingRoute = ["accounting", "admin"] as const;

  it("class だけで許可されるなら、フラグのクレームが無くても DB を引かずに許可する", () => {
    expect(decideRoleAccess(teamRoute, "admin", null)).toBe("allow");
    expect(decideRoleAccess(accountingRoute, "accounting", null)).toBe("allow");
  });

  it("フラグのクレームが true なら、チームリーダーを許可するルートを許可する", () => {
    expect(decideRoleAccess(teamRoute, "public", true)).toBe("allow");
    expect(decideRoleAccess(teamRoute, "accounting", true)).toBe("allow");
  });

  it("経理 + フラグは、チームのルートと経理のルートの両方を許可する", () => {
    expect(decideRoleAccess(teamRoute, "accounting", true)).toBe("allow");
    expect(decideRoleAccess(accountingRoute, "accounting", true)).toBe("allow");
  });

  it("フラグのクレームが無く class だけでは許可されない場合、チームリーダーを許可するルートでは DB を引く", () => {
    expect(decideRoleAccess(teamRoute, "public", null)).toBe("fetch_profile");
    expect(decideRoleAccess(teamRoute, "accounting", null)).toBe(
      "fetch_profile",
    );
  });

  it("チームリーダーを許可しないルートでは、フラグのクレームが無くても DB を引かず拒否する", () => {
    expect(decideRoleAccess(accountingRoute, "public", null)).toBe("deny");
    expect(decideRoleAccess(["admin"], "accounting", null)).toBe("deny");
  });

  it("フラグのクレームが false で class でも許可されないなら、DB を引かず拒否する", () => {
    expect(decideRoleAccess(teamRoute, "public", false)).toBe("deny");
    expect(decideRoleAccess(accountingRoute, "public", false)).toBe("deny");
  });

  it("class のクレームが無くても、フラグが true でチームリーダーのルートなら DB を引かずに許可する", () => {
    expect(decideRoleAccess(teamRoute, null, true)).toBe("allow");
  });

  it("class のクレームが無く、フラグでも許可されないときは DB を引く", () => {
    expect(decideRoleAccess(teamRoute, null, null)).toBe("fetch_profile");
    expect(decideRoleAccess(teamRoute, null, false)).toBe("fetch_profile");
    expect(decideRoleAccess(accountingRoute, null, true)).toBe("fetch_profile");
  });

  it("class のクレームが 'teamleader'（旧値）でもチームリーダー扱いにはしない", () => {
    expect(decideRoleAccess(teamRoute, "teamleader", false)).toBe("deny");
  });
});

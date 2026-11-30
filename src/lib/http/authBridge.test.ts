import { afterEach, describe, expect, it, vi } from "vitest";

import {
  setRefreshHandler,
  tryRefreshAccessToken,
} from "@/lib/http/authBridge";

describe("authBridge refresh coordination", () => {
  afterEach(() => {
    setRefreshHandler(null);
  });

  it("shares one refresh request across concurrent 401 responses", async () => {
    let resolveRefresh: ((token: string) => void) | undefined;
    const refresh = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    setRefreshHandler(refresh);

    const first = tryRefreshAccessToken();
    const second = tryRefreshAccessToken();
    resolveRefresh?.("new-access-token");

    await expect(Promise.all([first, second])).resolves.toEqual([
      "new-access-token",
      "new-access-token",
    ]);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("allows a later refresh after the previous request finishes", async () => {
    const refresh = vi
      .fn<() => Promise<string | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("next-token");
    setRefreshHandler(refresh);

    await expect(tryRefreshAccessToken()).resolves.toBeNull();
    await expect(tryRefreshAccessToken()).resolves.toBe("next-token");
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});

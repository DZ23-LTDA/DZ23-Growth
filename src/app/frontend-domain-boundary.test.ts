import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

describe("frontend production domain boundary", () => {
  it("redirects every private entry route from public domains to the canonical app origin", () => {
    const nginx = readFileSync("nginx.conf", "utf8");
    expect(nginx).toContain('map "$host:$uri" $canonical_app_redirect');
    expect(nginx).toContain("/(?:dashboard|auth|login|onboarding)");
    expect(nginx).toContain("https://app.dz23.com.br$app_path");
    expect(nginx).toContain("return 308 $canonical_app_redirect$is_args$args;");
  });
});

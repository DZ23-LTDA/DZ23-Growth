import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ProviderLogo } from "./ProviderLogo";
import { buildProviderLogoUrl } from "./provider-logo-url";

describe("ProviderLogo", () => {
  it("builds a Logo.dev URL only for a known provider and publishable key", () => {
    const url = buildProviderLogoUrl("stripe", "pk_example");
    expect(url).toContain("https://img.logo.dev/stripe.com?");
    expect(url).toContain("token=pk_example");
    expect(buildProviderLogoUrl("stripe", "sk_private")).toBeNull();
    expect(buildProviderLogoUrl("unknown", "pk_example")).toBeNull();
  });

  it("renders accessible initials when Logo.dev is not configured", () => {
    render(
      <ProviderLogo
        providerId="stripe"
        providerName="Stripe"
        initials="St"
      />,
    );
    expect(screen.getByLabelText("Logo Stripe")).toHaveTextContent("St");
  });
});

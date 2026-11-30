import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ApiKeysSection } from "./ApiKeysSection";
import { WebhooksSection } from "./WebhooksSection";

vi.mock("@/config/runtime", () => ({
  runtime: {
    USE_REST_API: true,
  },
}));

vi.mock("@/pages/developers/components/ApiKeysTab", () => ({
  ApiKeysTab: () => <div>CRUD real de API Keys</div>,
}));

vi.mock("@/pages/developers/components/WebhooksTab", () => ({
  WebhooksTab: () => <div>CRUD real de Webhooks</div>,
}));

describe("Settings API Keys and Webhooks backend mode", () => {
  it("embeds API Keys management backed by the real Developers contract", () => {
    render(<ApiKeysSection />);

    expect(screen.getByText("CRUD real de API Keys")).toBeInTheDocument();
    expect(screen.queryByText(/API Keys requerem contrato backend oficial/i)).not.toBeInTheDocument();
  });

  it("embeds Webhooks management backed by the real Developers contract", () => {
    render(<WebhooksSection />);

    expect(screen.getByText("CRUD real de Webhooks")).toBeInTheDocument();
    expect(screen.queryByText(/Webhooks requerem contrato backend oficial/i)).not.toBeInTheDocument();
  });
});

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { INTEGRATION_PROVIDERS } from "@/services/integrations.service";

import { ProviderLogo } from "./ProviderLogo";

/*
 * FIX-O15 (2d): a lista de Integrações buscava o logotipo de cada provedor em `img.logo.dev`, pelo navegador de quem usa o
 * sistema (com a chave pública embutida no build). Agora a marca visual é local: as iniciais do provedor. Nenhum `src` sai do app.
 * A chave do Logo.dev ainda existir no ambiente não pode trazer o pedido de volta.
 */
vi.mock("@/config/runtime", () => ({ runtime: { LOGODEV_PUBLISHABLE_KEY: "pk_example" } }));

describe("ProviderLogo", () => {
  it.each(INTEGRATION_PROVIDERS.map((provider) => [provider.id, provider.name, provider.logoInitials] as const))(
    "%s: mostra as iniciais e nenhuma imagem de fora do app",
    (id, name, initials) => {
      const { container } = render(<ProviderLogo providerId={id} providerName={name} initials={initials} />);
      expect(screen.getByLabelText(`Logo ${name}`)).toHaveTextContent(initials);
      expect(container.querySelectorAll("img, [src], [srcset]")).toHaveLength(0);
      expect(container.innerHTML).not.toMatch(/logo\.dev|https?:\/\//u);
    },
  );

  it("o catálogo tem provedores e todos têm iniciais", () => {
    expect(INTEGRATION_PROVIDERS.length).toBeGreaterThan(0);
    for (const provider of INTEGRATION_PROVIDERS) expect(provider.logoInitials.trim()).not.toBe("");
  });
});

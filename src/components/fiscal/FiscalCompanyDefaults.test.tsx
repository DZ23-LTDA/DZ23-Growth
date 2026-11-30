import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { NfseIssueCard } from "./NfseIssueCard";
import { TransportIssueCard } from "./TransportIssueCard";
import type { CompanySettingsDto } from "@/services/company-settings.service";

vi.mock("@/services/hooks/useFiscal", () => ({
  useIssueFiscalDocument: () => ({ isPending: false, mutateAsync: vi.fn() }),
}));

const company: CompanySettingsDto = {
  tenantId: "tenant-a",
  companyId: "company-a",
  cnpj: "12345678000190",
  municipalRegistration: "IM-123",
  stateRegistration: "IE-456",
  municipalityCode: "3550308",
  city: "São Paulo",
  state: "SP",
  cnae: "6201-5/01",
};

describe("Fiscal company defaults", () => {
  it("reuses the official company profile in NFS-e without requiring repeated typing", () => {
    render(<NfseIssueCard ready providerName="Focus NFe" company={company} clients={[]} />);
    expect(screen.getByDisplayValue("12345678000190")).toHaveAttribute("readonly");
    expect(screen.getByDisplayValue("IM-123")).toBeEnabled();
    expect(screen.getByDisplayValue("3550308")).toBeEnabled();
    expect(screen.getByDisplayValue("6201501")).toBeEnabled();
  });

  it("reuses issuer and origin data in CT-e and MDF-e", () => {
    render(<TransportIssueCard ready company={company} companyName="Empresa Teste" />);
    expect(screen.getByDisplayValue("IE-456")).toBeEnabled();
    expect(screen.getAllByDisplayValue("3550308")).toHaveLength(2);
    expect(screen.getAllByDisplayValue("São Paulo")).toHaveLength(2);
    expect(screen.getAllByDisplayValue("SP")).toHaveLength(2);
  });
});

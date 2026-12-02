import { describe, expect, it } from "vitest";

import { WORKSPACE_RESOURCES } from "@/services/rest-contracts";
import { REST_RESOURCES } from "./RestProvider";

describe("RestProvider resource mapping", () => {
  it("só aponta para recursos que o backend do núcleo expõe", () => {
    const backend = new Set<string>(WORKSPACE_RESOURCES);
    const outsideCore = Object.values(REST_RESOURCES).filter((resource) => !backend.has(resource));
    expect(outsideCore).toEqual([]);
  });

  it("mantém o caminho canônico dos documentos financeiros e não monta os recursos movidos (F2-I4)", () => {
    expect(REST_RESOURCES.financialDocuments).toBe("financial-documents");
    expect(Object.keys(REST_RESOURCES)).not.toContain("crm");
    expect(Object.values(REST_RESOURCES)).not.toContain("deals");
  });
});

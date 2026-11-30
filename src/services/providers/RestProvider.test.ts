import { describe, expect, it } from "vitest";

import { WORKSPACE_RESOURCES } from "@/services/rest-contracts";
import { REST_RESOURCES } from "./RestProvider";

describe("RestProvider resource mapping", () => {
  it("só aponta para recursos que o backend do núcleo expõe", () => {
    const backend = new Set<string>(WORKSPACE_RESOURCES);
    const outsideCore = Object.values(REST_RESOURCES).filter((resource) => !backend.has(resource));
    expect(outsideCore).toEqual([]);
  });

  it("mantém o caminho canônico dos negócios do CRM", () => {
    expect(REST_RESOURCES.crm).toBe("deals");
    expect(REST_RESOURCES.financialDocuments).toBe("financial-documents");
  });
});

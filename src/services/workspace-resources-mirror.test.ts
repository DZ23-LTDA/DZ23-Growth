import { describe, expect, it } from "vitest";

import { WORKSPACE_RESOURCES } from "@/services/rest-contracts";
// O backend é a fonte da verdade dos recursos genéricos do workspace. O app do navegador não importa
// código do backend; só este teste importa a lista real (o arquivo não tem dependências) e exige que o
// espelho do frontend seja igual, na mesma ordem.
import { workspaceRecordResources } from "../../backend/api/src/workspace-records/workspace-records.types";

describe("espelho dos recursos do workspace", () => {
  it("lista do frontend é igual à do backend, na mesma ordem", () => {
    expect(workspaceRecordResources.length).toBeGreaterThan(0);
    expect([...WORKSPACE_RESOURCES]).toEqual([...workspaceRecordResources]);
  });

  it("não repete recursos", () => {
    expect(new Set(WORKSPACE_RESOURCES).size).toBe(WORKSPACE_RESOURCES.length);
  });
});

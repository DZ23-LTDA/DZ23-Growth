import { describe, expect, it } from "vitest";

import { businessTypeIds } from "../../backend/api/src/operational-onboarding/business-niche-packages";
import { BUSINESS_TYPE_IDS } from "./operational-onboarding.service";

// O onboarding envia businessType para /api/onboarding/operational/{plan,plan/review,complete};
// o backend valida contra businessTypeIds. Qualquer valor fora do enum vira 400.
describe("contrato de businessType do onboarding operacional", () => {
  it("o frontend envia exatamente os ids aceitos pelo backend", () => {
    expect([...BUSINESS_TYPE_IDS].sort()).toEqual([...businessTypeIds].sort());
  });
});

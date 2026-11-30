import { describe, expect, it } from "vitest";

import { DataProvider } from ".";
import { RestProvider } from "./RestProvider";

describe("DataProvider production selection", () => {
  it("always resolves to the REST provider", () => {
    expect(DataProvider).toBe(RestProvider);
  });

  it("does not expose local mock resources through the selected provider", () => {
    expect(Object.values(DataProvider)).not.toContain("mock-company");
  });
});

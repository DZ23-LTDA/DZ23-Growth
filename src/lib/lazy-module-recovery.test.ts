import { describe, expect, it } from "vitest";
import { isLazyModuleLoadError, loadLazyModule } from "./lazy-module-recovery";

describe("lazy module recovery", () => {
  it.each([
    new TypeError("Failed to fetch dynamically imported module: https://app.example/assets/page.js"),
    new Error("ChunkLoadError: Loading chunk 42 failed"),
    new Error("error loading dynamically imported module"),
    new Error("Importing a module script failed"),
  ])("recognizes stale deployment chunk failures", (error) => {
    expect(isLazyModuleLoadError(error)).toBe(true);
  });

  it("does not classify unrelated application errors as stale chunks", () => {
    expect(isLazyModuleLoadError(new Error("Permission denied"))).toBe(false);
  });

  it("returns successfully loaded modules without browser globals", async () => {
    const loaded = await loadLazyModule(async () => ({ value: 23 }));
    expect(loaded).toEqual({ value: 23 });
  });
});

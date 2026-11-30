import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

type PackageManifest = {
  devDependencies?: Record<string, string>;
  overrides?: Record<string, string>;
};

const manifest = JSON.parse(
  readFileSync(resolve(process.cwd(), "package.json"), "utf8"),
) as PackageManifest;

describe("frontend build toolchain security contract", () => {
  it("keeps ESLint and the React Hooks plugin on versions that support ESLint 10", () => {
    expect(manifest.devDependencies?.eslint).toBe("10.8.0");
    expect(manifest.devDependencies?.["eslint-plugin-react-hooks"]).toBe("7.1.1");
  });

  it("pins the patched brace expansion implementation for transitive build tools", () => {
    expect(manifest.overrides?.["brace-expansion"]).toBe("5.0.9");
  });
});

import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();

describe("React Router v8 production contract", () => {
  it("uses the supported v8 package without the removed compatibility package", () => {
    const packageJson = JSON.parse(
      readFileSync(resolve(root, "package.json"), "utf8"),
    ) as { dependencies?: Record<string, string> };

    expect(packageJson.dependencies?.["react-router"]).toBe("^8.5.3");
    expect(packageJson.dependencies?.["react-router-dom"]).toBeUndefined();
  });

  it("keeps DOM-only RouterProvider on the authenticated entry and forbids legacy imports", () => {
    const sourceFiles = globSync("src/**/*.{ts,tsx}", { cwd: root }).filter(
      (file) => !file.endsWith("react-router-v8-contract.test.ts"),
    );
    const legacyImports = sourceFiles.filter((file) =>
      readFileSync(resolve(root, file), "utf8").includes("react-router-dom"),
    );
    const applicationRootSource = readFileSync(
      resolve(root, "src/app/ApplicationRoot.tsx"),
      "utf8",
    );

    expect(legacyImports).toEqual([]);
    expect(applicationRootSource).toContain(
      'import { RouterProvider } from "react-router/dom";',
    );
  });
});

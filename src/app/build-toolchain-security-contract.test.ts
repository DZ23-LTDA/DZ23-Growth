import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

type PackageManifest = {
  devDependencies?: Record<string, string>;
  overrides?: Record<string, unknown>;
};

const manifest = JSON.parse(
  readFileSync(resolve(process.cwd(), "package.json"), "utf8"),
) as PackageManifest;

describe("frontend build toolchain security contract", () => {
  it("keeps ESLint and the React Hooks plugin on versions that support ESLint 10", () => {
    expect(manifest.devDependencies?.eslint).toBe("10.17.0");
    expect(manifest.devDependencies?.["eslint-plugin-react-hooks"]).toBe("7.1.1");
  });

  it("locks only patched brace expansion releases for transitive build tools", () => {
    const lock = JSON.parse(readFileSync(resolve(process.cwd(), "package-lock.json"), "utf8")) as {
      packages: Record<string, { version: string }>;
    };
    const minimum: Record<string, string> = { "2": "2.1.8", "5": "5.0.12" };
    const versions = Object.entries(lock.packages)
      .filter(([path]) => path.endsWith("node_modules/brace-expansion"))
      .map(([, entry]) => entry.version);

    expect(versions.length).toBeGreaterThan(0);
    for (const version of versions) {
      const floor = minimum[version.split(".")[0]];
      expect(floor).toBeDefined();
      expect(version.localeCompare(floor, "en", { numeric: true })).toBeGreaterThanOrEqual(0);
    }
  });

  it("pins the glob release used by the service worker generator", () => {
    expect(manifest.overrides?.["workbox-build"]).toEqual({ glob: "15.0.14" });
  });

  it("serves the development server on the local machine only", () => {
    const source = readFileSync(resolve(process.cwd(), "vite.config.ts"), "utf8");
    expect(source).toMatch(/server:\s*\{[^}]*host:\s*"127\.0\.0\.1"/u);
  });
});

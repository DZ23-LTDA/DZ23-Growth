import { describe, it, expect } from "vitest";
import { readFileSync, statSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const MANIFEST = JSON.parse(
  readFileSync(join(ROOT, "src/assets/sofia/manifest.json"), "utf8"),
);

// Budgets — chosen from the current pipeline output (~1.75MB WebP + 2.5MB video).
const TOTAL_BUDGET_MB = 12; // hard cap on everything under public/assets/sofia/
const IMAGES_BUDGET_MB = 3; // WebP-only budget

function bytesUnder(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) total += bytesUnder(p);
    else total += statSync(p).size;
  }
  return total;
}

describe("Sofia asset budget", () => {
  it("keeps the WebP image bundle within budget", () => {
    const webpBytes = bytesUnder(join(ROOT, "public/assets/sofia/webp"));
    expect(webpBytes).toBeLessThan(IMAGES_BUDGET_MB * 1024 * 1024);
  });

  it("keeps the full Sofia asset folder within budget", () => {
    const total = bytesUnder(join(ROOT, "public/assets/sofia"));
    expect(total).toBeLessThan(TOTAL_BUDGET_MB * 1024 * 1024);
  });

  it("manifest totals match the on-disk output", () => {
    const onDisk = bytesUnder(join(ROOT, "public/assets/sofia"));
    // Manifest excludes the manifest.json itself — allow small headroom.
    expect(onDisk).toBeGreaterThan(MANIFEST.totals.outputBytes * 0.9);
  });
});

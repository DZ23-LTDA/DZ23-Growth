import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import {
  SOFIA_STATES,
  SOFIA_CRITICAL_ASSETS,
  getSofiaAsset,
  getSofiaVideo,
} from "./sofiaAssets";
import { SofiaVisual } from "./SofiaVisual";

describe("sofiaAssets manifest", () => {
  it("resolves every declared state to a valid asset", () => {
    for (const state of SOFIA_STATES) {
      const asset = getSofiaAsset(state);
      expect(asset.sources.length).toBeGreaterThan(0);
      expect(asset.fallback).toMatch(/\/assets\/sofia\/webp\/\d+\/sofia-.+\.webp$/);
      expect(asset.alt.length).toBeGreaterThan(0);
      for (const s of asset.sources) {
        expect(s.width).toBeGreaterThan(0);
        expect(s.url).toContain(`/${s.width}/`);
      }
    }
  });

  it("exposes the animated video with a poster", () => {
    const v = getSofiaVideo("animated");
    expect(v.path).toMatch(/\/assets\/sofia\/video\/sofia-animated\.mp4$/);
    expect(v.poster.path).toMatch(/\/assets\/sofia\/posters\/sofia-animated\.webp$/);
  });

  it("keeps the critical asset list small and lightweight", () => {
    expect(SOFIA_CRITICAL_ASSETS.length).toBeLessThanOrEqual(6);
    // Only tiny (<= 512px) variants belong in the precache.
    for (const url of SOFIA_CRITICAL_ASSETS) {
      const match = url.match(/\/webp\/(\d+)\//);
      expect(match).not.toBeNull();
      expect(Number(match![1])).toBeLessThanOrEqual(512);
    }
  });
});

describe("SofiaVisual", () => {
  it("renders an <img> with srcset for still poses", () => {
    const { container } = render(<SofiaVisual state="happy" size="md" />);
    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(img!.getAttribute("srcset")).toContain("128w");
    expect(img!.getAttribute("alt")).toMatch(/Sofia/i);
  });

  it("renders a <video> when `video` is set", () => {
    const { container } = render(<SofiaVisual state="home" video size="hero" />);
    const video = container.querySelector("video");
    expect(video).not.toBeNull();
    expect(video!.getAttribute("poster")).toContain("/assets/sofia/posters/");
  });
});

import { describe, expect, it } from "vitest";
import { normalizeHealthScoreSettings } from "./healthScoreSettingsApi";

describe("health score settings normalization", () => {
  it("accepts only a valid company settings record and sanitizes overrides", () => {
    expect(normalizeHealthScoreSettings({
      id: "settings-1",
      recordType: "health_score_settings",
      weights: { engajamento: 0.4, financeiro: 0.3, suporte: 0.2, recencia: 0.1 },
      thresholds: { critical: 20, atRisk: 45, neutral: 70, healthy: 90 },
      overrides: { contact_1: 81, invalid: 120, text: "90" },
    })).toEqual({
      id: "settings-1",
      config: {
        weights: { engajamento: 0.4, financeiro: 0.3, suporte: 0.2, recencia: 0.1 },
        thresholds: { critical: 20, atRisk: 45, neutral: 70, healthy: 90 },
      },
      overrides: { contact_1: 81 },
    });
  });

  it("falls back safely when the backend record is absent or malformed", () => {
    expect(normalizeHealthScoreSettings(undefined).config.weights.engajamento).toBe(0.3);
    expect(normalizeHealthScoreSettings({ recordType: "other" }).overrides).toEqual({});
  });
});

import { describe, expect, it } from "vitest";

import { normalizeEvolutionPairingCode } from "./evolution-pairing-code";

describe("normalizeEvolutionPairingCode", () => {
  it("keeps short human-readable pairing codes", () => {
    expect(normalizeEvolutionPairingCode(" 1234-5678 ")).toBe("1234-5678");
  });

  it("rejects encoded QR payloads that would overflow the interface", () => {
    expect(normalizeEvolutionPairingCode("2@payload,base64/segment=,another-segment=" )).toBeNull();
  });
});

import { describe, expect, it } from "vitest";

import { extractNfeAccessKey } from "@/features/catalog/received-invoice-import";

describe("extractNfeAccessKey", () => {
  it("reads the 44 digit key from plain text and a SEFAZ QR URL", () => {
    const key = "35190712345678000123550010000012341000012345";
    expect(extractNfeAccessKey(key)).toBe(key);
    expect(extractNfeAccessKey(`https://sefaz.example/qrcode?p=${key}|2|1|token`)).toBe(key);
  });

  it("rejects text without exactly one 44 digit access key", () => {
    expect(extractNfeAccessKey("123456")).toBeUndefined();
  });
});

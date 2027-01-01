import { describe, expect, it } from "vitest";

import { suggestPasskeyName } from "./passkey-names";

const WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";

describe("nome sugerido para a chave de acesso", () => {
  it.each([
    [{ attachment: "platform" }, WINDOWS, "Computador com Windows"],
    [{ attachment: "platform" }, "Mozilla/5.0 (Macintosh; Intel Mac OS X)", "Mac"],
    [{ attachment: "platform" }, "Mozilla/5.0 (Linux; Android 16) Mobile", "Celular"],
    [{ attachment: "cross-platform", transports: ["hybrid", "internal"] }, WINDOWS, "Celular"],
    [{ attachment: "cross-platform", transports: ["usb"] }, WINDOWS, "Chave de segurança"],
  ])("%j em %s vira %s", (saved, userAgent, expected) => {
    expect(suggestPasskeyName(saved, [], userAgent)).toBe(expected);
  });

  it("não repete um nome que já existe", () => {
    expect(suggestPasskeyName({ attachment: "cross-platform" }, ["celular", "Celular 2"], WINDOWS)).toBe("Celular 3");
  });
});

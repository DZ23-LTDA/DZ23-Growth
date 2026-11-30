import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import * as backendPolicy from "../../../backend/api/src/security/ip-address-policy";
import { URLS_INTERNAS } from "../../../backend/tests/ssrf-address-forms.fixture";
import { integrationBaseUrlError } from "./integration-base-url";
import { DENIED_IPV4_RANGES, DENIED_IPV6_RANGES, isDeniedIpLiteral } from "./ip-address-policy";

// F0-B6: o navegador repete a regra de rede do backend. O backend continua sendo a autoridade;
// este teste garante que as duas listas e os dois comportamentos não se afastem.
describe("regra de URL de integração no navegador", () => {
  it.each(URLS_INTERNAS)("recusa %s", (url) => {
    expect(integrationBaseUrlError(url)).toMatch(/endereço público/);
  });

  it("aceita endereço público", () => {
    expect(integrationBaseUrlError("https://8.8.8.8")).toBeUndefined();
    expect(integrationBaseUrlError("https://evolution.suaempresa.com.br")).toBeUndefined();
  });

  it("usa as mesmas faixas do backend", () => {
    expect(DENIED_IPV4_RANGES).toEqual(backendPolicy.DENIED_IPV4_RANGES);
    expect(DENIED_IPV6_RANGES).toEqual(backendPolicy.DENIED_IPV6_RANGES);
    const fonteBackend = readFileSync(path.resolve(__dirname, "../../../backend/api/src/security/ip-address-policy.ts"), "utf8");
    const fonteFront = readFileSync(path.resolve(__dirname, "./ip-address-policy.ts"), "utf8");
    const corpo = (fonte: string) => {
      // F0-B7: sem o marcador, slice(-1) compararia só o último caractere e passaria por engano.
      const inicio = fonte.indexOf("export const DENIED_IPV4_RANGES");
      expect(inicio).toBeGreaterThanOrEqual(0);
      return fonte.slice(inicio).replace(/\s+/gu, "").replace(/"/gu, "'");
    };
    expect(corpo(fonteFront)).toBe(corpo(fonteBackend));
  });

  it.each([
    "127.0.0.1", "100.64.1.1", "::ffff:7f00:1", "64:ff9b::a00:1", "2002:a00:1::", "::7f00:1",
    "8.8.8.8", "2606:4700:4700::1111", "64:ff9b::808:808", "example.com", "fe80::1", "ff02::1",
  ])("decide igual ao backend para %s", (host) => {
    expect(isDeniedIpLiteral(host)).toBe(backendPolicy.isDeniedIpLiteral(host));
  });
});

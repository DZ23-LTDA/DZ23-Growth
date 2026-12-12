import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/*
 * F1-FIX7 item 2 (A22, parte da F1): o navegador não fala mais com APIs públicas. CNPJ, feriados e
 * CEP passam pelo backend; bancos, DDD, IBGE, clima, geocodificação e câmbio saíram do front.
 * A CSP (`connect-src`) do site e do Admin Master libera só a própria origem, a API e o Google
 * Identity (Apple no Admin Master). FIX-O15 (2d): o CDN de logotipos (`img.logo.dev`) saiu de `img-src`; as marcas dos
 * provedores de Integrações são locais.
 */
const configs = ["nginx.conf", "nginx.admin.conf"] as const;

const publicApiHosts = [
  "brasilapi.com.br",
  "viacep.com.br",
  "opencep.com",
  "api.bcb.gov.br",
  "servicodados.ibge.gov.br",
  "economia.awesomeapi.com.br",
  "open-meteo.com",
  "nominatim.openstreetmap.org",
];

function policies(file: string): string[] {
  const text = readFileSync(resolve(process.cwd(), file), "utf8");
  return [...text.matchAll(/add_header Content-Security-Policy "([^"]+)"/gu)].map((match) => match[1]!);
}

function directive(policy: string, name: string): string | undefined {
  return policy
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name} `));
}

describe.each(configs)("CSP de %s (F1-FIX7)", (file) => {
  const withConnect = policies(file).filter((policy) => directive(policy, "connect-src"));

  it("tem ao menos uma política com connect-src", () => {
    expect(withConnect.length).toBeGreaterThan(0);
  });

  it.each(publicApiHosts)("connect-src não libera %s", (host) => {
    for (const policy of withConnect) expect(directive(policy, "connect-src")).not.toContain(host);
  });

  it("connect-src mantém a própria origem, a API e o Google Identity", () => {
    for (const policy of withConnect) {
      expect(directive(policy, "connect-src")).toMatch(/^connect-src 'self' https:\/\/api\.dz23\.com\.br https:\/\/accounts\.google\.com\b/u);
    }
  });

  it("img-src mantém as fotos do Google e não libera mais o CDN de logotipos (FIX-O15 2d)", () => {
    for (const policy of withConnect) {
      const images = directive(policy, "img-src") ?? "";
      expect(images).not.toContain("logo.dev");
      expect(images).toContain("https://lh3.googleusercontent.com");
    }
  });

  it("nenhuma política do arquivo cita o CDN de logotipos", () => {
    expect(readFileSync(resolve(process.cwd(), file), "utf8")).not.toContain("logo.dev");
  });
});

describe("o front não busca logotipo de fora (FIX-O15 2d)", () => {
  it("src/ não referencia o CDN de logotipos nem a chave dele fora de testes", async () => {
    const { globSync } = await import("node:fs");
    const files = globSync("src/**/*.{ts,tsx}", { cwd: process.cwd() })
      .filter((file) => !/\.test\.tsx?$|__tests__/u.test(file));
    const hits = files.filter((file) => /logo\.dev|LOGODEV/iu.test(readFileSync(resolve(process.cwd(), file), "utf8")));
    expect(hits).toEqual([]);
  });
});

describe("nenhum código do front chama as APIs públicas direto (F1-FIX7)", () => {
  it.each(publicApiHosts)("src/ não referencia %s fora de testes", async (host) => {
    const { globSync } = await import("node:fs");
    const files = globSync("src/**/*.{ts,tsx}", { cwd: process.cwd() })
      .filter((file) => !/\.test\.tsx?$|__tests__/u.test(file));
    const hits = files.filter((file) => readFileSync(resolve(process.cwd(), file), "utf8").includes(host));
    expect(hits).toEqual([]);
  });
});

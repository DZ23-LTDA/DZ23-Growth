import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A guarda de ambiente é a parte que mais importa aqui.
 *
 * A pré-renderização roda um navegador de verdade contra um servidor local a
 * cada build. Sem a guarda, todo build mandaria métricas da máquina de quem
 * compila para dentro dos dados de produção — números que não vieram de
 * visitante nenhum e que deslocariam a mediana justamente da métrica que se
 * quer medir.
 */

const chamadas: Array<(metrica: unknown) => void> = [];

vi.mock("web-vitals", () => ({
  onLCP: (cb: (m: unknown) => void) => chamadas.push(cb),
  onCLS: (cb: (m: unknown) => void) => chamadas.push(cb),
  onINP: (cb: (m: unknown) => void) => chamadas.push(cb),
}));

/**
 * O Blob do jsdom não tem `.text()` nem `.arrayBuffer()`, e `Response(blob)`
 * devolve a string "[object Blob]". Só o FileReader funciona aqui.
 */
function lerBlob(blob: Blob): Promise<string> {
  if (typeof blob.text === "function") return blob.text();
  return new Promise((resolve, reject) => {
    const leitor = new FileReader();
    leitor.onload = () => resolve(String(leitor.result));
    leitor.onerror = () => reject(leitor.error);
    leitor.readAsText(blob);
  });
}

function comHost(hostname: string) {
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...window.location, hostname, pathname: "/" },
  });
}

describe("medição de web vitals", () => {
  beforeEach(() => {
    chamadas.length = 0;
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("não mede durante a pré-renderização, que roda em servidor local", async () => {
    for (const host of ["127.0.0.1", "localhost", "0.0.0.0", "maquina.local"]) {
      chamadas.length = 0;
      vi.resetModules();
      comHost(host);
      const { medirWebVitals } = await import("./web-vitals");
      medirWebVitals();
      expect(chamadas, `mediu em ${host}`).toHaveLength(0);
    }
  });

  it("mede quando o host é o domínio público", async () => {
    comHost("www.dz23.com.br");
    const { medirWebVitals } = await import("./web-vitals");
    medirWebVitals();
    expect(chamadas).toHaveLength(3);
  });

  it("não registra duas vezes se for chamado de novo", async () => {
    comHost("www.dz23.com.br");
    const { medirWebVitals } = await import("./web-vitals");
    medirWebVitals();
    medirWebVitals();
    expect(chamadas).toHaveLength(3);
  });

  it("envia apenas os campos declarados, sem nada que identifique alguém", async () => {
    comHost("www.dz23.com.br");
    const enviados: Blob[] = [];
    vi.stubGlobal("navigator", {
      ...navigator,
      sendBeacon: (_url: string, corpo: Blob) => {
        enviados.push(corpo);
        return true;
      },
    });

    const { medirWebVitals } = await import("./web-vitals");
    medirWebVitals();
    chamadas[0]!({ name: "LCP", value: 1600, rating: "good" });

    expect(enviados).toHaveLength(1);
    const corpo = JSON.parse(await lerBlob(enviados[0]!)) as Record<string, unknown>;

    // `eMovel` só entra quando `matchMedia` responde; o resto é obrigatório.
    expect(Object.keys(corpo).sort()).toEqual(
      expect.arrayContaining(["avaliacao", "metrica", "rota", "valor"]),
    );
    expect(Object.keys(corpo).every((chave) =>
      ["avaliacao", "metrica", "rota", "valor", "eMovel", "tipoDeConexao"].includes(chave))).toBe(true);
    const serializado = JSON.stringify(corpo);
    for (const proibido of ["referrer", "userAgent", "id", "sessão", "session", "email", "ip"]) {
      expect(serializado.toLowerCase()).not.toContain(proibido.toLowerCase());
    }
  });

  it("não lança quando o navegador não oferece matchMedia", async () => {
    comHost("www.dz23.com.br");
    vi.stubGlobal("navigator", { ...navigator, sendBeacon: () => true });
    const original = window.matchMedia;
    // @ts-expect-error remoção deliberada para simular contexto sem suporte
    delete window.matchMedia;
    const { medirWebVitals } = await import("./web-vitals");
    medirWebVitals();
    expect(() => chamadas[0]!({ name: "LCP", value: 1600, rating: "good" })).not.toThrow();
    window.matchMedia = original;
  });

  it("não expõe caminho privado: rota fora da lista pública vira 'outra'", async () => {
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...window.location, hostname: "www.dz23.com.br", pathname: "/dashboard/cliente-123" },
    });
    const enviados: Blob[] = [];
    vi.stubGlobal("navigator", {
      ...navigator,
      sendBeacon: (_url: string, corpo: Blob) => {
        enviados.push(corpo);
        return true;
      },
    });

    const { medirWebVitals } = await import("./web-vitals");
    medirWebVitals();
    chamadas[0]!({ name: "LCP", value: 1600, rating: "good" });

    expect(enviados).toHaveLength(1);
    const texto = await lerBlob(enviados[0]!);
    expect(texto).not.toContain("cliente-123");
    expect(JSON.parse(texto).rota).toBe("outra");
  });
});

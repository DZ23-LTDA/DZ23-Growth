import { createServer, type Server } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { alvoDoE2E } from "../scripts/lib/alvo-e2e.mjs";

/**
 * F1-FIX10 — o ralo da barreira de rede do `npm run e2e` sem alvo explícito.
 *
 * A config manda o navegador e o `request` do Playwright saírem por um "proxy" em 127.0.0.1:<porta>.
 * Este servidor é esse proxy, e não encaminha nada: todo pedido a host fora do loopback (HTTP ou o
 * CONNECT de um HTTPS) recebe 403 aqui, na própria máquina, e fica anotado. Loopback (e o host do app
 * escolhido em E2E_BASE_URL) não passa por
 * ele (bypass). No fim, o resumo diz quantas tentativas foram recusadas — nenhuma saiu.
 */
const RELATORIO = resolve("test-results", "barreira-rede-e2e.json");

export default async function barreiraDeRede() {
  const alvo = alvoDoE2E(process.env);
  if (alvo.explicito || !alvo.porta) return undefined;

  const recusados: string[] = [];
  const servidor: Server = createServer((pedido, resposta) => {
    recusados.push(`${pedido.method} ${pedido.url}`);
    resposta
      .writeHead(403, { "content-type": "text/plain; charset=utf-8", "x-dz23-barreira": "recusado" })
      .end("barreira de rede do e2e: host fora do loopback recusado (para falar com a API real, defina VITE_API_URL)");
  });
  servidor.on("connect", (pedido, socket) => {
    recusados.push(`CONNECT ${pedido.url}`);
    socket.end("HTTP/1.1 403 Forbidden\r\nx-dz23-barreira: recusado\r\n\r\n");
  });

  await new Promise<void>((pronto, falhou) => {
    servidor.once("error", (erro) =>
      falhou(new Error(`barreira de rede do e2e: a porta ${alvo.porta} está ocupada (troque com E2E_BARREIRA_PORTA): ${erro.message}`)),
    );
    servidor.listen(alvo.porta, "127.0.0.1", () => pronto());
  });
  console.log(`[barreira e2e] sem alvo explícito: API em ${alvo.apiUrl}; host fora do loopback é recusado em 127.0.0.1:${alvo.porta}.`);

  return async () => {
    await new Promise<void>((pronto) => servidor.close(() => pronto()));
    mkdirSync(dirname(RELATORIO), { recursive: true });
    writeFileSync(RELATORIO, JSON.stringify({ recusados }, null, 2));
    const hosts = [...new Set(recusados.map((linha) => linha.replace(/^\S+ /u, "").replace(/^https?:\/\//u, "").split("/")[0]))];
    console.log(
      `[barreira e2e] ${recusados.length} tentativa(s) de sair do loopback recusada(s) na máquina, nenhuma enviada` +
        (hosts.length ? `: ${hosts.join(", ")}` : "."),
    );
  };
}

/**
 * F3 FLAKY-ACT-RAIZ — espera a tela parar de mudar antes de uma checagem pesada (axe).
 *
 * Consultas que resolvem e timers curtos depois da última ação do teste atualizam o React fora do
 * act; com a CPU carregada essa atualização cai no meio do `axe.run` e vira o aviso "not wrapped in
 * act(...)", que derruba `npm test` (portão de zero avisos). Aqui o teste deixa o tempo correr DENTRO
 * do act, em janelas curtas, até uma janela inteira passar sem nenhuma mudança no DOM. As
 * atualizações continuam acontecendo, só que no lugar certo; nada é escondido nem desligado.
 *
 * Com timers falsos (vi.useFakeTimers) não há tempo real para esperar: o helper não faz nada e quem
 * controla o relógio é o próprio teste.
 */
import { act } from "@testing-library/react";
import { vi } from "vitest";

export interface EsperarOciosoOpcoes {
  /** Janela sem mudança no DOM que conta como "parado" (ms). */
  silencioMs?: number;
  /** Tempo máximo esperando; passou disso, o teste falha dizendo que a tela não parou. */
  limiteMs?: number;
}

export async function esperarReactOcioso(raiz: Node = document.body, opcoes: EsperarOciosoOpcoes = {}): Promise<void> {
  if (vi.isFakeTimers()) return;
  const silencioMs = opcoes.silencioMs ?? 30;
  const limiteMs = opcoes.limiteMs ?? 5_000;
  const inicio = Date.now();
  let mudou = true;
  const observador = new MutationObserver(() => {
    mudou = true;
  });
  observador.observe(raiz, { subtree: true, childList: true, attributes: true, characterData: true });
  try {
    while (mudou) {
      if (Date.now() - inicio > limiteMs) {
        throw new Error(`esperarReactOcioso: a tela continuou mudando por mais de ${limiteMs} ms.`);
      }
      mudou = false;
      await act(async () => {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, silencioMs);
        });
      });
    }
  } finally {
    observador.disconnect();
  }
}

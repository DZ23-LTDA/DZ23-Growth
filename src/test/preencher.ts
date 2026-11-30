import type { UserEvent } from "@testing-library/user-event";

/**
 * Preenche um campo de uma vez (colar), em vez de digitar tecla por tecla.
 *
 * `user.type` dispara um ciclo completo de eventos e um novo render por
 * caractere. Com a suíte inteira rodando em paralelo, campos longos (chaves,
 * URLs) passavam do tempo limite e, sob carga, chegaram a receber uma tecla
 * fora de ordem ("rfocus-…" em vez de "focus-…"). Colar gera um único evento
 * de entrada e o mesmo valor final, sem depender de tempo.
 */
export async function preencher(user: UserEvent, campo: HTMLElement, valor: string): Promise<void> {
  await user.clear(campo);
  await user.click(campo);
  await user.paste(valor);
}

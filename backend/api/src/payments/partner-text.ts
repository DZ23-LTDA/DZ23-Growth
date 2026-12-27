import { guardSofiaOutput } from '../ai/sofia/enterprise/sofia-output-guard.js';

/**
 * Texto que veio do parceiro de pagamento e vai para a tela, para o item do lote ou para a trilha: curto, numa linha, pela mesma guarda do
 * texto de modelo (sem HTML, endereço, segredo nem dado pessoal). `null`: não sobrou nada para mostrar.
 */
export function partnerText(said: unknown, max = 200): string | null {
  if (typeof said !== 'string') return null;
  // Corta antes de filtrar o que passa muito do limite, e de novo depois: a troca pode aumentar o texto.
  const text = guardSofiaOutput(said.slice(0, 2_000), { platformUrls: [], ownText: '' }).replace(/\s+/gu, ' ').trim();
  return text.length > 0 ? text.slice(0, max) : null;
}

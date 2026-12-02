/**
 * F2-F2: marca estruturada do orçamento do PDV nas observações internas do documento de venda
 * (`internal_notes`, JSON `{ "pdvQuote": { ... } }`). Guarda o que o contrato antigo do PDV tinha e
 * o domínio não tem coluna própria:
 *   - `vendor`: o vendedor digitado no caixa (mesmo sem cadastro em Vendedores);
 *   - `clientName`: o nome digitado quando o orçamento foi para o "Consumidor final";
 *   - `convertedSaleId`: a venda do caixa que converteu o orçamento (vínculo; a venda em Vendas é o
 *     espelho dela, `PosSalesBridge`);
 *   - `note`: o texto que já estava nas observações internas (orçamento migrado pela E3).
 *
 * Sem dependências: lido também pelo serviço de vendas (converter de novo em Vendas é recusado).
 * A chave é `pdvQuote`, nunca `pdvSaleId` (a marca do espelho da venda do PDV).
 */
export interface PosQuoteMarker {
  vendor?: string;
  clientName?: string;
  convertedSaleId?: string;
  note?: string;
}

const KEYS = ['vendor', 'clientName', 'convertedSaleId', 'note'] as const;

/** Lê a marca (`null` se o documento não tem a marca do orçamento do PDV). */
export function readPosQuoteMarker(internalNotes: string | null | undefined): PosQuoteMarker | null {
  if (!internalNotes) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(internalNotes);
  } catch {
    return null;
  }
  const marker = (parsed as { pdvQuote?: unknown } | null)?.pdvQuote;
  if (!marker || typeof marker !== 'object' || Array.isArray(marker)) return null;
  const result: PosQuoteMarker = {};
  for (const key of KEYS) {
    const value = (marker as Record<string, unknown>)[key];
    if (typeof value === 'string' && value.trim() !== '') result[key] = value;
  }
  return result;
}

/**
 * Grava a marca: junta à que já existe (`changes` vence) e, se as observações internas eram texto
 * livre, guarda o texto em `note`. Sem nenhum valor, devolve `undefined` (nada a gravar).
 */
export function writePosQuoteMarker(internalNotes: string | null | undefined, changes: PosQuoteMarker): string | undefined {
  const current = readPosQuoteMarker(internalNotes);
  // Cabe no limite das observações (5 000): o texto antigo fica com até 4 000 caracteres.
  const base: PosQuoteMarker = current ?? (internalNotes && internalNotes.trim() !== '' ? { note: internalNotes.slice(0, 4000) } : {});
  const merged: PosQuoteMarker = {};
  for (const key of KEYS) {
    const value = changes[key] ?? base[key];
    if (typeof value === 'string' && value.trim() !== '') merged[key] = value;
  }
  return Object.keys(merged).length === 0 ? undefined : JSON.stringify({ pdvQuote: merged });
}

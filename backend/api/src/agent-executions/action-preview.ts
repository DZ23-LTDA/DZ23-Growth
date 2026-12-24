import { createHash } from 'node:crypto';

/**
 * F7-C5 (ADR-0010 §4.2): a prévia que a pessoa aprova. O servidor a monta com os dados atuais, guarda cifrada na operação e a refaz
 * dentro da transação que executa. O que a tela mostra e o que o servidor executa são o mesmo resumo criptográfico: um centavo, um
 * destinatário ou um registro diferente pede outra aprovação.
 */
export type ActionPreviewRecord = { tipo: string; id: string | null; nome: string | null };

export type ActionPreview = {
  resumo: string;
  /** Centavos inteiros; `null` quando a ação não tem valor. */
  valorCents: number | null;
  destinatario: string | null;
  efeitos: string[];
  reversivel: boolean;
  registros: ActionPreviewRecord[];
};

/** JSON com as chaves em ordem: a mesma informação dá sempre o mesmo texto. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Preso à operação, à ferramenta e ao conteúdo pedido: a prévia de um pedido não serve para aprovar outro. */
export function actionPreviewHash(operation: { id: string; toolName: string; payloadHash: string }, preview: ActionPreview): string {
  if (preview.valorCents !== null && !Number.isSafeInteger(preview.valorCents)) throw new Error('ACTION_PREVIEW_AMOUNT_INVALID');
  return sha256(canonicalJson({ v: 1, operationId: operation.id, toolName: operation.toolName, payloadHash: operation.payloadHash, preview }));
}
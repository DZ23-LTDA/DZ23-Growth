/**
 * F5-B2 (ADR-0007 §2.7, §2.9 (c2)): criação/obtenção idempotente dos lotes novos de uma chamada do `post`, em T2.
 * Ninguém cria lote por fora do razão: a entrada traz `newLot` (exclusivo com `lotId`) e o `post` cria ou pega o lote aqui.
 *
 * - `INSERT … ON CONFLICT DO NOTHING` por (produto, código), na ordem (produto, código) — a trava de T2 dos lotes.
 * - O mesmo código com validade (ou fabricação, ou fornecedor) INFORMADA diferente da gravada → `409 INVENTORY_LOT_CONFLICT`;
 *   campo não informado no pedido não conflita (o lote já existe com o dado dele).
 * - Dois pedidos da mesma chamada com o mesmo (produto, código) e dados diferentes → `409 INVENTORY_LOT_CONFLICT`.
 */
import { InventoryLedgerError } from './stock-ledger.types.js';

import type { LedgerLotRow, LedgerNewLot, StockLedgerRepository } from './stock-ledger.repository.js';
import type { InventoryScope, NewLotInput } from './stock-ledger.types.js';

export const lotKey = (productId: string, code: string) => `${productId}|${code}`;

const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const SUPPLIER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * Normaliza o lote novo do pedido. Código: sem espaços nas pontas e em MAIÚSCULAS (ruling da B2 — a ADR-0007 não fixa a
 * caixa; "l-01" e "L-01 " são o mesmo lote da etiqueta, e o índice único do banco compara texto exato, então a comparação
 * sem diferença de caixa é feita gravando o código normalizado). Datas AAAA-MM-DD. Fora do formato → 422.
 */
export function normalizeNewLot(productId: string, input: NewLotInput): LedgerNewLot {
  const code = typeof input?.code === 'string' ? input.code.trim().toLocaleUpperCase('pt-BR') : '';
  if (code === '' || code.length > 60) {
    throw new InventoryLedgerError('INVENTORY_REQUEST_INVALID', 'Código do lote novo: informe de 1 a 60 caracteres.');
  }
  const date = (value: unknown, label: string): string | null => {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string' || !DATE.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
      throw new InventoryLedgerError('INVENTORY_REQUEST_INVALID', `${label} do lote fora do formato AAAA-MM-DD.`);
    }
    return value;
  };
  const expiresOn = date(input.expiresOn, 'Validade');
  const manufacturedOn = date(input.manufacturedOn, 'Fabricação');
  if (expiresOn && manufacturedOn && manufacturedOn > expiresOn) {
    throw new InventoryLedgerError('INVENTORY_REQUEST_INVALID', 'A fabricação do lote não pode ser depois da validade.');
  }
  const supplier = input.supplierPartyId;
  // Junção O3 (auditoria F5-O2): UUID de verdade (8-4-4-4-12); "36 hífens" passava aqui e virava erro do banco (500).
  if (supplier !== undefined && (typeof supplier !== 'string' || !SUPPLIER_UUID.test(supplier))) {
    throw new InventoryLedgerError('INVENTORY_REQUEST_INVALID', 'Fornecedor do lote: use o id (UUID) da pessoa.');
  }
  return { productId, code, expiresOn, manufacturedOn, supplierPartyId: supplier ?? null };
}

function conflicts(wanted: LedgerNewLot, stored: Pick<LedgerLotRow, 'expiresOn' | 'manufacturedOn' | 'supplierPartyId'>): boolean {
  return (wanted.expiresOn !== null && wanted.expiresOn !== stored.expiresOn)
    || (wanted.manufacturedOn !== null && wanted.manufacturedOn !== stored.manufacturedOn)
    || (wanted.supplierPartyId !== null && wanted.supplierPartyId.toLowerCase() !== (stored.supplierPartyId ?? '').toLowerCase());
}

/** T2: cria ou pega os lotes novos. Devolve o lote gravado por `lotKey(produto, código)`. */
export async function upsertNewLots<Tx>(
  repository: StockLedgerRepository<Tx>,
  tx: Tx,
  scope: InventoryScope,
  actorId: string,
  lots: readonly LedgerNewLot[],
): Promise<Map<string, LedgerLotRow>> {
  const wanted = new Map<string, LedgerNewLot>();
  for (const lot of lots) {
    const key = lotKey(lot.productId, lot.code);
    const previous = wanted.get(key);
    if (previous && (conflicts(previous, lot) || conflicts(lot, previous))) {
      throw new InventoryLedgerError('INVENTORY_LOT_CONFLICT', `O lote ${lot.code} aparece duas vezes nesta operação com validade ou dados diferentes. Confira as linhas.`, { code: lot.code });
    }
    if (!previous) wanted.set(key, lot);
  }
  if (wanted.size === 0) return new Map();
  await repository.insertLots(tx, scope, actorId, [...wanted.values()]);
  const stored = await repository.findLotsByCode(tx, scope, [...wanted.values()].map((lot) => ({ productId: lot.productId, code: lot.code })));
  const byKey = new Map(stored.map((row) => [lotKey(row.productId, row.code), row]));
  for (const [key, lot] of wanted) {
    const row = byKey.get(key);
    if (!row) throw new InventoryLedgerError('INVENTORY_CONCURRENT_UPDATE', 'O lote novo não pôde ser gravado agora. Tente de novo.');
    if (conflicts(lot, row)) {
      throw new InventoryLedgerError('INVENTORY_LOT_CONFLICT', `Já existe o lote ${lot.code} deste produto com outra validade (${row.expiresOn ?? 'sem validade'}). Confira o código e a validade.`,
        { code: lot.code, storedExpiresOn: row.expiresOn, requestedExpiresOn: lot.expiresOn });
    }
  }
  return byKey;
}

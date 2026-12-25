/**
 * F5-B6 (ADR-0007 §2.2): o serviço da ficha técnica versionada.
 *
 *   createVersion — fora de transação: forma do pedido (produto, início AAAA-MM-DD, 1–100 componentes sem
 *                   repetir, fator ×10⁴ > 0), componente igual ao produto → 422 BOM_SELF_REFERENCE e a impressão do corpo;
 *                   dentro, com as gravações da ficha da empresa em fila: chave repetida (mesmo corpo → a mesma, também nos dias
 *                   seguintes; outro → 409), início de hoje (o dia da EMPRESA) em diante,
 *                   produto e componentes do catálogo com estoque próprio, início antes da versão aberta → 409, ciclo pelas
 *                   fichas em vigor ou futuras (A→B→A, direto ou indireto) → 422 BOM_CYCLE, fecha a versão aberta na véspera
 *                   e grava a nova (versão + 1) com a trilha na MESMA transação.
 *   get / list / vigent — leituras (a vigente é a do dia de negócio, ou do dia pedido).
 * A ficha é da empresa (não tem unidade): quem vê o estoque vê a ficha. Nenhum custo aqui.
 */
import { createHash } from 'node:crypto';

import { businessToday } from '../../../../shared/src/business-date.js';
import { businessTimeZoneOf } from '../../companies/business-time-zone.js';
import { InventoryLedgerError } from '../ledger/index.js';
import { BOM_MAX_FACTOR4, BOM_MAX_ITEMS, InventoryProductionError } from './production.types.js';

import type { InventoryProductionBackend } from './production.service.js';
import type { BomRow } from './production.repository.js';
import type { BillOfMaterials, BomComponentInput, InventoryActorContext, InventoryScope } from './production.types.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;

const invalid = (message: string) => new InventoryProductionError('BOM_INVALID', message);

/** FUSO-EMPRESA: o dia de negócio da empresa, na transação recebida e sem trava. */
export async function productionToday<Tx>(backend: InventoryProductionBackend<Tx>, tx: Tx, scope: InventoryScope): Promise<string> {
  return backend.today?.() ?? businessToday(new Date(), await businessTimeZoneOf(backend.ledgerRepository, tx, scope));
}

export function isValidDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** A véspera de um dia AAAA-MM-DD (calendário, sem fuso). */
export function dayBefore(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

export function keyOf(value: unknown, error: (message: string) => Error): string {
  if (typeof value !== 'string' || value.trim().length < 16 || value.trim().length > 128) throw error('chave de envio (idempotencyKey): de 16 a 128 caracteres.');
  return value.trim();
}

type NormalizedBom = { productId: string; validFrom: string; notes: string | null; items: Array<{ lineNo: number; productId: string; factor4: number }> };

function normalizeBom(productId: string, items: readonly BomComponentInput[], validFrom: string, notes: string | null | undefined): NormalizedBom {
  if (!UUID.test(productId ?? '')) throw invalid('produto: use o id (UUID) do item ou da variação do catálogo.');
  if (!isValidDate(validFrom)) throw invalid('início da vigência: use uma data AAAA-MM-DD.');
  if (notes !== undefined && notes !== null && (typeof notes !== 'string' || notes.length > 500)) throw invalid('observação: até 500 caracteres.');
  if (!Array.isArray(items) || items.length === 0 || items.length > BOM_MAX_ITEMS) throw invalid(`componentes: de 1 a ${BOM_MAX_ITEMS}.`);
  const product = productId.toLowerCase();
  const seen = new Set<string>();
  const normalized = items.map((item, index) => {
    if (!item || !UUID.test(item.productId ?? '')) throw invalid(`componente ${index + 1}: use o id (UUID) do produto.`);
    if (typeof item.factor4 !== 'number' || !Number.isSafeInteger(item.factor4) || item.factor4 <= 0 || item.factor4 > BOM_MAX_FACTOR4) {
      throw invalid(`componente ${index + 1}: quantidade por unidade maior que zero, com até 4 casas.`);
    }
    const component = item.productId.toLowerCase();
    if (component === product) throw new InventoryProductionError('BOM_SELF_REFERENCE', undefined, { productId: product, line: index + 1 });
    if (seen.has(component)) throw invalid(`componente ${index + 1}: o mesmo produto aparece duas vezes; some as quantidades numa linha.`);
    seen.add(component);
    return { lineNo: index + 1, productId: component, factor4: item.factor4 };
  });
  const trimmed = typeof notes === 'string' && notes.trim() !== '' ? notes.trim() : null;
  return { productId: product, validFrom, notes: trimmed, items: normalized };
}

/** Impressão do corpo (a observação é texto de exibição e fica fora). */
function bomFingerprint(input: NormalizedBom): string {
  return createHash('sha256').update(JSON.stringify(['inventory-bom-create:v1', input.productId, input.validFrom,
    input.items.map((item) => [item.lineNo, item.productId, item.factor4])])).digest('hex');
}

/** A ficha como a API devolve (sem a chave e a impressão do pedido). */
export function toBom(row: BomRow): BillOfMaterials {
  const { idempotencyKey: _key, requestSha256: _sha, ...bom } = row;
  return bom;
}

/**
 * Um caminho de `from` até `target` pelas arestas produto → componente (busca em largura, ordem determinística), ou null.
 * O caminho volta com `from` no começo e `target` no fim.
 */
export function findPath(edges: ReadonlyArray<{ productId: string; componentId: string }>, from: string, target: string): string[] | null {
  const next = new Map<string, string[]>();
  for (const edge of edges) next.set(edge.productId, [...(next.get(edge.productId) ?? []), edge.componentId]);
  for (const list of next.values()) list.sort();
  const parent = new Map<string, string | null>([[from, null]]);
  const queue = [from];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current === target) {
      const path: string[] = [];
      for (let node: string | null = current; node !== null; node = parent.get(node) ?? null) path.unshift(node);
      return path;
    }
    for (const child of next.get(current) ?? []) {
      if (parent.has(child)) continue;
      parent.set(child, current);
      queue.push(child);
    }
  }
  return null;
}

export class InventoryBomService<Tx> {
  constructor(private readonly backend: InventoryProductionBackend<Tx>) {}

  /**
   * Nova versão da ficha (a anterior termina na véspera). O contrato do plano é `createVersion(ctx, productId, items, validFrom)`;
   * a chave de envio e a observação vêm em `options`.
   */
  async createVersion(
    ctx: InventoryActorContext,
    productId: string,
    items: readonly BomComponentInput[],
    validFrom: string,
    options: { idempotencyKey: string; notes?: string | null },
  ): Promise<{ bom: BillOfMaterials; closed: { id: string; validTo: string } | null; replayed: boolean }> {
    const key = keyOf(options?.idempotencyKey, invalid);
    const normalized = normalizeBom(productId, items, validFrom, options.notes);
    const fingerprint = bomFingerprint(normalized);
    try {
      return await this.backend.transaction(ctx.scope, async (tx) => {
        await this.backend.repository.lockBomWrites(tx, ctx.scope);
        // A chave antes da data: repetir o pedido no dia seguinte devolve a versão já criada (FIX-REV-C 1B-7).
        const earlier = await this.backend.repository.findBomByIdempotencyKey(tx, ctx.scope, key);
        if (earlier) return this.replay(earlier, fingerprint);
        const today = await productionToday(this.backend, tx, ctx.scope);
        if (normalized.validFrom < today) throw invalid(`início da vigência: a versão nova vale de hoje (${today}) em diante; o passado não muda.`);
        const products = await this.backend.ledgerRepository.loadProducts(tx, ctx.scope, [normalized.productId, ...normalized.items.map((item) => item.productId)]);
        for (const id of [normalized.productId, ...normalized.items.map((item) => item.productId)]) {
          const product = products.get(id);
          if (!product) throw new InventoryLedgerError('INVENTORY_PRODUCT_NOT_FOUND', undefined, { productId: id });
          if (product.type !== 'produto') throw new InventoryLedgerError('INVENTORY_PRODUCT_NOT_STOCKABLE', undefined, { productId: id });
        }
        const open = await this.backend.repository.openBom(tx, ctx.scope, normalized.productId);
        if (open && normalized.validFrom < open.validFrom) {
          throw new InventoryProductionError('BOM_VERSION_CONFLICT', undefined, { openVersion: open.version, openValidFrom: open.validFrom });
        }
        const edges = (await this.backend.repository.activeEdges(tx, ctx.scope, today)).filter((edge) => edge.productId !== normalized.productId);
        for (const item of normalized.items) {
          const path = findPath(edges, item.productId, normalized.productId);
          if (path) {
            // Os produtos do meio do caminho (fichas de outros produtos) também aparecem pelo nome na mensagem.
            const missing = path.filter((id) => !products.has(id));
            if (missing.length > 0) for (const [id, row] of await this.backend.ledgerRepository.loadProducts(tx, ctx.scope, missing)) products.set(id, row);
            const names = [normalized.productId, ...path].map((id) => products.get(id)?.name ?? id);
            throw new InventoryProductionError('BOM_CYCLE', `A ficha técnica formaria um ciclo: ${names.join(' → ')}. Revise os componentes.`, {
              path: [normalized.productId, ...path],
            });
          }
        }
        let closed: { id: string; validTo: string } | null = null;
        if (open) {
          closed = { id: open.id, validTo: dayBefore(normalized.validFrom) };
          await this.backend.repository.closeBom(tx, ctx.scope, ctx.actorId, open.id, closed.validTo);
        }
        const finished = products.get(normalized.productId)!;
        const id = await this.backend.repository.insertBom(tx, ctx.scope, ctx.actorId, {
          productId: finished.productId, itemId: finished.itemId, variantId: finished.variantId, version: open ? open.version + 1 : 1, validFrom: normalized.validFrom,
          notes: normalized.notes, idempotencyKey: key, requestSha256: fingerprint,
          items: normalized.items.map((item) => {
            const component = products.get(item.productId)!;
            return { lineNo: item.lineNo, productId: component.productId, itemId: component.itemId, variantId: component.variantId, factor4: item.factor4 };
          }),
        });
        const stored = (await this.backend.repository.getBom(tx, ctx.scope, id))!;
        await ctx.audit({
          action: 'inventory.bom.create', resource: 'inventory_bills_of_materials', recordId: id,
          summary: `Ficha técnica versão ${stored.version} com ${stored.items.length} componente(s), vigente a partir de ${stored.validFrom}.`,
          after: {
            productId: stored.productId, version: stored.version, validFrom: stored.validFrom, closedVersionId: closed?.id ?? null, closedValidTo: closed?.validTo ?? null,
            items: stored.items.map((item) => ({ productId: item.productId, factor4: item.factor4 })),
          },
        }, this.backend.auditTransaction(tx));
        return { bom: toBom(stored), closed, replayed: false };
      });
    } catch (error) {
      const translated = this.backend.repository.translateError(error);
      // Corrida da mesma chave (índice único): a outra transação gravou; relê e devolve a mesma (ou 409 se outro corpo).
      if (translated instanceof InventoryLedgerError && translated.code === 'INVENTORY_CONCURRENT_UPDATE') {
        const earlier = await this.backend.transaction(ctx.scope, (tx) => this.backend.repository.findBomByIdempotencyKey(tx, ctx.scope, key));
        if (earlier) return this.replay(earlier, fingerprint);
      }
      throw translated;
    }
  }

  async get(scope: InventoryScope, id: string): Promise<BillOfMaterials> {
    return this.backend.transaction(scope, async (tx) => {
      const row = UUID.test(id) ? await this.backend.repository.getBom(tx, scope, id.toLowerCase()) : null;
      if (!row) throw new InventoryProductionError('BOM_NOT_FOUND');
      return toBom(row);
    });
  }

  async list(scope: InventoryScope, filter: { productId?: string; limit: number; offset: number }): Promise<{ items: BillOfMaterials[]; total: number }> {
    const result = await this.backend.transaction(scope, (tx) => this.backend.repository.listBoms(tx, scope, filter));
    return { items: result.rows.map(toBom), total: result.total };
  }

  /** A versão vigente do produto no dia (padrão: o dia de negócio). */
  async vigent(scope: InventoryScope, productId: string, date?: string): Promise<BillOfMaterials | null> {
    if (date !== undefined && !isValidDate(date)) throw invalid('dia: use uma data AAAA-MM-DD.');
    if (!UUID.test(productId)) return null;
    const row = await this.backend.transaction(scope, async (tx) => this.backend.repository.vigentBom(tx, scope, productId.toLowerCase(),
      date ?? await productionToday(this.backend, tx, scope)));
    return row ? toBom(row) : null;
  }

  private replay(earlier: BomRow, fingerprint: string): { bom: BillOfMaterials; closed: null; replayed: boolean } {
    if (earlier.requestSha256 !== fingerprint) throw new InventoryProductionError('BOM_IDEMPOTENCY_CONFLICT');
    return { bom: toBom(earlier), closed: null, replayed: true };
  }
}

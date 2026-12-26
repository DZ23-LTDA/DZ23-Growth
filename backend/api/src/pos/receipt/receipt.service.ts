import { maskPersonalDocuments } from '../../audit-trail/redact.js';
import { decidePartyView, maskPartyCpf } from '../../routes/parties/party-access.js';
import { SaleV2Error } from '../sales-v2/index.js';

import type { SaleV2ActorContext, SaleV2Backend, StoredSaleV2 } from '../sales-v2/index.js';
import type { ReceiptIdentity, ReceiptReader } from './receipt.repository.js';
import type { PosReceipt, ReceiptHeader, ReceiptPrintInput, ReceiptPrintResult, ReceiptViewer } from './receipt.types.js';

/**
 * FIX-F6-FINAL (R-F6-45): o comprovante do caixa.
 *
 * - Não é documento fiscal e não muda a venda: só lê e registra a impressão.
 * - Acesso igual ao da venda: fora da empresa, da unidade ou de "só os seus" → 404 igual ao inexistente.
 * - A via é decidida AQUI, com a venda travada: a primeira impressão registrada na trilha é a primeira via; as seguintes são
 *   segunda via. Sem conseguir gravar a trilha, a impressão não é liberada. O mesmo `printId` devolve a mesma via.
 * - LGPD: CPF sempre mascarado; o nome só para quem pode ver aquele cliente; CPF digitado nas observações sai mascarado.
 */
export class ReceiptService<Tx = unknown> {
  constructor(private readonly backend: SaleV2Backend<Tx>, private readonly reader: ReceiptReader<Tx>) {}

  get(ctx: SaleV2ActorContext, saleId: string, viewer: ReceiptViewer): Promise<PosReceipt> {
    return this.backend.transaction(ctx.scope, async (tx) => {
      const sale = await this.find(tx, ctx, saleId, 'none');
      return this.build(tx, ctx, sale, viewer, (await this.reader.prints(tx, ctx.scope, sale.id)).length);
    });
  }

  header(ctx: SaleV2ActorContext, terminalId: string): Promise<ReceiptHeader> {
    return this.backend.transaction(ctx.scope, async (tx) => {
      const terminal = await this.backend.repository.terminal(tx, ctx.scope, terminalId);
      if (!terminal) throw new SaleV2Error('POS_TERMINAL_NOT_FOUND');
      const identity = await this.reader.identity(tx, ctx.scope, terminal.id);
      return { timeZone: identity.timeZone, terminal: identity.terminal, company: companyOf(identity) };
    });
  }

  registerPrint(ctx: SaleV2ActorContext, saleId: string, input: ReceiptPrintInput, viewer: ReceiptViewer): Promise<ReceiptPrintResult> {
    if (typeof ctx.audit !== 'function') throw new Error('POS_RECEIPT_AUDIT_REQUIRED');
    const audit = ctx.audit;
    const printId = input.printId.toLowerCase();
    return this.backend.transaction(ctx.scope, async (tx) => {
      const sale = await this.find(tx, ctx, saleId, 'update');
      const prints = await this.reader.prints(tx, ctx.scope, sale.id);
      const same = prints.find((entry) => entry.printId === printId);
      if (same) return { copy: same.copy, replayed: true, receipt: await this.build(tx, ctx, sale, viewer, prints.length) };
      const copy = prints.length + 1;
      await audit({
        action: copy === 1 ? 'pos.receipt.printed' : 'pos.receipt.reprinted', resource: 'pos_sales', recordId: sale.id,
        summary: copy === 1 ? 'Comprovante da venda impresso' : `Comprovante da venda reimpresso como segunda via (impressão nº ${copy})`,
        after: { via: copy, papel: input.paper, printId, ...(input.printedAt ? { impressoEm: new Date(input.printedAt).toISOString() } : {}) },
      }, this.backend.auditTransaction(tx));
      return { copy, replayed: false, receipt: await this.build(tx, ctx, sale, viewer, copy) };
    });
  }

  private async find(tx: Tx, ctx: SaleV2ActorContext, saleId: string, lock: 'none' | 'update'): Promise<StoredSaleV2> {
    const sale = await this.backend.repository.sale(tx, ctx.scope, saleId, lock);
    if (!sale || (ctx.ownerOnly && sale.ownerId !== ctx.actorId)) throw new SaleV2Error('POS_SALE_NOT_FOUND');
    return sale;
  }

  private async build(tx: Tx, ctx: SaleV2ActorContext, sale: StoredSaleV2, viewer: ReceiptViewer, prints: number): Promise<PosReceipt> {
    const identity = await this.reader.identity(tx, ctx.scope, sale.terminalId);
    const facts = await this.reader.facts(tx, ctx.scope, sale.id);
    const party = sale.clientId ? await this.reader.client(tx, ctx.scope, sale.clientId) : null;
    const visible = party !== null && decidePartyView(ctx.actorId, viewer.access, { roles: party.roles, ownerId: party.ownerId }).allowed;
    return {
      saleId: sale.id, status: sale.status, soldAt: facts.soldOfflineAt ?? sale.createdAt, offline: facts.soldOfflineAt !== null, timeZone: identity.timeZone,
      company: companyOf(identity), terminal: identity.terminal, operator: facts.operator, vendor: sale.vendor,
      client: party && visible ? { name: party.name, document: party.document ? (party.document.kind === 'cpf' ? maskPartyCpf(party.document.value) : cnpjText(party.document.value)) : null } : null,
      clientHidden: party !== null && !visible,
      items: sale.items.map((item) => ({ name: item.name, qtyMilli: item.qtyMilli, unitPriceCents: item.unitPriceCents, discountCents: item.discountCents, totalCents: item.totalCents })),
      subtotalCents: sale.subtotalCents, discountCents: sale.discountCents, totalCents: sale.totalCents,
      payments: sale.payments.map((payment) => ({ method: payment.method, amountCents: payment.amountCents, installments: payment.installments })),
      changeCents: sale.changeCents, observations: sale.observations ? maskPersonalDocuments(sale.observations) : null,
      canceled: sale.status === 'cancelada' ? { at: sale.canceledAt, reason: sale.cancelReason ? maskPersonalDocuments(sale.cancelReason) : null } : null,
      prints,
    };
  }
}

function cnpjText(value: string): string {
  const clean = value.toUpperCase().replace(/[^0-9A-Z]/gu, '');
  return clean.length === 14 ? `${clean.slice(0, 2)}.${clean.slice(2, 5)}.${clean.slice(5, 8)}/${clean.slice(8, 12)}-${clean.slice(12)}` : value;
}

function addressText(parts: { street: string | null; number: string | null; complement: string | null; district: string | null; city?: string | null; uf: string | null; postalCode: string | null }): string | null {
  const place = parts.city ? [parts.city, parts.uf].filter(Boolean).join('/') : parts.uf;
  const digits = parts.postalCode?.replace(/\D/gu, '') ?? '';
  const cep = digits.length === 8 ? `CEP ${digits.slice(0, 5)}-${digits.slice(5)}` : null;
  const line = [parts.street, parts.number, parts.complement, parts.district, place, cep].filter(Boolean).join(', ');
  return line === '' ? null : line;
}

function companyOf(identity: ReceiptIdentity): PosReceipt['company'] {
  const unit = identity.establishment;
  return {
    name: identity.companyName, legalName: identity.legalName, unit: unit?.name ?? null, document: unit ? cnpjText(unit.cnpj) : identity.cnpj ? cnpjText(identity.cnpj) : null,
    // Filial sem endereço cadastrado fica sem endereço: o da empresa seria o lugar errado.
    address: addressText(unit ?? identity), phone: identity.phone,
  };
}
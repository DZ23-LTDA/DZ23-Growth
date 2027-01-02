/**
 * F4-H2: a porta `AutoIssuePort` sobre as MESMAS peças da emissão da venda (H1) e da D4 — leitor de origem, prévia da H1
 * (`OriginFiscalService.preview`), emissão da D4 (`FiscalIssuanceService.issue`, a única que aceita `standingApprovalId`) e
 * o vínculo nota ↔ origem ↔ parcelas (`fiscal_document_origins`). Não repete regra de cálculo nem de emissão.
 *
 * - Origem do título do financeiro: `venda` → a venda; `contrato` → o ciclo (cobrança) do contrato cuja venda gerada é a do
 *   título. Outra origem (PDV, manual, recorrência, agente…) → `null` (a emissão automática não age).
 * - "Uma nota viva por grupo de itens": consultado antes (`liveDocuments`) e garantido pela D4 e pelo índice do banco.
 */

import { FiscalIssuanceError } from '../issuance/fiscal-document.types.js';
import { toFiscalDocumentView } from '../issuance/issuance.service.js';
import { idempotencyKeyHash } from '../issuance/reference.js';
import { isLiveFiscalStatus } from '../issuance/state-machine.js';
import { contractCycleOriginId } from './contract-origin.reader.js';
import { allowedOriginTypes, originPayloadOf } from './origin-composer.js';
import { linkFromPayload } from './origin-links.repository.js';
import { ORIGIN_DOCUMENT_TYPES, groupOfType } from './origin.types.js';

import type { FiscalIssuanceBackend } from '../issuance/fiscal-document.repository.js';
import type { FiscalActorContext, FiscalDocumentV2, FiscalOriginReader, FiscalScope } from '../issuance/fiscal-document.types.js';
import type { FiscalIssueInput, FiscalIssueResult } from '../issuance/issuance.service.js';
import type { AutoIssueOrigin, AutoIssuePort } from './auto-issue.consumer.js';
import type { FiscalOriginLinkRepository } from './origin-links.repository.js';
import type { OriginFiscalService } from './origin-fiscal.service.js';
import type { OriginDocumentType, OriginItemGroup } from './origin.types.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Leitura mínima da venda e das cobranças do contrato (as fontes da H1, sem trava). */
export interface AutoIssueSaleLookup {
  saleContract(scope: FiscalScope, saleId: string): Promise<{ contractId: string | null } | null>;
  contractBillings(scope: FiscalScope, contractId: string): Promise<Array<{ id: string; salesDocumentId: string | null; status: string }>>;
}

export interface AutoIssueIssuerParts<Tx = unknown> {
  backend: FiscalIssuanceBackend<Tx>;
  origins: FiscalOriginReader;
  originFiscal: Pick<OriginFiscalService<Tx>, 'preview'>;
  issuance: { issue(ctx: FiscalActorContext, input: FiscalIssueInput): Promise<FiscalIssueResult> };
  links: FiscalOriginLinkRepository<Tx>;
  headOffice(scope: FiscalScope): Promise<{ id: string } | null>;
  sales: AutoIssueSaleLookup;
  logger?: { error(context: Record<string, unknown>, message: string): void };
}

export function createAutoIssueIssuer<Tx>(parts: AutoIssueIssuerParts<Tx>): AutoIssuePort {
  const documentsOf = async (scope: FiscalScope, origin: AutoIssueOrigin, statusOf: (status: FiscalDocumentV2['status']) => boolean): Promise<FiscalDocumentV2[]> => {
    const rows = await parts.backend.transaction(scope, async (tx) => {
      const found = await parts.backend.repository.list(tx, scope, { search: origin.id, limit: 100 });
      return found.rows.filter((row) => row.origin.kind === origin.kind && row.origin.id === origin.id && row.purpose === 'normal' && statusOf(row.status));
    });
    return rows.map(toFiscalDocumentView);
  };

  return {
    headOffice: (scope) => parts.headOffice(scope),

    async resolveOrigin(scope, finance) {
      const saleId = finance.originRef?.toLowerCase() ?? '';
      if (!UUID.test(saleId)) return null;
      if (finance.origin === 'venda') return { origin: { kind: 'venda', id: saleId }, salesDocumentId: saleId };
      if (finance.origin !== 'contrato') return null;
      const sale = await parts.sales.saleContract(scope, saleId);
      if (!sale?.contractId) return { problem: 'não achei o contrato da venda deste recebimento. Emita a nota pela competência do contrato.' };
      const billing = (await parts.sales.contractBillings(scope, sale.contractId)).find((entry) => entry.salesDocumentId?.toLowerCase() === saleId);
      if (!billing) return { problem: 'não achei a competência do contrato deste recebimento. Emita a nota pela competência do contrato.' };
      return { origin: { kind: 'contrato_ciclo', id: contractCycleOriginId(sale.contractId, billing.id) }, salesDocumentId: saleId };
    },

    async groups(ctx, origin) {
      const scope: FiscalScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
      const snapshot = await parts.backend.transaction(scope, (tx) => parts.origins.read(tx, scope, origin, { actorId: ctx.actorId }));
      const payload = originPayloadOf(snapshot);
      const allowed = allowedOriginTypes(origin.kind, payload);
      return (['produto', 'servico'] as const).flatMap((group: OriginItemGroup) => {
        if (!payload.items.some((item) => item.group === group)) return [];
        return [{ group, types: allowed.filter((type) => groupOfType(type) === group) }];
      });
    },

    async findByKey(scope, key) {
      const row = await parts.backend.transaction(scope, (tx) => parts.backend.repository.findByIdempotencyKey(tx, scope, idempotencyKeyHash(key)));
      return row ? toFiscalDocumentView(row) : null;
    },

    liveDocuments: (scope, origin) => documentsOf(scope, origin, isLiveFiscalStatus),
    documents: (scope, origin) => documentsOf(scope, origin, (status) => isLiveFiscalStatus(status) || status === 'cancelada'),

    async preview(ctx, origin, input) {
      const result = await parts.originFiscal.preview(ctx, origin, { type: input.type, establishmentId: input.establishmentId });
      const unvalidated = result.preview.rules.filter((rule) => rule.source.status === 'configurada_empresa' && rule.source.validatedBy === null)
        .map((rule) => rule.source.label);
      return { previewHash: result.previewHash, warnings: [...result.preview.warnings], unvalidatedRules: [...new Set(unvalidated)] };
    },

    async issue(ctx, origin, input) {
      if (!(ORIGIN_DOCUMENT_TYPES as readonly string[]).includes(input.type)) throw new FiscalIssuanceError('FISCAL_ORIGIN_KIND_NOT_AVAILABLE');
      const scope: FiscalScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
      const result = await parts.issuance.issue(ctx, {
        origin: { kind: origin.kind, id: origin.id }, type: input.type as OriginDocumentType, establishmentId: input.establishmentId,
        previewHash: input.previewHash, idempotencyKey: input.idempotencyKey, standingApprovalId: input.standingApprovalId,
      });
      // Vínculo nota ↔ origem ↔ parcelas (a listagem da origem refaz o que faltar se isto falhar).
      try {
        await parts.backend.transaction(scope, async (tx) => {
          if (await parts.links.findByDocument(tx, scope, result.document.id)) return;
          const snapshot = await parts.origins.read(tx, scope, { kind: origin.kind, id: origin.id }, { actorId: ctx.actorId });
          await parts.links.ensure(tx, scope, linkFromPayload(result.document.id, origin, originPayloadOf(snapshot), ctx.actorId));
        });
      } catch (error) {
        parts.logger?.error({ event: 'fiscal.auto_issue.link_failed', documentId: result.document.id, code: (error as { code?: string }).code ?? null },
          'vínculo da nota automática com a origem não gravado agora; a listagem da origem tenta de novo');
      }
      return result.document;
    },
  };
}
